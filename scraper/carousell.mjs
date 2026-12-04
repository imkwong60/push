/**
 * Carousell HK 監控爬蟲
 * - 從 Supabase carousell_watch 讀關鍵字 + 價錢範圍
 * - Playwright 模擬真人（隨機等待、滾動、真實 UA）
 * - 只推「新出現」且符合價錢的 listing
 */
import { chromium } from 'playwright';
import webpush from 'web-push';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

const SCRAPER_ID = 'carousell';
const BASE = 'https://www.carousell.com.hk';
const OUT = path.resolve('docs/data/carousell.json');
const MAX_KEEP = 200;
const MAX_PER_KEYWORD = 40;

const FREQ_MS = {
  '1h': 1 * 3600 * 1000,
  '6h': 6 * 3600 * 1000,
  '12h': 12 * 3600 * 1000,
  '23h': 23 * 3600 * 1000,
  '3d': 3 * 24 * 3600 * 1000,
  '7d': 7 * 24 * 3600 * 1000,
};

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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function rand(min, max) {
  return min + Math.random() * (max - min);
}
async function humanPause(a = 800, b = 2200) {
  await sleep(rand(a, b));
}

async function shouldRun(supabase) {
  if (!supabase) {
    console.log('未設定 SUPABASE_*，略過頻率檢查，直接執行');
    return { run: true };
  }
  const { data, error } = await supabase
    .from('scraper_config')
    .select('id, enabled, freq, last_run_at')
    .eq('id', SCRAPER_ID)
    .maybeSingle();

  if (error) {
    console.warn('讀取 scraper_config 失敗，預設執行:', error.message);
    return { run: true };
  }
  if (!data) {
    await supabase.from('scraper_config').upsert({
      id: SCRAPER_ID,
      enabled: true,
      freq: '6h',
      last_run_at: null,
    });
    return { run: true };
  }
  if (!data.enabled) {
    console.log(`[${SCRAPER_ID}] 已停用，跳過`);
    return { run: false };
  }
  const interval = FREQ_MS[data.freq] ?? FREQ_MS['6h'];
  if (data.last_run_at) {
    const elapsed = Date.now() - new Date(data.last_run_at).getTime();
    if (elapsed < interval) {
      console.log(
        `[${SCRAPER_ID}] 頻率 ${data.freq}，尚餘約 ${Math.ceil((interval - elapsed) / 60000)} 分鐘，跳過`
      );
      return { run: false };
    }
  }
  return { run: true };
}

async function markLastRun(supabase) {
  if (!supabase) return;
  const now = new Date().toISOString();
  await supabase
    .from('scraper_config')
    .update({ last_run_at: now, updated_at: now })
    .eq('id', SCRAPER_ID);
  console.log('已更新 last_run_at =', now);
}

async function loadWatches(supabase) {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from('carousell_watch')
    .select('id, keyword, price_min, price_max, enabled')
    .eq('enabled', true);
  if (error) {
    console.error('讀取 carousell_watch 失敗:', error.message);
    return [];
  }
  return data || [];
}

