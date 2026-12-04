// ========== 設定 ==========
// VAPID 公鑰可公開；私鑰只放 GitHub Secrets / 後端
const VAPID_PUBLIC_KEY = 'BNtUxRU1oQ_pfnfos06sCxB-wXRAXzd0NuNIm26mv7NQWpAbE8KwBTsBmRQowb1lE-aPVUQ6GiYzVb_F__u30Do';

// 新 Supabase project（請把 anon key 換成你的）
const SUPABASE_URL = 'https://xmbxdhlczolshrdxbwnm.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InhtYnhkaGxjem9sc2hyZHhid25tIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODY3MDI4NDQsImV4cCI6MjEwMjI3ODg0NH0.T9jdhxDoeHLCJePpV--aexc69gGSJj3BeItLNcZMzK8'; // ← 換成 Project Settings → API → anon public

import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

const $ = (id) => document.getElementById(id);

// 可擴充的爬蟲定義（之後加新爬蟲只改這裡 + 對應 JSON）
const SCRAPERS = [
  {
    id: 'pantv',
    name: 'PanTV 粵語資源',
    desc: '粵語動畫 / 劇集 / 紀錄片',
    dataUrl: 'docs/data/pantv.json',
    defaultEnabled: true,
    defaultFreq: '23h',
  },
  {
    id: 'dcfever',
    name: 'DCFever 二手市集',
    desc: '關鍵字 + 價錢監控 · 最新刊登',
    dataUrl: 'docs/data/dcfever.json',
    defaultEnabled: true,
    defaultFreq: '6h',
    hasWatches: true,
  },
];

let marketWatches = [];

const DCFEVER_CATEGORIES = [
  { id: 'all', label: '全站搜尋' },
  { id: '2', label: '電腦' },
  { id: '3', label: '手機通訊' },
  { id: '43', label: '遊戲機、模型' },
  { id: '104', label: '電器傢俱' },
  { id: '44', label: '影音產品' },
  { id: '1', label: '攝影產品' },
];
const LEGACY_CATEGORY_MAP = {
  '461': '2',
  '462': '3',
  '531': '43',
  '5462': '104',
  '459': '44',
  '6': '1',
};
function normalizedCategory(id) {
  return LEGACY_CATEGORY_MAP[id] || id || 'all';
}
function catLabel(id) {
  const category = normalizedCategory(id);
  return DCFEVER_CATEGORIES.find((c) => c.id === category)?.label || '全站搜尋';
}


const FREQ_OPTIONS = [
  { value: '1h', label: '每小時', ms: 1 * 3600 * 1000 },
  { value: '6h', label: '每 6 小時', ms: 6 * 3600 * 1000 },
  { value: '12h', label: '每 12 小時', ms: 12 * 3600 * 1000 },
  { value: '23h', label: '約每天', ms: 23 * 3600 * 1000 },
  { value: '3d', label: '每 3 天', ms: 3 * 24 * 3600 * 1000 },
  { value: '7d', label: '每 7 天', ms: 7 * 24 * 3600 * 1000 },
];

// ========== 設定：存 Supabase scraper_config（真正連動 Actions）==========
// 本機 cache，避免每次 render 都打 API
const remoteSettings = {}; // id -> { enabled, freq, last_run_at }

