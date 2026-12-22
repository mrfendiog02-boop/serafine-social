/* Service worker de Serafine Social: abre la app rápido y sin conexión. */
const CACHE = 'serafine-v6';
const SHELL = ['./', './index.html', './manifest.webmanifest', './icon-192.png', './icon-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))); self.clients.claim(); });

// Guarda una copia; de los archivos con versión (?v=) deja solo la más reciente
async function keep(req, res){
  const c = await caches.open(CACHE), url = new URL(req.url);
  if (url.searchParams.has('v')) { const old = await c.keys(); await Promise.all(old.filter(k => { const u = new URL(k.url); return u.pathname === url.pathname && u.search !== url.search; }).map(k => c.delete(k))); }
  await c.put(req, res);
}
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;                         // Supabase y fuentes van siempre a la red
  if (req.cache === 'no-store' || url.pathname.endsWith('/version.json')) return;  // comprobaciones de versión
  if (/\/(vendor|lib\/facemesh)\//.test(url.pathname)) return;         // modelos grandes: los guarda el navegador
  const page = req.mode === 'navigate' || url.pathname.endsWith('/index.html') || url.pathname.endsWith('/');
  if (page) {
    // La página siempre se pide primero a la red (así nadie se queda con una versión vieja)
    e.respondWith(fetch(req, {cache: 'no-cache'}).then(res => { if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put('./index.html', copy)); } return res; })
      .catch(() => caches.match('./index.html')));
    return;
  }
  const fixed = url.searchParams.has('v') || /\/(lib|img)\//.test(url.pathname) || /\.(png|jpe?g|webp|svg|woff2?|webmanifest)$/.test(url.pathname);
  if (fixed) {
    // Archivos que no cambian: primero la copia guardada
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => { if (res && res.ok) { const copy = res.clone(); keep(req, copy); } return res; })));
    return;
  }
  e.respondWith(fetch(req).then(res => { if (res && res.ok) { const copy = res.clone(); keep(req, copy); } return res; }).catch(() => caches.match(req)));
});

/* Notificaciones push (versión en tu dominio): muestra el aviso y abre Serafine al tocarlo */
self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch (err) { d = {body: e.data ? e.data.text() : ''}; }
  e.waitUntil(self.registration.showNotification(d.title || 'Serafine', {body: d.body || '', icon: './icon-192.png', badge: './icon-192.png', tag: d.tag || undefined, data: {hash: d.hash || ''}}));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL('./' + (e.notification.data && e.notification.data.hash ? '#' + e.notification.data.hash : ''), self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({type: 'window', includeUncontrolled: true}).then(cs => { const c = cs.find(x => x.url.startsWith(self.registration.scope)); if (c) { c.navigate(url); return c.focus(); } return self.clients.openWindow(url); }));
});
