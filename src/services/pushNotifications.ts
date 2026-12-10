import { auth } from '../firebase';
import type { PushSubscriptionRecord, ReminderItem } from '../types/reminder';
import {
  listClientPushSubscriptions,
  removeClientPushSubscription,
  upsertClientPushSubscription,
} from './firestoreSync';

const PUSH_ENABLED_KEY = 'oopsie_push_enabled_v1';
const PUSH_SUBSCRIPTION_KEY = 'oopsie_push_subscription_v1';
const PUSH_STATE_EVENT = 'oopsie-push-state-changed';
const DEV_PUSH_SW_URL = '/push-sw.js';

export interface StoredPushSubscriptionInfo {
  subscriptionId: string;
  endpoint: string;
  subscribedAt: string;
}

export interface PushEnableResult {
  supported: boolean;
  granted: boolean;
  permission: NotificationPermission | 'unsupported';
  subscribed: boolean;
  iosHomeScreenRequired?: boolean;
  error?: string;
}

export interface ServerPushTestResult {
  ok: boolean;
  deviceCount: number;
  sentCount: number;
  removedCount: number;
  failedCount: number;
  code?: string;
  error?: string;
}

function notifyPushStateChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(PUSH_STATE_EVENT));
  }
}

export function subscribeToPushState(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(PUSH_STATE_EVENT, listener);
  return () => window.removeEventListener(PUSH_STATE_EVENT, listener);
}

export function isIOSDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return (
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

export function isStandaloneMode(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    nav.standalone === true
  );
}

export function isIOSHomeScreenRequired(): boolean {
  return isIOSDevice() && !isStandaloneMode();
}

export function isPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'Notification' in window &&
    'serviceWorker' in navigator
  );
}

export function isWebPushSupported(): boolean {
  return isPushSupported() && 'PushManager' in window;
}

export function isNotificationTriggerSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'Notification' in window &&
    'showTrigger' in Notification.prototype
  );
}

export function isEmbeddedIframe(): boolean {
  try {
    return typeof window !== 'undefined' && window.self !== window.top;
  } catch {
    return true;
  }
}

export function getNotificationPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  return Notification.permission;
}

export function isPushEnabled(): boolean {
  const permission = getNotificationPermission();
  if (permission === 'denied' || permission === 'unsupported') return false;
  try {
    const raw = localStorage.getItem(PUSH_ENABLED_KEY);
    if (raw === '0') return false;
    if (raw === '1') return permission === 'granted';
    return permission === 'granted';
  } catch {
    return permission === 'granted';
  }
}

export function setPushEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(PUSH_ENABLED_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore storage errors in private mode
  }
  notifyPushStateChanged();
}

export function getStoredPushSubscriptionInfo(): StoredPushSubscriptionInfo | null {
  try {
    const raw = localStorage.getItem(PUSH_SUBSCRIPTION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredPushSubscriptionInfo;
    if (parsed && typeof parsed.endpoint === 'string') return parsed;
    return null;
  } catch {
    return null;
  }
}

function setStoredPushSubscriptionInfo(info: StoredPushSubscriptionInfo | null): void {
  try {
    if (!info) {
      localStorage.removeItem(PUSH_SUBSCRIPTION_KEY);
    } else {
      localStorage.setItem(PUSH_SUBSCRIPTION_KEY, JSON.stringify(info));
    }
  } catch {
    // Ignore storage restrictions
  }
  notifyPushStateChanged();
}

export async function computeSubscriptionIdFromEndpoint(endpoint: string): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const bytes = new TextEncoder().encode(endpoint);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const hex = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    return `sub_${hex.slice(0, 28)}`;
  }
  let hash = 2166136261;
  for (let i = 0; i < endpoint.length; i++) {
    hash ^= endpoint.charCodeAt(i);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return `sub_${(hash >>> 0).toString(16)}`;
}

