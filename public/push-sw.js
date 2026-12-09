/* Minimal notification-only Service Worker for development preview (no fetch interception). */

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'Oopsie Reminder',
    body: 'Tap to check your follow-up.',
    itemId: '',
    tag: 'oopsie-push',
    url: '/',
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      payload = {
        ...payload,
        ...parsed,
      };
    } catch {
      const text = event.data.text();
      if (text) payload.body = text;
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      tag: payload.tag || (payload.itemId ? `oopsie-alarm-${payload.itemId}` : 'oopsie-push'),
      renotify: true,
      vibrate: [200, 100, 200, 100, 400],
      data: {
        itemId: payload.itemId || '',
        url: payload.url || '/',
      },
      actions: [
        { action: 'done', title: 'Done' },
        { action: 'snooze-10', title: 'Snooze 10 min' },
      ],
    })
  );
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'OOPSIE_SHOW_NOTIFICATION' && data.payload?.title) {
    event.waitUntil(
      self.registration.showNotification(data.payload.title, data.payload.options || {})
    );
    return;
  }

  if (data.type === 'OOPSIE_SCHEDULE_NOTIFICATION' && data.payload?.dueMs) {
    const { title, body, tag, itemId, dueMs } = data.payload;
    if (typeof self.TimestampTrigger === 'function') {
      event.waitUntil(
        self.registration.showNotification(title, {
          body,
          icon: '/pwa-192x192.png',
          badge: '/pwa-192x192.png',
          tag,
          showTrigger: new self.TimestampTrigger(dueMs),
          data: {
            itemId,
            url: itemId ? `/?alarmAction=open&itemId=${encodeURIComponent(itemId)}` : '/',
          },
          actions: [
            { action: 'done', title: 'Done' },
            { action: 'snooze-10', title: 'Snooze 10 min' },
          ],
        })
      );
    }
    return;
  }

  if (data.type === 'OOPSIE_CANCEL_NOTIFICATION' && data.payload?.tag) {
    event.waitUntil(
      self.registration
        .getNotifications({ tag: data.payload.tag, includeTriggered: true })
        .then((list) => {
          list.forEach((n) => n.close());
        })
    );
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const action = event.action || 'open';
  const itemId = event.notification.data?.itemId || '';
  const customUrl = event.notification.data?.url || '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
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
      await self.clients.openWindow(targetUrl);
    })
  );
});
