import { chromium } from 'playwright';
import webpush from 'web-push';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

/**
 * Jetso Today scraper
 * - 優先用 RSS（有 pubDate，穩定）
 * - 再用站內搜尋 / 分類頁補漏
 * - 只保留「發佈月份 = 當前月份」
 */

const BASE = 'https://www.jetsotoday.com';
const OUT = path.resolve('docs/data/jetsotoday.json');
const MAX_KEEP = 300;
const MASS_NEW_LIMIT = 40;

// 來源：RSS + 分類 + 搜尋（比只爬 tag 準得多）
const SOURCES = [
  { id: 'rss', name: 'RSS 最新', url: `${BASE}/feed/`, type: 'rss' },
  { id: 'warehouse', name: '開倉情報', url: `${BASE}/category/warehouse-sale/`, type: 'html', topicHint: '開倉情報' },
  { id: 'shopping', name: '購物', url: `${BASE}/category/shopping/`, type: 'html' },
  { id: 'tag-7eleven', name: 'tag 7-Eleven', url: `${BASE}/tag/7-eleven/`, type: 'html', topicHint: '7-11' },
  { id: 'tag-ok', name: 'tag OK便利店', url: `${BASE}/tag/ok%E4%BE%BF%E5%88%A9%E5%BA%97/`, type: 'html', topicHint: 'OK' },
  { id: 's-ok', name: '搜尋 OK便利店', url: `${BASE}/?s=${encodeURIComponent('OK便利店')}`, type: 'html', topicHint: 'OK' },
  { id: 's-circle', name: '搜尋 Circle K', url: `${BASE}/?s=${encodeURIComponent('Circle K')}`, type: 'html', topicHint: 'OK' },
  { id: 's-coupon', name: '搜尋 優惠券', url: `${BASE}/?s=${encodeURIComponent('優惠券')}`, type: 'html', topicHint: '優惠券' },
  { id: 's-warehouse', name: '搜尋 開倉', url: `${BASE}/?s=${encodeURIComponent('開倉')}`, type: 'html', topicHint: '開倉情報' },
  { id: 's-buffet', name: '搜尋 自助餐', url: `${BASE}/?s=${encodeURIComponent('自助餐')}`, type: 'html', topicHint: '自助餐優惠' },
  { id: 's-bday', name: '搜尋 生日優惠', url: `${BASE}/?s=${encodeURIComponent('生日優惠')}`, type: 'html', topicHint: '生日優惠' },
  { id: 's-street', name: '搜尋 街頭', url: `${BASE}/?s=${encodeURIComponent('街頭')}`, type: 'html', topicHint: '街頭推廣-新界' },
];

const TOPIC_RULES = [
  {
    topic: '7-11',
    keywords: ['7-eleven', '7仔', '7-select', '7café', '7cafe', '7 cafe', 'yuu印花'],
  },
  {
    topic: 'OK',
    keywords: ['ok便利店', 'circle k', 'circlek', 'circle-k', 'ok 齊齊印', 'ok stamp'],
  },
  {
    topic: '優惠券',
    keywords: ['優惠券', '電子優惠券', '現金券', '電子現金券', '領券', '折扣券'],
  },
  {
    topic: '開倉情報',
    keywords: ['開倉', '開倉情報', 'warehouse', 'outlet', '倉庫特賣', '展銷集'],
  },
  {
    topic: '自助餐優惠',
    keywords: ['自助餐', 'buffet', '任食', '任飲'],
  },
  {
    topic: '生日優惠',
    keywords: ['生日優惠', '生日禮遇', '壽星', 'birthday', '生日禮物'],
  },
  {
    topic: '街頭推廣-新界',
    keywords: ['街頭', '快閃', '派發', '試食', '巡禮'],
    requireAny: [
      '荃灣', '屯門', '沙田', '大埔', '元朗', '天水圍', '上水', '粉嶺',
      '將軍澳', '葵涌', '青衣', '馬鞍山', '東涌', '西貢', '新界', '石門',
      '大圍', '火炭',
    ],
  },
];

const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
const norm = (s) => clean(s).toLowerCase();

function matchTopics(title, excerpt = '', topicHint = null) {
  const text = norm(title + ' ' + excerpt);
  const hit = new Set();
  if (topicHint) hit.add(topicHint);

  for (const rule of TOPIC_RULES) {
    const kwHit = rule.keywords.some((k) => text.includes(k.toLowerCase()));
    if (!kwHit) continue;
    if (rule.requireAny) {
      const locHit = rule.requireAny.some((loc) => text.includes(loc.toLowerCase()));
      if (!locHit) continue;
    }
    hit.add(rule.topic);
  }
  return [...hit];
}

