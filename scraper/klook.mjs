import webpush from 'web-push';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

/**
 * Klook 快閃 — 用官方 JSON API（唔經 HTML，避開大部分 403）
 * API: GET /v1/experiencesrv/search/activity?keyword=...&page=&size=&currency=HKD
 *
 * 來源：
 *  - 搜尋：快閃 / 自助餐 等關鍵字（港＋內地）
 *  - joyfuldeals：HTML 備援（可能仍被擋；失敗唔中斷）
 */

const BASE = 'https://www.klook.com';
const OUT = path.resolve('docs/data/klook.json');
const MAX_KEEP = 200;
const MASS_NEW_LIMIT = 50;

const SEARCH_QUERIES = [
  '香港 快閃',
  '香港 自助餐',
  '香港 buffet',
  '深圳 快閃',
  '深圳 自助餐',
  '廣州 自助餐',
  '澳門 快閃',
  '快閃 自助餐',
  '快閃優惠',
];

const REGION_KEYWORDS = [
  '香港', 'hong kong', '九龍', '新界', '銅鑼灣', '尖沙咀', '沙田', '荃灣', '屯門',
  '深圳', 'shenzhen', '廣州', 'guangzhou', '東莞', '珠海', '佛山', '中山',
  '澳門', 'macau', 'macao', '內地', '大陸',
  '上海', '北京', '成都', '重慶', '杭州', '廈門',
];

const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
const norm = (s) => clean(s).toLowerCase();

function regionOk(title, summaries = []) {
  const t = norm([title, ...(summaries || [])].join(' '));
  return REGION_KEYWORDS.some((k) => t.includes(k.toLowerCase()));
}

function parsePrice(priceObj = {}) {
  const pick = (v) => {
    if (!v) return null;
    const m = String(v).replace(/,/g, '').match(/([\d]+(?:\.\d+)?)/);
    return m ? parseFloat(m[1]) : null;
  };
  const sale = pick(priceObj.sale_price);
  const from = pick(priceObj.from_price);
  const underline = pick(priceObj.underline_price);
  const price = sale ?? from;
  const original = underline && price && underline > price ? underline : null;
  const priceText =
    priceObj.sale_price ||
    priceObj.from_price ||
    (price != null ? `HK$ ${price}` : null);
  return { price, originalPrice: original, priceText: priceText ? clean(priceText) : null };
}

function idFromActivity(a) {
  return String(a.activity_id || a.id || '');
}

async function fetchSearch(keyword, page = 1, size = 24) {
  const url = new URL(`${BASE}/v1/experiencesrv/search/activity`);
  url.searchParams.set('keyword', keyword);
  url.searchParams.set('page', String(page));
  url.searchParams.set('size', String(size));
  url.searchParams.set('currency', 'HKD');

  const res = await fetch(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-HK,zh;q=0.9,en;q=0.8',
      Referer: `${BASE}/zh-HK/`,
    },
  });
  if (!res.ok) {
    throw new Error(`search HTTP ${res.status} keyword=${keyword}`);
  }
  const data = await res.json();
  if (!data?.success) {
    throw new Error(`search API success=false keyword=${keyword} ${JSON.stringify(data?.error || {})}`);
  }
  return data?.result?.activities_v2?.items || [];
}

fs.mkdirSync('debug', { recursive: true });

const found = [];
const seen = new Set();

function pushItem(item) {
  const id = item.id;
  if (!id || seen.has(id)) return;
  seen.add(id);
  found.push(item);
}

