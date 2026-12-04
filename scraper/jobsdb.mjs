/**
 * JobsDB 香港 職位空缺監控
 * - 從 Supabase jobsdb_watch 讀取搜尋條件（關鍵字 / 地區 / 月薪範圍 / 排除字眼）
 * - 每個條件用「最新刊登」排序搜尋，讀第一頁
 * - 新職位（未見過的 job id）→ 推播
 *
 * 讀取方式：以頁面 DOM 為主（SEEK 平台首頁結果多數直接寫在 HTML 內），
 * 同時攔截 fetch/xhr；若攔到結構化 JSON 則優先使用。
 */
import fs from 'node:fs';
import path from 'node:path';
import webpush from 'web-push';
import { createClient } from '@supabase/supabase-js';

const SCRAPER_ID = 'jobsdb';
const BASE = 'https://hk.jobsdb.com';
const OUT = path.resolve('docs/data/jobsdb.json');
const MAX_KEEP = 300;
const MAX_PER_WATCH = 40;
const SCHEDULE_SLACK_MS = 2 * 60 * 1000;

const FREQ_MS = {
  '30m': 30 * 60 * 1000,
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

const supabase =
  SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
    : null;
if (!supabase) throw new Error('未設定 SUPABASE_URL 或 SUPABASE_SERVICE_ROLE_KEY');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CHALLENGE_RE = /just a moment|attention required|checking your browser|請稍候|安全驗證/i;
const CHALLENGE_WAIT_MS = 45000;

class CloudflareError extends Error {
  constructor(msg) {
    super(msg);
    this.cloudflare = true;
  }
}

// Cloudflare 驗證頁有機會幾秒後自動放行，最多等 45 秒
async function waitOutChallenge(page) {
  const start = Date.now();
  let title = await page.title().catch(() => '');
  if (!CHALLENGE_RE.test(title)) return;
  console.log(`  偵測到 Cloudflare 驗證頁（${title}），等待放行…`);
  while (CHALLENGE_RE.test(title) && Date.now() - start < CHALLENGE_WAIT_MS) {
    await sleep(2500);
    title = await page.title().catch(() => '');
  }
  if (CHALLENGE_RE.test(title)) {
    throw new CloudflareError(
      `Cloudflare 驗證未通過（${title}）— GitHub Actions 的 IP 被擋；請改用 self-hosted runner（住宅 IP）或 JobsDB 內建職位提醒`
    );
  }
  console.log('  驗證已放行');
}

// ---------- 排程閘 ----------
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
      .upsert({ id: SCRAPER_ID, enabled: true, freq: '3d', last_run_at: null });
    if (insertError) throw new Error(`建立 scraper_config 失敗: ${insertError.message}`);
    return true;
  }
  if (!data.enabled) {
    console.log(`[${SCRAPER_ID}] 已停用，跳過`);
    return false;
  }
  if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
    console.log(`[${SCRAPER_ID}] 手動觸發，略過頻率檢查`);
    return true;
  }
  const interval = FREQ_MS[data.freq] ?? FREQ_MS['3d'];
  // 長間隔（≥ 1 日）給 6 小時寬限，避免 cron 延遲令一整輪被跳過
  const slack = interval >= FREQ_MS['23h'] ? 6 * 3600 * 1000 : SCHEDULE_SLACK_MS;
  if (data.last_run_at) {
    const elapsed = Date.now() - new Date(data.last_run_at).getTime();
    if (elapsed < interval - slack) {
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
    .from('jobsdb_watch')
    .select('id, keyword, location, salary_min, salary_max, exclude_words, enabled')
    .order('created_at', { ascending: true });
  if (error) throw new Error(`讀取 jobsdb_watch 失敗: ${error.message}`);
  return data || [];
}

// ---------- 搜尋 URL ----------
function searchUrl(watch) {
  const params = new URLSearchParams();
  if (watch.keyword?.trim()) params.set('keywords', watch.keyword.trim());
  if (watch.location?.trim()) params.set('where', watch.location.trim());
  params.set('sortmode', 'ListedDate'); // 最新刊登優先
  params.set('daterange', '7'); // 只看最近 7 日（觸發間隔 3 日，留餘裕）
  if (watch.salary_min != null || watch.salary_max != null) {
    params.set('salaryrange', `${watch.salary_min ?? ''}-${watch.salary_max ?? ''}`);
    params.set('salarytype', 'monthly');
  }
  return `${BASE}/jobs?${params}`;
}

// ---------- 解析 ----------
function normalizeApiJob(j) {
  const id = String(j.id ?? j.jobId ?? '');
  const loc = Array.isArray(j.locations)
    ? j.locations.map((l) => l?.label || l?.name || l).filter(Boolean).join(', ')
    : j.location || j.suburb || '';
  return {
    id,
    title: String(j.title || j.jobTitle || ''),
    company: j.companyName || j.advertiser?.description || j.employer?.name || '',
    location: loc,
    salary: j.salaryLabel || j.salary || '',
    listedAt: j.listingDate || j.listedAt || null,
    postedText: null,
    url: `${BASE}/job/${id}`,
  };
}

function findJobArray(json) {
  for (const key of ['data', 'jobs', 'results']) {
    const arr = json?.[key];
    if (
      Array.isArray(arr) &&
      arr.length &&
      arr[0] &&
      typeof arr[0] === 'object' &&
      (arr[0].id != null || arr[0].jobId != null) &&
      (arr[0].title || arr[0].jobTitle)
    ) {
      return arr;
    }
  }
  return null;
}

async function readJobsFromDom(page) {
  return page.evaluate(() => {
    const text = (el) => (el?.innerText || '').replace(/\s+/g, ' ').trim();
    const seen = new Set();
    const out = [];
    for (const a of document.querySelectorAll('a[href*="/job/"]')) {
      const m = a.getAttribute('href').match(/\/job\/(\d+)/);
      if (!m || seen.has(m[1])) continue;
      const card =
        a.closest('article') ||
        a.closest('[data-automation*="job" i]') ||
        a.parentElement?.parentElement ||
        a;
      const q = (sel) => text(card.querySelector(sel));
      const all = (sel) => [...card.querySelectorAll(sel)].map(text).filter(Boolean).join(', ');

      let title = q('[data-automation="jobTitle"]') || text(a);
      if (!title) {
        const lines = (card.innerText || '').split('\n').map((l) => l.trim()).filter(Boolean);
        title = lines.reduce((x, y) => (y.length > x.length ? y : x), '');
      }
      if (!title) continue;
      seen.add(m[1]);
      out.push({
        id: m[1],
        title,
        company: q('[data-automation="jobCompany"]'),
        location: all('[data-automation="jobLocation"]'),
        salary: q('[data-automation="jobSalary"]'),
        listedAt: null,
        postedText: q('[data-automation="jobListingDate"]') || null,
        url: `${location.origin}/job/${m[1]}`,
      });
    }
    const body = document.body?.innerText || '';
    return {
      jobs: out,
      pageTitle: document.title,
      noResults: /no (matching )?jobs|couldn.?t find|沒有(找到|符合)|找不到/i.test(body),
      blocked: /access denied|verify you are human|驗證您是人類|unusual traffic/i.test(body + document.title),
    };
  });
}

async function scrapeWatch(page, watch) {
  const url = searchUrl(watch);
  console.log(`搜尋「${watch.keyword || '(全部)'}」${watch.location ? '@' + watch.location : ''} → ${url}`);

  const apiJobs = [];
  const netLog = [];
  const onResponse = async (r) => {
    const type = r.request().resourceType();
    if (type !== 'fetch' && type !== 'xhr') return;
    netLog.push({ url: r.url().slice(0, 160), status: r.status() });
    try {
      const arr = findJobArray(await r.json());
      if (arr) for (const j of arr) apiJobs.push(normalizeApiJob(j));
    } catch {
      /* 非 JSON */
    }
  };
  page.on('response', onResponse);

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await waitOutChallenge(page);
    let hasAnchors = true;
    try {
      await page.waitForSelector('a[href*="/job/"]', { timeout: 25000 });
    } catch {
      hasAnchors = false;
    }
    await sleep(1500);

    const dom = await readJobsFromDom(page);
    if (dom.blocked) throw new Error(`JobsDB 回傳驗證 / 封鎖頁（${dom.pageTitle}）`);

    let jobs;
    let mode;
    if (apiJobs.length) {
      jobs = apiJobs;
      mode = 'api';
    } else {
      jobs = dom.jobs;
      mode = 'dom';
    }

    if (!jobs.length) {
      if (!hasAnchors && dom.noResults) {
        console.log('  → 明確顯示沒有結果');
        return { jobs: [], confirmedEmpty: true };
      }
      fs.writeFileSync('debug/jobsdb-network.json', JSON.stringify(netLog, null, 2));
      throw new Error(`讀不到職位（頁面標題：${dom.pageTitle}）`);
    }

    // 去重
    const seen = new Set();
    jobs = jobs.filter((j) => j.id && !seen.has(j.id) && seen.add(j.id)).slice(0, MAX_PER_WATCH);
    console.log(`  → ${mode} 模式，${jobs.length} 個職位；樣本：`);
    for (const j of jobs.slice(0, 3)) {
      console.log(`     · ${j.title} | ${j.company} | ${j.location} | ${j.salary || '—'}`);
    }
    return { jobs, confirmedEmpty: false };
  } finally {
    page.off('response', onResponse);
  }
}

