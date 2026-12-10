/* Minimal notification-only Service Worker for development preview (no fetch interception). */

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

const scheduledNotificationTimers = new Map();

async function showNotificationWithFallback(title, options) {
  try {
    await self.registration.showNotification(title, options);
  } catch {
    await self.registration.showNotification(title, {
      body: options.body,
      icon: options.icon || '/pwa-192x192.png',
      badge: options.badge || '/pwa-192x192.png',
      tag: options.tag,
      data: options.data,
    });
  }
}

function clearScheduledTimerForTag(tag) {
  const existing = scheduledNotificationTimers.get(tag);
  if (typeof existing === 'number') {
    self.clearTimeout(existing);
    scheduledNotificationTimers.delete(tag);
  }
}

self.addEventListener('push', (event) => {
  let payload = {
    title: 'Oopsie Reminder',
    body: 'Tap to check your follow-up.',
    itemId: '',
    tag: 'oopsie-push',
    url: '/',
    actionToken: null,
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      const rawTitle =
        parsed?.title || (parsed?.reminderTitle ? `Oopsie: ${parsed.reminderTitle}` : payload.title);
      const rawBody = parsed?.body || parsed?.description || payload.body;
      payload = {
        ...payload,
        ...parsed,
        title: String(rawTitle).startsWith('Oopsie') ? String(rawTitle) : `Oopsie: ${rawTitle}`,
        body: String(rawBody),
      };
    } catch {
      const text = event.data.text();
      if (text) payload.body = text;
    }
  }

  event.waitUntil(
    showNotificationWithFallback(payload.title, {
      body: payload.body,
      icon: '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      tag: payload.tag || (payload.itemId ? `oopsie-alarm-${payload.itemId}` : 'oopsie-push'),
      renotify: true,
      vibrate: [200, 100, 200, 100, 400],
      data: {
        itemId: payload.itemId || '',
        url: payload.url || '/',
        actionToken: payload.actionToken || null,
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
    event.waitUntil(showNotificationWithFallback(data.payload.title, data.payload.options || {}));
    return;
  }

  if (data.type === 'OOPSIE_SCHEDULE_NOTIFICATION' && data.payload?.dueMs && data.payload?.title) {
    const { title, body, itemId, dueMs } = data.payload;
    const tag = data.payload.tag || (itemId ? `oopsie-alarm-${itemId}` : 'oopsie-push');
    const notifOptions = {
      body: body || 'Tap to record what happened next or snooze.',
      icon: '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      tag,
      renotify: true,
      vibrate: [200, 100, 200, 100, 400],
      data: {
        itemId: itemId || '',
        url: itemId ? `/?alarmAction=open&itemId=${encodeURIComponent(itemId)}` : '/',
      },
      actions: [
        { action: 'done', title: 'Done' },
        { action: 'snooze-10', title: 'Snooze 10 min' },
      ],
    };

    clearScheduledTimerForTag(tag);

    if (typeof self.TimestampTrigger === 'function') {
      event.waitUntil(
        self.registration
          .showNotification(title, {
            ...notifOptions,
            showTrigger: new self.TimestampTrigger(dueMs),
          })
          .catch(() => {
            const delay = Math.max(0, dueMs - Date.now());
            if (delay <= 2147483647) {
              const id = self.setTimeout(() => {
                scheduledNotificationTimers.delete(tag);
                void showNotificationWithFallback(title, notifOptions);
              }, delay);
              scheduledNotificationTimers.set(tag, id);
            }
          })
      );
      return;
    }

    const delay = Math.max(0, dueMs - Date.now());
    if (delay <= 2147483647) {
      const id = self.setTimeout(() => {
        scheduledNotificationTimers.delete(tag);
        void showNotificationWithFallback(title, notifOptions);
      }, delay);
      scheduledNotificationTimers.set(tag, id);
    }
    return;
  }

  if (data.type === 'OOPSIE_CANCEL_NOTIFICATION' && data.payload?.tag) {
    clearScheduledTimerForTag(data.payload.tag);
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
  const actionToken = event.notification.data?.actionToken || null;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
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
          // Fall through to opening client window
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
      await self.clients.openWindow(targetUrl);
    })
  );
});