async function fetchAllSettings() {
  if (!SUPABASE_ANON_KEY || SUPABASE_ANON_KEY === 'YOUR_SUPABASE_ANON_KEY') {
    console.warn('SUPABASE_ANON_KEY 尚未設定，設定只存在本機 UI，不會寫入 Supabase');
    for (const s of SCRAPERS) {
      remoteSettings[s.id] = {
        enabled: s.defaultEnabled ?? true,
        freq: s.defaultFreq ?? '23h',
        last_run_at: null,
      };
    }
    return;
  }

  try {
    const { data, error } = await supabase.from('scraper_config').select('*');
    if (error) throw error;
    console.log('[scraper_config] 讀取', data);
    for (const row of data || []) {
      remoteSettings[row.id] = {
        enabled: !!row.enabled,
        freq: row.freq || '23h',
        last_run_at: row.last_run_at || null,
      };
    }
    // 首次：補預設列
    for (const s of SCRAPERS) {
      if (!remoteSettings[s.id]) {
        const row = {
          id: s.id,
          enabled: s.defaultEnabled ?? true,
          freq: s.defaultFreq ?? '23h',
          last_run_at: null,
        };
        remoteSettings[s.id] = {
          enabled: row.enabled,
          freq: row.freq,
          last_run_at: null,
        };
        const { error: upErr } = await supabase.from('scraper_config').upsert(row, { onConflict: 'id' });
        if (upErr) console.error('建立預設 scraper_config 失敗', upErr);
        else console.log('[scraper_config] 已建立預設列', s.id);
      }
    }
  } catch (e) {
    console.warn('讀取 scraper_config 失敗，使用預設', e.message || e);
    for (const s of SCRAPERS) {
      if (!remoteSettings[s.id]) {
        remoteSettings[s.id] = {
          enabled: s.defaultEnabled ?? true,
          freq: s.defaultFreq ?? '23h',
          last_run_at: null,
        };
      }
    }
  }
}

function getScraperSetting(id) {
  const def = SCRAPERS.find((x) => x.id === id);
  const r = remoteSettings[id];
  return {
    enabled: r?.enabled ?? def?.defaultEnabled ?? true,
    freq: r?.freq ?? def?.defaultFreq ?? '23h',
    last_run_at: r?.last_run_at ?? null,
  };
}

function setMetaHint(msg, isError = false) {
  const el = $('meta');
  if (!el) return;
  el.dataset.prev = el.dataset.prev || el.textContent;
  el.textContent = msg;
  el.style.color = isError ? 'var(--danger, #dc2626)' : '';
  clearTimeout(setMetaHint._t);
  setMetaHint._t = setTimeout(() => {
    el.textContent = el.dataset.prev || el.textContent;
    el.style.color = '';
  }, 4000);
}

async function setScraperSetting(id, patch) {
  // 明顯錯誤：還沒換 anon key
  if (!SUPABASE_ANON_KEY || SUPABASE_ANON_KEY === 'YOUR_SUPABASE_ANON_KEY') {
    alert(
      '尚未設定 SUPABASE_ANON_KEY。\n請打開 app.js，把 YOUR_SUPABASE_ANON_KEY 換成 Supabase Project Settings → API → anon public key。'
    );
    return;
  }

  const cur = getScraperSetting(id);
  const next = {
    id,
    enabled: patch.enabled !== undefined ? !!patch.enabled : cur.enabled,
    freq: patch.freq !== undefined ? patch.freq : cur.freq,
    last_run_at: cur.last_run_at,
  };
  remoteSettings[id] = {
    enabled: next.enabled,
    freq: next.freq,
    last_run_at: next.last_run_at,
  };
  renderDash();
  setMetaHint(`儲存 ${id} 設定中…`);

  try {
    // 用 upsert；只寫 enabled/freq，不動 last_run_at
    const { data, error } = await supabase
      .from('scraper_config')
      .upsert(
        {
          id: next.id,
          enabled: next.enabled,
          freq: next.freq,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'id' }
      )
      .select('id, enabled, freq, last_run_at, updated_at')
      .single();

    if (error) throw error;

    if (data) {
      remoteSettings[id] = {
        enabled: !!data.enabled,
        freq: data.freq || next.freq,
        last_run_at: data.last_run_at || null,
      };
    }
    console.log('[scraper_config] 已寫入', data || next);
    setMetaHint(`已同步到 Supabase：${id} → ${next.enabled ? '開' : '關'} / ${next.freq}`);
    renderDash();
  } catch (e) {
    console.error('寫入 scraper_config 失敗', e);
    const msg = e?.message || e?.error_description || String(e);
    setMetaHint('寫入失敗：' + msg, true);
    alert(
      '設定寫入 Supabase 失敗：\n' +
        msg +
        '\n\n請檢查：\n' +
        '1. app.js 的 SUPABASE_ANON_KEY 是否正確\n' +
        '2. 是否已建立 scraper_config 表\n' +
        '3. RLS policy 是否允許 anon INSERT/UPDATE\n' +
        '4. 瀏覽器 Console 有無 CORS / 401 錯誤'
    );
  }
}


