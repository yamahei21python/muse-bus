// PWA manifest + service worker for owner push notifications.
export function manifestJson(): string {
  return JSON.stringify({
    name: 'muse-bus 管制塔',
    short_name: 'muse-bus',
    start_url: '/app',
    display: 'standalone',
    background_color: '#0f1115',
    theme_color: '#171a21',
  });
}

export function serviceWorkerJs(): string {
  return `// muse-bus owner notification service worker
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (ev) { ev.waitUntil(self.clients.claim()); });
self.addEventListener('push', function (ev) {
  var data = {};
  try { data = ev.data ? ev.data.json() : {}; } catch (e) { data = { title: 'muse-bus', body: ev.data ? ev.data.text() : '' }; }
  var title = data.title || 'muse-bus 要判断';
  var body = data.body || '';
  var opts = {
    body: body,
    tag: data.tag || undefined,
    data: { url: data.url || '/app', item_key: data.data && data.data.item_key },
    requireInteraction: true
  };
  ev.waitUntil(self.registration.showNotification(title, opts));
});
self.addEventListener('notificationclick', function (ev) {
  ev.notification.close();
  var url = (ev.notification.data && ev.notification.data.url) || '/app';
  ev.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      if ('focus' in list[i]) { list[i].navigate(url); return list[i].focus(); }
    }
    return clients.openWindow(url);
  }));
});
`;
}