export function getDevicePushMetadata(): {
  deviceLabel: string;
  platform: 'android' | 'ios' | 'desktop' | 'web';
  userAgent: string;
} {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  let platform: 'android' | 'ios' | 'desktop' | 'web' = 'web';
  let osLabel = 'Browser';
  let browserLabel = 'Web';

  if (isIOSDevice()) {
    platform = 'ios';
    osLabel = isStandaloneMode() ? 'iPhone/iPad PWA' : 'iPhone/iPad';
    browserLabel = /CriOS/i.test(ua) ? 'Chrome' : 'Safari';
  } else if (/Android/i.test(ua)) {
    platform = 'android';
    osLabel = isStandaloneMode() ? 'Android App' : 'Android';
    browserLabel = /EdgA/i.test(ua) ? 'Edge' : /Firefox/i.test(ua) ? 'Firefox' : 'Chrome';
  } else if (/Macintosh|Windows|Linux|CrOS/i.test(ua)) {
    platform = 'desktop';
    osLabel = /Macintosh/i.test(ua)
      ? 'macOS'
      : /Windows/i.test(ua)
        ? 'Windows'
        : /CrOS/i.test(ua)
          ? 'ChromeOS'
          : 'Linux';
    browserLabel = /Edg/i.test(ua)
      ? 'Edge'
      : /Firefox/i.test(ua)
        ? 'Firefox'
        : /Chrome/i.test(ua)
          ? 'Chrome'
          : /Safari/i.test(ua)
            ? 'Safari'
            : 'Browser';
  }

  return {
    deviceLabel: `${browserLabel} on ${osLabel}`.slice(0, 120),
    platform,
    userAgent: ua.slice(0, 256),
  };
}

let cachedVapidPublicKey: string | null = null;

export async function fetchVapidPublicKey(): Promise<string | null> {
  const envKey = (import.meta.env.VITE_VAPID_PUBLIC_KEY || '').trim();
  if (envKey) return envKey;
  if (cachedVapidPublicKey) return cachedVapidPublicKey;

  try {
    const res = await fetch('/api/push/config', { method: 'GET' });
    if (!res.ok) return null;
    const data = (await res.json()) as { publicKey?: string | null };
    if (typeof data.publicKey === 'string' && data.publicKey.trim()) {
      cachedVapidPublicKey = data.publicKey.trim();
      return cachedVapidPublicKey;
    }
    return null;
  } catch {
    return null;
  }
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function arrayBufferToBase64Url(buf: ArrayBuffer | null): string {
  if (!buf) return '';
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function extractSubscriptionKeys(sub: PushSubscription): { p256dh: string; auth: string } | null {
  const json = typeof sub.toJSON === 'function' ? sub.toJSON() : null;
  const p256dh = json?.keys?.p256dh || arrayBufferToBase64Url(sub.getKey('p256dh'));
  const auth = json?.keys?.auth || arrayBufferToBase64Url(sub.getKey('auth'));
  if (!p256dh || !auth) return null;
  return { p256dh, auth };
}

async function waitForActiveWorker(
  reg: ServiceWorkerRegistration,
  timeoutMs = 4500
): Promise<ServiceWorkerRegistration> {
  if (reg.active) return reg;

  const pending = reg.installing || reg.waiting;
  if (!pending) return reg;

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      pending.removeEventListener('statechange', onStateChange);
      resolve();
    };
    const onStateChange = () => {
      if (reg.active || pending.state === 'activated' || pending.state === 'redundant') {
        finish();
      }
    };
    const timer = window.setTimeout(finish, timeoutMs);
    pending.addEventListener('statechange', onStateChange);
    onStateChange();
  });

  return reg;
}

export async function getActivePushRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }

  try {
    const existing = await navigator.serviceWorker.getRegistration('/');
    if (existing) {
      return await waitForActiveWorker(existing);
    }

    const swUrl = import.meta.env.DEV ? DEV_PUSH_SW_URL : '/sw.js';
    const registered = await navigator.serviceWorker.register(swUrl, { scope: '/' });
    return await waitForActiveWorker(registered);
  } catch {
    try {
      const ready = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 2000)),
      ]);
      return ready;
    } catch {
      return null;
    }
  }
}

