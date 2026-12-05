import { chromium } from 'playwright';
import webpush from 'web-push';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

const BASE = 'https://www.jetsotoday.com';
const OUT = path.resolve('docs/data/jetsotoday.json');
const MAX_KEEP = 300;
const MASS_NEW_LIMIT = 40; // 一次新增太多就當重建，唔推播

// 要監控嘅來源頁（優先用 tag，較準）
const SOURCES = [
  { id: '7eleven', name: '7-Eleven', url: `${BASE}/tag/7-eleven/` },
  { id: 'ok', name: 'OK便利店', url: `${BASE}/tag/ok%E4%BE%BF%E5%88%A9%E5%BA%97/` },
  { id: 'shopping', name: '購物優惠', url: `${BASE}/category/shopping/` },
  { id: 'home', name: '首頁最新', url: `${BASE}/` },
];

// 關鍵字分組（標題或摘要命中任一組就收）
const TOPIC_RULES = [
  {
    topic: '7-11',
    keywords: ['7-eleven', '7仔', '7-select', '7café', '7cafe', 'yuu印花'],
  },
  {
    topic: 'OK',
    keywords: ['ok便利店', 'circle k', 'circlek', 'ok 齊齊印'],
  },
  {
    topic: '優惠券',
    keywords: ['優惠券', '電子優惠券', '現金券', '電子現金券', '領券'],
  },
  {
    topic: '開倉情報',
    keywords: ['開倉', '開倉情報', 'outlet', '倉庫特賣'],
  },
  {
    topic: '自助餐優惠',
    keywords: ['自助餐', 'buffet', '任食'],
  },
  {
    topic: '生日優惠',
    keywords: ['生日優惠', '生日禮遇', '壽星', 'birthday'],
  },
  {
    topic: '街頭推廣-新界',
    keywords: ['街頭', '快閃', '派發', '試食'],
    // 必須同時出現新界地名
    requireAny: [
      '荃灣', '屯門', '沙田', '大埔', '元朗', '天水圍', '上水', '粉嶺',
      '將軍澳', '葵涌', '青衣', '馬鞍山', '東涌', '西貢', '新界',
    ],
  },
];

const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
const norm = (s) => clean(s).toLowerCase();

function matchTopics(title, excerpt = '') {
  const text = norm(title + ' ' + excerpt);
  const hit = [];
  for (const rule of TOPIC_RULES) {
    const kwHit = rule.keywords.some((k) => text.includes(k.toLowerCase()));
    if (!kwHit) continue;
    if (rule.requireAny) {
      const locHit = rule.requireAny.some((loc) => text.includes(loc.toLowerCase()));
      if (!locHit) continue;
    }
    hit.push(rule.topic);
  }
  return hit;
}

function isSameMonth(dateStr) {
  if (!dateStr) return false;
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return false;
  const now = new Date();
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
}

function idFromUrl(url) {
  // 用 slug 做 id，較穩定
  try {
    const u = new URL(url);
    const parts = u.pathname.replace(/\/$/, '').split('/').filter(Boolean);
    return parts[parts.length - 1] || url;
  } catch {
    return url;
  }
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

async function open(url, wait = 2500) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(wait);
}

const found = [];
const seen = new Set();

