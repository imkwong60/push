/**
 * DCFever 二手市集監控爬蟲
 * - 從現有 Supabase 關鍵字表讀取監控條件
 * - 搜尋最新刊登，按價格範圍篩選並通知新商品
 */
import { chromium } from 'playwright';
import webpush from 'web-push';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { mergeItems } from './dcfever-data.mjs';

const SCRAPER_ID = 'dcfever';
const BASE = 'https://www.dcfever.com/trading';
const OUT = path.resolve('docs/data/dcfever.json');
const MAX_KEEP = 200;
const MAX_PER_KEYWORD = 40;
const MAX_PAGES_PER_KEYWORD = 2;

const FREQ_MS = {
  '1h': 1 * 3600 * 1000,
  '6h': 6 * 3600 * 1000,
  '12h': 12 * 3600 * 1000,
  '23h': 23 * 3600 * 1000,
  '3d': 3 * 24 * 3600 * 1000,
  '7d': 7 * 24 * 3600 * 1000,
};

const LEGACY_CATEGORY_MAP = {
  '461': '2',
  '462': '3',
  '531': '43',
  '5462': '104',
  '459': '44',
  '6': '1',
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
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function categoryId(value) {
  if (!value || value === 'all') return null;
  return LEGACY_CATEGORY_MAP[value] || String(value);
}

function searchUrl(watch, pageNumber = 1) {
  const params = new URLSearchParams({
    form_action: 'search_action',
    keyword: watch.keyword.trim(),
  });
  const category = categoryId(watch.category);
  if (category) params.set('main_cat', category);
  if (watch.price_min != null && watch.price_min !== '') {
    params.set('min_price', String(watch.price_min));
  }
  if (watch.price_max != null && watch.price_max !== '') {
    params.set('max_price', String(watch.price_max));
  }
  if (pageNumber > 1) params.set('page', String(pageNumber));
  return `${BASE}/search.php?${params}`;
}

function parsePrice(text) {
  if (!text) return null;
  const match = String(text).replace(/,/g, '').match(/(\d+(?:\.\d+)?)/);
  return match ? Number(match[1]) : null;
}

function inPriceRange(price, min, max) {
  if (price == null) return false;
  if (min != null && min !== '' && price < Number(min)) return false;
  if (max != null && max !== '' && price > Number(max)) return false;
  return true;
}

async function shouldRun(supabase) {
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
    const { error: insertError } = await supabase.from('scraper_config').upsert({
      id: SCRAPER_ID,
      enabled: true,
      freq: '6h',
      last_run_at: null,
    });
    if (insertError) throw new Error(`建立 scraper_config 失敗: ${insertError.message}`);
    return true;
  }
  if (!data.enabled) {
    console.log(`[${SCRAPER_ID}] 已停用，跳過`);
    return false;
  }

  const interval = FREQ_MS[data.freq] ?? FREQ_MS['6h'];
  if (data.last_run_at) {
    const elapsed = Date.now() - new Date(data.last_run_at).getTime();
    if (elapsed < interval) {
      console.log(
        `[${SCRAPER_ID}] 頻率 ${data.freq}，尚餘約 ${Math.ceil((interval - elapsed) / 60000)} 分鐘，跳過`
      );
      return false;
    }
  }
  return true;
}

async function markLastRun(supabase) {
  const now = new Date().toISOString();
  const { error } = await supabase
    .from('scraper_config')
    .update({ last_run_at: now, updated_at: now })
    .eq('id', SCRAPER_ID);
  if (error) throw new Error(`更新 last_run_at 失敗: ${error.message}`);
  console.log('已更新 last_run_at =', now);
}

async function loadWatches(supabase) {
  const { data, error } = await supabase
    .from('carousell_watch')
    .select('id, keyword, price_min, price_max, category, enabled')
    .order('created_at', { ascending: true });
  if (error) throw new Error(`讀取監控關鍵字失敗: ${error.message}`);
  return data || [];
}

async function readPageListings(page) {
  return page.evaluate(() => {
    const bodyText = document.body?.innerText || '';
    const seen = new Set();
    const items = [];

    for (const anchor of document.querySelectorAll('a[href*="view.php?id="]')) {
      const url = new URL(anchor.href, location.href);
      const id = url.searchParams.get('id');
      if (!id || seen.has(id)) continue;
      seen.add(id);

      const title =
        anchor.querySelector('.trade_title')?.textContent?.trim() ||
        anchor.querySelector('img[alt]')?.getAttribute('alt')?.trim() ||
        '';
      if (!title) continue;

      const priceText = anchor.querySelector('.price')?.textContent?.trim() || null;
      const imageSource = [...anchor.querySelectorAll('img')]
        .map(
          (img) =>
            img.getAttribute('data-src') ||
            img.getAttribute('data-original') ||
            img.currentSrc ||
            img.src
        )
        .find((src) => src && src.includes('/media/trade/'));

      items.push({
        id,
        title,
        url: `${url.origin}${url.pathname}?id=${encodeURIComponent(id)}`,
        priceText,
        image: imageSource ? new URL(imageSource, location.href).href : null,
      });
    }

    return {
      title: document.title,
      items,
      noResults: /沒有符合[\s\S]{0,80}商品/.test(bodyText),
      verificationPage: /正在執行安全驗證|驗證您是人類/.test(bodyText),
    };
  });
}