async function persistSubscriptionToBackendAndFirestore(
  subscription: PushSubscription,
  uid?: string
): Promise<void> {
  const keys = extractSubscriptionKeys(subscription);
  if (!keys) return;
  const subscriptionId = await computeSubscriptionIdFromEndpoint(subscription.endpoint);
  const meta = getDevicePushMetadata();

  setStoredPushSubscriptionInfo({
    subscriptionId,
    endpoint: subscription.endpoint,
    subscribedAt: new Date().toISOString(),
  });

  const resolvedUid = uid || auth.currentUser?.uid;
  if (!resolvedUid) return;

  // Store directly in Firestore under user-owned subcollection
  await upsertClientPushSubscription(resolvedUid, {
    subscriptionId,
    endpoint: subscription.endpoint,
    keys,
    deviceLabel: meta.deviceLabel,
    platform: meta.platform,
    userAgent: meta.userAgent,
    enabled: true,
  }).catch(() => {});

  // Also register via server endpoint when Admin SDK is available
  try {
    const user = auth.currentUser;
    if (!user) return;
    const idToken = await user.getIdToken();
    await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        endpoint: subscription.endpoint,
        keys,
        deviceLabel: meta.deviceLabel,
        platform: meta.platform,
        userAgent: meta.userAgent,
      }),
    });
  } catch {
    // Firestore client write above already persisted the subscription safely
  }
}

export async function syncPushSubscription(
  registration?: ServiceWorkerRegistration | null,
  uid?: string
): Promise<boolean> {
  if (!isWebPushSupported() || getNotificationPermission() !== 'granted') {
    return false;
  }
  const reg = registration ?? (await getActivePushRegistration());
  if (!reg || !reg.pushManager) return false;

  try {
    const vapidKey = await fetchVapidPublicKey();
    let subscription = await reg.pushManager.getSubscription();

    if (!subscription) {
      if (!vapidKey) {
        return false;
      }
      const applicationServerKey = urlBase64ToUint8Array(vapidKey) as BufferSource;
      subscription = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
    }

    await persistSubscriptionToBackendAndFirestore(subscription, uid);
    return true;
  } catch {
    return false;
  }
}

export async function enablePushNotifications(uid?: string): Promise<PushEnableResult> {
  if (isIOSHomeScreenRequired()) {
    return {
      supported: false,
      granted: false,
      permission: 'unsupported',
      subscribed: false,
      iosHomeScreenRequired: true,
      error:
        'On iPhone/iPad (iOS 16.4+), tap Share -> Add to Home Screen, open Oopsie from your Home Screen icon, then tap Enable Notifications.',
    };
  }

  if (typeof window === 'undefined' || !('Notification' in window)) {
    return {
      supported: false,
      granted: false,
      permission: 'unsupported',
      subscribed: false,
      error: 'Push notifications are not supported by this browser.',
    };
  }

  let permission = Notification.permission;
  if (permission === 'default') {
    try {
      permission = await Notification.requestPermission();
    } catch {
      permission = Notification.permission;
    }
  }

  if (permission !== 'granted') {
    setPushEnabled(false);
    const inIframe = isEmbeddedIframe();
    return {
      supported: true,
      granted: false,
      permission,
      subscribed: false,
      error:
        permission === 'denied'
          ? inIframe
            ? 'Notifications are blocked inside this preview frame. Open Oopsie in a full browser tab and allow Notifications.'
            : 'Notifications are blocked in your browser site settings.'
          : inIframe
            ? 'Browser blocked the notification prompt inside this preview frame. Open Oopsie in a full browser tab to enable OS push notifications.'
            : 'Notification permission was dismissed.',
    };
  }

  setPushEnabled(true);
  const reg = await getActivePushRegistration();
  const subscribed = await syncPushSubscription(reg, uid);
  notifyPushStateChanged();

  return {
    supported: true,
    granted: true,
    permission,
    subscribed,
  };
}

