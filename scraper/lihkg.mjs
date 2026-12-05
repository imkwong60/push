/**
 * LIHKG 連登 關鍵字監控（吹水台）
 * - 從 Supabase lihkg_watch 讀取自設關鍵字
 * - 用瀏覽器開啟分類頁，攔截站方自己發出的 thread/category API 回應
 *   （不自己簽 header，最不容易失效）
 * - 標題命中關鍵字且回覆數達標 → 推播
 *
 * 關鍵字語法（全部不分大小寫）：
 *   Bug價          標題含「Bug價」
 *   快閃 iphone    空格 = 且（兩個字都要出現）
 *   特價 -預購      「-」開頭 = 排除
 */
import fs from 'node:fs';
import path from 'node:path';
import webpush from 'web-push';
import { createClient } from '@supabase/supabase-js';

const SCRAPER_ID = 'lihkg';
const CATEGORY_ID = 1; // 1 = 吹水台
// 「最新」與「熱門」排序各掃一次（熱門帖不一定出現在最新頁）
const PAGE_URLS = [
  `https://lihkg.com/category/${CATEGORY_ID}?order=now`,
  `https://lihkg.com/category/${CATEGORY_ID}?order=hot`,
];
const OUT = path.resolve('docs/data/lihkg.json');
const MAX_KEEP = 300;
const SCHEDULE_SLACK_MS = 10 * 60 * 1000; // cron 有時間誤差，避免 10m 頻率被隔次跳過

const FREQ_MS = {
  '10m': 10 * 60 * 1000,
  '30m': 30 * 60 * 1000,
  '1h': 1 * 3600 * 1000,
  '6h': 6 * 3600 * 1000,
  '12h': 12 * 3600 * 1000,
  '23h': 23 * 3600 * 1000,
};

const {
  VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY,
  VAPID_SUBJECT,
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
} = process.env;

// ---------- 關鍵字 ----------
function parseKeyword(raw) {
  const terms = String(raw || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  return {
    include: terms.filter((t) => !t.startsWith('-')),
    exclude: terms.filter((t) => t.startsWith('-') && t.length > 1).map((t) => t.slice(1)),
  };
}

function matches(title, watch) {
  const { include, exclude } = parseKeyword(watch.keyword);
  if (!include.length) return false;
  const text = String(title || '').toLowerCase();
  if (!include.every((t) => text.includes(t))) return false;
  if (exclude.some((t) => text.includes(t))) return false;
  return true;
}

// ---------- Supabase / 排程 ----------
const supabase =
  SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
    : null;
if (!supabase) throw new Error('未設定 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY');

async function shouldRun() {
  const { data, error } = await supabase
    .from('scraper_config')
    .select('id, enabled, freq, last_run_at')
    .eq('id', SCRAPER_ID)
    .maybeSingle();

  if (error) {
    console.warn('讀取 scraper_config 失敗，預設執行:', error.message);
    return true;
  }
  if (!data) {
    const { error: insertError } = await supabase
      .from('scraper_config')
      .upsert({ id: SCRAPER_ID, enabled: true, freq: '30m', last_run_at: null });
    if (insertError) throw new Error(`建立 scraper_config 失敗: ${insertError.message}`);
    return true;
  }
  if (!data.enabled) {
    console.log(`[${SCRAPER_ID}] 已停用，跳過`);
    return false;
  }
  // 手動 Run（workflow_dispatch）不受頻率限制，方便測試
  if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
    console.log(`[${SCRAPER_ID}] 手動觸發，略過頻率檢查`);
    return true;
  }
  const interval = FREQ_MS[data.freq] ?? FREQ_MS['30m'];
  if (data.last_run_at) {
    const elapsed = Date.now() - new Date(data.last_run_at).getTime();
    if (elapsed < interval - SCHEDULE_SLACK_MS) {
      console.log(`[${SCRAPER_ID}] 頻率 ${data.freq}，尚餘約 ${Math.ceil((interval - elapsed) / 60000)} 分鐘，跳過`);
      return false;
    }
  }
  return true;
}

async function markLastRun() {
  const now = new Date().toISOString();
  const { error } = await supabase
    .from('scraper_config')
    .update({ last_run_at: now, updated_at: now })
    .eq('id', SCRAPER_ID);
  if (error) throw new Error(`更新 last_run_at 失敗: ${error.message}`);
}

async function loadWatches() {
  const { data, error } = await supabase
    .from('lihkg_watch')
    .select('id, keyword, min_replies, enabled')
    .order('created_at', { ascending: true });
  if (error) throw new Error(`讀取 lihkg_watch 失敗: ${error.message}`);
  return data || [];
}

