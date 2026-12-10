import type { ReminderItem } from '../types/reminder';

const PUSH_ENABLED_KEY = 'oopsie_push_enabled_v1';
const PUSH_SUBSCRIPTION_KEY = 'oopsie_push_subscription_v1';
const PUSH_STATE_EVENT = 'oopsie-push-state-changed';
const DEV_PUSH_SW_URL = '/push-sw.js';

export interface StoredPushSubscriptionInfo {
  endpoint: string;
  subscribedAt: string;
}

export interface PushEnableResult {
  supported: boolean;
  granted: boolean;
  permission: NotificationPermission | 'unsupported';
  subscribed: boolean;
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

export async function syncPushSubscription(
  registration?: ServiceWorkerRegistration | null
): Promise<boolean> {
  if (!isWebPushSupported() || getNotificationPermission() !== 'granted') {
    return false;
  }
  const reg = registration ?? (await getActivePushRegistration());
  if (!reg || !reg.pushManager) return false;

  try {
    const existing = await reg.pushManager.getSubscription();
    if (existing) {
      setStoredPushSubscriptionInfo({
        endpoint: existing.endpoint,
        subscribedAt: new Date().toISOString(),
      });
      return true;
    }

    const vapidKey = (import.meta.env.VITE_VAPID_PUBLIC_KEY || '').trim();
    if (!vapidKey) {
      return false;
    }

    const applicationServerKey = urlBase64ToUint8Array(vapidKey) as BufferSource;
    const subscription = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey,
    });
    setStoredPushSubscriptionInfo({
      endpoint: subscription.endpoint,
      subscribedAt: new Date().toISOString(),
    });
    return true;
  } catch {
    return false;
  }
}

export async function enablePushNotifications(): Promise<PushEnableResult> {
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
  const subscribed = await syncPushSubscription(reg);
  notifyPushStateChanged();

  return {
    supported: true,
    granted: true,
    permission,
    subscribed,
  };
}

export async function disablePushNotifications(): Promise<void> {
  setPushEnabled(false);
  try {
    const reg = await getActivePushRegistration();
    const existing = await reg?.pushManager?.getSubscription();
    if (existing) {
      await existing.unsubscribe();
    }
  } catch {
    // Ignore unsubscribe failure
  }
  setStoredPushSubscriptionInfo(null);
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
  const body = item.person
    ? `Follow-up with ${item.person} — tap to update`
    : 'Tap to record what happened next or snooze.';

  try {
    const reg = await getActivePushRegistration();
    if (!reg) return;

    const TriggerCtor = (
      window as unknown as { TimestampTrigger?: new (ts: number) => unknown }
    ).TimestampTrigger;

    if (isNotificationTriggerSupported() && TriggerCtor) {
      try {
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
        return;
      } catch {
        // Fall back to worker timer scheduling below
      }
    }

    const worker = reg.active || navigator.serviceWorker?.controller;
    worker?.postMessage({
      type: 'OOPSIE_SCHEDULE_NOTIFICATION',
      payload: {
        itemId: item.id,
        title,
        body,
        tag,
        dueMs,
      },
    });
  } catch {
    // Foreground scheduler in App.tsx remains primary fallback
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
