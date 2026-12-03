import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const URL_TARGET = 'https://viu.tv/encore?sort=hot&type[]=5b0fa0001755f302885aa308';
const OUT = path.resolve('docs/data/dramas.json');
const NEW_OUT = path.resolve('.new-items.json');

const browser = await chromium.launch();
const ctx = await browser.newContext({
  locale: 'zh-HK',
  timezoneId: 'Asia/Hong_Kong',
  viewport: { width: 1280, height: 900 },
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
});
const page = await ctx.newPage();

const isStatus = (s) => /^(更新至)?\s*\d+\s*集(完)?$/.test(s) || /^(即將上線|完)$/.test(s);
const isProvider = (s) => /呈獻$/.test(s) || /^presented by/i.test(s);

try {
  await page.goto(URL_TARGET, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('a[href*="/encore/"]', { timeout: 45000 });

  const count = () => page.$$eval('a[href*="/encore/"]', (a) => a.length);
  let last = 0;
  let stable = 0;
  for (let i = 0; i < 60 && stable < 3; i++) {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(1500);
    const n = await count();
    stable = n === last ? stable + 1 : 0;
    last = n;
  }

  const raw = await page.$$eval('a[href*="/encore/"]', (anchors) =>
    anchors.map((a) => {
      const img = a.querySelector('img');
      const lines = (a.innerText || '')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      return {
        href: a.href,
        alt: img ? (img.alt || '').trim() : '',
        aTitle: (a.getAttribute('title') || '').trim(),
        lines,
        image: img ? img.currentSrc || img.src || img.dataset.src || '' : '',
      };
    })
  );

  const seen = new Set();
  const items = [];
  for (const r of raw) {
    const u = new URL(r.href);
    const m = u.pathname.match(/^\/encore\/([^/]+)\/?$/);
    if (!m || seen.has(m[1])) continue;

    const status = r.lines.find(isStatus) || '';
    const textLines = r.lines.filter((l) => !isStatus(l) && !isProvider(l));
    const title = [r.alt, r.aTitle, textLines[0]].find((t) => t && !isStatus(t)) || '';
    if (!title) continue;

    seen.add(m[1]);
    items.push({
      id: m[1],
      title,
      status,
      url: `https://viu.tv/encore/${m[1]}`,
      image: r.image,
    });
  }

  const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;

  if (!items.length) throw new Error('抓不到任何節目,請檢查選擇器');
  if (items.length < 5 && prev?.items?.length) {
    throw new Error(`只抓到 ${items.length} 筆,疑似網站結構改變,保留舊資料`);
  }

  const prevIds = new Set((prev?.items || []).map((i) => i.id));
  const fresh = prev ? items.filter((i) => !prevIds.has(i.id)) : [];
  fs.writeFileSync(NEW_OUT, JSON.stringify(fresh));

  const sig = (arr) => JSON.stringify(arr.map((i) => [i.id, i.title, i.status, i.image]));
  if (!prev || sig(prev.items) !== sig(items)) {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(
      OUT,
      JSON.stringify(
        { updatedAt: new Date().toISOString(), source: URL_TARGET, items },
        null,
        2
      )
    );
    console.log(`已更新:${items.length} 筆,新增 ${fresh.length} 筆`);
  } else {
    console.log('沒有變動');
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
