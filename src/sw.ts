/* eslint-disable no-restricted-globals */
export {};

interface PrecacheEntry {
  url: string;
  revision?: string | null;
}

declare global {
  interface Window {
    __WB_MANIFEST?: Array<PrecacheEntry | string>;
  }
}

interface SWExtendableEvent extends Event {
  waitUntil(promise: Promise<unknown>): void;
}

interface SWFetchEvent extends SWExtendableEvent {
  request: Request;
  respondWith(response: Promise<Response> | Response): void;
}

interface SWMessagePayload {
  title?: string;
  options?: NotificationOptions;
  itemId?: string;
  body?: string;
  tag?: string;
  dueMs?: number;
}

interface SWMessageEvent extends SWExtendableEvent {
  data?: { type?: string; payload?: SWMessagePayload };
}

interface SWNotificationData {
  itemId?: string;
  url?: string;
  actionToken?: string | null;
}

interface SWNotification {
  data?: SWNotificationData;
  close(): void;
}

interface SWNotificationEvent extends SWExtendableEvent {
  action: string;
  notification: SWNotification;
}

interface SWPushData {
  json(): unknown;
  text(): string;
}

interface SWPushEvent extends SWExtendableEvent {
  data?: SWPushData | null;
}

interface SWPushSubscriptionChangeEvent extends SWExtendableEvent {
  oldSubscription?: PushSubscription;
}

interface SWRegistration {
  showNotification(title: string, options?: NotificationOptions): Promise<void>;
  getNotifications(filter?: { tag?: string; includeTriggered?: boolean }): Promise<SWNotification[]>;
  pushManager?: {
    subscribe(options: {
      userVisibleOnly: boolean;
      applicationServerKey?: BufferSource | string | null;
    }): Promise<PushSubscription>;
  };
}

interface SWWindowClient {
  url: string;
  focus(): Promise<SWWindowClient>;
  postMessage(message: unknown): void;
}

interface SWClients {
  claim(): Promise<void>;
  matchAll(options?: { type?: string; includeUncontrolled?: boolean }): Promise<SWWindowClient[]>;
  openWindow(url: string): Promise<SWWindowClient | null>;
}

interface SWGlobalScope {
  location: Location;
  clients: SWClients;
  registration: SWRegistration;
  TimestampTrigger?: new (timestamp: number) => unknown;
  skipWaiting(): Promise<void>;
  addEventListener(type: 'install', listener: (event: SWExtendableEvent) => void): void;
  addEventListener(type: 'activate', listener: (event: SWExtendableEvent) => void): void;
  addEventListener(type: 'fetch', listener: (event: SWFetchEvent) => void): void;
  addEventListener(type: 'message', listener: (event: SWMessageEvent) => void): void;
  addEventListener(type: 'push', listener: (event: SWPushEvent) => void): void;
  addEventListener(
    type: 'pushsubscriptionchange',
    listener: (event: SWPushSubscriptionChangeEvent) => void
  ): void;
  addEventListener(type: 'notificationclick', listener: (event: SWNotificationEvent) => void): void;
}

const sw = self as unknown as SWGlobalScope;
const CACHE_NAME = 'oopsie-shell-v4';

// vite-plugin-pwa injects static app-shell precache entries here during build
const injectedManifest: Array<PrecacheEntry | string> = self.__WB_MANIFEST || [];
const PRECACHE_URLS = Array.from(
  new Set([
    '/',
    '/index.html',
    '/offline.html',
    '/manifest.webmanifest',
    '/icon.svg',
    '/pwa-192x192.png',
    '/pwa-512x512.png',
    '/pwa-maskable-512x512.png',
    '/apple-touch-icon.png',
    ...injectedManifest
      .map((entry) => (typeof entry === 'string' ? entry : entry.url))
      .filter((url) => !url.startsWith('/api/') && !url.startsWith('/__/')),
  ])
);

const STATIC_DESTINATIONS = new Set(['script', 'style', 'image', 'font']);
const STATIC_ASSET_EXT = /\.(?:js|mjs|css|svg|png|jpe?g|webp|ico|woff2?)$/i;

function isSensitiveOrDynamicPath(url: URL): boolean {
  if (url.pathname.startsWith('/api/')) return true;
  if (url.pathname.startsWith('/__/')) return true;
  if (
    url.pathname.startsWith('/src/') ||
    url.pathname.startsWith('/@vite') ||
    url.pathname.startsWith('/@fs/') ||
    url.pathname.startsWith('/@id/') ||
    url.pathname.startsWith('/node_modules/') ||
    url.pathname === '/dev-sw.js' ||
    /\.(?:ts|tsx|jsx)(?:$|\?)/i.test(url.pathname)
  ) {
    return true;
  }
  // Never cache parameterized URLs (e.g. Web Share Target ?text=..., ?alarmAction=..., OAuth codes/tokens)
  if (url.search && url.search.length > 0) return true;
  return false;
}

