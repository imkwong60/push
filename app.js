// VAPID 公鑰可公開;私鑰絕不可放在前端
const VAPID_PUBLIC_KEY = 'BNtUxRU1oQ_pfnfos06sCxB-wXRAXzd0NuNIm26mv7NQWpAbE8KwBTsBmRQowb1lE-aPVUQ6GiYzVb_F__u30Do';

const $ = (id) => document.getElementById(id);
let items = [];

function render() {
  const kw = $('q').value.trim().toLowerCase();
  const rows = items.map((it, i) => ({ ...it, rank: i + 1 }))
    .filter((it) => !kw || it.title.toLowerCase().includes(kw));
  $('list').innerHTML = rows.length ? rows.map((it) => `
    <a class="card" href="${it.url}" target="_blank" rel="noopener">
      <div class="wrap"><img loading="lazy" referrerpolicy="no-referrer" src="${it.image}" alt=""><span class="rank">#${it.rank}</span></div>
      <span>${it.title.replace(/</g, '&lt;')}</span>
    </a>`).join('') : '<div class="empty">沒有結果</div>';
}

async function load() {
  try {
    const r = await fetch('data/dramas.json?t=' + Date.now());
    const d = await r.json();
    items = d.items || [];
    $('meta').textContent = `共 ${items.length} 套 · 更新於 ${new Date(d.updatedAt).toLocaleString('zh-HK')}`;
  } catch {
    $('meta').textContent = '載入失敗(可能尚未執行爬蟲)';
  }
  render();
}

function b64ToU8(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

async function enablePush() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    return alert('此瀏覽器不支援推播。iOS 請先「加入主畫面」(iOS 16.4+)。');
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') return alert('未允許通知權限');
  const reg = await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription()) ||
    await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToU8(VAPID_PUBLIC_KEY) });
  $('sub').value = JSON.stringify(sub.toJSON(), null, 2);
  $('dlg').showModal();
}

$('q').addEventListener('input', render);
$('reload').onclick = load;
$('push').onclick = () => enablePush().catch((e) => alert('訂閱失敗:' + e.message));
$('copy').onclick = async () => { await navigator.clipboard.writeText($('sub').value); $('copy').textContent = '已複製'; };
$('close').onclick = () => $('dlg').close();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
load();
