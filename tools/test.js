// Browser test against the stand-in backend: node tools/test.js
// (start `python3 tools/test_server.py 8765` first)
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const BASE = 'http://localhost:8765/';
const seed = [];
for (const col of fs.readdirSync(path.join(ROOT, 'export'))) {
  if (col.startsWith('_')) continue;
  for (const f of fs.readdirSync(path.join(ROOT, 'export', col)).filter(f => f.endsWith('.json') && !f.startsWith('.'))) {
    seed.push({ collection: col, id: f.replace(/\.json$/, ''), data: JSON.parse(fs.readFileSync(path.join(ROOT, 'export', col, f))) });
  }
}

let failures = 0;
const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) failures++; };

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  await ctx.addInitScript(s => { window.__MOCK_SEED = s; }, seed);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) errors.push(m.text()); });

  await page.goto(BASE);
  await page.waitForSelector('#authGate #agEmail');
  check(await page.isVisible('#authGate'), 'sign-in screen shows first');

  await page.fill('#agEmail', 'owner@example.com');
  await page.fill('#agPass', 'wrong-password');
  await page.click('#authGate .go');
  await page.waitForSelector('#authGate .msg.bad:not(:empty)');
  check(/don't match/.test(await page.textContent('#authGate .msg')), 'wrong password is explained');

  await page.fill('#agPass', 'bakery123');
  await page.click('#authGate .go');
  await page.waitForSelector('#authGate #agName');
  check(true, 'first sign-in asks for a name');
  await page.fill('#agName', 'Jake');
  await page.click('#authGate .go');
  await page.waitForSelector('#authGate', { state: 'hidden', timeout: 15000 });
  check(true, 'app opens after sign-in');
  await page.waitForTimeout(1500);
  check(!(await page.isVisible('#loadNote')) || !/isn't available|stopped syncing/.test(await page.textContent('#loadNote')), 'no "saving isn\'t available" banner');
  await page.screenshot({ path: path.join(ROOT, 'tools', 'shot-orders.png') });

  // Every tab opens without errors.
  const tabs = await page.$$eval('.tabs button', bs => bs.filter(b => b.offsetParent).map(b => b.id || b.textContent.trim()));
  for (const t of tabs) {
    await page.evaluate(id => { const b = document.getElementById(id) || [...document.querySelectorAll('.tabs button')].find(x => x.textContent.trim() === id); b && b.click(); }, t);
    await page.waitForTimeout(400);
  }
  check(tabs.length >= 4, `opened ${tabs.length} tabs: ${tabs.join(', ')}`);

  // Data really comes from the database.
  const n = await page.evaluate(async () => { const db = await window.claude.use('db'); return new Promise(r => { const u = db.collection('inventory').onSnapshot(s => { u(); r(s.size); }); }); });
  check(n === 30, `inventory loaded (${n} items)`);

  // Write, merge-update, delete.
  const ok = await page.evaluate(async () => {
    const db = await window.claude.use('db');
    const ref = await db.collection('tasks').add({ text: 'Test task', due: '2026-12-02', meta: { a: 1, b: 2 } });
    await ref.update({ meta: { b: 3 }, done: true });
    const g = await ref.get();
    const d = g.data();
    await ref.delete();
    const gone = await ref.get();
    return d.text === 'Test task' && d.meta.a === 1 && d.meta.b === 3 && d.done === true && !gone.exists;
  });
  check(ok, 'add / update (nested merge) / delete work');

  // A change from someone else shows up live.
  const today = await page.evaluate(() => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); });
  await page.evaluate(() => document.getElementById('tab-orders') && document.getElementById('tab-orders').click());
  await page.evaluate(t => window.__mockRemoteWrite('orders', 'remote1', { customer: 'Remote Person', pickupDate: t, pickupTime: '10:00', status: 'new', payment: 'unpaid', items: [{ name: 'Brownies', qty: 6 }], createdAt: Date.now() }), today);
  await page.waitForTimeout(800);
  check((await page.content()).includes('Remote Person'), 'order added by someone else appears without reloading');

  // Photos: old ones load, new uploads work.
  const photo = await page.evaluate(async () => { const r = await fetch('/_blob/2bf0094af16e429a45f96b3b776f233d'); return r.status + ' ' + r.headers.get('content-type') + ' ' + (await r.blob()).size; });
  check(/^200 image\/jpeg 312324$/.test(photo), 'existing photo loads (' + photo + ')');
  const up = await page.evaluate(async () => {
    const assets = await window.claude.use('assets');
    const c = document.createElement('canvas'); c.width = c.height = 20;
    const blob = await new Promise(r => c.toBlob(r, 'image/png'));
    const u = await assets.upload(blob, { type: 'image/png' });
    const r = await fetch(u.url);
    return r.status;
  });
  check(up === 200, 'new photo uploads and shows');

  // Claude calls go through the server function.
  const js = await page.evaluate(async () => { const s = await window.claude.use('sample'); const lim = await s.limits(); const v = await s.json('Read this', { images: [] }); return !!lim.images && v.customer; });
  check(js === 'Test Customer', 'photo reading (Claude) call works');

  // Downloads.
  const [dl] = await Promise.all([page.waitForEvent('download'), page.evaluate(async () => (await window.claude.use('downloads')).save({ filename: 'x.txt', data: 'hi' }))]);
  check(dl.suggestedFilename() === 'x.txt', 'file download works');

  // Name shows on announcements.
  const nm = await page.evaluate(async () => (await (await window.claude.use('user')).me()).name);
  check(nm === 'Jake', 'signed-in name is available to the page');

  // Owner can invite and remove team accounts.
  check(await page.isVisible('#teamBtn'), 'owner sees the Team button');
  await page.click('#teamBtn');
  await page.waitForSelector('#teamPanel .person');
  await page.fill('#tpEmail', 'katie@example.com');
  await page.click('#teamPanel .go');
  await page.waitForSelector('#teamPanel .msg.ok:not(:empty)');
  await page.waitForFunction(() => document.querySelector('#teamPanel').textContent.includes('katie@example.com'));
  check(/Hasn't joined yet/.test(await page.textContent('#teamPanel')), 'invited person shows as not joined yet');
  await page.screenshot({ path: path.join(ROOT, 'tools', 'shot-team.png') });
  await page.click('#teamPanel [data-remove]');
  await page.click('#teamPanel [data-remove]');
  await page.waitForFunction(() => ![...document.querySelectorAll('#teamPanel .person')].some(e => e.textContent.includes('katie@example.com')));
  check(true, 'removing someone takes two taps and works');
  await page.click('#tpClose');
  check(await page.isHidden('#teamPanel'), 'Team panel closes');

  // Stays signed in after reload.
  await page.reload();
  await page.waitForSelector('#authGate', { state: 'hidden', timeout: 15000 });
  check(true, 'stays signed in after reopening');
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(ROOT, 'tools', 'shot-phone.png'), fullPage: false });

  const sw = await page.evaluate(() => !!navigator.serviceWorker.controller);
  check(sw, 'installable-app worker is running');

  check(errors.length === 0, 'no errors in the console' + (errors.length ? ':\n  ' + errors.join('\n  ') : ''));
  await browser.close();
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
