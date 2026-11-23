// Web Push via the home server. The server sends a notification when a timer phase ends.
// On iPhone (Home Screen app, iOS 16.4+) those notifications are mirrored to Apple Watch,
// which taps your wrist even while the phone is locked in your pocket.
import { api, serverHealth } from './api.js';

const SUB_KEY = 'bn.pushSub';
const ls = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* ignore */ } },
};

const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

function b64ToUint8(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** Describes what is needed for wrist/phone alerts on this device. */
export async function pushStatus() {
  const server = await serverHealth();
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const checks = [
    { ok: !!server, label: 'Running from your home server' },
    { ok: window.isSecureContext, label: 'Opened over HTTPS (e.g. Tailscale)' },
  ];
  if (isIOS) checks.push({ ok: isStandalone(), label: 'Added to Home Screen (Share → Add to Home Screen)' });
  checks.push({ ok: supported, label: 'Browser supports push notifications' });
  const enabled = !!ls.get(SUB_KEY) && supported && Notification.permission === 'granted';
  return { checks, ready: checks.every((c) => c.ok), enabled, isIOS, permission: supported ? Notification.permission : 'unsupported' };
}

export const pushEnabled = () => !!ls.get(SUB_KEY) && 'Notification' in window && Notification.permission === 'granted';

export async function enablePush() {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('Notifications were not allowed. You can change this in Settings.');
  const reg = await navigator.serviceWorker.ready;
  const { publicKey } = await api('api/push/key');
  let sub = await reg.pushManager.getSubscription();
  if (sub && ls.get('bn.pushKey') !== publicKey) { await sub.unsubscribe(); sub = null; }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToUint8(publicKey) });
  const { id } = await api('api/push/subscribe', { subscription: sub.toJSON(), label: navigator.userAgent.slice(0, 120) });
  ls.set(SUB_KEY, id);
  ls.set('bn.pushKey', publicKey);
  return id;
}

export async function disablePush() {
  const id = ls.get(SUB_KEY);
  ls.set(SUB_KEY, null);
  try {
    const reg = await navigator.serviceWorker.ready;
    await (await reg.pushManager.getSubscription())?.unsubscribe();
    if (id) await api('api/push/unsubscribe', { subId: id });
  } catch { /* ignore */ }
}

/** Replace this device's pending alerts with `jobs` ([{ delay, title, body }]). */
export function schedulePush(jobs) {
  const subId = ls.get(SUB_KEY);
  if (!subId || !pushEnabled()) return;
  api('api/push/schedule', { subId, jobs }).catch((err) => {
    if (/404/.test(err.message)) ls.set(SUB_KEY, null); // server forgot us; user can re-enable
  });
}

export function cancelPush() {
  const subId = ls.get(SUB_KEY);
  if (subId) api('api/push/cancel', { subId }).catch(() => {});
}
