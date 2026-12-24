// Only public, same-origin shell assets. No auth/API cache and no queued writes.
// The service replaces this placeholder at startup with cf-shell-<content hash> (service/src/sw-shell.ts); never bump it by hand.
const SHELL = 'cf-shell-dev';
const ASSETS = ['/', '/styles.css', '/app.js', '/auth-client.js', '/status-cache.js', '/operational-alerts.js', '/parent-alerts.js', '/activity.js', '/schedule-editor.js', '/schedule-editor.css', '/schedule-templates.js', '/time-requests.js', '/reward-time.js', '/focus-window.js', '/router-refusals.js', '/audit.js', '/digest-preview.js', '/coverage.js', '/os-controls.js', '/online-time.js', '/push-settings.js', '/content-filter.js', '/accounts.js', '/children.js', '/kids-card.js', '/kids-model.js', '/install-readiness.js', '/tabs.js', '/inventory-triage.js', '/inventory-wizard.js', '/inventory-wizard-model.js', '/pwa-update.js', '/manifest.webmanifest', '/icon.svg'];
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL).then((cache) => cache.addAll(ASSETS)));
});
self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then(async (names) => {
    await Promise.all(names.filter((name) => name.startsWith('cf-shell-') && name !== SHELL).map((name) => caches.delete(name)));
    await self.clients.claim();
  }));
});
self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.search || !ASSETS.includes(url.pathname)) return;
  event.respondWith(fetch(request).catch(async () => (await caches.open(SHELL)).match(url.pathname)));
});