console.log('=== Klook API 搜尋 ===');
for (const kw of SEARCH_QUERIES) {
  try {
    // 最多 2 頁
    for (let page = 1; page <= 2; page++) {
      const items = await fetchSearch(kw, page, 24);
      console.log(`  [${kw}] page ${page}: ${items.length}`);
      if (!items.length) break;

      for (const a of items) {
        const title = clean(a.title);
        const summaries = a.summaries || [];
        if (!regionOk(title, summaries)) continue;

        const { price, originalPrice, priceText } = parsePrice(a.price || {});
        const deep = a.deeplink || `/zh-HK/activity/${a.activity_id}/`;
        const url = deep.startsWith('http') ? deep : `${BASE}${deep.startsWith('/') ? '' : '/'}${deep}`;
        // 統一 zh-HK
        const zhUrl = url.replace(/\/(en-US|en-GB|zh-CN|zh-TW)\//, '/zh-HK/');

        pushItem({
          id: idFromActivity(a),
          title,
          url: zhUrl,
          image: a.brand_info?.image_url || a.brand_info?.imgs?.[0] || null,
          priceText,
          price,
          originalPrice,
          location: summaries[0] || null,
          category: summaries[1] || null,
          rating: a.review?.score || null,
          booked: a.review?.booked || null,
          topics: ['快閃活動'],
          source: `search:${kw}`,
          date: new Date().toISOString().slice(0, 10),
        });
      }
      if (items.length < 24) break;
    }
  } catch (e) {
    console.error(`  搜尋失敗 [${kw}]:`, e.message);
  }
}

// joyfuldeals：純文字／HTML 備援（失敗可接受）
console.log('=== joyfuldeals 備援 ===');
try {
  const res = await fetch(`${BASE}/zh-HK/tetris/promo/joyfuldeals/`, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-HK,zh;q=0.9',
      Referer: `${BASE}/zh-HK/`,
    },
  });
  const html = await res.text();
  fs.writeFileSync('debug/joyfuldeals-raw.html', html.slice(0, 200000));
  console.log(`  status ${res.status}, html ${html.length}`);

  if (res.ok && !/captcha|blocked|access denied/i.test(html.slice(0, 2000))) {
    // 優惠碼
    const codes = new Set();
    const codeRe = /優惠碼\s*[:：]?\s*([A-Z0-9][A-Z0-9_-]{3,})/gi;
    let m;
    while ((m = codeRe.exec(html)) !== null) codes.add(m[1].toUpperCase());

    // 亦可能喺 JSON 內嵌
    const jsonCodeRe = /"promo_code"\s*:\s*"([A-Z0-9_-]{4,})"/gi;
    while ((m = jsonCodeRe.exec(html)) !== null) codes.add(m[1].toUpperCase());

    for (const code of codes) {
      pushItem({
        id: `code-${code}`,
        title: `每日快閃優惠碼 ${code}`,
        url: `${BASE}/zh-HK/tetris/promo/joyfuldeals/`,
        image: null,
        priceText: null,
        price: null,
        originalPrice: null,
        location: null,
        topics: ['每日快閃', '優惠碼'],
        source: 'joyfuldeals',
        date: new Date().toISOString().slice(0, 10),
      });
    }
    console.log(`  優惠碼: ${[...codes].join(', ') || '(無)'}`);
  } else {
    console.log('  joyfuldeals 被擋或非 HTML，跳過');
  }
} catch (e) {
  console.error('  joyfuldeals 失敗:', e.message);
}

// 統計
const byTopic = {};
for (const it of found) {
  for (const t of it.topics || []) byTopic[t] = (byTopic[t] || 0) + 1;
}
console.log('主題統計:', byTopic);
console.log(`共 ${found.length} 項`);

const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;
const prevIds = new Set((prev?.items || []).map((i) => i.id));
const fresh = prev ? found.filter((i) => !prevIds.has(i.id)) : found.slice();

const merged = prev
  ? [...fresh, ...(prev.items || []).filter((i) => !fresh.find((f) => f.id === i.id))].slice(0, MAX_KEEP)
  : found.slice(0, MAX_KEEP);

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(
  OUT,
  JSON.stringify(
    {
      updatedAt: new Date().toISOString(),
      topics: ['快閃活動', '每日快閃', '優惠碼'],
      stats: byTopic,
      items: merged,
    },
    null,
    2
  )
);
console.log(`寫入 ${merged.length}，新增 ${fresh.length}`);

// 推播
const {
  VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY,
  VAPID_SUBJECT,
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
} = process.env;

if (fresh.length > MASS_NEW_LIMIT) {
  console.log(`一次新增 ${fresh.length}，視為重建，不推播`);
} else if (
  VAPID_PUBLIC_KEY &&
  VAPID_PRIVATE_KEY &&
  SUPABASE_URL &&
  SUPABASE_SERVICE_ROLE_KEY &&
  fresh.length
) {
  webpush.setVapidDetails(
    VAPID_SUBJECT || 'mailto:you@example.com',
    VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY
  );
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  const { data: rows, error } = await supabase.from('push_sub').select('id, endpoint, p256dh, auth');
  if (error) {
    console.error('讀取訂閱失敗:', error.message);
  } else if (rows?.length) {
    const payload = JSON.stringify({
      title: `Klook 快閃 新增 ${fresh.length} 則`,
      body:
        fresh
          .slice(0, 4)
          .map((i) => `${i.priceText ? i.priceText + ' · ' : ''}${i.title}`)
          .join('\n') + (fresh.length > 4 ? '\n…' : ''),
      url: fresh[0].url,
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
  }
} else if (fresh.length) {
  console.log('有新項目，但未設定推播參數');
}

if (found.length === 0) {
  console.error('完全無結果 — API 可能又被擋或關鍵字無命中');
  process.exitCode = 1;
}
