import webpush from 'web-push';

const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT, PUSH_SUBSCRIPTIONS } = process.env;

if (!VAPID_PUBLIC_KEY) { console.error('缺少 Variable: VAPID_PUBLIC_KEY'); process.exit(1); }
if (!VAPID_PRIVATE_KEY) { console.error('缺少 Secret: VAPID_PRIVATE_KEY'); process.exit(1); }
if (!PUSH_SUBSCRIPTIONS) { console.error('缺少 Secret: PUSH_SUBSCRIPTIONS'); process.exit(1); }

const subject = VAPID_SUBJECT || 'mailto:test@gmail.com';
console.log('VAPID_SUBJECT =', subject);
webpush.setVapidDetails(subject, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

let subs;
try {
  const parsed = JSON.parse(PUSH_SUBSCRIPTIONS);
  subs = Array.isArray(parsed) ? parsed : [parsed];
} catch (e) {
  console.error('PUSH_SUBSCRIPTIONS 不是有效 JSON:', e.message);
  process.exit(1);
}
console.log('訂閱數量:', subs.length);

const payload = JSON.stringify({
  title: 'ViuTV 測試推播',
  body: '收到這則通知,代表推播設定成功 ✅',
  url: './',
});

let failed = false;
for (const sub of subs) {
  const host = new URL(sub.endpoint).host;
  try {
    const res = await webpush.sendNotification(sub, payload);
    console.log('已送出到', host, '狀態', res.statusCode);
  } catch (e) {
    failed = true;
    console.error('失敗', host, '狀態', e.statusCode, e.body || e.message);
  }
}
if (failed) process.exit(1);
