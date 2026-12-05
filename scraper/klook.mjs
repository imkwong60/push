import { chromium } from 'playwright';
import webpush from 'web-push';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

/**
 * Klook 快閃優惠爬蟲
 * 1) 搜尋「快閃」活動列表（自助餐／體驗折扣）
 * 2) 每日快閃 joyfuldeals（限時優惠碼）
 * 地區：香港 + 內地
 * 頻率：每日一次
 *
 * 注意：Klook 對 datacenter IP 好嚴（常 403）。
 * 若 Actions 失敗，睇 debug/ 截圖。
 */

const BASE = 'https://www.klook.com';
const OUT = path.resolve('docs/data/klook.json');
const MAX_KEEP = 200;
const MASS_NEW_LIMIT = 50;

const SOURCES = [
  {
    id: 'search-flash',
    name: '搜尋 快閃',
    // 港幣、繁中
    url: `${BASE}/zh-HK/search/result/?query=${encodeURIComponent('快閃')}&search_scope=main_search`,
    type: 'search',
  },
  {
    id: 'search-flash-buffet',
    name: '搜尋 快閃自助餐',
    url: `${BASE}/zh-HK/search/result/?query=${encodeURIComponent('快閃 自助餐')}&search_scope=main_search`,
    type: 'search',
  },
  {
    id: 'joyfuldeals',
    name: '每日快閃 joyfuldeals',
    url: `${BASE}/zh-HK/tetris/promo/joyfuldeals/`,
    type: 'promo',
  },
];

// 香港 + 內地關鍵字（標題／副標命中先收；搜尋頁冇地區時較寬鬆）
const REGION_OK = [
  '香港', '港', '九龍', '新界', '沙田', '荃灣', '屯門', '元朗', '將軍澳', '銅鑼灣', '尖沙咀', '旺角',
  '深圳', '廣州', '東莞', '珠海', '佛山', '中山', '惠州', '澳門', '內地', '大陸',
  '上海', '北京', '成都', '重慶', '杭州', '廈門', '桂林', '長沙',
  'hong kong', 'shenzhen', 'guangzhou', 'macau', 'macao', 'china',
  'hk', // 價錢 HK$ 常見
];

const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
const norm = (s) => clean(s).toLowerCase();

function regionHit(text) {
  const t = norm(text);
  // 搜尋結果多數係香港產品；有明確海外（東京／大阪／曼谷）就跳過
  const overseas = ['東京', '大阪', '京都', '福岡', '首爾', '釜山', '曼谷', '清邁', '新加坡', '台北', '台中', '高雄', '東京', 'tokyo', 'osaka', 'bangkok', 'seoul', 'singapore', 'taipei'];
  if (overseas.some((x) => t.includes(x.toLowerCase()))) {
    // 若同時有香港字眼就仍然收
    if (!REGION_OK.some((x) => t.includes(x.toLowerCase()))) return false;
  }
  return true; // 預設收（搜尋頁本身偏本地；joyfuldeals 用更寬）
}

function idFromUrl(url) {
  try {
    const u = new URL(url, BASE);
    // /activity/12345-slug 或 /zh-HK/activity/...
    const m = u.pathname.match(/\/activity\/(\d+)/) || u.pathname.match(/\/([^/]+)\/?$/);
    return m ? m[1] : u.pathname;
  } catch {
    return url;
  }
}

fs.mkdirSync('debug', { recursive: true });

const browser = await chromium.launch({
  args: [
    '--disable-blink-features=AutomationControlled',
    '--no-sandbox',
  ],
});
const ctx = await browser.newContext({
  locale: 'zh-HK',
  timezoneId: 'Asia/Hong_Kong',
  viewport: { width: 1440, height: 900 },
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  extraHTTPHeaders: {
    'Accept-Language': 'zh-HK,zh;q=0.9,en;q=0.8',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  },
});
await ctx.addInitScript(() => {
  Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  // chrome runtime 痕跡
  window.chrome = { runtime: {} };
});

const page = await ctx.newPage();

async function open(url, wait = 3000) {
  const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForTimeout(wait);
  const status = res?.status?.() ?? 0;
  const body = await page.evaluate(() => document.body?.innerText?.slice(0, 400) || '');
  if (
    status === 403 ||
    /request has been blocked|you have been blocked|access denied|just a moment/i.test(body)
  ) {
    throw new Error(`Blocked status=${status} url=${url}`);
  }
  return res;
}

const found = [];
const seen = new Set();

function pushItem(item) {
  const id = item.id || idFromUrl(item.url);
  if (!id || seen.has(id)) return;
  if (!item.title || item.title.length < 3) return;
  if (!regionHit(`${item.title} ${item.subtitle || ''} ${item.location || ''}`)) return;
  seen.add(id);
  found.push({
    id,
    title: clean(item.title),
    url: item.url.startsWith('http') ? item.url : `${BASE}${item.url}`,
    image: item.image || null,
    priceText: item.priceText || null,
    price: item.price ?? null,
    originalPrice: item.originalPrice ?? null,
    location: item.location || null,
    rating: item.rating || null,
    topics: item.topics || [],
    source: item.source,
    date: item.date || new Date().toISOString().slice(0, 10),
  });
}