try {
  for (const src of SOURCES) {
    console.log('爬取來源:', src.name, src.url);
    await open(src.url);

    // 滾幾下，等 lazy load
    for (let i = 0; i < 3; i++) {
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(800);
    }

    // 擷取文章卡片（WordPress 常見結構）
    const cards = await page.$$eval('article, .post, .entry, .blog-item, h2 a, h3 a', (els) => {
      const results = [];
      const seenHref = new Set();

      // 優先處理完整 article
      document.querySelectorAll('article').forEach((art) => {
        const a = art.querySelector('h1 a, h2 a, h3 a, .entry-title a, a');
        if (!a || !a.href || seenHref.has(a.href)) return;
        if (!a.href.includes('jetsotoday.com')) return;

        const title = (a.innerText || a.getAttribute('title') || '').trim();
        if (title.length < 6) return;

        const timeEl = art.querySelector('time, .entry-date, .posted-on, .date');
        const date =
          timeEl?.getAttribute('datetime') ||
          timeEl?.innerText ||
          '';

        const img = art.querySelector('img')?.src || null;
        const excerpt =
          art.querySelector('.entry-summary, .excerpt, p')?.innerText?.slice(0, 200) || '';

        seenHref.add(a.href);
        results.push({
          title,
          url: a.href.split('#')[0],
          date,
          image: img,
          excerpt,
        });
      });

      // fallback：只有標題連結
      if (results.length < 5) {
        document.querySelectorAll('h2 a, h3 a, .entry-title a').forEach((a) => {
          if (!a.href || seenHref.has(a.href)) return;
          if (!a.href.includes('jetsotoday.com')) return;
          const title = (a.innerText || '').trim();
          if (title.length < 6) return;
          seenHref.add(a.href);
          results.push({
            title,
            url: a.href.split('#')[0],
            date: '',
            image: null,
            excerpt: '',
          });
        });
      }
      return results;
    });

    console.log(`  ${src.name}: 找到 ${cards.length} 張卡片`);

    for (const c of cards) {
      const id = idFromUrl(c.url);
      if (seen.has(id)) continue;

      // 日期過濾：只留當月
      // 如果卡片冇 date，之後可以再入內頁補，暫時先用標題過濾
      const topics = matchTopics(c.title, c.excerpt);
      if (!topics.length) continue;

      // 有 date 先做月份過濾；冇 date 都暫時收，之後可以再精準
      if (c.date && !isSameMonth(c.date)) continue;

      seen.add(id);
      found.push({
        id,
        title: clean(c.title),
        url: c.url,
        image: c.image,
        date: c.date || null,
        topics,
        source: src.id,
      });
    }
  }

  // 可選：對缺少日期嘅文章再入內頁補日期（最多補前 20 篇，避免太慢）
  const needDate = found.filter((x) => !x.date).slice(0, 20);
  for (const item of needDate) {
    try {
      await open(item.url, 1500);
      const meta = await page.evaluate(() => {
        const t =
          document.querySelector('meta[property="article:published_time"]')?.content ||
          document.querySelector('time')?.getAttribute('datetime') ||
          document.querySelector('.entry-date, .posted-on')?.innerText ||
          '';
        return t;
      });
      if (meta) item.date = meta;
    } catch (e) {
      console.warn('補日期失敗', item.url, e.message);
    }
  }

  // 最終只保留當月
  const thisMonth = found.filter((x) => !x.date || isSameMonth(x.date));
  console.log(`過濾後當月文章: ${thisMonth.length}`);

  // 比對舊資料
  const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;
  const prevIds = new Set((prev?.items || []).map((i) => i.id));
  const fresh = prev
    ? thisMonth.filter((i) => !prevIds.has(i.id))
    : [];

  if (!prev || fresh.length) {
    const items = prev
      ? [...fresh, ...prev.items].slice(0, MAX_KEEP)
      : thisMonth;
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(
      OUT,
      JSON.stringify(
        {
          updatedAt: new Date().toISOString(),
          topics: TOPIC_RULES.map((r) => r.topic),
          items,
        },
        null,
        2
      )
    );
  }
  console.log(`共抓 ${thisMonth.length} 篇，新增 ${fresh.length} 篇`);

  // 推播（同 pantv 一樣）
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
    SUPABASE_SERVICE_ROLE_KEY
  ) {
    webpush.setVapidDetails(
      VAPID_SUBJECT || 'mailto:you@example.com',
      VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY
    );
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    // 注意：請同 app.js / pantv.mjs 統一表名（push_sub 或 push_subscriptions）
    const { data: rows, error } = await supabase
      .from('push_subscriptions')
      .select('id, endpoint, p256dh, auth');

    if (error) {
      console.error('讀取訂閱失敗:', error.message);
    } else if (rows?.length && fresh.length) {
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
        const sub = {
          endpoint: row.endpoint,
          keys: { p256dh: row.p256dh, auth: row.auth },
        };
        try {
          await webpush.sendNotification(sub, payload);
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
