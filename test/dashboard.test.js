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

test('setting filter/exit tersimpan persisten, butuh password+CSRF, tampil di Strategi', async () => {
  const cfg = tmpCfg({ DASHBOARD_PASSWORD: 'rahasia' });
  await withServer(cfg, {}, async (base) => {
    const auth = { authorization: basic('rahasia'), 'content-type': 'application/x-www-form-urlencoded' };
    const html = await (await fetch(base + '/', { headers: { authorization: basic('rahasia') } })).text();
    assert.match(html, /Filter likuiditas/);
    assert.match(html, /≥500 ribu USDT/);
    assert.match(html, /≥1 juta USDT/);
    assert.match(html, /≥2 juta USDT/);
    assert.match(html, /Filter tren EMA50 harian/);
    assert.match(html, /TP2 \(\+2R\)/);
    assert.match(html, /TP3 \(\+3R\)/);

    const bad = await fetch(base + '/settings/strategy', {
      method: 'POST', headers: auth,
      body: new URLSearchParams({ csrf: 'salah', exitTargetR: '3' }),
    });
    assert.equal(bad.status, 403);
    assert.deepEqual(loadSettings(cfg), {});

    for (const patch of [
      { liquidityFilter: 'false' },
      { minVolume24hUsdt: '500000' },
      { trendFilterEma50: 'true' },
      { exitTargetR: '3' },
    ]) {
      const res = await fetch(base + '/settings/strategy', {
        method: 'POST', headers: auth, redirect: 'manual',
        body: new URLSearchParams({ csrf: 'test-csrf', ...patch }),
      });
      assert.equal(res.status, 303);
    }
    assert.deepEqual(loadSettings(cfg), {
      liquidityFilter: false, minVolume24hUsdt: 500_000,
      trendFilterEma50: true, exitTargetR: 3,
    });
    const status = await (await fetch(base + '/api/status', { headers: { authorization: basic('rahasia') } })).json();
    assert.deepEqual(status.strategy, {
      liquidityFilter: false, minVolume24hUsdt: 500_000,
      trendFilterEma50: true, exitTargetR: 3, source: 'dashboard',
    });
    // Nilai tidak valid ditolak, setting lama tidak berubah.
    const invalid = await fetch(base + '/settings/strategy', {
      method: 'POST', headers: auth,
      body: new URLSearchParams({ csrf: 'test-csrf', exitTargetR: '4' }),
    });
    assert.equal(invalid.status, 400);
    assert.equal(loadSettings(cfg).exitTargetR, 3);
  });
});

test('tanpa DASHBOARD_PASSWORD setting filter/exit ditolak', async () => {
  const cfg = tmpCfg();
  await withServer(cfg, {}, async (base) => {
    const res = await fetch(base + '/settings/strategy', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: 'test-csrf', liquidityFilter: 'false' }),
    });
    assert.equal(res.status, 403);
    assert.deepEqual(loadSettings(cfg), {});
  });
});

test('posisi terbuka lama terkunci TP2 walau setting diganti TP3', async () => {
  const cfg = tmpCfg({ DASHBOARD_PASSWORD: 'rahasia' });
  const { saveSettings } = require('../src/settings');
  const { saveState, emptyState } = require('../src/state');
  saveSettings(cfg, { exitTargetR: 3 });
  const state = emptyState(cfg);
  state.position = {
    symbol: 'ZROUSDT', modalUsdt: 50, sizingMode: 'tetap',
    entry: 100, riskDistance: 5, stopLoss: 95, tp1: 105, tp2: 110, tp3: 115,
    tpHit: 1, score: 55.7, openedAt: new Date().toISOString(), lastPrice: 108,
    // tanpa exitTargetR: posisi lama
  };
  saveState(cfg, state);
  await withServer(cfg, {}, async (base) => {
    const html = await (await fetch(base + '/', { headers: { authorization: basic('rahasia') } })).text();
    assert.match(html, /TP1 \/ Exit penuh/);
    assert.match(html, /TP2 110/);
    assert.match(html, /terkunci TP2 sejak dibuka; setting sekarang TP3/);
    const status = await (await fetch(base + '/api/status', { headers: { authorization: basic('rahasia') } })).json();
    assert.equal(status.strategy.exitTargetR, 3);
  });
});