// ---------- 瀏覽器 ----------
async function launchBrowser() {
  // 有裝 playwright-extra + stealth 就用，沒有就退回普通 Playwright
  try {
    const { chromium: extra } = await import('playwright-extra');
    const stealth = (await import('puppeteer-extra-plugin-stealth')).default;
    extra.use(stealth());
    console.log('使用 playwright-extra + stealth');
    return await extra.launch({ headless: true });
  } catch (error) {
    console.log('未安裝 stealth（', error.code || error.message, '），使用普通 Playwright');
    const { chromium } = await import('playwright');
    return await chromium.launch({ headless: true });
  }
}

function normalizeThread(t) {
  return {
    id: String(t.thread_id),
    title: String(t.title || ''),
    url: `https://lihkg.com/thread/${t.thread_id}/page/1`,
    replies: t.no_of_reply ?? 0,
    likes: t.like_count ?? 0,
    dislikes: t.dislike_count ?? 0,
    nickname: t.user_nickname || '',
    createdAt: t.create_time ? new Date(t.create_time * 1000).toISOString() : null,
  };
}

// 後備：直接讀頁面上的帖子連結（只有標題 + id，沒有回覆數）
async function readThreadsFromDom(page) {
  const rows = await page.evaluate(() => {
    const seen = new Set();
    const out = [];
    for (const a of document.querySelectorAll('a[href*="/thread/"]')) {
      const m = a.getAttribute('href').match(/\/thread\/(\d+)/);
      if (!m || seen.has(m[1])) continue;
      const text = (a.innerText || '').trim();
      const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
      if (!lines.length) continue;
      // 卡片內有暱稱 / 時間 / 分類標籤，標題通常最長
      const title = lines.reduce((x, y) => (y.length > x.length ? y : x), '');
      seen.add(m[1]);
      out.push({ id: m[1], title, text: lines.join(' ') });
    }
    return out;
  });
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    text: r.text, // 比對用全文（只在 DOM 後備模式）
    url: `https://lihkg.com/thread/${r.id}/page/1`,
    replies: null,
    likes: null,
    dislikes: null,
    nickname: '',
    createdAt: null,
  }));
}

async function fetchThreads(page, url) {
  const netLog = [];
  let resolveApi;
  const apiThreads = new Promise((resolve) => (resolveApi = resolve));

  // 不靠 URL：任何 fetch/xhr 回應只要 JSON 長得像帖子列表就收
  const onResponse = async (r) => {
    const type = r.request().resourceType();
    if (type !== 'fetch' && type !== 'xhr') return;
    const entry = { url: r.url().slice(0, 200), status: r.status() };
    netLog.push(entry);
    try {
      const json = await r.json();
      const items = json?.response?.items;
      if (Array.isArray(items) && items.length && items[0]?.thread_id != null) {
        entry.matched = true;
        resolveApi(items);
      }
    } catch {
      /* 非 JSON，略過 */
    }
  };
  page.on('response', onResponse);

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const items = await Promise.race([
      apiThreads,
      new Promise((resolve) => setTimeout(() => resolve(null), 30000)),
    ]);
    if (items) return { mode: 'api', threads: items.map(normalizeThread) };

    // API 沒攔到 → 後備讀 DOM
    console.warn('未攔截到帖子 API，改讀頁面 DOM。網絡紀錄：', JSON.stringify(netLog));
    await page.waitForTimeout(3000);
    const domThreads = await readThreadsFromDom(page);
    if (domThreads.length) {
      console.warn(`DOM 後備讀到 ${domThreads.length} 帖（無回覆數；「最少回覆」會被略過）`);
      return { mode: 'dom', threads: domThreads };
    }
    const title = await page.title().catch(() => '');
    throw new Error(`API 與 DOM 都讀不到帖子（頁面標題：${title}）`);
  } catch (error) {
    fs.writeFileSync(`debug/lihkg-network-${url.split('=').pop()}.json`, JSON.stringify(netLog, null, 2));
    throw error;
  } finally {
    page.off('response', onResponse);
  }
}

// ---------- 合併 ----------
function mergeItems(found, prevItems, validWatchIds, max) {
  const prevById = new Map(prevItems.map((i) => [i.id, i]));
  const merged = new Map();
  const fresh = [];
  const now = new Date().toISOString();

  for (const item of found) {
    const old = prevById.get(item.id);
    if (!old) fresh.push(item);
    merged.set(item.id, {
      ...old,
      ...item,
      firstSeen: old?.firstSeen || now,
      watchIds: [...new Set([...(old?.watchIds || []), ...item.watchIds])],
    });
  }
  for (const old of prevItems) if (!merged.has(old.id)) merged.set(old.id, old);

  const items = [...merged.values()]
    .filter((i) => (i.watchIds || []).some((id) => validWatchIds.has(id)))
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .slice(0, max);
  return { fresh, items };
}