function parsePrice(text) {
  if (!text) return null;
  const m = String(text).replace(/,/g, '').match(/(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) : null;
}

function inPriceRange(price, min, max) {
  if (price == null) return false;
  if (min != null && min !== '' && price < Number(min)) return false;
  if (max != null && max !== '' && price > Number(max)) return false;
  return true;
}

function searchUrl(keyword) {
  const q = encodeURIComponent(keyword.trim());
  // sort_by=3 / recent — 最新上架
  return `${BASE}/search/${q}?addRecent=true&canChangeKeyword=true&includeSuggestions=true&sort_by=3`;
}

async function scrapeKeyword(page, keyword, priceMin, priceMax) {
  const url = searchUrl(keyword);
  console.log(`搜尋「${keyword}」價錢 ${priceMin ?? '—'}–${priceMax ?? '—'} → ${url}`);

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await humanPause(1500, 3000);

  // 模擬滾動載入更多
  for (let i = 0; i < 4; i++) {
    await page.evaluate(() => window.scrollBy(0, window.innerHeight * 0.85));
    await humanPause(600, 1400);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await humanPause(400, 900);

  // 從頁面抽出 listing（多種 selector 兼容）
  const raw = await page.evaluate(() => {
    const items = [];
    const seen = new Set();

    const anchors = [...document.querySelectorAll('a[href*="/p/"]')];
    for (const a of anchors) {
      const href = a.href || '';
      const m = href.match(/\/p\/[^/]*?(\d{6,})\/?/);
      if (!m) continue;
      const id = m[1];
      if (seen.has(id)) continue;
      seen.add(id);

      // 找最近卡片容器
      let card = a.closest('[data-testid*="listing"], article, li, div') || a.parentElement;
      for (let i = 0; i < 4 && card; i++) {
        if ((card.innerText || '').length > 20) break;
        card = card.parentElement;
      }
      const text = (card?.innerText || a.innerText || '').replace(/\s+/g, ' ').trim();
      const img =
        card?.querySelector('img')?.src ||
        a.querySelector('img')?.src ||
        null;

      // 價錢：HK$ 或 $ 數字
      let priceText = null;
      const priceEl =
        card?.querySelector('[class*="price"], [data-testid*="price"]') || null;
      if (priceEl) priceText = priceEl.textContent;
      if (!priceText) {
        const pm = text.match(/HK\$\s*[\d,]+|\$\s*[\d,]+/);
        priceText = pm ? pm[0] : null;
      }

      // 標題：優先 link aria/title 或卡片首行
      let title =
        a.getAttribute('title') ||
        a.getAttribute('aria-label') ||
        '';
      if (!title || title.length < 3) {
        const lines = text.split(/(?=\d)|(?=HK\$)/).map((s) => s.trim()).filter(Boolean);
        title = (lines[0] || text).slice(0, 120);
      }
      title = title.replace(/\s+/g, ' ').trim().slice(0, 160);

      if (!title || title.length < 2) continue;

      items.push({
        id,
        title,
        url: href.split('?')[0],
        priceText,
        image: img,
      });
    }
    return items;
  });

  const out = [];
  for (const it of raw.slice(0, MAX_PER_KEYWORD)) {
    const price = parsePrice(it.priceText);
    if (!inPriceRange(price, priceMin, priceMax)) continue;
    out.push({
      id: it.id,
      title: it.title,
      url: it.url,
      price,
      priceText: it.priceText || (price != null ? `HK$${price}` : null),
      image: it.image,
      keyword,
    });
  }
  console.log(`  → 頁面 ${raw.length} 項，符合價錢 ${out.length} 項`);
  return { items: out, rawCount: raw.length };
}

// ---------- main ----------
const supabase = getSupabase();
const gate = await shouldRun(supabase);
if (!gate.run) process.exit(0);

const watches = await loadWatches(supabase);
if (!watches.length) {
  console.log('沒有啟用中的 carousell_watch，結束');
  await markLastRun(supabase);
  process.exit(0);
}

fs.mkdirSync('debug', { recursive: true });
fs.mkdirSync(path.dirname(OUT), { recursive: true });

const browser = await chromium.launch({
  headless: true,
  args: ['--disable-blink-features=AutomationControlled'],
});
const ctx = await browser.newContext({
  locale: 'zh-HK',
  timezoneId: 'Asia/Hong_Kong',
  viewport: { width: 1280, height: 900 },
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  extraHTTPHeaders: {
    'Accept-Language': 'zh-HK,zh;q=0.9,en;q=0.8',
  },
});
// 降低 webdriver 特徵
await ctx.addInitScript(() => {
  Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
});
const page = await ctx.newPage();

const found = [];
const foundIds = new Set();
let totalRawCount = 0;

try {
  // 先逛首頁一下更像真人
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await humanPause(1200, 2500);

  for (const w of watches) {
    try {
      const result = await scrapeKeyword(page, w.keyword, w.price_min, w.price_max);
      totalRawCount += result.rawCount;
      for (const it of result.items) {
        if (foundIds.has(it.id)) continue;
        foundIds.add(it.id);
        found.push({ ...it, watchId: w.id });
      }
      await humanPause(1500, 3500); // 關鍵字之間間隔
    } catch (e) {
      console.error(`關鍵字失敗「${w.keyword}」:`, e.message);
      await page.screenshot({ path: `debug/carousell-fail-${Date.now()}.png` }).catch(() => {});
    }
  }

  await page.screenshot({ path: 'debug/carousell-last.png', fullPage: false }).catch(() => {});

  if (totalRawCount === 0) {
    fs.writeFileSync('debug/carousell-empty.html', await page.content());
    await page.screenshot({ path: 'debug/carousell-empty.png', fullPage: false });
    throw new Error('所有關鍵字均未抽取到 listing；保留現有 JSON，請檢查 debug artifact');
  }

  // 與舊資料比對
  const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;
  const prevIds = new Set((prev?.items || []).map((i) => i.id));
  const fresh = found.filter((i) => !prevIds.has(i.id));

  // 合併：新的在前
  const items = [...fresh, ...(prev?.items || []).filter((i) => foundIds.has(i.id) || true)]
    .filter((it, idx, arr) => arr.findIndex((x) => x.id === it.id) === idx)
    .slice(0, MAX_KEEP);

  // 若首次跑：只建基準不推播（避免一次推幾百）
  const isBaseline = !prev;
  const toNotify = isBaseline ? [] : fresh;

  fs.writeFileSync(
    OUT,
    JSON.stringify(
      {
        updatedAt: new Date().toISOString(),
        watches: watches.map((w) => ({
          id: w.id,
          keyword: w.keyword,
          price_min: w.price_min,
          price_max: w.price_max,
        })),
        items,
      },
      null,
      2
    )
  );

  console.log(
    `共符合 ${found.length}，新增 ${fresh.length}${isBaseline ? '（首次基準，不推播）' : ''}`
  );

  await markLastRun(supabase);

  // 推播
  if (toNotify.length && VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && supabase) {
    webpush.setVapidDetails(
      VAPID_SUBJECT || 'mailto:you@example.com',
      VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY
    );
    const { data: rows } = await supabase.from('push_sub').select('endpoint, p256dh, auth');
    if (rows?.length) {
      const body =
        toNotify
          .slice(0, 5)
          .map((i) => `${i.priceText || ''} ${i.title}`.trim())
          .join('\n') + (toNotify.length > 5 ? '\n…' : '');
      const payload = JSON.stringify({
        title: `Carousell 新貨 ${toNotify.length} 件`,
        body,
        url: toNotify[0].url,
        icon: './icons/icon-192.png',
      });
      for (const row of rows) {
        try {
          await webpush.sendNotification(
            { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
            payload
          );
          console.log('已推播', row.endpoint.slice(0, 40) + '…');
        } catch (e) {
          console.error('推播失敗', e.statusCode || e.message);
        }
      }
    } else {
      console.log('沒有 push 訂閱');
    }
  } else if (toNotify.length) {
    console.log('有新貨但未設定 VAPID / Supabase');
  }
} catch (e) {
  console.error(e);
  await page.screenshot({ path: 'debug/carousell-error.png', fullPage: true }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
}