export async function disablePushNotifications(uid?: string): Promise<void> {
  setPushEnabled(false);
  const stored = getStoredPushSubscriptionInfo();
  let endpoint = stored?.endpoint || '';
  let subscriptionId = stored?.subscriptionId || '';

  try {
    const reg = await getActivePushRegistration();
    const existing = await reg?.pushManager?.getSubscription();
    if (existing) {
      endpoint = existing.endpoint;
      subscriptionId = await computeSubscriptionIdFromEndpoint(existing.endpoint);
      await existing.unsubscribe();
    }
  } catch {
    // Ignore unsubscribe failure
  }

  const resolvedUid = uid || auth.currentUser?.uid;
  if (resolvedUid && subscriptionId) {
    await removeClientPushSubscription(resolvedUid, subscriptionId).catch(() => {});
  }

  if (auth.currentUser && (subscriptionId || endpoint)) {
    try {
      const idToken = await auth.currentUser.getIdToken();
      await fetch('/api/push/unsubscribe', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ subscriptionId, endpoint }),
      });
    } catch {
      // Best-effort server cleanup
    }
  }

  setStoredPushSubscriptionInfo(null);
}

export async function listRegisteredPushDevices(
  uid: string
): Promise<PushSubscriptionRecord[]> {
  try {
    return await listClientPushSubscriptions(uid);
  } catch {
    try {
      const user = auth.currentUser;
      if (!user) return [];
      const idToken = await user.getIdToken();
      const res = await fetch('/api/push/subscriptions', {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (!res.ok) return [];
      const data = (await res.json()) as { subscriptions?: PushSubscriptionRecord[] };
      return Array.isArray(data.subscriptions) ? data.subscriptions : [];
    } catch {
      return [];
    }
  }
}

export async function removeRegisteredPushDevice(
  uid: string,
  subscriptionId: string,
  isCurrentDevice: boolean
): Promise<void> {
  if (isCurrentDevice) {
    await disablePushNotifications(uid);
    return;
  }

  await removeClientPushSubscription(uid, subscriptionId).catch(() => {});

  if (auth.currentUser) {
    try {
      const idToken = await auth.currentUser.getIdToken();
      await fetch(`/api/push/subscribe?subscriptionId=${encodeURIComponent(subscriptionId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${idToken}` },
      });
    } catch {
      // Firestore delete already removed it
    }
  }
}

export async function sendServerTestWebPush(): Promise<ServerPushTestResult> {
  const user = auth.currentUser;
  if (!user) {
    return {
      ok: false,
      deviceCount: 0,
      sentCount: 0,
      removedCount: 0,
      failedCount: 0,
      error: 'Sign in with Google to send a server-side Web Push test.',
    };
  }

  try {
    const idToken = await user.getIdToken();
    const res = await fetch('/api/push/test', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({}),
    });
    const data = (await res.json()) as ServerPushTestResult;
    if (!res.ok) {
      return {
        ok: false,
        deviceCount: 0,
        sentCount: 0,
        removedCount: 0,
        failedCount: 0,
        code: data.code,
        error: data.error || 'Server push test failed.',
      };
    }
    return data;
  } catch (err) {
    return {
      ok: false,
      deviceCount: 0,
      sentCount: 0,
      removedCount: 0,
      failedCount: 0,
      error: err instanceof Error ? err.message : 'Network error sending test push.',
    };
  }
}