// ========== DCFever watch keywords ==========
async function fetchMarketWatches() {
  try {
    const { data, error } = await supabase
      .from('carousell_watch')
      .select('id, keyword, price_min, price_max, category, enabled')
      .order('created_at', { ascending: true });
    if (error) throw error;
    marketWatches = data || [];
  } catch (e) {
    console.warn('讀取監控關鍵字失敗', e.message || e);
    marketWatches = [];
  }
}

async function addMarketWatch(keyword, priceMin, priceMax, category) {
  keyword = (keyword || '').trim();
  if (!keyword) return alert('請輸入關鍵字');
  const row = {
    keyword,
    price_min: priceMin === '' || priceMin == null ? null : Number(priceMin),
    price_max: priceMax === '' || priceMax == null ? null : Number(priceMax),
    category: category || 'all',
    enabled: true,
  };
  const { data, error } = await supabase.from('carousell_watch').insert(row).select().single();
  if (error) {
    alert('新增失敗：' + error.message);
    return;
  }
  marketWatches.push(data);
  setMetaHint('已新增關鍵字：' + keyword);
  renderDash();
}

async function removeMarketWatch(id) {
  const { error } = await supabase.from('carousell_watch').delete().eq('id', id);
  if (error) {
    alert('刪除失敗：' + error.message);
    return;
  }
  marketWatches = marketWatches.filter((w) => w.id !== id);
  setMetaHint('已刪除關鍵字');
  renderDash();
}

async function toggleMarketWatch(id, enabled) {
  const { error } = await supabase.from('carousell_watch').update({ enabled }).eq('id', id);
  if (error) {
    alert('更新失敗：' + error.message);
    return;
  }
  const w = marketWatches.find((x) => x.id === id);
  if (w) w.enabled = enabled;
  renderDash();
}

function renderWatchPanel() {
  const rows = marketWatches
    .map(
      (w) => `
    <div class="watch-row">
      <label class="toggle" title="啟用此關鍵字">
        <input type="checkbox" data-watch-toggle="${w.id}" ${w.enabled ? 'checked' : ''}>
        <span></span>
      </label>
      <span class="watch-kw">${(w.keyword || '').replace(/</g, '&lt;')}</span>
      <span class="watch-cat">${catLabel(w.category || 'all')}</span>
      <span class="watch-price">HK$${w.price_min ?? '—'} – ${w.price_max ?? '—'}</span>
      <button type="button" class="ghost" data-watch-del="${w.id}">刪</button>
    </div>`
    )
    .join('');

  const catOpts = DCFEVER_CATEGORIES.map(
    (c) => `<option value="${c.id}">${c.label}</option>`
  ).join('');

  return `
    <div class="watch-panel">
      <div class="watch-title">監控關鍵字（每項最多檢查兩頁最新結果）</div>
      ${rows || '<div class="meta">尚未新增關鍵字</div>'}
      <div class="watch-form">
        <input id="cw-kw" type="text" placeholder="關鍵字 例如 iPhone 15" maxlength="80">
        <select id="cw-cat">${catOpts}</select>
        <input id="cw-min" type="number" placeholder="最低價" min="0" step="1">
        <input id="cw-max" type="number" placeholder="最高價" min="0" step="1">
        <button type="button" class="pri" id="cw-add">新增</button>
      </div>
    </div>`;
}


// 資料快取
const cache = {}; // id -> { updatedAt, items, sections? }

