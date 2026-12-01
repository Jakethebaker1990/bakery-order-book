/* Test-only stand-in for supabase-js: just the calls app-backend.js uses,
 * kept in memory and seeded from window.__MOCK_SEED. Photos and the
 * ask-claude function are served by tools/test_server.py. */
(function () {
  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function deepMerge(a, b) {
    if (!a || typeof a !== 'object' || Array.isArray(a) || !b || typeof b !== 'object' || Array.isArray(b)) return clone(b);
    var o = clone(a); Object.keys(b).forEach(function (k) { o[k] = deepMerge(o[k], b[k]); }); return o;
  }
  var KEY = 'mock-supabase-db';
  var state;
  try { state = JSON.parse(localStorage.getItem(KEY)); } catch (e) {}
  if (!state) {
    state = { docs: {}, profiles: {}, users: { 'u-owner': { id: 'u-owner', email: 'owner@example.com', password: 'bakery123', user_metadata: {}, app_metadata: { role: 'owner' } } }, session: null };
    (window.__MOCK_SEED || []).forEach(function (r) { state.docs[r.collection + '\u0000' + r.id] = r; });
  }
  function save() { localStorage.setItem(KEY, JSON.stringify(state)); }
  save();
  var channels = [], authCbs = [];
  function emit(evt, row, old) {
    channels.forEach(function (cb) { setTimeout(function () { cb({ eventType: evt, new: row || {}, old: old || {} }); }, 5); });
  }
  window.__mockRemoteWrite = function (collection, id, data) {
    var row = { collection: collection, id: id, data: data };
    state.docs[collection + '\u0000' + id] = row; save(); emit('UPDATE', clone(row));
  };
  window.__mockState = function () { return state; };

  function Query(table) {
    this.t = table; this.filters = []; this.op = 'select'; this.payload = null; this.single = false; this.rng = null; this.lim = null;
  }
  Query.prototype.select = function () { if (this.op !== 'delete' && this.op !== 'upsert') this.op = 'select'; return this; };
  Query.prototype.eq = function (k, v) { this.filters.push(function (r) { return r[k] === v; }); return this; };
  Query.prototype.in = function (k, arr) { this.filters.push(function (r) { return arr.indexOf(r[k]) >= 0; }); return this; };
  Query.prototype.ilike = function (k, p) { var re = new RegExp('^' + p.replace(/%/g, '.*') + '$', 'i'); this.filters.push(function (r) { return re.test(r[k] || ''); }); return this; };
  Query.prototype.order = function () { return this; };
  Query.prototype.limit = function (n) { this.lim = n; return this; };
  Query.prototype.range = function (a, b) { this.rng = [a, b]; return this; };
  Query.prototype.maybeSingle = function () { this.single = true; return this; };
  Query.prototype.upsert = function (row) { this.op = 'upsert'; this.payload = row; return this; };
  Query.prototype.delete = function () { this.op = 'delete'; return this; };
  Query.prototype.then = function (res, rej) {
    var self = this;
    return new Promise(function (r) { setTimeout(r, 10); }).then(function () { return self.run(); }).then(res, rej);
  };
  Query.prototype.run = function () {
    if (!state.session) return { data: null, error: { message: 'JWT expired', code: 'PGRST301' } };
    var tbl = this.t === 'docs' ? state.docs : state.profiles;
    var keyOf = this.t === 'docs' ? function (r) { return r.collection + '\u0000' + r.id; } : function (r) { return r.id; };
    var rows = Object.keys(tbl).map(function (k) { return tbl[k]; });
    var f = this.filters;
    rows = rows.filter(function (r) { return f.every(function (fn) { return fn(r); }); });
    if (this.op === 'upsert') {
      [].concat(this.payload).forEach(function (r) {
        var k = keyOf(r), existed = !!tbl[k];
        tbl[k] = Object.assign({}, tbl[k] || {}, clone(r)); save();
        if (tbl === state.docs) emit(existed ? 'UPDATE' : 'INSERT', clone(tbl[k]));
      });
      return { data: null, error: null };
    }
    if (this.op === 'delete') {
      rows.forEach(function (r) { delete tbl[keyOf(r)]; if (tbl === state.docs) emit('DELETE', null, { collection: r.collection, id: r.id }); });
      save();
      return { data: null, error: null };
    }
    rows.sort(function (a, b) { return String(a.id).localeCompare(String(b.id)); });
    if (this.rng) rows = rows.slice(this.rng[0], this.rng[1] + 1);
    if (this.lim) rows = rows.slice(0, this.lim);
    rows = clone(rows);
    if (this.single) return { data: rows[0] || null, error: null };
    return { data: rows, error: null };
  };

  function session() { return state.session; }
  window.supabase = {
    createClient: function (url) {
      return {
        auth: {
          getSession: async function () { return { data: { session: session() }, error: null }; },
          getUser: async function () { var s = session(); return { data: { user: s ? Object.assign({}, s.user, { app_metadata: clone(state.users[s.user.id].app_metadata || {}) }) : null }, error: null }; },
          onAuthStateChange: function (cb) { authCbs.push(cb); return { data: { subscription: { unsubscribe: function () {} } } }; },
          signInWithPassword: async function (o) {
            var u = Object.values(state.users).find(function (x) { return x.email === o.email && x.password === o.password; });
            if (!u) return { data: {}, error: { message: 'Invalid login credentials' } };
            state.session = { access_token: 'mock-token', user: { id: u.id, email: u.email, user_metadata: clone(u.user_metadata), app_metadata: clone(u.app_metadata || {}) } }; save();
            authCbs.forEach(function (cb) { cb('SIGNED_IN', state.session); });
            return { data: { session: state.session }, error: null };
          },
          updateUser: async function (o) {
            var u = state.users[state.session.user.id];
            if (o.password) u.password = o.password;
            if (o.data) { u.user_metadata = Object.assign({}, u.user_metadata, o.data); state.session.user.user_metadata = clone(u.user_metadata); }
            save(); return { data: { user: state.session.user }, error: null };
          },
          resetPasswordForEmail: async function () { return { data: {}, error: null }; },
          signOut: async function () { state.session = null; save(); return { error: null }; }
        },
        from: function (t) { return new Query(t); },
        rpc: async function (name, a) {
          await new Promise(function (r) { setTimeout(r, 10); });
          var k = a.p_collection + '\u0000' + a.p_id;
          if (!state.docs[k]) return { data: null, error: { code: 'P0002', message: 'not_found' } };
          state.docs[k].data = deepMerge(state.docs[k].data, a.p_patch); save();
          emit('UPDATE', clone(state.docs[k]));
          return { data: state.docs[k].data, error: null };
        },
        channel: function () {
          var cb = null;
          var ch = {
            on: function (_t, _f, fn) { cb = fn; return ch; },
            subscribe: function (st) { channels.push(function (p) { cb && cb(p); }); setTimeout(function () { st && st('SUBSCRIBED'); }, 5); return ch; }
          };
          return ch;
        },
        storage: {
          from: function () {
            return {
              upload: async function (id, blob, o) {
                var r = await fetch(url + '/storage/v1/object/uploads/' + id, { method: 'POST', body: blob, headers: { 'Content-Type': o.contentType } });
                return r.ok ? { data: { path: id }, error: null } : { data: null, error: { message: 'upload failed' } };
              },
              remove: async function () { return { data: [], error: null }; },
              list: async function () { return { data: [], error: null }; }
            };
          }
        }
      };
    }
  };
})();
