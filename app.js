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
    defaultFreq: '23h', // 對應現有 workflow
  },
  // 之後可加：
  // { id: 'viutv', name: 'ViuTV 外購劇', dataUrl: 'docs/data/dramas.json', ... }
];

const FREQ_OPTIONS = [
  { value: '1h', label: '每小時' },
  { value: '6h', label: '每 6 小時' },
  { value: '12h', label: '每 12 小時' },
  { value: '23h', label: '約每天' },
  { value: '3d', label: '每 3 天' },
  { value: '7d', label: '每 7 天' },
];

// 本機設定（開關 + 頻率）
const SETTINGS_KEY = 'scraper_settings_v1';
function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
  } catch {
    return {};
  }
}
function saveSettings(s) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
}
function getScraperSetting(id) {
  const all = loadSettings();
  const def = SCRAPERS.find((x) => x.id === id);
  return {
    enabled: all[id]?.enabled ?? def?.defaultEnabled ?? true,
    freq: all[id]?.freq ?? def?.defaultFreq ?? '23h',
  };
}
function setScraperSetting(id, patch) {
  const all = loadSettings();
  all[id] = { ...getScraperSetting(id), ...patch };
  saveSettings(all);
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
          <div>更新：<strong>${fmtTime(data.updatedAt)}</strong></div>
          <div>頻率：<strong>${freqLabel}</strong></div>
          <div>來源：<strong>${s.id}</strong></div>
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
      </article>
    `;
  }).join('');

  $('dash').innerHTML = html || '<div class="empty">尚未設定任何爬蟲</div>';

  // bind
  $('dash').querySelectorAll('[data-toggle]').forEach((el) => {
    el.onchange = () => {
      setScraperSetting(el.dataset.toggle, { enabled: el.checked });
      renderDash();
    };
  });
  $('dash').querySelectorAll('[data-freq]').forEach((el) => {
    el.onchange = () => {
      setScraperSetting(el.dataset.freq, { freq: el.value });
      renderDash();
    };
  });
  $('dash').querySelectorAll('[data-view]').forEach((el) => {
    el.onclick = () => openList(el.dataset.view);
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
      return `
        <a class="item" href="${it.url || '#'}" target="_blank" rel="noopener">
          <div class="wrap">${img}<span class="rank">#${it.rank}</span></div>
          <span class="title">${title}</span>
        </a>`;
    })
    .join('');
}

async function loadAll() {
  $('meta').textContent = '載入中…';
  await Promise.all(SCRAPERS.map(loadScraperData));
  const total = SCRAPERS.reduce((n, s) => n + (cache[s.id]?.items?.length || 0), 0);
  const times = SCRAPERS.map((s) => cache[s.id]?.updatedAt).filter(Boolean);
  const latest = times.length
    ? times.sort().slice(-1)[0]
    : null;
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
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

async function enablePush() {
  const tip = $('ios-tip');
  tip.hidden = !isIos();

  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    alert('此瀏覽器不支援 Web Push。\niPhone 請用 Safari 並先「加入主畫面」(iOS 16.4+)。');
    return;
  }

  // iOS 必須在 standalone（主畫面）模式才可靠
  if (isIos() && !window.navigator.standalone && !window.matchMedia('(display-mode: standalone)').matches) {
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

  // 寫入新表 push_sub（minimal: endpoint, p256dh, auth）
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