function fmtTime(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('zh-HK', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function nextDueLabel(st) {
  if (!st.enabled) return '已停用';
  if (!st.last_run_at) return '下次 Actions 觸發時會跑';
  const opt = FREQ_OPTIONS.find((f) => f.value === st.freq);
  const ms = opt?.ms ?? 23 * 3600 * 1000;
  const due = new Date(new Date(st.last_run_at).getTime() + ms);
  const now = Date.now();
  if (due.getTime() <= now) return '已到期，等下次 Actions';
  return '預計 ' + fmtTime(due.toISOString());
}

async function loadScraperData(scraper) {
  try {
    const r = await fetch(scraper.dataUrl + '?t=' + Date.now());
    if (!r.ok) throw new Error(r.status);
    const d = await r.json();
    cache[scraper.id] = {
      updatedAt: d.updatedAt || null,
      items: d.items || [],
      sections: d.sections || [],
    };
  } catch {
    cache[scraper.id] = { updatedAt: null, items: [], error: true };
  }
}

function renderDash() {
  const html = SCRAPERS.map((s) => {
    const st = getScraperSetting(s.id);
    const data = cache[s.id] || {};
    const count = data.items?.length ?? 0;
    const badge = st.enabled
      ? '<span class="badge on">啟用</span>'
      : '<span class="badge off">停用</span>';
    const freqLabel = FREQ_OPTIONS.find((f) => f.value === st.freq)?.label || st.freq;

    return `
      <article class="scraper-card" data-id="${s.id}">
        <div class="top">
          <div>
            <h2>${s.name}</h2>
            <div class="meta">${s.desc || ''}</div>
          </div>
          ${badge}
        </div>
        <div class="stats">
          <div>項目：<strong>${data.error ? '載入失敗' : count}</strong></div>
          <div>資料更新：<strong>${fmtTime(data.updatedAt)}</strong></div>
          <div>頻率：<strong>${freqLabel}</strong></div>
          <div>上次爬取：<strong>${fmtTime(st.last_run_at)}</strong></div>
          <div style="grid-column:1/-1">下次：<strong>${nextDueLabel(st)}</strong></div>
        </div>
        <div class="controls">
          <label>
            <span class="toggle">
              <input type="checkbox" data-toggle="${s.id}" ${st.enabled ? 'checked' : ''}>
              <span></span>
            </span>
            開關
          </label>
          <label>
            頻率
            <select data-freq="${s.id}">
              ${FREQ_OPTIONS.map(
                (f) =>
                  `<option value="${f.value}" ${f.value === st.freq ? 'selected' : ''}>${f.label}</option>`
              ).join('')}
            </select>
          </label>
          <button data-view="${s.id}" class="pri">查看列表</button>
        </div>
        ${s.hasWatches ? renderWatchPanel() : ''}
      </article>
    `;
  }).join('');

  $('dash').innerHTML = html || '<div class="empty">尚未設定任何爬蟲</div>';

  $('dash').querySelectorAll('[data-toggle]').forEach((el) => {
    el.onchange = () => setScraperSetting(el.dataset.toggle, { enabled: el.checked });
  });
  $('dash').querySelectorAll('[data-freq]').forEach((el) => {
    el.onchange = () => setScraperSetting(el.dataset.freq, { freq: el.value });
  });
  $('dash').querySelectorAll('[data-view]').forEach((el) => {
    el.onclick = () => openList(el.dataset.view);
  });

  // DCFever market watches
  const addBtn = $('cw-add');
  if (addBtn) {
    addBtn.onclick = () =>
      addMarketWatch($('cw-kw').value, $('cw-min').value, $('cw-max').value, $('cw-cat')?.value || 'all').then(() => {
        if ($('cw-kw')) $('cw-kw').value = '';
        if ($('cw-min')) $('cw-min').value = '';
        if ($('cw-max')) $('cw-max').value = '';
      });
  }
  $('dash').querySelectorAll('[data-watch-del]').forEach((el) => {
    el.onclick = () => {
      if (confirm('刪除此關鍵字？')) removeMarketWatch(el.dataset.watchDel);
    };
  });
  $('dash').querySelectorAll('[data-watch-toggle]').forEach((el) => {
    el.onchange = () => toggleMarketWatch(el.dataset.watchToggle, el.checked);
  });
}

let currentListId = null;

function openList(id) {
  currentListId = id;
  const s = SCRAPERS.find((x) => x.id === id);
  $('list-title').textContent = s?.name || id;
  document.body.classList.add('show-list');
  $('q').value = '';
  renderList();
}

function closeList() {
  currentListId = null;
  document.body.classList.remove('show-list');
}

function renderList() {
  if (!currentListId) return;
  const data = cache[currentListId] || { items: [] };
  const kw = $('q').value.trim().toLowerCase();
  const rows = (data.items || [])
    .map((it, i) => ({ ...it, rank: i + 1 }))
    .filter((it) => !kw || (it.title || '').toLowerCase().includes(kw));

  if (!rows.length) {
    $('list').innerHTML = `<div class="empty">${data.error ? '載入失敗' : '沒有結果'}</div>`;
    return;
  }

  $('list').innerHTML = rows
    .map((it) => {
      const title = (it.title || '').replace(/</g, '&lt;');
      const img = it.image
        ? `<img loading="lazy" referrerpolicy="no-referrer" src="${it.image}" alt="">`
        : `<div style="aspect-ratio:2/3;display:grid;place-items:center;color:var(--mut);font-size:12px">無圖</div>`;
      const priceLine = it.priceText || (it.price != null ? 'HK$' + it.price : '');
      return `
        <a class="item" href="${it.url || '#'}" target="_blank" rel="noopener">
          <div class="wrap">${img}<span class="rank">#${it.rank}</span></div>
          <span class="title">${title}${priceLine ? `<small class="price-tag">${priceLine.replace(/</g, '')}</small>` : ''}</span>
        </a>`;
    })
    .join('');
}

async function loadAll() {
  $('meta').textContent = '載入中…';
  await fetchAllSettings();
  await fetchMarketWatches();
  await Promise.all(SCRAPERS.map(loadScraperData));
  const total = SCRAPERS.reduce((n, s) => n + (cache[s.id]?.items?.length || 0), 0);
  const times = SCRAPERS.map((s) => cache[s.id]?.updatedAt).filter(Boolean);
  const latest = times.length ? times.sort().slice(-1)[0] : null;
  $('meta').textContent = `共 ${SCRAPERS.length} 個來源 · ${total} 項 · 最新更新 ${fmtTime(latest)}`;
  renderDash();
  if (currentListId) renderList();
}

// ========== Push ==========
function b64ToU8(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

function isIos() {
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

async function enablePush() {
  const tip = $('ios-tip');
  tip.hidden = !isIos();

  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    alert('此瀏覽器不支援 Web Push。\niPhone 請用 Safari 並先「加入主畫面」(iOS 16.4+)。');
    return;
  }

  if (
    isIos() &&
    !window.navigator.standalone &&
    !window.matchMedia('(display-mode: standalone)').matches
  ) {
    $('dlg-msg').innerHTML =
      '請先把本站<strong>加入主畫面</strong>，再從主畫面圖示開啟，然後按「開啟通知」。';
    $('sub').value = '';
    $('dlg').showModal();
    return;
  }

  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    alert('未允許通知權限');
    return;
  }

  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: b64ToU8(VAPID_PUBLIC_KEY),
    });
  }

  const json = sub.toJSON();

  const { error } = await supabase.from('push_sub').upsert(
    {
      endpoint: json.endpoint,
      p256dh: json.keys.p256dh,
      auth: json.keys.auth,
    },
    { onConflict: 'endpoint' }
  );

  $('sub').value = JSON.stringify(json, null, 2);

  if (error) {
    console.error(error);
    $('dlg').querySelector('h3').textContent = '寫入 Supabase 失敗';
    $('dlg-msg').innerHTML =
      `錯誤：${error.message}<br>請確認已建立 <code>push_sub</code> 表並設 UNIQUE(endpoint)，以及 RLS 允許 anon upsert。`;
  } else {
    $('dlg').querySelector('h3').textContent = '推播訂閱成功';
    $('dlg-msg').innerHTML =
      'Subscription 已寫入 <code>push_sub</code>。<br>下方 JSON 僅作備援。';
  }
  $('dlg').showModal();
}

// ========== 事件 ==========
$('q').addEventListener('input', renderList);
$('reload').onclick = loadAll;
$('back').onclick = closeList;
$('push').onclick = () => enablePush().catch((e) => alert('訂閱失敗: ' + e.message));
$('copy').onclick = async () => {
  await navigator.clipboard.writeText($('sub').value);
  $('copy').textContent = '已複製';
  setTimeout(() => ($('copy').textContent = '複製'), 1500);
};
$('close').onclick = () => $('dlg').close();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(console.error);
}

loadAll();