function isSameMonth(dateStr) {
  if (!dateStr) return false;
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return false;
  const now = new Date();
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
}

function monthFromUrl(url) {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const re1 = new RegExp(`${y}${m}`);
  const re2 = new RegExp(`${y}[-/]?${m}`);
  return re1.test(url) || re2.test(url);
}

function idFromUrl(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.replace(/\/$/, '').split('/').filter(Boolean);
    return parts[parts.length - 1] || url;
  } catch {
    return url;
  }
}

function parseRss(xml) {
  const items = [];
  const blocks = xml.split(/<item[\s>]/i).slice(1);
  for (const block of blocks) {
    const get = (tag) => {
      const m =
        block.match(new RegExp(`<${tag}[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>`, 'i')) ||
        block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
      return m ? clean(m[1].replace(/<[^>]+>/g, '')) : '';
    };
    const title = get('title');
    const link = get('link') || get('guid');
    const pubDate = get('pubDate') || get('dc:date');
    const description = get('description') || get('content:encoded');
    let image = null;
    const imgM =
      block.match(/<media:content[^>]+url=["']([^"']+)["']/i) ||
      block.match(/<enclosure[^>]+url=["']([^"']+\.(?:jpg|jpeg|png|webp)[^"']*)["']/i) ||
      description.match(/src=["'](https?:\/\/[^"']+\.(?:jpg|jpeg|png|webp)[^"']*)["']/i);
    if (imgM) image = imgM[1];

    if (!title || !link || !link.includes('jetsotoday.com')) continue;
    items.push({
      title,
      url: link.split('#')[0],
      date: pubDate || null,
      image,
      excerpt: description.slice(0, 240),
    });
  }
  return items;
}

fs.mkdirSync('debug', { recursive: true });

const browser = await chromium.launch({
  args: ['--disable-blink-features=AutomationControlled'],
});
const ctx = await browser.newContext({
  locale: 'zh-HK',
  timezoneId: 'Asia/Hong_Kong',
  viewport: { width: 1366, height: 900 },
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  extraHTTPHeaders: {
    'Accept-Language': 'zh-HK,zh;q=0.9,en;q=0.8',
  },
});
await ctx.addInitScript(() => {
  Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
});

const page = await ctx.newPage();

async function open(url, wait = 2000) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(wait);
  const bodyText = await page.evaluate(() => document.body?.innerText?.slice(0, 200) || '');
  if (/you have been blocked|cf-browser-verification|just a moment/i.test(bodyText)) {
    throw new Error('Cloudflare blocked: ' + url);
  }
}

const found = [];
const seen = new Set();

function pushItem(raw, topicHint = null) {
  const id = idFromUrl(raw.url);
  if (seen.has(id)) return;

  const topics = matchTopics(raw.title, raw.excerpt || '', topicHint);
  if (!topics.length) return;

  if (raw.date && !isSameMonth(raw.date) && !monthFromUrl(raw.url)) return;

  seen.add(id);
  found.push({
    id,
    title: clean(raw.title),
    url: raw.url,
    image: raw.image || null,
    date: raw.date || null,
    topics,
    source: raw.source || null,
  });
}

try {
  for (const src of SOURCES) {
    console.log('來源:', src.name, src.url);
    try {
      if (src.type === 'rss') {
        const res = await page.goto(src.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        const xml = await res.text();
        const items = parseRss(xml);
        console.log(`  RSS items: ${items.length}`);
        for (const it of items) {
          pushItem({ ...it, source: src.id }, src.topicHint || null);
        }
        continue;
      }

      await open(src.url, 2200);
      for (let i = 0; i < 2; i++) {
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await page.waitForTimeout(700);
      }

      // 實際結構：masonry 用 img.wp-post-image 的 title + 外層 a.href
      const cards = await page.evaluate(() => {
        const out = [];
        const seenLocal = new Set();

        const add = (title, href, image, date, excerpt) => {
          if (!href || !href.includes('jetsotoday.com')) return;
          const url = href.split('#')[0];
          if (seenLocal.has(url)) return;
          if (!title || title.length < 4) return;
          if (/\/(tag|category|page)\//i.test(url) && !/-\d{5,}/.test(url)) return;
          if (url.includes('?s=')) return;
          seenLocal.add(url);
          out.push({ title, url, image, date, excerpt });
        };

        document.querySelectorAll('a').forEach((a) => {
          const img = a.querySelector('img.wp-post-image, img.attachment-thumbnail-blog-masonry, img');
          if (!img) return;
          const title =
            (img.getAttribute('title') || img.getAttribute('alt') || a.getAttribute('title') || '').trim() ||
            (a.innerText || '').trim();
          add(title, a.href, img.src || null, '', '');
        });

        document.querySelectorAll('article').forEach((art) => {
          const a = art.querySelector('h1 a, h2 a, h3 a, .entry-title a, a[href*="jetsotoday.com"]');
          if (!a) return;
          const title = (a.innerText || a.getAttribute('title') || '').trim();
          const timeEl = art.querySelector('time, .entry-date, .posted-on');
          const date = timeEl?.getAttribute('datetime') || timeEl?.innerText || '';
          const img = art.querySelector('img')?.src || null;
          const excerpt = art.querySelector('.entry-summary, .excerpt, p')?.innerText?.slice(0, 200) || '';
          add(title, a.href, img, date, excerpt);
        });

        document.querySelectorAll('h2 a, h3 a, .entry-title a').forEach((a) => {
          const title = (a.innerText || '').trim();
          add(title, a.href, null, '', '');
        });

        return out;
      });

      console.log(`  HTML cards: ${cards.length}`);
      for (const c of cards) {
        pushItem({ ...c, source: src.id }, src.topicHint || null);
      }
    } catch (e) {
      console.error(`  來源失敗 ${src.name}:`, e.message);
      await page.screenshot({ path: `debug/fail-${src.id}.png` }).catch(() => {});
    }
  }

  const needDate = found.filter((x) => !x.date).slice(0, 15);
  for (const item of needDate) {
    try {
      await open(item.url, 1200);
      const meta = await page.evaluate(() => {
        return (
          document.querySelector('meta[property="article:published_time"]')?.content ||
          document.querySelector('time')?.getAttribute('datetime') ||
          document.querySelector('.entry-date, .posted-on time, .posted-on')?.getAttribute('datetime') ||
          document.querySelector('.entry-date, .posted-on')?.innerText ||
          ''
        );
      });
      if (meta) item.date = meta;
    } catch (e) {
      console.warn('補日期失敗', item.id, e.message);
    }
  }

  const thisMonth = found.filter((x) => {
    if (x.date && isSameMonth(x.date)) return true;
    if (monthFromUrl(x.url)) return true;
    return false;
  });

  const byTopic = {};
  for (const it of thisMonth) {
    for (const t of it.topics) byTopic[t] = (byTopic[t] || 0) + 1;
  }
  console.log('當月主題統計:', byTopic);
  console.log(`過濾後當月: ${thisMonth.length}（raw ${found.length}）`);

  const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;
  const prevIds = new Set((prev?.items || []).map((i) => i.id));
  const fresh = prev ? thisMonth.filter((i) => !prevIds.has(i.id)) : thisMonth.slice();

  // 過月自動清：合併後只保留當月（date 同月 或 URL 含當月年月）
  const isCurrentMonthItem = (x) =>
    (x.date && isSameMonth(x.date)) || monthFromUrl(x.url);

  const merged = prev
    ? [...fresh, ...(prev.items || []).filter((i) => !fresh.find((f) => f.id === i.id))]
    : thisMonth;

  const finalItems = merged.filter(isCurrentMonthItem).slice(0, MAX_KEEP);
  const purged = merged.length - finalItems.length;
  if (purged > 0) console.log(`已清走非當月 ${purged} 篇`);

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(
    OUT,
    JSON.stringify(
      {
        updatedAt: new Date().toISOString(),
        topics: TOPIC_RULES.map((r) => r.topic),
        stats: byTopic,
        items: finalItems,
      },
      null,
      2
    )
  );
  console.log(`共 ${finalItems.length} 篇，新增 ${fresh.length} 篇`);

  const {
    VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY,
    VAPID_SUBJECT,
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY,
  } = process.env;

  if (fresh.length > MASS_NEW_LIMIT) {
    console.log(`一次新增 ${fresh.length} 篇，視為重建基準，不推播`);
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
        title: `Jetso Today 新增 ${fresh.length} 則優惠`,
        body:
          fresh
            .slice(0, 4)
            .map((i) => `[${i.topics[0]}] ${i.title}`)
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
    console.log('有新文章，但未設定推播參數');
  }
} catch (e) {
  await page.screenshot({ path: 'debug/jetsotoday-fail.png', fullPage: true }).catch(() => {});
  fs.writeFileSync('debug/jetsotoday-fail.html', await page.content().catch(() => ''));
  console.error(e);
  process.exitCode = 1;
} finally {
  await browser.close();
}