async function scrapeKeyword(page, watch) {
  const items = [];
  const seen = new Set();
  let rawCount = 0;
  let confirmedEmpty = false;

  for (let pageNumber = 1; pageNumber <= MAX_PAGES_PER_KEYWORD; pageNumber++) {
    const url = searchUrl(watch, pageNumber);
    console.log(`搜尋「${watch.keyword}」價錢 ${watch.price_min ?? '—'}–${watch.price_max ?? '—'} → ${url}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });

    const result = await readPageListings(page);
    if (result.verificationPage) {
      throw new Error('DCFever 回傳安全驗證頁，停止抓取');
    }
    if (pageNumber === 1 && result.items.length === 0) {
      if (result.noResults) {
        confirmedEmpty = true;
        console.log(`  → DCFever 明確顯示「沒有符合」`);
        break;
      }
      throw new Error(`搜尋頁沒有商品資料（頁面標題：${result.title}）`);
    }

    rawCount += result.items.length;
    for (const item of result.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      const price = parsePrice(item.priceText);
      if (!inPriceRange(price, watch.price_min, watch.price_max)) continue;
      items.push({
        ...item,
        price,
        priceText: item.priceText || (price != null ? `HK$${price}` : null),
        keyword: watch.keyword,
        watchId: watch.id,
      });
      if (items.length >= MAX_PER_KEYWORD) break;
    }
    console.log(`  → 頁面 ${result.items.length} 項，符合價錢 ${items.length} 項`);

    if (items.length >= MAX_PER_KEYWORD || result.items.length === 0) break;
    await sleep(500);
  }

  return { items, rawCount, confirmedEmpty };
}

const supabase = getSupabase();
if (!supabase) {
  throw new Error('未設定 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY');
}

if (!(await shouldRun(supabase))) process.exit(0);

const watches = await loadWatches(supabase);
const activeWatches = watches.filter((watch) => watch.enabled);
if (!activeWatches.length) console.log('沒有啟用中的監控關鍵字，檢查已刪除監控的舊商品');

fs.mkdirSync('debug', { recursive: true });
fs.mkdirSync(path.dirname(OUT), { recursive: true });

const browser = activeWatches.length ? await chromium.launch({ headless: true }) : null;
const context = browser
  ? await browser.newContext({
      locale: 'zh-HK',
      timezoneId: 'Asia/Hong_Kong',
      viewport: { width: 1280, height: 900 },
    })
  : null;
const page = context ? await context.newPage() : null;
const foundById = new Map();
let totalRawCount = 0;
let confirmedEmptyCount = 0;
let failedKeywords = 0;

try {
  for (const watch of activeWatches) {
    try {
      const result = await scrapeKeyword(page, watch);
      totalRawCount += result.rawCount;
      if (result.confirmedEmpty) confirmedEmptyCount++;
      for (const item of result.items) {
        const watchId = String(watch.id);
        const existing = foundById.get(item.id);
        if (existing) {
          existing.watchIds = [...new Set([...existing.watchIds, watchId])];
        } else {
          foundById.set(item.id, { ...item, watchId, watchIds: [watchId] });
        }
      }
      await sleep(800);
    } catch (error) {
      failedKeywords++;
      console.error(`關鍵字失敗「${watch.keyword}」:`, error.message);
    }
  }

  if (
    failedKeywords > 0 ||
    (activeWatches.length > 0 && totalRawCount === 0 && confirmedEmptyCount !== activeWatches.length)
  ) {
    throw new Error('有關鍵字未能取得有效搜尋結果；保留現有 JSON，請檢查 debug artifact');
  }

  const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;
  const prevItems = prev?.items || [];
  const { fresh, items } = mergeItems(
    [...foundById.values()],
    prevItems,
    new Set(watches.map((watch) => String(watch.id))),
    MAX_KEEP
  );
  const isBaseline = !prev || !prev.updatedAt;
  const toNotify = isBaseline ? [] : fresh;

  fs.writeFileSync(
    OUT,
    JSON.stringify(
      {
        updatedAt: new Date().toISOString(),
        watches: watches.map((watch) => ({
          id: watch.id,
          keyword: watch.keyword,
          price_min: watch.price_min,
          price_max: watch.price_max,
          category: categoryId(watch.category) || 'all',
          enabled: watch.enabled,
        })),
        items,
      },
      null,
      2
    )
  );
  console.log(`共找到 ${totalRawCount} 項搜尋結果，符合價格 ${foundById.size} 項，新增 ${fresh.length}${isBaseline ? '（首次基準，不推播）' : ''}，保留 ${items.length} 項`);

  await markLastRun(supabase);

  if (toNotify.length && VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
    webpush.setVapidDetails(
      VAPID_SUBJECT || 'mailto:you@example.com',
      VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY
    );
    const { data: rows, error } = await supabase.from('push_sub').select('endpoint, p256dh, auth');
    if (error) throw new Error(`讀取 push 訂閱失敗: ${error.message}`);
    if (rows?.length) {
      const body =
        toNotify
          .slice(0, 5)
          .map((item) => `${item.priceText || ''} ${item.title}`.trim())
          .join('\n') + (toNotify.length > 5 ? '\n…' : '');
      const payload = JSON.stringify({
        title: `DCFever 新貨 ${toNotify.length} 件`,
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
    } else {
      console.log('沒有 push 訂閱');
    }
  } else if (toNotify.length) {
    console.log('有新貨但未設定 VAPID 推播參數');
  }
} catch (error) {
  if (page) {
    fs.writeFileSync('debug/dcfever-error.html', await page.content().catch(() => ''));
    await page.screenshot({ path: 'debug/dcfever-error.png', fullPage: false }).catch(() => {});
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
}
