import { chromium } from 'playwright';
import webpush from 'web-push';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

const SCRAPER_ID = 'pantv';
const BASE = 'https://www.pantv.net/forum/';
const KEYWORDS = [
  '粤语动画', '粵語動畫',
  '粤语剧集', '粵語劇集',
  '粤配纪录片', '粵配紀錄片',
];
const EXCLUDE = ['动画库', '動畫庫'];
const OUT = path.resolve('docs/data/pantv.json');
const MAX_KEEP = 500;
const MASS_NEW_LIMIT = 30;

const FREQ_MS = {
  '1h': 1 * 3600 * 1000,
  '6h': 6 * 3600 * 1000,
  '12h': 12 * 3600 * 1000,
  '23h': 23 * 3600 * 1000,
  '3d': 3 * 24 * 3600 * 1000,
  '7d': 7 * 24 * 3600 * 1000,
};

const norm = (s) => (s || '').replace(/\s+/g, '');
const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
const endsEllipsis = (s) => /(\.\.\.|…)$/.test(s);

const {
  VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY,
  VAPID_SUBJECT,
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
} = process.env;

function getSupabase() {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return null;
  return createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
}

/** 讀取 Dashboard 設定；決定是否應在本次 Actions 執行 */
async function shouldRun(supabase) {
  if (!supabase) {
    console.log('未設定 SUPABASE_*，略過頻率檢查，直接執行');
    return { run: true, config: null };
  }

  const { data, error } = await supabase
    .from('scraper_config')
    .select('id, enabled, freq, last_run_at')
    .eq('id', SCRAPER_ID)
    .maybeSingle();

  if (error) {
    console.warn('讀取 scraper_config 失敗，預設執行:', error.message);
    return { run: true, config: null };
  }

  // 尚無設定列 → 建立預設並執行
  if (!data) {
    const row = { id: SCRAPER_ID, enabled: true, freq: '23h', last_run_at: null };
    await supabase.from('scraper_config').upsert(row, { onConflict: 'id' });
    console.log('建立預設 scraper_config，執行爬取');
    return { run: true, config: row };
  }

  if (!data.enabled) {
    console.log(`[${SCRAPER_ID}] 已停用 (enabled=false)，跳過`);
    return { run: false, config: data };
  }

  const interval = FREQ_MS[data.freq] ?? FREQ_MS['23h'];
  if (data.last_run_at) {
    const elapsed = Date.now() - new Date(data.last_run_at).getTime();
    if (elapsed < interval) {
      const remainMin = Math.ceil((interval - elapsed) / 60000);
      console.log(
        `[${SCRAPER_ID}] 頻率 ${data.freq}，距離上次 ${Math.floor(elapsed / 60000)} 分鐘，尚餘約 ${remainMin} 分鐘，跳過`
      );
      return { run: false, config: data };
    }
  }

  console.log(`[${SCRAPER_ID}] 啟用中，頻率 ${data.freq}，開始爬取`);
  return { run: true, config: data };
}

async function markLastRun(supabase) {
  if (!supabase) return;
  const now = new Date().toISOString();
  const { error } = await supabase
    .from('scraper_config')
    .update({ last_run_at: now, updated_at: now })
    .eq('id', SCRAPER_ID);
  if (error) console.warn('更新 last_run_at 失敗:', error.message);
  else console.log('已更新 last_run_at =', now);
}

// ---------- 主流程 ----------
const supabase = getSupabase();
const gate = await shouldRun(supabase);
if (!gate.run) {
  process.exit(0);
}

fs.mkdirSync('debug', { recursive: true });

const browser = await chromium.launch();
const ctx = await browser.newContext({
  locale: 'zh-HK',
  timezoneId: 'Asia/Hong_Kong',
  viewport: { width: 1280, height: 900 },
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
});
const page = await ctx.newPage();

async function open(url, wait = 4000) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(wait);
}

function idFromHref(href) {
  const m =
    href.match(/thread-(\d+)-/) ||
    href.match(/[?&]tid=(\d+)/) ||
    href.match(/\/(\d{3,})(?:[-_.][^/]*)?$/) ||
    href.match(/(\d{3,})(?!.*\d{3,})/);
  return m ? m[1] : href;
}

const diag = [];

