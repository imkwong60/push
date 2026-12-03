import { chromium } from 'playwright';
import webpush from 'web-push';
import fs from 'node:fs';
import path from 'node:path';

const BASE = 'https://www.pantv.net/forum/';
const KEYWORDS = [
  '粤语动画', '粵語動畫',
  '粤语剧集', '粵語劇集',
  '粤配纪录片', '粵配紀錄片',
];
const EXCLUDE = ['动画库', '動畫庫'];
const OUT = path.resolve('docs/data/pantv.json');
const MAX_KEEP = 500;
const MAX_TITLE_FETCH = 40;

const norm = (s) => (s || '').replace(/\s+/g, '');
const isBadTitle = (s) =>
  !s ||
  s.length < 2 ||
  /^new$/i.test(s) ||
  /^\d+$/.test(s) ||
  /^\d{4}-\d{1,2}-\d{1,2}/.test(s) ||
  /(前|ago)$/.test(s) ||
  /^(上一页|下一页|上一頁|下一頁|尾页|尾頁)$/.test(s);

const browser = await chromium.launch();
const ctx = await browser.newContext({
  locale: 'zh-HK',
  timezoneId: 'Asia/Hong_Kong',
  viewport: { width: 1280, height: 900 },
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
});
const page = await ctx.newPage();
const page2 = await ctx.newPage();

async function open(p, url, wait = 4000) {
  await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await p.waitForTimeout(wait);
}

async function titleFromThreadPage(id) {
  try {
    await open(page2, `https://www.pantv.net/forum.php?mod=viewthread&tid=${id}`, 1500);
    let t = (await page2.title()).trim();
    t = t.split(/\s+-\s+/)[0].trim();
    if (!t || /提示信息|登录|登錄|Just a moment|Attention Required/i.test(t)) return '';
    return t;
  } catch {
    return '';
  }
}

try {
  // 1. 找板塊
  await open(page, BASE);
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
    fs.mkdirSync('debug', { recursive: true });
    fs.writeFileSync('debug/links.txt', links.map((l) => `${l.text}\t${l.href}`).join('\n'));
    throw new Error('首頁找不到指定板塊,請看 debug');
  }

  // 2. 抓每個板塊的主題帖
  const found = [];
  const foundIds = new Set();
  let okSections = 0;
  const diag = [];

  for (const s of sections) {
    try {
      await open(page, s.url);
      const anchors = await page.$$eval('a', (as) =>
        as.map((a) => {
          const img = a.querySelector('img');
          return {
            text: (a.innerText || '').trim(),
            content: (a.textContent || '').trim(),
            titleAttr: (a.getAttribute('title') || '').trim(),
            imgAlt: img ? (img.alt || img.title || '').trim() : '',
            cls: a.className || '',
            href: a.href,
          };
        })
      );

      const groups = new Map();
      for (const a of anchors) {
        const m =
          a.href.match(/thread-(\d+)-/) ||
          a.href.match(/[?&]tid=(\d+)/) ||
          a.href.match(/\/t\/(\d+)/);
        if (!m) continue;
        if (!groups.has(m[1])) groups.set(m[1], []);
        groups.get(m[1]).push(a);
      }

      diag.push({
        section: s.name,
        url: s.url,
        totalAnchors: anchors.length,
        threadGroups: groups.size,
        sample: [...groups.entries()].slice(0, 5).map(([id, list]) => ({ id, list })),
      });

      let n = 0;
      for (const [id, list] of groups) {
        if (foundIds.has(id)) continue;

        const xst = list.find((a) => /\bxst\b/.test(a.cls) && !isBadTitle(a.text));
        let title = xst?.text;

        if (!title) {
          const cands = list
            .flatMap((a) => [a.text, a.content, a.titleAttr, a.imgAlt])
            .filter((t) => !isBadTitle(t))
            .sort((x, y) => y.length - x.length);
          title = cands[0] || '';
        }

        if (/(\.\.\.|…)$/.test(title)) {
          const full = list
            .flatMap((a) => [a.titleAttr, a.imgAlt])
            .find((t) => t && t.length > title.length - 3);
          if (full) title = full;
        }

        foundIds.add(id);
        found.push({
          id,
          title,
          url: `https://www.pantv.net/forum.php?mod=viewthread&tid=${id}`,
          section: s.name,
        });
        n++;
      }
      console.log(`${s.name}: ${n} 帖(連結群組 ${groups.size},連結總數 ${anchors.length})`);
      if (n > 0) okSections++;
    } catch (e) {
      console.error(`板塊失敗 ${s.name}:`, e.message);
    }
  }

  if (!okSections) {
    fs.mkdirSync('debug', { recursive: true });
    fs.writeFileSync('debug/diag.json', JSON.stringify(diag, null, 2));
    throw new Error('所有板塊都抓不到主題帖,請看 debug/diag.json');
  }

  // 3. 比對
  const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;
  const prevIds = new Set((prev?.items || []).map((i) => i.id));
  const fresh = prev ? found.filter((i) => !prevIds.has(i.id)) : [];

  // 標題抓不到的,打開帖子頁面補上(新帖優先)
  const needTitle = [...fresh, ...found.filter((i) => !fresh.includes(i))].filter((i) => !i.title);
  let fetched = 0;
  for (const it of needTitle) {
    if (fetched >= MAX_TITLE_FETCH) break;
    fetched++;
    it.title = await titleFromThreadPage(it.id);
  }
  for (const it of found) if (!it.title) it.title = `帖子 ${it.id}`;

  if (!prev || fresh.length) {
    const items = prev ? [...fresh, ...prev.items].slice(0, MAX_KEEP) : found;
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(
      OUT,
      JSON.stringify({ updatedAt: new Date().toISOString(), sections, items }, null, 2)
    );
  }
  console.log(`共抓 ${found.length} 帖,新增 ${fresh.length} 帖`);

  // 4. 推播
  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT, PUSH_SUBSCRIPTIONS } = process.env;
  if (fresh.length && VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY && PUSH_SUBSCRIPTIONS) {
    webpush.setVapidDetails(VAPID_SUBJECT || 'mailto:you@example.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    const parsed = JSON.parse(PUSH_SUBSCRIPTIONS);
    const subs = Array.isArray(parsed) ? parsed : [parsed];
    const payload = JSON.stringify({
      title: `PanTV 新增 ${fresh.length} 帖`,
      body:
        fresh.slice(0, 4).map((i) => `[${i.section}] ${i.title}`).join('\n') +
        (fresh.length > 4 ? '\n…' : ''),
      url: fresh[0].url,
      icon: './icons/icon-192.png',
    });
    for (const sub of subs) {
      try {
        await webpush.sendNotification(sub, payload);
        console.log('已推播');
      } catch (e) {
        console.error('推播失敗', e.statusCode, e.body || e.message);
      }
    }
  } else if (fresh.length) {
    console.log('有新帖,但未設定推播參數');
  }
} catch (e) {
  fs.mkdirSync('debug', { recursive: true });
  await page.screenshot({ path: 'debug/fail.png', fullPage: true }).catch(() => {});
  fs.writeFileSync('debug/fail.html', await page.content().catch(() => ''));
  console.error(e);
  process.exitCode = 1;
} finally {
  await browser.close();
}