try {
  for (const src of SOURCES) {
    console.log('來源:', src.name, src.url);
    try {
      await open(src.url, 3500);
      // lazy load
      for (let i = 0; i < 4; i++) {
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await page.waitForTimeout(900);
      }

      if (src.type === 'search') {
        const cards = await page.evaluate(() => {
          const out = [];
          const seenHref = new Set();

          // Klook 搜尋卡：常見 a[href*="/activity/"] 包住圖 + 標題 + 價錢
          const anchors = [
            ...document.querySelectorAll('a[href*="/activity/"]'),
            ...document.querySelectorAll('a[href*="/zh-HK/activity/"]'),
          ];

          for (const a of anchors) {
            const href = a.href?.split('?')[0];
            if (!href || seenHref.has(href)) continue;
            if (!/\/activity\/\d+/.test(href)) continue;
            seenHref.add(href);

            const text = (a.innerText || '').replace(/\s+/g, ' ').trim();
            const img =
              a.querySelector('img')?.src ||
              a.querySelector('img')?.getAttribute('data-src') ||
              null;

            // 標題：通常較長一行
            let title =
              a.querySelector('h3, h2, [class*="title"]')?.innerText?.trim() ||
              '';
            if (!title) {
              // 用 text 第一段
              title = text.split(/(?:HK\$|¥|⭐|★|\d\.\d)/)[0]?.trim() || text.slice(0, 80);
            }

            // 價錢
            const priceM = text.match(/HK\$\s*([\d,]+(?:\.\d+)?)/i);
            const prices = [...text.matchAll(/HK\$\s*([\d,]+(?:\.\d+)?)/gi)].map((m) =>
              parseFloat(m[1].replace(/,/g, ''))
            );
            let price = prices.length ? Math.min(...prices) : null;
            let originalPrice = prices.length > 1 ? Math.max(...prices) : null;
            if (originalPrice && price && originalPrice <= price) originalPrice = null;

            // 地點／分類小字
            const locEl = a.querySelector('[class*="location"], [class*="city"], [class*="tag"]');
            const location = locEl?.innerText?.trim() || (text.includes('香港') ? '香港' : null);

            const ratingM = text.match(/(\d\.\d)\s*\(?([\d.]+[KkMm]?)\)?/);

            out.push({
              title,
              url: href,
              image: img,
              priceText: price != null ? `HK$ ${price}` : null,
              price,
              originalPrice,
              location,
              rating: ratingM ? ratingM[1] : null,
              raw: text.slice(0, 200),
            });
          }
          return out;
        });

        console.log(`  search cards: ${cards.length}`);
        for (const c of cards) {
          pushItem({
            ...c,
            topics: ['快閃活動'],
            source: src.id,
          });
        }
      } else if (src.type === 'promo') {
        // joyfuldeals：優惠碼卡片
        const promos = await page.evaluate(() => {
          const out = [];
          const body = document.body?.innerText || '';

          // 通用：找「優惠碼: XXX」附近文字
          const codeRe = /優惠碼\s*[:：]\s*([A-Z0-9_-]{4,})/gi;
          let m;
          const codes = new Set();
          while ((m = codeRe.exec(body)) !== null) {
            codes.add(m[1].toUpperCase());
          }

          // 嘗試結構化卡片
          document.querySelectorAll('[class*="coupon"], [class*="promo"], [class*="deal"], section, article').forEach((el) => {
            const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
            if (t.length < 10 || t.length > 500) return;
            const codeM = t.match(/優惠碼\s*[:：]\s*([A-Z0-9_-]{4,})/i);
            if (!codeM && !/快閃|減\$|折|半價|免單/i.test(t)) return;
            const title = t.slice(0, 120);
            const code = codeM ? codeM[1].toUpperCase() : null;
            const discM = t.match(/(?:HKD|HK\$)\s*([\d,]+)/i);
            out.push({
              title,
              code,
              priceText: discM ? `減 HK$ ${discM[1]}` : null,
              raw: t.slice(0, 240),
            });
          });

          // fallback：純 code list
          if (!out.length) {
            for (const code of codes) {
              out.push({ title: `優惠碼 ${code}`, code, priceText: null, raw: code });
            }
          }

          // 去重
          const seen = new Set();
          return out.filter((x) => {
            const k = x.code || x.title;
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
          });
        });

        console.log(`  promo cards: ${promos.length}`);
        for (const p of promos) {
          const id = p.code ? `code-${p.code}` : `promo-${Buffer.from(p.title).toString('base64').slice(0, 16)}`;
          pushItem({
            id,
            title: p.code ? `[${p.code}] ${p.title}` : p.title,
            url: src.url,
            image: null,
            priceText: p.priceText,
            topics: ['每日快閃', '優惠碼'],
            source: src.id,
            location: null,
          });
        }

        // 存整頁文字方便 debug
        const snippet = await page.evaluate(() => document.body?.innerText?.slice(0, 3000) || '');
        fs.writeFileSync('debug/joyfuldeals-text.txt', snippet);
      }

      await page.screenshot({ path: `debug/${src.id}.png`, fullPage: false }).catch(() => {});
    } catch (e) {
      console.error(`  來源失敗 ${src.name}:`, e.message);
      await page.screenshot({ path: `debug/fail-${src.id}.png` }).catch(() => {});
      fs.writeFileSync(
        `debug/fail-${src.id}.html`,
        await page.content().catch(() => e.message)
      );
    }
  }

  console.log(`共抓到 ${found.length} 項`);
  const byTopic = {};
  for (const it of found) {
    for (const t of it.topics) byTopic[t] = (byTopic[t] || 0) + 1;
  }
  console.log('主題統計:', byTopic);

  const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;
  const prevIds = new Set((prev?.items || []).map((i) => i.id));
  const fresh = prev ? found.filter((i) => !prevIds.has(i.id)) : found.slice();

  // 合併：新 + 舊，上限 MAX_KEEP；唔做「過月刪」因為快閃本身短命，用上限即可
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
  console.log(`寫入 ${merged.length} 篇，新增 ${fresh.length}`);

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
} catch (e) {
  await page.screenshot({ path: 'debug/klook-fail.png', fullPage: true }).catch(() => {});
  console.error(e);
  process.exitCode = 1;
} finally {
  await browser.close();
}
