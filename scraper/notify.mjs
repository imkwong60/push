import webpush from 'web-push';
import fs from 'node:fs';

const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT, PUSH_SUBSCRIPTIONS } = process.env;
if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY || !PUSH_SUBSCRIPTIONS) {
  console.log('未設定 VAPID / PUSH_SUBSCRIPTIONS,略過推播');
  process.exit(0);
}
if (!fs.existsSync('.new-items.json')) process.exit(0);
const fresh = JSON.parse(fs.readFileSync('.new-items.json', 'utf8'));
if (!fresh.length) { console.log('沒有新節目'); process.exit(0); }

webpush.setVapidDetails(VAPID_SUBJECT || 'mailto:you@example.com', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

let subs = [];
try {
  const parsed = JSON.parse(PUSH_SUBSCRIPTIONS);
  subs = Array.isArray(parsed) ? parsed : [parsed];
} catch { console.error('PUSH_SUBSCRIPTIONS 不是有效 JSON'); process.exit(1); }

const payload = JSON.stringify({
  title: `ViuTV 外購劇新增 ${fresh.length} 套`,
  body: fresh.slice(0, 5).map((i) => i.title).join('、') + (fresh.length > 5 ? '…' : ''),
  url: fresh.length === 1 ? fresh[0].url : './',
  icon: './icons/icon-192.png',
});

for (const sub of subs) {
  try {
    await webpush.sendNotification(sub, payload);
    console.log('已推播:', sub.endpoint.slice(0, 50) + '…');
  } catch (e) {
    console.error('推播失敗', e.statusCode, e.body || e.message);
    if (e.statusCode === 404 || e.statusCode === 410) console.error('→ 此訂閱已失效,請從 Secret 移除');
  }
}