export async function sendPushNotification(params: {
  itemId: string;
  title: string;
  body: string;
  tag?: string;
  url?: string;
  ignoreDisabledPref?: boolean;
}): Promise<boolean> {
  if (typeof window === 'undefined' || !('Notification' in window)) return false;
  if (Notification.permission !== 'granted') return false;
  if (!params.ignoreDisabledPref && !isPushEnabled()) return false;

  const tag = params.tag || `oopsie-alarm-${params.itemId}`;
  const targetUrl =
    params.url ||
    (params.itemId && params.itemId !== 'test-alarm'
      ? `/?alarmAction=open&itemId=${encodeURIComponent(params.itemId)}`
      : '/');

  const options = {
    body: params.body,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag,
    renotify: true,
    vibrate: [200, 100, 200, 100, 400],
    data: {
      itemId: params.itemId,
      url: targetUrl,
    },
    actions: [
      { action: 'done', title: 'Done' },
      { action: 'snooze-10', title: 'Snooze 10 min' },
    ],
  } as NotificationOptions;

  const minimalOptions: NotificationOptions = {
    body: params.body,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag,
    data: {
      itemId: params.itemId,
      url: targetUrl,
    },
  };

  try {
    const reg = await getActivePushRegistration();
    if (reg && typeof reg.showNotification === 'function') {
      try {
        await reg.showNotification(params.title, options);
        return true;
      } catch {
        try {
          await reg.showNotification(params.title, minimalOptions);
          return true;
        } catch {
          // Continue to controller/Notification fallbacks
        }
      }
    }
    const controller = navigator.serviceWorker?.controller || reg?.active;
    if (controller) {
      controller.postMessage({
        type: 'OOPSIE_SHOW_NOTIFICATION',
        payload: {
          title: params.title,
          options,
        },
      });
      return true;
    }
  } catch {
    // Fall back to Notification constructor
  }

  try {
    new Notification(params.title, {
      body: params.body,
      icon: '/pwa-192x192.png',
      tag,
    });
    return true;
  } catch {
    return false;
  }
}

export async function schedulePushForReminder(item: ReminderItem): Promise<void> {
  if (item.status === 'closed') {
    await cancelScheduledPush(item.id);
    return;
  }
  if (Notification.permission !== 'granted' || !isPushEnabled()) return;

  const dueMs = new Date(item.dueAt).getTime();
  if (Number.isNaN(dueMs) || dueMs <= Date.now() + 1500) return;

  const tag = `oopsie-alarm-${item.id}`;
  const title = `Oopsie: ${item.title}`;
  const body =
    item.description ||
    (item.person
      ? `Follow-up with ${item.person} — tap to update`
      : 'Tap to record what happened next or snooze.');

  try {
    const reg = await getActivePushRegistration();
    if (!reg) return;

    const TriggerCtor = (
      window as unknown as { TimestampTrigger?: new (ts: number) => unknown }
    ).TimestampTrigger;

    if (isNotificationTriggerSupported() && TriggerCtor) {
      await reg.showNotification(title, {
        body,
        icon: '/pwa-192x192.png',
        badge: '/pwa-192x192.png',
        tag,
        showTrigger: new TriggerCtor(dueMs),
        data: {
          itemId: item.id,
          url: `/?alarmAction=open&itemId=${encodeURIComponent(item.id)}`,
        },
        actions: [
          { action: 'done', title: 'Done' },
          { action: 'snooze-10', title: 'Snooze 10 min' },
        ],
      } as NotificationOptions);
    }
  } catch {
    // Primary background delivery is handled by the server-side Web Push scheduler
  }
}

export async function cancelScheduledPush(itemId: string): Promise<void> {
  try {
    const reg = await getActivePushRegistration();
    if (!reg) return;
    const tag = `oopsie-alarm-${itemId}`;

    if (typeof reg.getNotifications === 'function') {
      const existing = await reg.getNotifications({
        tag,
        includeTriggered: true,
      } as GetNotificationOptions & { includeTriggered?: boolean });
      for (const n of existing) {
        n.close();
      }
    }

    reg.active?.postMessage({
      type: 'OOPSIE_CANCEL_NOTIFICATION',
      payload: { tag },
    });
  } catch {
    // Safe no-op
  }
}