// ---------- 推播 ----------
async function notify(toNotify) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    console.log('有命中但未設定 VAPID 推播參數');
    return;
  }
  webpush.setVapidDetails(VAPID_SUBJECT || 'mailto:you@example.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  const { data: rows, error } = await supabase.from('push_sub').select('endpoint, p256dh, auth');
  if (error) throw new Error(`讀取 push 訂閱失敗: ${error.message}`);
  if (!rows?.length) return console.log('沒有 push 訂閱');

  const body =
    toNotify
      .slice(0, 5)
      .map((i) => `【${i.keyword}】${i.title}${i.replies != null ? `（${i.replies} 回覆）` : ''}`)
      .join('\n') + (toNotify.length > 5 ? '\n…' : '');
  const payload = JSON.stringify({
    title: `連登 命中 ${toNotify.length} 帖`,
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
    } catch (error) {
      console.error('推播失敗', error.statusCode || error.message);
    }
  }
}

// ---------- main ----------
if (!(await shouldRun())) process.exit(0);

const watches = await loadWatches();
const active = watches.filter((w) => w.enabled);
if (!active.length) console.log('沒有啟用中的關鍵字');

fs.mkdirSync('debug', { recursive: true });
fs.mkdirSync(path.dirname(OUT), { recursive: true });

let browser = null;
let page = null;

try {
  const found = new Map();
  let scanned = 0;
  let pageErrors = 0;

  if (active.length) {
    browser = await launchBrowser();
    const context = await browser.newContext({
      locale: 'zh-HK',
      timezoneId: 'Asia/Hong_Kong',
      viewport: { width: 1280, height: 900 },
      serviceWorkers: 'block', // service worker 發出的請求 Playwright 攔不到
    });
    page = await context.newPage();

    const byId = new Map();
    for (const url of PAGE_URLS) {
      try {
        const { mode, threads: got } = await fetchThreads(page, url);
        console.log(`${url} → ${mode} 模式，${got.length} 帖；樣本：`);
        for (const t of got.slice(0, 5)) console.log(`   · [${t.replies ?? '?'}回覆] ${t.title}`);
        for (const t of got) if (!byId.has(t.id)) byId.set(t.id, t);
      } catch (error) {
        console.error(`掃描失敗 ${url}:`, error.message);
        pageErrors++;
      }
    }
    if (!byId.size) throw new Error('兩個排序頁都讀不到帖子');
    const threads = [...byId.values()];
    scanned = threads.length;
    console.log(`合共 ${scanned} 帖（已去重）`);

    for (const thread of threads) {
      for (const watch of active) {
        if (thread.replies != null && thread.replies < (watch.min_replies || 0)) continue;
        if (!matches(thread.text || thread.title, watch)) continue;
        const id = String(watch.id);
        const existing = found.get(thread.id);
        if (existing) {
          existing.watchIds.push(id);
        } else {
          const { text, ...rest } = thread; // text 只供比對，不寫入 JSON
          found.set(thread.id, { ...rest, keyword: watch.keyword, watchIds: [id] });
        }
      }
    }
  }

  const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;
  const { fresh, items } = mergeItems(
    [...found.values()],
    prev?.items || [],
    new Set(watches.map((w) => String(w.id))),
    MAX_KEEP
  );
  const isBaseline = !prev?.updatedAt;
  const toNotify = isBaseline ? [] : fresh;

  fs.writeFileSync(
    OUT,
    JSON.stringify(
      {
        updatedAt: new Date().toISOString(),
        watches: watches.map((w) => ({
          id: w.id,
          keyword: w.keyword,
          min_replies: w.min_replies || 0,
          enabled: w.enabled,
        })),
        items,
      },
      null,
      2
    )
  );
  console.log(`掃描 ${scanned} 帖，命中 ${found.size}，新增 ${fresh.length}${isBaseline ? '（首次基準，不推播）' : ''}，保留 ${items.length}`);

  await markLastRun();
  if (toNotify.length) await notify(toNotify);
} catch (error) {
  if (page) {
    fs.writeFileSync('debug/lihkg-error.html', await page.content().catch(() => ''));
    await page.screenshot({ path: 'debug/lihkg-error.png' }).catch(() => {});
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
}
