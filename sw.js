/* Bakery Order Book service worker.
 * 1. Shows photos: the page asks for /_blob/<id> (as it did on claude.ai); this
 *    fetches the photo from Supabase storage using the signed-in person's login
 *    and keeps a copy on the device.
 * 2. Keeps the app's own files on the device so it opens quickly from the home screen.
 */
var SHELL = 'bakery-shell-v2';
var SHELL_FILES = ['./', './index.html', './app-backend.js', './config.js', './vendor/supabase.js', './manifest.webmanifest', './icon-192.png', './icon-512.png'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(SHELL).then(function (c) { return c.addAll(SHELL_FILES); }).catch(function () {}).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf('bakery-shell-') === 0 && k !== SHELL; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

async function authInfo() {
  var c = await caches.open('bakery-auth');
  var r = await c.match(new URL('./__auth', self.registration.scope).href);
  return r ? r.json() : null;
}

async function photo(req, id) {
  var cache = await caches.open('bakery-photos');
  var key = new URL('/_blob/' + id, self.location.origin).href;
  var hit = await cache.match(key);
  if (hit) return hit;
  var a = await authInfo();
  if (!a) return new Response('Not signed in', { status: 401 });
  var resp = await fetch(a.url + '/storage/v1/object/authenticated/uploads/' + encodeURIComponent(id), {
    headers: { Authorization: 'Bearer ' + a.token, apikey: a.anonKey }
  });
  if (!resp.ok) return new Response('Photo not found', { status: resp.status });
  var blob = await resp.blob();
  var out = new Response(blob, { headers: { 'Content-Type': resp.headers.get('Content-Type') || blob.type || 'application/octet-stream', 'Cache-Control': 'private, max-age=31536000' } });
  try { await cache.put(key, out.clone()); } catch (e) {}
  return out;
}

self.addEventListener('fetch', function (e) {
  var url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.origin === self.location.origin && url.pathname.indexOf('/_blob/') !== -1) {
    var id = url.pathname.split('/_blob/').pop();
    e.respondWith(photo(e.request, id));
    return;
  }
  // App files: use the network when online so updates show up, fall back to the saved copy offline.
  if (url.origin === self.location.origin && url.pathname.indexOf(new URL(self.registration.scope).pathname) === 0) {
    e.respondWith(fetch(e.request).then(function (r) {
      if (r.ok) { var copy = r.clone(); caches.open(SHELL).then(function (c) { c.put(e.request, copy); }); }
      return r;
    }).catch(function () {
      return caches.match(e.request).then(function (r) { return r || caches.match('./index.html'); });
    }));
  }
});
