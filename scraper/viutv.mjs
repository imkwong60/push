import webpush from 'web-push';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

/**
 * ViuTV 節目／劇集列表爬蟲（JSON API）
 * GET https://api.viu.tv/production/programmes
 *
 * - 收集全部節目 meta
 * - 以「最新一集 episode + onAir 日期」偵測更新
 * - 推播：新節目 or 新一集
 */

const API = 'https://api.viu.tv/production/programmes';
const SITE = 'https://www.viu.tv';
const OUT = path.resolve('docs/data/viutv.json');
const MAX_KEEP = 400;
const MASS_NEW_LIMIT = 80;
// 只保留最近 N 日有 fresh 更新嘅項目做「熱門／更新」；全表仍寫入 stats
const FRESH_DAYS = 45;

/** 粵語配音／外語雙語：日劇、韓劇、動畫等（排除「原聲版」） */
const DUB_TAG_KEYWORDS = [
  '日劇', '韓劇', '日本', '韓國', '動畫', '卡通', '動漫', '卡通片',
  '雙語', '配音', '粵語配音',
];
const DUB_TITLE_EXCLUDE = ['原聲版', '原音版', 'original language', '(原聲)'];
// 主要：日／韓（港台粵語配音最常見）；明確標「配音／雙語」都收
const DUB_LANG_OK = ['japanese', 'korean'];

function isCantoneseDubCandidate(item) {
  const title = (item.title || '');
  const titleL = title.toLowerCase();
  if (DUB_TITLE_EXCLUDE.some((x) => title.includes(x) || titleL.includes(x.toLowerCase()))) {
    return false;
  }
  const tags = [...(item.tags || []), ...(item.genres || [])].join(' ');
  // 明確配音／雙語／日韓劇標籤
  if (DUB_TAG_KEYWORDS.some((k) => tags.includes(k) || title.includes(k))) return true;
  const lang = (item.originalLanguage || '').toLowerCase();
  if (lang && DUB_LANG_OK.some((l) => lang.includes(l))) return true;
  return false;
}

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();

