'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../src/config');
const { createDashboardServer, isScanMinute } = require('../src/bot');
const { loadSettings } = require('../src/settings');

function tmpCfg(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-screener-'));
  return loadConfig({ DATA_DIR: dir, RUN_SCAN_ON_START: 'false', ...env });
}
const basic = (pass) => 'Basic ' + Buffer.from(`user:${pass}`).toString('base64');

async function withServer(cfg, runtime, fn) {
  const server = createDashboardServer(cfg, runtime, { csrfToken: 'test-csrf' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test('dashboard menampilkan badge PAPER, tab, dan kontrol modal', async () => {
  const cfg = tmpCfg({ DASHBOARD_PASSWORD: 'rahasia' });
  await withServer(cfg, {}, async (base) => {
    const noAuth = await fetch(base + '/');
    assert.equal(noAuth.status, 401);
    const health = await fetch(base + '/health');
    assert.equal(health.status, 200);
    const html = await (await fetch(base + '/', { headers: { authorization: basic('rahasia') } })).text();
    assert.match(html, /PAPER/);
    assert.match(html, /Compounding/);
    assert.match(html, /Tetap \$50\.00/);
    assert.match(html, /Screener/);
  });
});

test('setting modal compounding tersimpan persisten, butuh password+CSRF', async () => {
  const cfg = tmpCfg({ DASHBOARD_PASSWORD: 'rahasia' });
  await withServer(cfg, {}, async (base) => {
    const auth = { authorization: basic('rahasia'), 'content-type': 'application/x-www-form-urlencoded' };
    const bad = await fetch(base + '/settings/sizing', {
      method: 'POST', headers: auth,
      body: new URLSearchParams({ csrf: 'salah', compounding: 'true' }),
    });
    assert.equal(bad.status, 403);
    const ok = await fetch(base + '/settings/sizing', {
      method: 'POST', headers: auth, redirect: 'manual',
      body: new URLSearchParams({ csrf: 'test-csrf', compounding: 'true' }),
    });
    assert.equal(ok.status, 303);
    const ok2 = await fetch(base + '/settings/sizing', {
      method: 'POST', headers: auth, redirect: 'manual',
      body: new URLSearchParams({ csrf: 'test-csrf', compoundPct: '50' }),
    });
    assert.equal(ok2.status, 303);
    assert.deepEqual(loadSettings(cfg), { compounding: true, compoundPct: 50 });
    const status = await (await fetch(base + '/api/status', { headers: { authorization: basic('rahasia') } })).json();
    assert.equal(status.sizing.compounding, true);
    assert.equal(status.sizing.nextModalUsdt, 25); // 50% dari equity 50
  });
});

test('tanpa DASHBOARD_PASSWORD perubahan setting ditolak', async () => {
  const cfg = tmpCfg();
  await withServer(cfg, {}, async (base) => {
    const res = await fetch(base + '/settings/sizing', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: 'test-csrf', compounding: 'true' }),
    });
    assert.equal(res.status, 403);
  });
});

test('jadwal scan hanya menit .01 pada jam scan WIB', () => {
  // 07.01 WIB = 00.01 UTC
  assert.ok(isScanMinute(new Date('2026-12-17T00:01:30Z')));
  assert.equal(isScanMinute(new Date('2026-12-17T00:02:30Z')), null);
  assert.equal(isScanMinute(new Date('2026-12-17T01:01:30Z')), null); // 08.01 WIB
});