function passesExclude(job, watch) {
  const words = String(watch.exclude_words || '')
    .toLowerCase()
    .split(/[\s,，]+/)
    .filter(Boolean);
  if (!words.length) return true;
  const text = `${job.title} ${job.company}`.toLowerCase();
  return !words.some((w) => text.includes(w));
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
    .sort((a, b) => String(b.firstSeen || '').localeCompare(String(a.firstSeen || '')))
    .slice(0, max);
  return { fresh, items };
}

// ---------- 推播 ----------
async function notify(toNotify) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    console.log('有新職位但未設定 VAPID 推播參數');
    return;
  }
  webpush.setVapidDetails(VAPID_SUBJECT || 'mailto:you@example.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  const { data: rows, error } = await supabase.from('push_sub').select('endpoint, p256dh, auth');
  if (error) throw new Error(`讀取 push 訂閱失敗: ${error.message}`);
  if (!rows?.length) return console.log('沒有 push 訂閱');

  const body =
    toNotify
      .slice(0, 5)
      .map((j) => `${j.title}｜${j.company || '—'}${j.salary ? '｜' + j.salary : ''}`)
      .join('\n') + (toNotify.length > 5 ? '\n…' : '');
  const payload = JSON.stringify({
    title: `JobsDB 新職位 ${toNotify.length} 個`,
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
if (!active.length) console.log('沒有啟用中的搜尋條件');

fs.mkdirSync('debug', { recursive: true });
fs.mkdirSync(path.dirname(OUT), { recursive: true });

let browser = null;
let page = null;

try {
  const found = new Map();
  let failed = 0;
  let totalJobs = 0;

  if (active.length) {
    let chromium;
    try {
      const extra = await import('playwright-extra');
      const stealth = (await import('puppeteer-extra-plugin-stealth')).default;
      chromium = extra.chromium;
      chromium.use(stealth());
      console.log('使用 playwright-extra + stealth');
    } catch {
      chromium = (await import('playwright')).chromium;
    }
    const headed = process.env.JOBSDB_HEADED === '1';
    const launchOpts = {
      headless: !headed,
      args: ['--disable-blink-features=AutomationControlled'],
    };
    try {
      // 優先用真正的 Google Chrome（指紋較像一般用戶）；沒有就退回內建 Chromium
      browser = await chromium.launch({ ...launchOpts, channel: 'chrome' });
      console.log(`使用 Google Chrome（${headed ? 'headed' : 'headless'}）`);
    } catch {
      browser = await chromium.launch(launchOpts);
      console.log(`使用內建 Chromium（${headed ? 'headed' : 'headless'}）`);
    }
    const context = await browser.newContext({
      locale: 'en-HK',
      timezoneId: 'Asia/Hong_Kong',
      viewport: { width: 1280, height: 900 },
      serviceWorkers: 'block',
    });
    page = await context.newPage();

    for (const watch of active) {
      try {
        const { jobs } = await scrapeWatch(page, watch);
        const id = String(watch.id);
        for (const job of jobs) {
          if (!passesExclude(job, watch)) continue;
          totalJobs++;
          const existing = found.get(job.id);
          if (existing) existing.watchIds.push(id);
          else found.set(job.id, { ...job, keyword: watch.keyword || '(全部)', watchIds: [id] });
        }
        await sleep(1500);
      } catch (error) {
        failed++;
        console.error(`條件失敗「${watch.keyword}」:`, error.message);
        if (error.cloudflare) {
          console.error('已被 Cloudflare 擋住，不再嘗試其餘條件');
          break;
        }
      }
    }
    if (failed > 0) throw new Error('有搜尋條件未能取得結果；保留現有 JSON，請檢查 debug artifact');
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
          location: w.location,
          salary_min: w.salary_min,
          salary_max: w.salary_max,
          exclude_words: w.exclude_words,
          enabled: w.enabled,
        })),
        items,
      },
      null,
      2
    )
  );
  console.log(`符合 ${totalJobs} 個，新增 ${fresh.length}${isBaseline ? '（首次基準，不推播）' : ''}，保留 ${items.length}`);

  await markLastRun();
  if (toNotify.length) await notify(toNotify);
} catch (error) {
  if (page) {
    fs.writeFileSync('debug/jobsdb-error.html', await page.content().catch(() => ''));
    await page.screenshot({ path: 'debug/jobsdb-error.png' }).catch(() => {});
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
}
