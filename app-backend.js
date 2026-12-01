/* Bakery Order Book: runs the claude.ai page on Supabase.
 *
 * The page talks to `window.claude.use(name)` for its database, photos, Claude
 * calls, viewer name and file downloads. This file provides those same calls,
 * backed by Supabase, and adds a sign-in screen in front of the app.
 * Needs window.BAKERY_CONFIG = {url, anonKey} (config.js) and vendor/supabase.js.
 */
(function () {
  'use strict';
  var CFG = window.BAKERY_CONFIG || {};
  var sb = window.supabase.createClient(CFG.url, CFG.anonKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'implicit' }
  });
  window.__bakerySb = sb;

  var BLOB_PREFIX = '/_blob/';
  var initialHash = location.hash || '';
  var linkType = (initialHash.match(/[#&]type=([a-z_]+)/) || [])[1] || '';
  var linkError = decodeURIComponent(((initialHash.match(/[#&]error_description=([^&]+)/) || [])[1] || '').replace(/\+/g, ' '));
  if (/access_token=|error=/.test(initialHash)) {
    // Keep the sign-in link's tokens out of the address bar (the page uses the hash for tabs).
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
  }

  var me = { id: null, email: '', name: '' };
  var resolveReady;
  var ready = new Promise(function (r) { resolveReady = r; });
  var started = false;

  /* ------------------------------------------------------------------ */
  /* helpers                                                            */
  /* ------------------------------------------------------------------ */
  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function randId(n, hex) {
    var chars = hex ? '0123456789abcdef' : 'abcdefghijklmnopqrstuvwxyz0123456789';
    var a = new Uint8Array(n), s = '';
    crypto.getRandomValues(a);
    for (var i = 0; i < n; i++) s += chars[a[i] % chars.length];
    return s;
  }
  function err(code, message) { var e = new Error(message || code); e.code = code; return e; }
  function fromPg(e) {
    if (!e) return err('unavailable');
    var m = String(e.message || '');
    if (e.code === 'P0002' || /not_found/.test(m)) return err('not_found', 'That item no longer exists.');
    if (e.code === '42501' || /row-level security|permission/i.test(m)) return err('permission_denied', m);
    if (e.status === 429) return err('rate_limited', m);
    if (/JWT|token/i.test(m)) return err('unauthenticated', m);
    return err('unavailable', m);
  }
  function splitPath(path) {
    var p = String(path).split('/').filter(Boolean);
    if (p.length < 2 || p.length % 2) throw err('invalid_argument', 'Bad document path: ' + path);
    return { col: p.slice(0, -1).join('/'), id: p[p.length - 1] };
  }
  function deepMerge(a, b) {
    if (!a || typeof a !== 'object' || Array.isArray(a) || !b || typeof b !== 'object' || Array.isArray(b)) return clone(b);
    var out = clone(a);
    Object.keys(b).forEach(function (k) {
      var bv = b[k], av = out[k];
      out[k] = (av && typeof av === 'object' && !Array.isArray(av) && bv && typeof bv === 'object' && !Array.isArray(bv)) ? deepMerge(av, bv) : clone(bv);
    });
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* database: same calls as the claude.ai `db` capability              */
  /* ------------------------------------------------------------------ */
  var store = {};      // collection -> Map(id -> data)
  var loading = {};    // collection -> Promise
  var listeners = {};  // collection -> array of functions
  var notifyQueued = {};

  function notify(col) {
    if (notifyQueued[col]) return;
    notifyQueued[col] = true;
    Promise.resolve().then(function () {
      notifyQueued[col] = false;
      (listeners[col] || []).slice().forEach(function (fn) { try { fn(); } catch (e) { console.error(e); } });
    });
  }
  async function fetchCollection(col) {
    var map = new Map(), from = 0, size = 1000;
    for (;;) {
      var r = await sb.from('docs').select('id,data').eq('collection', col).order('id').range(from, from + size - 1);
      if (r.error) throw fromPg(r.error);
      r.data.forEach(function (row) { map.set(row.id, row.data); });
      if (r.data.length < size) break;
      from += size;
    }
    return map;
  }
  function loadCol(col) {
    if (!loading[col]) {
      loading[col] = fetchCollection(col).then(function (map) { store[col] = map; notify(col); return map; },
        function (e) { delete loading[col]; throw e; });
    }
    return loading[col];
  }
  async function refreshAll() {
    var cols = Object.keys(store);
    for (var i = 0; i < cols.length; i++) {
      try { store[cols[i]] = await fetchCollection(cols[i]); notify(cols[i]); } catch (e) {}
    }
  }
  function applyLocal(col, id, data) {
    if (!store[col]) return;
    if (data === undefined) store[col].delete(id); else store[col].set(id, data);
    notify(col);
  }

  var realtimeStarted = false, realtimeEverSubscribed = false;
  function startRealtime() {
    if (realtimeStarted) return;
    realtimeStarted = true;
    sb.channel('docs-all')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'docs' }, function (p) {
        if (p.eventType === 'DELETE') {
          var o = p.old || {};
          if (o.collection) applyLocal(o.collection, o.id, undefined);
          else refreshAll();
        } else if (p.new && p.new.collection) {
          applyLocal(p.new.collection, p.new.id, p.new.data);
        }
      })
      .subscribe(function (status) {
        if (status === 'SUBSCRIBED') {
          if (realtimeEverSubscribed) refreshAll(); // catch up after a dropped connection
          realtimeEverSubscribed = true;
        }
      });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') refreshAll();
    });
  }

  function docSnapshot(col, id, data) {
    return {
      id: id, exists: data !== undefined, ref: docRef(col + '/' + id),
      data: function () { return clone(data); },
      get: function (f) { return data === undefined ? undefined : clone(data[f]); },
      metadata: { fromCache: false, hasPendingWrites: false }
    };
  }
  function querySnapshot(col) {
    var docs = [];
    (store[col] || new Map()).forEach(function (data, id) { docs.push(docSnapshot(col, id, data)); });
    return {
      docs: docs, size: docs.length, empty: docs.length === 0,
      forEach: function (fn) { docs.forEach(fn); },
      metadata: { fromCache: false, hasPendingWrites: false }
    };
  }
  function listen(col, emit, onError) {
    var arr = listeners[col] || (listeners[col] = []);
    var active = true;
    var fn = function () { if (active && store[col]) emit(); };
    arr.push(fn);
    startRealtime();
    loadCol(col).then(fn, function (e) { if (active && onError) onError(e); });
    return function () { active = false; var i = arr.indexOf(fn); if (i >= 0) arr.splice(i, 1); };
  }

  function docRef(path) {
    var p = splitPath(path), col = p.col, id = p.id;
    return {
      id: id, path: col + '/' + id,
      parent: collectionRef(col),
      collection: function (sub) { return collectionRef(col + '/' + id + '/' + sub); },
      get: async function () {
        var r = await sb.from('docs').select('data').eq('collection', col).eq('id', id).maybeSingle();
        if (r.error) throw fromPg(r.error);
        return docSnapshot(col, id, r.data ? r.data.data : undefined);
      },
      set: async function (data) {
        if (!data || typeof data !== 'object') throw err('invalid_argument', 'set() needs an object');
        var before = store[col] ? store[col].get(id) : undefined;
        applyLocal(col, id, clone(data));
        var r = await sb.from('docs').upsert({ collection: col, id: id, data: data, updated_at: new Date().toISOString(), updated_by: me.id });
        if (r.error) { applyLocal(col, id, before); throw fromPg(r.error); }
      },
      update: async function (patch) {
        if (!patch || typeof patch !== 'object') throw err('invalid_argument', 'update() needs an object');
        var before = store[col] ? store[col].get(id) : undefined;
        if (before !== undefined) applyLocal(col, id, deepMerge(before, patch));
        var r = await sb.rpc('doc_update', { p_collection: col, p_id: id, p_patch: patch });
        if (r.error) { if (before !== undefined) applyLocal(col, id, before); throw fromPg(r.error); }
      },
      delete: async function () {
        var before = store[col] ? store[col].get(id) : undefined;
        applyLocal(col, id, undefined);
        var r = await sb.from('docs').delete().eq('collection', col).eq('id', id);
        if (r.error) { if (before !== undefined) applyLocal(col, id, before); throw fromPg(r.error); }
      },
      onSnapshot: function (next, onError) {
        return listen(col, function () { next(docSnapshot(col, id, store[col].get(id))); }, onError);
      }
    };
  }
  function collectionRef(col) {
    return {
      id: col.split('/').pop(), path: col,
      doc: function (id) { return docRef(col + '/' + (id || randId(20))); },
      add: async function (data) { var ref = docRef(col + '/' + randId(20)); await ref.set(data); return ref; },
      get: async function () { store[col] = await fetchCollection(col); loading[col] = Promise.resolve(store[col]); return querySnapshot(col); },
      onSnapshot: function (next, onError) {
        return listen(col, function () { next(querySnapshot(col)); }, onError);
      }
    };
  }
  var db = Object.freeze({
    doc: function (path) { return docRef(path); },
    collection: function (path) { return collectionRef(path); }
  });

  /* ------------------------------------------------------------------ */
  /* photos: same calls as the `assets` capability                      */
  /* Photos keep their claude.ai ids and are shown at /_blob/<id>; the  */
  /* service worker (sw.js) fetches them from Supabase with your login. */
  /* ------------------------------------------------------------------ */
  function assetId(idOrUrl) { return String(idOrUrl || '').split(BLOB_PREFIX).pop().split(/[?#]/)[0]; }
  var assets = Object.freeze({
    upload: async function (blob, opts) {
      var type = (opts && opts.type) || blob.type || 'application/octet-stream';
      var id = randId(32, true);
      var r = await sb.storage.from('uploads').upload(id, blob, { contentType: type, upsert: false, cacheControl: '31536000' });
      if (r.error) throw err(/size|large/i.test(r.error.message || '') ? 'too_large' : 'unavailable', r.error.message);
      return { id: id, url: BLOB_PREFIX + id, sizeBytes: blob.size, contentType: type };
    },
    delete: async function (idOrUrl) {
      var id = assetId(idOrUrl);
      var r = await sb.storage.from('uploads').remove([id]);
      if (r.error) throw err('unavailable', r.error.message);
      try { (await caches.open('bakery-photos')).delete(new URL(BLOB_PREFIX + id, location.origin).href); } catch (e) {}
    },
    list: async function () {
      var r = await sb.storage.from('uploads').list('', { limit: 1000 });
      if (r.error) throw err('unavailable', r.error.message);
      var list = r.data.map(function (o) {
        return { id: o.name, url: BLOB_PREFIX + o.name, sizeBytes: (o.metadata && o.metadata.size) || 0, contentType: (o.metadata && o.metadata.mimetype) || '' };
      });
      return { assets: list, usage: { files: list.length, bytes: list.reduce(function (s, a) { return s + a.sizeBytes; }, 0) } };
    }
  });

  /* ------------------------------------------------------------------ */
  /* Claude: same calls as the `sample` capability, through the         */
  /* ask-claude server function (your Claude API key stays in Supabase) */
  /* ------------------------------------------------------------------ */
  function blobToBase64(b) {
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { res(String(fr.result).split(',')[1]); };
      fr.onerror = function () { rej(fr.error); };
      fr.readAsDataURL(b);
    });
  }
  async function askClaude(mode, input, opts) {
    opts = opts || {};
    var imgs = [];
    for (var i = 0; i < (opts.images || []).length; i++) {
      var b = opts.images[i];
      imgs.push({ media_type: b.type || 'image/jpeg', data: await blobToBase64(b) });
    }
    var s = await sb.auth.getSession();
    var token = s.data.session && s.data.session.access_token;
    if (!token) throw err('not_granted', 'Sign in again to use this.');
    var resp;
    try {
      resp = await fetch(CFG.url + '/functions/v1/ask-claude', {
        method: 'POST', signal: opts.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, apikey: CFG.anonKey },
        body: JSON.stringify({ mode: mode, input: input, images: imgs, modelTier: opts.modelTier || 'default' })
      });
    } catch (e) {
      if (e && e.name === 'AbortError') throw err('aborted', 'Stopped.');
      throw err('unavailable', 'Could not reach the server.');
    }
    var out = {};
    try { out = await resp.json(); } catch (e) {}
    if (!resp.ok) {
      var code = out.code || (resp.status === 429 ? 'rate_limited' : resp.status === 401 ? 'not_granted' : 'unavailable');
      throw err(code, out.message || 'Claude could not answer.');
    }
    var text = out.text || '';
    if (typeof opts.onText === 'function') { try { opts.onText({ text: text, delta: text }); } catch (e) {} }
    if (mode === 'json') {
      var t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      try { return JSON.parse(t); } catch (e) {
        var m = t.match(/[\[{][\s\S]*[\]}]/);
        if (m) { try { return JSON.parse(m[0]); } catch (e2) {} }
        var je = err('invalid_json', 'The answer was not valid JSON.'); je.text = text; throw je;
      }
    }
    return { text: text, truncated: !!out.truncated };
  }
  var sample = function (input, opts) { return askClaude('text', input, opts); };
  sample.json = function (input, opts) { return askClaude('json', input, opts); };
  sample.limits = async function () {
    return { inputBytes: 4000000, images: { maxCount: 10, maxBytes: 5000000, types: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] }, tools: false };
  };
  Object.freeze(sample);

  /* ------------------------------------------------------------------ */
  /* who is signed in: same calls as the `user` capability              */
  /* ------------------------------------------------------------------ */
  var user = Object.freeze({
    id: async function () { return me.id; },
    me: async function () { return { id: me.id, name: me.name, email: me.email, guest: false }; },
    isOwner: async function () { return true; },
    canEdit: async function () { return true; },
    can: async function () { return true; },
    profiles: async function (ids) {
      var out = {};
      var r = await sb.from('profiles').select('id,name').in('id', ids || []);
      (r.data || []).forEach(function (p) { out[p.id] = { id: p.id, name: p.name || '' }; });
      (ids || []).forEach(function (id) { if (!out[id]) out[id] = { id: id, name: '' }; });
      return out;
    },
    search: async function (q) {
      var r = await sb.from('profiles').select('id,name').ilike('name', '%' + String(q || '') + '%').limit(20);
      return (r.data || []).map(function (p) { return { id: p.id, name: p.name }; });
    }
  });

  /* ------------------------------------------------------------------ */
  /* file downloads: same call as the `downloads` capability            */
  /* ------------------------------------------------------------------ */
  var downloads = Object.freeze({
    save: async function (o) {
      var data = o.data, type = o.contentType || o.type;
      if (!type) type = /\.html?$/i.test(o.filename) ? 'text/html' : /\.ics$/i.test(o.filename) ? 'text/calendar' : /\.csv$/i.test(o.filename) ? 'text/csv' : 'text/plain';
      var blob = data instanceof Blob ? data : new Blob([data], { type: type + ';charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = o.filename || 'download.txt';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 60000);
    }
  });

  var caps = { db: db, assets: assets, sample: sample, user: user, downloads: downloads };
  window.claude = Object.freeze({
    use: function (name) { return ready.then(function () { return caps[name] || null; }); }
  });
  window.bakeryUserName = function () { return me.name; };

  /* ------------------------------------------------------------------ */
  /* photos service worker + phone install                              */
  /* ------------------------------------------------------------------ */
  async function shareTokenWithWorker(session) {
    try {
      var c = await caches.open('bakery-auth');
      if (session) {
        await c.put('./__auth', new Response(JSON.stringify({ token: session.access_token, url: CFG.url, anonKey: CFG.anonKey })));
      } else {
        await c.delete('./__auth');
        await caches.delete('bakery-photos');
      }
    } catch (e) {}
  }
  function workerReady() {
    if (!('serviceWorker' in navigator)) return Promise.resolve();
    return new Promise(function (resolve) {
      var done = function () { resolve(); };
      navigator.serviceWorker.register('sw.js').catch(done);
      if (navigator.serviceWorker.controller) return done();
      navigator.serviceWorker.addEventListener('controllerchange', done);
      setTimeout(done, 5000);
    });
  }

  /* ------------------------------------------------------------------ */
  /* sign-in screen                                                     */
  /* ------------------------------------------------------------------ */
  var css = '' +
    '#authGate{position:fixed;inset:0;z-index:1000;background:#F2F4F7;display:flex;align-items:center;justify-content:center;padding:24px 16px;overflow:auto;font:17px/1.45 "Handlee","Segoe Print","Comic Sans MS",system-ui,sans-serif;color:#1B2230}' +
    '#authGate[hidden]{display:none!important}' +
    '#authGate .card{width:100%;max-width:380px;background:#fff;border:1px solid #D8DEE6;border-radius:18px;padding:22px 20px;display:grid;gap:14px;box-shadow:0 10px 30px rgba(27,34,48,.08)}' +
    '#authGate h1{margin:0;font-size:26px;line-height:1.1;display:flex;align-items:center;gap:10px}' +
    '#authGate p{margin:0;color:#566175;font-size:15px}' +
    '#authGate label{display:grid;gap:6px;font-weight:600;font-size:14px;color:#566175}' +
    '#authGate input{width:100%;box-sizing:border-box;min-height:46px;border:1px solid #D8DEE6;border-radius:10px;padding:10px 12px;font:16px inherit;font-family:inherit;color:#1B2230;background:#fff}' +
    '#authGate input:focus-visible,#authGate button:focus-visible{outline:2px solid #B3264F;outline-offset:2px}' +
    '#authGate .go{min-height:48px;border:0;border-radius:10px;background:#B3264F;color:#fff;font:inherit;font-weight:700;font-size:17px;cursor:pointer}' +
    '#authGate .go:disabled{opacity:.6;cursor:default}' +
    '#authGate .lnk{border:0;background:none;padding:4px 0;color:#B3264F;font:inherit;font-size:15px;text-decoration:underline;text-underline-offset:2px;cursor:pointer;justify-self:start}' +
    '#authGate .msg{font-size:15px;border-radius:10px;padding:10px 12px}' +
    '#authGate .msg:empty{display:none}' +
    '#authGate .msg.bad{background:#FBEAEA;color:#8E1B14}' +
    '#authGate .msg.ok{background:#E6F4EC;color:#146B3E}' +
    '.appfoot{max-width:960px;margin:0 auto;padding:0 16px calc(96px + env(safe-area-inset-bottom,0px));font-size:13px;color:#566175;display:flex;gap:8px;flex-wrap:wrap;align-items:center}' +
    '.appfoot button{border:0;background:none;padding:6px 0;color:#566175;font:inherit;text-decoration:underline;cursor:pointer}';
  var CUPCAKE = '<svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="#B3264F" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 11a7 7 0 0 1 14 0"/><path d="M4 11h16l-2 9H6z"/><path d="M12 4V2"/></svg>';

  var gate, view = 'signin', busy = false, message = '', messageKind = 'bad';
  function h(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function setMsg(t, kind) { message = t || ''; messageKind = kind || 'bad'; render(); }
  function render() {
    if (!gate) return;
    var kept = {};
    gate.querySelectorAll('input[id]').forEach(function (el) { kept[el.id] = el.value; });
    var body = '';
    if (view === 'signin') {
      body = '<p>Sign in with the email and password for your bakery account.</p>' +
        '<form id="agForm" novalidate>' +
        '<label>Email<input type="email" id="agEmail" autocomplete="username" required></label>' +
        '<label style="margin-top:12px">Password<input type="password" id="agPass" autocomplete="current-password" required></label>' +
        '<button class="go" style="margin-top:16px;width:100%" ' + (busy ? 'disabled' : '') + '>' + (busy ? 'Signing in…' : 'Sign in') + '</button></form>' +
        '<button class="lnk" data-v="forgot" type="button">Forgot your password?</button>';
    } else if (view === 'forgot') {
      body = '<p>Enter your email and we\'ll send you a link to choose a new password.</p>' +
        '<form id="agForm" novalidate><label>Email<input type="email" id="agEmail" autocomplete="username" required></label>' +
        '<button class="go" style="margin-top:16px;width:100%" ' + (busy ? 'disabled' : '') + '>' + (busy ? 'Sending…' : 'Send link') + '</button></form>' +
        '<button class="lnk" data-v="signin" type="button">Back to sign in</button>';
    } else if (view === 'setpass') {
      body = '<p>' + (linkType === 'invite' ? 'Welcome! Choose a password for your account.' : 'Choose a new password.') + '</p>' +
        '<form id="agForm" novalidate><label>New password<input type="password" id="agPass" autocomplete="new-password" minlength="8" required></label>' +
        '<label style="margin-top:12px">Type it again<input type="password" id="agPass2" autocomplete="new-password" minlength="8" required></label>' +
        '<button class="go" style="margin-top:16px;width:100%" ' + (busy ? 'disabled' : '') + '>' + (busy ? 'Saving…' : 'Save password') + '</button></form>';
    } else if (view === 'name') {
      body = '<p>What should we call you? Your name shows on announcements and the schedule.</p>' +
        '<form id="agForm" novalidate><label>Your name<input type="text" id="agName" autocomplete="given-name" maxlength="40" required></label>' +
        '<button class="go" style="margin-top:16px;width:100%" ' + (busy ? 'disabled' : '') + '>' + (busy ? 'Saving…' : 'Continue') + '</button></form>';
    } else if (view === 'loading') {
      body = '<p>Opening your order book…</p>';
    }
    gate.innerHTML = '<div class="card" role="dialog" aria-modal="true" aria-labelledby="agTitle"><h1 id="agTitle">' + CUPCAKE + 'Bakery Order Book</h1>' +
      body + '<div class="msg ' + messageKind + '" role="status">' + h(message) + '</div></div>';
    gate.querySelectorAll('input[id]').forEach(function (el) { if (kept[el.id] != null && el.type !== 'password') el.value = kept[el.id]; });
    var f = gate.querySelector('#agForm');
    if (f) f.addEventListener('submit', onSubmit);
    gate.querySelectorAll('[data-v]').forEach(function (b) { b.addEventListener('click', function () { view = b.dataset.v; message = ''; render(); }); });
    var first = gate.querySelector('input');
    if (first) setTimeout(function () { first.focus(); }, 30);
  }
  function show(v) { view = v; if (gate) { gate.hidden = false; render(); } }

  async function onSubmit(ev) {
    ev.preventDefault();
    if (busy) return;
    var vals = {};
    gate.querySelectorAll('input[id]').forEach(function (el) { vals[el.id] = el.value; });
    var q = function (id) { return String(vals[id] || '').trim(); };
    busy = true; message = ''; render();
    gate.querySelectorAll('input[type=password]').forEach(function (el) { el.value = vals[el.id] || ''; });
    try {
      if (view === 'signin') {
        var email = q('agEmail'), pass = vals.agPass || '';
        if (!email || !pass) throw err('x', 'Enter your email and password.');
        var r = await sb.auth.signInWithPassword({ email: email, password: pass });
        if (r.error) throw err('x', /invalid/i.test(r.error.message) ? 'That email and password don\'t match. Try again, or reset your password.' : r.error.message);
        busy = false;
        await afterSignIn(r.data.session);
        return;
      }
      if (view === 'forgot') {
        var em = q('agEmail');
        if (!em) throw err('x', 'Enter your email.');
        var rr = await sb.auth.resetPasswordForEmail(em, { redirectTo: location.origin + location.pathname });
        if (rr.error) throw err('x', rr.error.message);
        busy = false; view = 'signin'; setMsg('Check your email for a link to choose a new password.', 'ok');
        return;
      }
      if (view === 'setpass') {
        var p1 = vals.agPass || '', p2 = vals.agPass2 || '';
        if (p1.length < 8) throw err('x', 'Use at least 8 characters.');
        if (p1 !== p2) throw err('x', 'The two passwords don\'t match.');
        var u = await sb.auth.updateUser({ password: p1 });
        if (u.error) throw err('x', u.error.message);
        linkType = '';
        busy = false;
        var s = await sb.auth.getSession();
        await afterSignIn(s.data.session);
        return;
      }
      if (view === 'name') {
        var nm = q('agName');
        if (!nm) throw err('x', 'Enter your name.');
        await saveName(nm);
        busy = false;
        enterApp();
        return;
      }
    } catch (e) {
      busy = false; setMsg(e.message || 'Something went wrong. Try again.');
      return;
    }
    busy = false; render();
  }

  async function saveName(nm) {
    me.name = nm;
    await sb.auth.updateUser({ data: { name: nm } });
    var r = await sb.from('profiles').upsert({ id: me.id, name: nm, updated_at: new Date().toISOString() });
    if (r.error) console.warn('Could not save name', r.error);
  }

  async function afterSignIn(session) {
    if (!session) { show('signin'); return; }
    me.id = session.user.id;
    me.email = session.user.email || '';
    me.name = (session.user.user_metadata && session.user.user_metadata.name) || '';
    await shareTokenWithWorker(session);
    if (linkType === 'invite' || linkType === 'recovery') { show('setpass'); return; }
    if (!me.name) {
      var p = await sb.from('profiles').select('name').eq('id', me.id).maybeSingle();
      me.name = (p.data && p.data.name) || '';
    }
    if (!me.name) { show('name'); return; }
    sb.from('profiles').upsert({ id: me.id, name: me.name, updated_at: new Date().toISOString() }).then(function () {}, function () {});
    enterApp();
  }

  async function enterApp() {
    if (gate) { show('loading'); }
    await workerReady();
    if (gate) gate.hidden = true;
    addFooter();
    if (!started) { started = true; resolveReady(); }
  }

  function addFooter() {
    if (document.getElementById('appFoot')) { document.getElementById('appFootWho').textContent = me.name || me.email; return; }
    var f = document.createElement('div');
    f.className = 'appfoot'; f.id = 'appFoot';
    f.innerHTML = '<span>Signed in as <b id="appFootWho"></b></span><button type="button" id="appFootName">Change name</button><button type="button" id="appFootOut">Sign out</button>';
    document.body.appendChild(f);
    document.getElementById('appFootWho').textContent = me.name || me.email;
    document.getElementById('appFootOut').addEventListener('click', async function () {
      await sb.auth.signOut();
      await shareTokenWithWorker(null);
      location.reload();
    });
    document.getElementById('appFootName').addEventListener('click', async function () {
      var nm = (prompt('Your name', me.name) || '').trim();
      if (nm) { await saveName(nm); document.getElementById('appFootWho').textContent = nm; }
    });
  }

  sb.auth.onAuthStateChange(function (event, session) {
    if (event === 'PASSWORD_RECOVERY') linkType = 'recovery';
    if (session && (event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN')) shareTokenWithWorker(session);
    if (event === 'SIGNED_OUT' && started) location.reload();
  });

  function boot() {
    var st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
    gate = document.createElement('div'); gate.id = 'authGate';
    document.body.appendChild(gate);
    show('loading');
    sb.auth.getSession().then(function (r) {
      var session = r.data && r.data.session;
      if (session) return afterSignIn(session);
      if (linkError) { view = 'signin'; setMsg(/expired|invalid/i.test(linkError) ? 'That link has expired. Ask for a new one, or reset your password.' : linkError); return; }
      show('signin');
    }, function () { show('signin'); });
  }
  if (document.body) boot(); else document.addEventListener('DOMContentLoaded', boot);
})();