function isStaticAssetRequest(request: Request, url: URL): boolean {
  if (isSensitiveOrDynamicPath(url)) return false;
  if (url.pathname.startsWith('/assets/')) return true;
  if (STATIC_DESTINATIONS.has(request.destination)) return true;
  return STATIC_ASSET_EXT.test(url.pathname);
}

sw.addEventListener('install', (event) => {
  // Wait for user confirmation via SKIP_WAITING before activating a new version
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => Promise.allSettled(PRECACHE_URLS.map((url) => cache.add(url))))
  );
});

const scheduledNotificationTimers = new Map<string, number>();

async function showNotificationWithFallback(title: string, options: NotificationOptions) {
  try {
    await sw.registration.showNotification(title, options);
  } catch {
    const minimal: NotificationOptions = {
      body: options.body,
      icon: options.icon || '/pwa-192x192.png',
      badge: options.badge || '/pwa-192x192.png',
      tag: options.tag,
      data: options.data,
    };
    await sw.registration.showNotification(title, minimal);
  }
}

function clearScheduledTimerForTag(tag: string) {
  const existing = scheduledNotificationTimers.get(tag);
  if (typeof existing === 'number') {
    self.clearTimeout(existing);
    scheduledNotificationTimers.delete(tag);
  }
}

sw.addEventListener('message', (event) => {
  const type = event.data?.type;
  const payload = event.data?.payload;

  if (type === 'SKIP_WAITING') {
    event.waitUntil(sw.skipWaiting());
    return;
  }

  if (type === 'OOPSIE_SHOW_NOTIFICATION' && payload?.title) {
    event.waitUntil(showNotificationWithFallback(payload.title, payload.options || {}));
    return;
  }

  if (type === 'OOPSIE_SCHEDULE_NOTIFICATION' && payload?.dueMs && payload.title) {
    const itemId = payload.itemId || '';
    const tag = payload.tag || (itemId ? `oopsie-alarm-${itemId}` : 'oopsie-push');
    const body = payload.body || 'Tap to record what happened next or snooze.';
    const dataPayload = {
      itemId,
      url: itemId ? `/?alarmAction=open&itemId=${encodeURIComponent(itemId)}` : '/',
    };
    const notifOptions = {
      body,
      icon: '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      tag,
      renotify: true,
      vibrate: [200, 100, 200, 100, 400],
      data: dataPayload,
      actions: [
        { action: 'done', title: 'Done' },
        { action: 'snooze-10', title: 'Snooze 10 min' },
      ],
    } as NotificationOptions;

    clearScheduledTimerForTag(tag);

    if (typeof sw.TimestampTrigger === 'function') {
      const TriggerCtor = sw.TimestampTrigger;
      event.waitUntil(
        sw.registration
          .showNotification(payload.title, {
            ...notifOptions,
            showTrigger: new TriggerCtor(payload.dueMs),
          } as NotificationOptions)
          .catch(() => {
            const delay = Math.max(0, payload.dueMs! - Date.now());
            if (delay <= 2147483647) {
              const id = self.setTimeout(() => {
                scheduledNotificationTimers.delete(tag);
                void showNotificationWithFallback(payload.title!, notifOptions);
              }, delay);
              scheduledNotificationTimers.set(tag, id);
            }
          })
      );
      return;
    }

    const delay = Math.max(0, payload.dueMs - Date.now());
    if (delay <= 2147483647) {
      const id = self.setTimeout(() => {
        scheduledNotificationTimers.delete(tag);
        void showNotificationWithFallback(payload.title!, notifOptions);
      }, delay);
      scheduledNotificationTimers.set(tag, id);
    }
    return;
  }

  if (type === 'OOPSIE_CANCEL_NOTIFICATION' && payload?.tag) {
    clearScheduledTimerForTag(payload.tag);
    event.waitUntil(
      sw.registration
        .getNotifications({ tag: payload.tag, includeTriggered: true })
        .then((list) => {
          list.forEach((n) => n.close());
        })
    );
  }
});

sw.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => sw.clients.claim())
  );
});

sw.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Strictly ignore cross-origin traffic (Firestore, Firebase Auth, Gmail/Calendar APIs, Gemini, etc.)
  if (url.origin !== sw.location.origin) return;
  if (isSensitiveOrDynamicPath(url)) return;

  // Navigation requests & unhashed shell files (/manifest.webmanifest): network-first, fallback to cache offline
  if (request.mode === 'navigate' || url.pathname === '/manifest.webmanifest') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (
            response.ok &&
            response.type === 'basic' &&
            (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/manifest.webmanifest')
          ) {
            const cacheKey = url.pathname === '/index.html' ? '/' : url.pathname;
            const copy = response.clone();
            void caches.open(CACHE_NAME).then((cache) => cache.put(cacheKey, copy));
          }
          return response;
        })
        .catch(async () => {
          if (url.pathname === '/manifest.webmanifest') {
            return (await caches.match('/manifest.webmanifest')) || Response.error();
          }
          return (
            (await caches.match('/')) ||
            (await caches.match('/index.html')) ||
            (await caches.match('/offline.html')) ||
            Response.error()
          );
        })
    );
    return;
  }

  // Only cache same-origin static assets (hashed JS/CSS, fonts, icons). Everything else is network-only.
  if (!isStaticAssetRequest(request, url)) return;

  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((response) => {
          if (response.ok && response.type === 'basic') {
            const copy = response.clone();
            void caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => cached || Response.error());

      return cached || networkFetch;
    })
  );
});