function msToISO(ms) {
  if (!ms) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

function msToDate(ms) {
  const iso = msToISO(ms);
  return iso ? iso.slice(0, 10) : null;
}

function isWithinDays(ms, days) {
  if (!ms) return false;
  const age = Date.now() - ms;
  return age >= 0 && age <= days * 24 * 60 * 60 * 1000;
}

function mapProgramme(p) {
  const zh = p.zh_HK || {};
  const meta = p.programmeMeta || {};
  const metaZh = meta.zh_HK || {};
  const freshEp = (p.fresh && p.fresh.episode) || {};
  const tags = (meta.tags || []).map((t) => t.name).filter(Boolean);
  const genres = (meta.genre || []).map((g) => g.name_zh || g.name || g.name_en).filter(Boolean);
  const slug = p.slug || '';
  const programmeId = p.programmeId || '';
  const title = clean(zh.title || p.title || slug);
  const episodeNum = freshEp.episodeNum ?? null;
  const freshMs = p.freshOnAirStartDate || freshEp.onAirStartDate || null;

  return {
    id: programmeId || slug,
    programmeId,
    slug,
    title,
    titleEn: clean((p.en_HK || {}).title || ''),
    url: slug ? `${SITE}/encore/${slug}` : SITE,
    image: zh.landscapeImage || p.landscapeImage || meta.thumbnail?.url || zh.avatar || p.avatar || null,
    episodeNum,
    episodesCount: meta.episodesCount ?? null,
    totalEpisodeNo: meta.totalEpisodeNo ?? null,
    schedule: clean(metaZh.programmeLiveTimePeriod || meta.programmeLiveTimePeriod || ''),
    synopsis: clean(metaZh.synopsis || ''),
    tags,
    genres,
    originalLanguage: zh.originalLanguage || p.originalLanguage || null,
    sponsor: clean(zh.sponsor || ''),
    freshAt: msToISO(freshMs),
    freshDate: msToDate(freshMs),
    requiredLogin: !!(freshEp.requiredLogin || meta.requiredLogin),
    topics: genres.length ? genres.slice(0, 3) : tags.slice(0, 3),
    source: 'programmes',
  };
}

fs.mkdirSync('debug', { recursive: true });

console.log('Fetching', API);
const res = await fetch(API, {
  headers: {
    'User-Agent': UA,
    Accept: 'application/json',
    Referer: `${SITE}/`,
    'Accept-Language': 'zh-HK,zh;q=0.9,en;q=0.8',
  },
});

if (!res.ok) {
  const body = await res.text().catch(() => '');
  fs.writeFileSync('debug/viutv-fail.txt', `HTTP ${res.status}\n${body.slice(0, 2000)}`);
  console.error('API failed', res.status);
  process.exit(1);
}

const data = await res.json();
const raw = data.programmes || [];
console.log(`API 回傳 ${raw.length} 個節目`);

const all = raw.map(mapProgramme).filter((x) => x.id && x.title);

// 標示是否粵語配音候選
for (const it of all) {
  it.isDub = isCantoneseDubCandidate(it);
  if (it.isDub && !(it.topics || []).includes('粵語配音')) {
    it.topics = ['粵語配音', ...(it.topics || [])];
  }
}

const dubAll = all.filter((x) => x.isDub);
console.log(`粵語配音候選（全庫）: ${dubAll.length} / ${all.length}`);

// 最近有更新：配音優先列出，其餘仍保留
const recentAll = all
  .filter((x) => x.freshAt && isWithinDays(Date.parse(x.freshAt), FRESH_DAYS))
  .sort((a, b) => String(b.freshAt).localeCompare(String(a.freshAt)));

const recentDub = recentAll.filter((x) => x.isDub);
const recent = [...recentDub, ...recentAll.filter((x) => !x.isDub)];

console.log(`最近 ${FRESH_DAYS} 日有更新: ${recentAll.length}（其中配音 ${recentDub.length}）`);

// 按類型粗分
const byGenre = {};
for (const it of all) {
  const g = (it.genres && it.genres[0]) || (it.tags && it.tags[0]) || '其他';
  byGenre[g] = (byGenre[g] || 0) + 1;
}
console.log('類型統計 (前10):', Object.entries(byGenre).sort((a, b) => b[1] - a[1]).slice(0, 10));

// 合併策略：以 recent 為主寫入 items；prev 用來偵測「新一集」
const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;
const prevMap = new Map((prev?.items || []).map((i) => [i.id, i]));

const fresh = [];
for (const it of recent) {
  const old = prevMap.get(it.id);
  if (!old) {
    fresh.push({ ...it, change: 'new_programme' });
    continue;
  }
  // 新一集：episode 變大，或 freshDate 更新
  if (
    (it.episodeNum != null && old.episodeNum != null && it.episodeNum > old.episodeNum) ||
    (it.freshDate && old.freshDate && it.freshDate > old.freshDate)
  ) {
    fresh.push({
      ...it,
      change: 'new_episode',
      prevEpisodeNum: old.episodeNum,
    });
  }
}

// 首次跑：唔當全部係「新」推播
const isFirstRun = !prev;
const notifyList = isFirstRun ? [] : fresh;

const merged = recent.slice(0, MAX_KEEP);

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(
  OUT,
  JSON.stringify(
    {
      updatedAt: new Date().toISOString(),
      totalProgrammes: all.length,
      dubProgrammes: dubAll.length,
      freshDays: FRESH_DAYS,
      topics: ['粵語配音', '劇集', '節目', '新一集'],
      genreStats: byGenre,
      items: merged,
    },
    null,
    2
  )
);
console.log(`寫入 ${merged.length}（全庫 ${all.length}），更新／新節目 ${fresh.length}${isFirstRun ? '（首次唔推播）' : ''}`);

// 推播
const {
  VAPID_PUBLIC_KEY,
  VAPID_PRIVATE_KEY,
  VAPID_SUBJECT,
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
} = process.env;

if (notifyList.length > MASS_NEW_LIMIT) {
  console.log(`一次更新 ${notifyList.length}，視為重建，不推播`);
} else if (
  VAPID_PUBLIC_KEY &&
  VAPID_PRIVATE_KEY &&
  SUPABASE_URL &&
  SUPABASE_SERVICE_ROLE_KEY &&
  notifyList.length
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
    const lines = notifyList.slice(0, 5).map((i) => {
      const dub = i.isDub ? '🎙 ' : '';
      if (i.change === 'new_episode') {
        return `${dub}${i.title} 第${i.episodeNum}集`;
      }
      return `${dub}新節目 ${i.title}`;
    });
    const payload = JSON.stringify({
      title: `ViuTV 更新 ${notifyList.length} 則`,
      body: lines.join('\n') + (notifyList.length > 5 ? '\n…' : ''),
      url: notifyList[0].url,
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
} else if (notifyList.length) {
  console.log('有更新，但未設定推播參數');
} else {
  console.log('無新更新需要推播');
}