try {
  // 1. 找板塊
  await open(BASE);
  const links = await page.$$eval('a', (as) =>
    as.map((a) => ({ text: (a.innerText || a.title || '').trim(), href: a.href }))
  );

  const sections = [];
  const seenHref = new Set();
  for (const l of links) {
    const t = norm(l.text);
    if (!t || !l.href || seenHref.has(l.href)) continue;
    if (EXCLUDE.some((k) => t.includes(k))) continue;
    if (KEYWORDS.some((k) => t.includes(k))) {
      seenHref.add(l.href);
      sections.push({ name: l.text.trim(), url: l.href });
    }
  }
  console.log('找到板塊:', sections);

  if (!sections.length) {
    fs.writeFileSync('debug/links.txt', links.map((l) => `${l.text}\t${l.href}`).join('\n'));
    throw new Error('首頁找不到指定板塊,請看 debug');
  }

  // 2. 抓每個板塊的主題帖
  const found = [];
  const foundHref = new Set();
  let okSections = 0;

  for (const s of sections) {
    try {
      await open(s.url);
      for (let i = 0; i < 3; i++) {
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await page.waitForTimeout(1200);
      }

      const anchors = await page.$$eval('a', (as) =>
        as.map((a) => {
          const r = a.getBoundingClientRect();
          return {
            text: (a.innerText || '').replace(/\s+/g, ' ').trim(),
            titleAttr: (a.getAttribute('title') || '').trim(),
            href: a.href,
            left: Math.round(r.left),
            vw: window.innerWidth,
          };
        })
      );

      const cands = anchors.filter((a) => {
        if (!a.href || a.href.startsWith('javascript') || a.href.endsWith('#')) return false;
        if (a.href === s.url) return false;
        if (a.text.length < 8) return false;
        if (!(/[粤粵]/.test(a.text) || a.text.startsWith('《'))) return false;
        if (a.left > a.vw * 0.66) return false;
        if (a.left < a.vw * 0.12) return false;
        return true;
      });

      const groups = new Map();
      for (const a of cands) {
        const key = a.href.split('#')[0];
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(a);
      }

      diag.push({
        section: s.name,
        url: s.url,
        totalAnchors: anchors.length,
        candidates: cands.length,
        groups: groups.size,
        sample: [...groups.entries()].slice(0, 8).map(([href, list]) => ({
          href,
          texts: list.map((x) => x.text.slice(0, 60)),
        })),
      });

      let n = 0;
      for (const [href, list] of groups) {
        if (foundHref.has(href)) continue;
        const texts = list.map((a) => a.text);
        const complete = texts.filter((t) => !endsEllipsis(t));
        const title = clean(
          (complete.length ? complete : texts.sort((x, y) => y.length - x.length))[0]
        );
        foundHref.add(href);
        found.push({ id: idFromHref(href), title, url: href, section: s.name });
        n++;
      }
      console.log(`${s.name}: ${n} 帖(候選連結 ${cands.length},連結總數 ${anchors.length})`);
      if (n > 0) okSections++;
    } catch (e) {
      console.error(`板塊失敗 ${s.name}:`, e.message);
    }
  }

  fs.writeFileSync('debug/diag.json', JSON.stringify(diag, null, 2));
  await page.screenshot({ path: 'debug/last.png', fullPage: false }).catch(() => {});

  if (!okSections) throw new Error('所有板塊都抓不到主題帖,請看 debug/diag.json');

  // 3. 比對
  const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;
  const prevIds = new Set((prev?.items || []).map((i) => i.id));
  const prevTitles = new Set((prev?.items || []).map((i) => clean(i.title)));
  const fresh = prev
    ? found.filter((i) => !prevIds.has(i.id) && !prevTitles.has(clean(i.title)))
    : [];

  if (!prev || fresh.length) {
    const items = prev ? [...fresh, ...prev.items].slice(0, MAX_KEEP) : found;
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(
      OUT,
      JSON.stringify({ updatedAt: new Date().toISOString(), sections, items }, null, 2)
    );
  }
  console.log(`共抓 ${found.length} 帖,新增 ${fresh.length} 帖`);

  // 標記本次已跑（無論有無新帖，都算完成一次排程）
  await markLastRun(supabase);

  // 4. 推播
  if (fresh.length > MASS_NEW_LIMIT) {
    console.log(`一次新增 ${fresh.length} 帖,視為重建基準,不推播`);
  } else if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && supabase) {
    webpush.setVapidDetails(
      VAPID_SUBJECT || 'mailto:you@example.com',
      VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY
    );

    const { data: rows, error } = await supabase
      .from('push_sub')
      .select('id, endpoint, p256dh, auth');

    if (error) {
      console.error('讀取 push_sub 失敗:', error.message);
    } else if (!rows?.length) {
      console.log('Supabase push_sub 沒有任何訂閱');
    } else {
      const payload = JSON.stringify(
        fresh.length
          ? {
              title: `PanTV 新增 ${fresh.length} 帖`,
              body:
                fresh.slice(0, 4).map((i) => `[${i.section}] ${i.title}`).join('\n') +
                (fresh.length > 4 ? '\n…' : ''),
              url: fresh[0].url,
              icon: './icons/icon-192.png',
            }
          : {
              title: 'PanTV 沒有新片',
              body: '目前沒有新帖',
              icon: './icons/icon-192.png',
            }
      );

      for (const row of rows) {
        const sub = {
          endpoint: row.endpoint,
          keys: { p256dh: row.p256dh, auth: row.auth },
        };
        try {
          await webpush.sendNotification(sub, payload);
          console.log(fresh.length ? '已推播' : '已推播（沒有新片）', row.endpoint.slice(0, 40) + '…');
        } catch (e) {
          console.error('推播失敗', e.statusCode, e.body || e.message);
        }
      }
    }
  } else if (fresh.length) {
    console.log('有新帖,但未設定推播參數（需要 VAPID_* + SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY）');
  } else {
    console.log('沒有新帖,且未設定推播參數');
  }
} catch (e) {
  fs.writeFileSync('debug/diag.json', JSON.stringify(diag, null, 2));
  await page.screenshot({ path: 'debug/fail.png', fullPage: true }).catch(() => {});
  fs.writeFileSync('debug/fail.html', await page.content().catch(() => ''));
  console.error(e);
  process.exitCode = 1;
} finally {
  await browser.close();
}