sw.addEventListener('push', (event) => {
  let payload: {
    appName?: string;
    title: string;
    reminderTitle?: string;
    description?: string;
    body: string;
    itemId: string;
    tag?: string;
    url?: string;
    actionToken?: string | null;
  } = {
    title: 'Oopsie Reminder',
    body: 'Tap to check your follow-up.',
    itemId: '',
  };

  if (event.data) {
    try {
      const parsed = event.data.json() as Partial<typeof payload>;
      if (parsed && typeof parsed === 'object') {
        const rawTitle =
          typeof parsed.title === 'string' && parsed.title
            ? parsed.title
            : typeof parsed.reminderTitle === 'string' && parsed.reminderTitle
              ? `Oopsie: ${parsed.reminderTitle}`
              : payload.title;
        const rawBody =
          typeof parsed.body === 'string' && parsed.body
            ? parsed.body
            : typeof parsed.description === 'string' && parsed.description
              ? parsed.description
              : payload.body;
        payload = {
          appName: typeof parsed.appName === 'string' ? parsed.appName : 'Oopsie',
          title: rawTitle.startsWith('Oopsie') ? rawTitle : `Oopsie: ${rawTitle}`,
          reminderTitle: typeof parsed.reminderTitle === 'string' ? parsed.reminderTitle : undefined,
          description: typeof parsed.description === 'string' ? parsed.description : undefined,
          body: rawBody,
          itemId: typeof parsed.itemId === 'string' ? parsed.itemId : '',
          tag: typeof parsed.tag === 'string' ? parsed.tag : undefined,
          url: typeof parsed.url === 'string' ? parsed.url : undefined,
          actionToken: typeof parsed.actionToken === 'string' ? parsed.actionToken : null,
        };
      }
    } catch {
      const text = event.data.text();
      if (text) payload.body = text;
    }
  }

  const tag =
    payload.tag || (payload.itemId ? `oopsie-alarm-${payload.itemId}` : 'oopsie-push');
  const url =
    payload.url ||
    (payload.itemId ? `/?alarmAction=open&itemId=${encodeURIComponent(payload.itemId)}` : '/');

  event.waitUntil(
    showNotificationWithFallback(payload.title, {
      body: payload.body,
      icon: '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      tag,
      renotify: true,
      vibrate: [200, 100, 200, 100, 400],
      data: {
        itemId: payload.itemId,
        url,
        actionToken: payload.actionToken || null,
      },
      actions: [
        { action: 'done', title: 'Done' },
        { action: 'snooze-10', title: 'Snooze 10 min' },
      ],
    } as NotificationOptions)
  );
});

sw.addEventListener('pushsubscriptionchange', (event) => {
  const key = event.oldSubscription?.options?.applicationServerKey;
  if (!key || !sw.registration.pushManager) return;

  event.waitUntil(
    sw.registration.pushManager
      .subscribe({
        userVisibleOnly: true,
        applicationServerKey: key,
      })
      .then(async (newSub) => {
        const clientList = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of clientList) {
          client.postMessage({
            type: 'OOPSIE_PUSH_SUBSCRIPTION_CHANGED',
            subscription: newSub.toJSON(),
          });
        }
      })
      .catch(() => {})
  );
});

sw.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const action = event.action || 'open';
  const itemId = event.notification.data?.itemId || '';
  const customUrl = event.notification.data?.url || '/';
  const actionToken = event.notification.data?.actionToken || null;

  event.waitUntil(
    sw.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      if ((action === 'done' || action === 'snooze-10') && itemId && actionToken) {
        try {
          const actionRes = await fetch('/api/push/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action,
              reminderId: itemId,
              actionToken,
            }),
          });
          if (actionRes.ok) {
            if (clientList.length > 0) {
              clientList[0].postMessage({
                type: 'OOPSIE_NOTIFICATION_ACTION',
                action,
                itemId,
                handledByServer: true,
              });
            }
            return;
          }
        } catch {
          // Fall back to opening the app window to handle action locally/online
        }
      }

      for (const client of clientList) {
        if ('focus' in client) {
          await client.focus();
        }
        client.postMessage({
          type: 'OOPSIE_NOTIFICATION_ACTION',
          action,
          itemId,
        });
        return;
      }

      const targetUrl = itemId
        ? `/?alarmAction=${encodeURIComponent(action)}&itemId=${encodeURIComponent(itemId)}`
        : customUrl;
      await sw.clients.openWindow(targetUrl);
    })
  );
});
