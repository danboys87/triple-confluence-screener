'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { loadConfig } = require('../src/config');
const { loadState, saveState, emptyState } = require('../src/state');
const live = require('../src/live');
const bot = require('../src/bot');

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'tc-live-')); }
function liveCfg(env = {}) {
  return loadConfig({
    DATA_DIR: tmpDir(), RUN_SCAN_ON_START: 'false',
    LIVE_TRADING: 'true',
    BITGET_API_KEY: 'test-key', BITGET_API_SECRET: 'test-secret',
    BITGET_API_PASSPHRASE: 'test-pass',
    ...env,
  });
}
const jsonRes = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data,
});
const okData = (data) => jsonRes({ code: '00000', msg: 'success', data });

test('signing HMAC-SHA256 base64 sesuai vektor uji', () => {
  const expected = crypto.createHmac('sha256', 'test-secret')
    .update('1700000000000POST/api/v2/spot/trade/place-order{"symbol":"BTCUSDT"}')
    .digest('base64');
  assert.equal(
    live.sign('test-secret', '1700000000000', 'POST',
      '/api/v2/spot/trade/place-order', '{"symbol":"BTCUSDT"}'),
    expected);
});

test('default paper; LIVE_TRADING=true tanpa key lengkap gagal start', () => {
  const cfg = loadConfig({ DATA_DIR: tmpDir() });
  assert.equal(cfg.liveTrading, false);
  assert.throws(
    () => loadConfig({ DATA_DIR: tmpDir(), LIVE_TRADING: 'true' }),
    /key Bitget belum lengkap/);
  assert.throws(
    () => loadConfig({
      DATA_DIR: tmpDir(), LIVE_TRADING: 'true',
      BITGET_API_KEY: 'k', BITGET_API_SECRET: 's',
    }),
    /BITGET_API_PASSPHRASE/);
  assert.equal(liveCfg().liveTrading, true);
});

test('paper default tidak menyentuh endpoint private', async () => {
  const cfg = loadConfig({ DATA_DIR: tmpDir(), DASHBOARD_PASSWORD: 'rahasia' });
  const server = bot.createDashboardServer(cfg, {}, { csrfToken: 'x' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const health = await (await fetch(base + '/health')).json();
    assert.equal(health.mode, 'paper');
    const auth = { authorization: 'Basic ' + Buffer.from('u:rahasia').toString('base64') };
    const status = await (await fetch(base + '/api/status', { headers: auth })).json();
    assert.equal(status.mode, 'paper');
    assert.equal(status.live, null);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('state paper ditolak saat live, state live ditolak saat paper', () => {
  const dir = tmpDir();
  const paperCfg = loadConfig({ DATA_DIR: dir });
  saveState(paperCfg, { ...emptyState(paperCfg), closedPnlUsdt: 5 });
  assert.throws(() => loadState(liveCfg({ DATA_DIR: dir })), /DATA_DIR bersih/);

  const dir2 = tmpDir();
  const lcfg = liveCfg({ DATA_DIR: dir2 });
  saveState(lcfg, emptyState(lcfg));
  assert.equal(loadState(lcfg).mode, 'live');
  assert.throws(() => loadState(loadConfig({ DATA_DIR: dir2 })), /buku live/);

  // State lama tanpa field mode = paper.
  const dir3 = tmpDir();
  fs.writeFileSync(path.join(dir3, 'state.json'),
    JSON.stringify({ position: null, history: [], closedPnlUsdt: 1, lastScan: null }));
  assert.equal(loadState(loadConfig({ DATA_DIR: dir3 })).mode, 'paper');
  assert.throws(() => loadState(liveCfg({ DATA_DIR: dir3 })), /buku paper/);
});

test('clientOid deterministik dan floor presisi/minimum', () => {
  assert.equal(live.clientOidFor('BTCUSDT-123', 'buy'), live.clientOidFor('BTCUSDT-123', 'buy'));
  assert.notEqual(live.clientOidFor('BTCUSDT-123', 'buy'), live.clientOidFor('BTCUSDT-123', 'sell'));
  assert.notEqual(live.clientOidFor('BTCUSDT-123', 'buy', 1), live.clientOidFor('BTCUSDT-123', 'buy'));
  assert.equal(live.floorToPrecision(1.23456789, 4), 1.2345);
  assert.equal(live.formatQty(0.1 + 0.2, 6), '0.300000');
  const info = { symbol: 'BTCUSDT', quoteCoin: 'USDT', status: 'online', minTradeUsdt: 10 };
  assert.equal(live.symbolBlockReason(info, 50), null);
  assert.match(live.symbolBlockReason(info, 5), /di bawah minimum/);
  assert.match(live.symbolBlockReason({ ...info, status: 'offline' }, 50), /bukan online/);
});

test('kill switch dan batas rugi harian memblokir open, bukan exit', () => {
  const cfg = liveCfg({ KILL_SWITCH: 'true' });
  assert.match(live.openBlockReason(cfg, emptyState(cfg)), /KILL_SWITCH/);

  const cfg2 = liveCfg({ MAX_DAILY_LOSS_USDT: '10' });
  const state = emptyState(cfg2);
  state.history = [{ closedAt: new Date().toISOString(), netUsdt: -10.5 }];
  assert.match(live.openBlockReason(cfg2, state), /batas rugi harian/);
  state.history = [{ closedAt: new Date().toISOString(), netUsdt: -9 }];
  assert.equal(live.openBlockReason(cfg2, state), null);
  state.pendingOrder = { side: 'buy', symbol: 'BTCUSDT', clientOid: 'tcs-x-buy' };
  assert.match(live.openBlockReason(cfg2, state), /belum final/);
});

// Mock fetch Bitget: catat panggilan, respons per rute.
function mockBitget(routes) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    calls.push({ method: opts.method || 'GET', path: u.pathname, headers: opts.headers, body: opts.body });
    const route = routes[`${opts.method || 'GET'} ${u.pathname}`];
    if (!route) return jsonRes({ code: '40404', msg: 'not found' }, 404);
    return route(u, opts, calls);
  };
  return { fetchImpl, calls };
}

test('order market: header signing lengkap, error jaringan cek existing dulu', async () => {
  const cfg = liveCfg();
  let placeCalls = 0;
  const { fetchImpl, calls } = mockBitget({
    'POST /api/v2/spot/trade/place-order': () => {
      placeCalls++;
      throw new Error('socket hang up'); // tidak pasti: mungkin sudah terkirim
    },
    'GET /api/v2/spot/trade/orderInfo': () => okData({
      orderId: '111', clientOid: 'tcs-abc-buy', symbol: 'BTCUSDT',
      status: 'filled', priceAvg: '100', baseVolume: '0.5', quoteVolume: '50',
    }),
  });
  const client = new live.BitgetLiveClient(cfg, { fetchImpl, now: () => 1700000000000 });
  const res = await client.placeMarketOrder({
    symbol: 'BTCUSDT', side: 'buy', size: '50.00', clientOid: 'tcs-abc-buy',
  });
  assert.equal(placeCalls, 1); // tidak kirim ulang membabi buta
  assert.equal(res.existing.status, 'filled');
  const place = calls.find((c) => c.path.endsWith('place-order'));
  assert.equal(place.headers['ACCESS-KEY'], 'test-key');
  assert.equal(place.headers['ACCESS-PASSPHRASE'], 'test-pass');
  assert.equal(place.headers['ACCESS-TIMESTAMP'], '1700000000000');
  assert.equal(place.headers.locale, 'en-US');
  assert.equal(place.headers['ACCESS-SIGN'],
    live.sign('test-secret', '1700000000000', 'POST',
      '/api/v2/spot/trade/place-order', place.body));
});

test('order ditolak exchange (definite) tidak di-retry', async () => {
  const cfg = liveCfg();
  let placeCalls = 0;
  const { fetchImpl } = mockBitget({
    'POST /api/v2/spot/trade/place-order': () => {
      placeCalls++;
      return jsonRes({ code: '43012', msg: 'insufficient balance' }, 400);
    },
  });
  const client = new live.BitgetLiveClient(cfg, { fetchImpl });
  await assert.rejects(
    client.placeMarketOrder({ symbol: 'BTCUSDT', side: 'buy', size: '50', clientOid: 'x' }),
    /insufficient balance/);
  assert.equal(placeCalls, 1);
});

test('open live end-to-end mock: rekonsiliasi, buy, fill aktual tercatat', async () => {
  const cfg = liveCfg();
  const state = emptyState(cfg);
  const { fetchImpl, calls } = mockBitget({
    'GET /api/v2/spot/account/assets': () => okData([
      { coin: 'USDT', available: '200', frozen: '0' },
    ]),
    'GET /api/v2/spot/trade/unfilled-orders': () => okData([]),
    'GET /api/v2/spot/public/symbols': () => okData([{
      symbol: 'BTCUSDT', baseCoin: 'BTC', quoteCoin: 'USDT', status: 'online',
      quantityPrecision: '6', pricePrecision: '2', minTradeUSDT: '5',
    }]),
    'POST /api/v2/spot/trade/place-order': () => okData({ orderId: '222' }),
    'GET /api/v2/spot/trade/orderInfo': () => okData({
      orderId: '222', symbol: 'BTCUSDT', status: 'filled',
      priceAvg: '100.5', baseVolume: '0.4975', quoteVolume: '50',
      feeDetail: JSON.stringify({ newFees: { c: 'USDT', fee: '0.05' } }),
    }),
  });
  const client = new live.BitgetLiveClient(cfg, { fetchImpl });
  const pick = {
    symbol: 'BTCUSDT', marketPrice: 100, riskDistance: 2,
    score: 80, signalBarTime: 1700000000000,
  };
  const pos = await bot.openLivePosition(cfg, state, pick, 50, { liveClient: client });
  assert.ok(pos);
  assert.equal(pos.live, true);
  assert.equal(pos.entry, 100.5); // fill aktual, bukan harga sinyal
  assert.equal(pos.qty, 0.4975);
  assert.equal(pos.buyFeeUsdt, 0.05);
  assert.equal(state.pendingOrder, null);
  const place = calls.find((c) => c.path.endsWith('place-order'));
  const payload = JSON.parse(place.body);
  assert.equal(payload.side, 'buy');
  assert.equal(payload.size, '50.00'); // market buy by quote amount
  assert.match(payload.clientOid, /^tcs-[0-9a-f]{16}-buy$/);
});

test('open live diblokir saldo tak dikenal dan kill switch', async () => {
  const cfg = liveCfg();
  const state = emptyState(cfg);
  const { fetchImpl, calls } = mockBitget({
    'GET /api/v2/spot/account/assets': () => okData([
      { coin: 'USDT', available: '200', frozen: '0' },
      { coin: 'DOGE', available: '1000', frozen: '0' },
    ]),
    'GET /api/v2/spot/trade/unfilled-orders': () => okData([]),
  });
  const client = new live.BitgetLiveClient(cfg, { fetchImpl });
  const pick = { symbol: 'BTCUSDT', marketPrice: 100, riskDistance: 2, score: 80, signalBarTime: 1 };
  assert.equal(await bot.openLivePosition(cfg, state, pick, 50, { liveClient: client }), null);
  assert.equal(calls.filter((c) => c.path.endsWith('place-order')).length, 0);

  const cfgKill = liveCfg({ KILL_SWITCH: 'true' });
  assert.equal(
    await bot.openLivePosition(cfgKill, emptyState(cfgKill), pick, 50, { liveClient: client }),
    null);
});

test('close live: sell qty floor presisi, PnL dari fill aktual', async () => {
  const cfg = liveCfg();
  const state = emptyState(cfg);
  state.position = {
    id: 'BTCUSDT-1', live: true, symbol: 'BTCUSDT', baseCoin: 'BTC',
    quantityPrecision: 4, qty: 0.49759, modalUsdt: 50, sizingMode: 'tetap',
    entry: 100.5, riskDistance: 2, stopLoss: 98.5, tp1: 102.5, tp2: 104.5, tp3: 106.5,
    tpHit: 0, score: 80, openedAt: new Date().toISOString(), lastPrice: 104.5,
    buyClientOid: 'tcs-x-buy', buyOrderId: '222', buyFeeUsdt: 0.05,
  };
  let sellPayload = null;
  const { fetchImpl } = mockBitget({
    'POST /api/v2/spot/trade/place-order': (u, opts) => {
      sellPayload = JSON.parse(opts.body);
      return okData({ orderId: '333' });
    },
    'GET /api/v2/spot/trade/orderInfo': () => okData({
      orderId: '333', symbol: 'BTCUSDT', status: 'filled',
      priceAvg: '104.5', baseVolume: '0.4975', quoteVolume: '51.99',
      feeDetail: JSON.stringify({ newFees: { c: 'USDT', fee: '0.05' } }),
    }),
  });
  const client = new live.BitgetLiveClient(cfg, { fetchImpl });
  const record = await bot.closePosition(cfg, state, 'TP2', 104.5, { liveClient: client });
  assert.equal(sellPayload.side, 'sell');
  assert.equal(sellPayload.size, '0.4975'); // floor ke 4 desimal
  assert.match(sellPayload.clientOid, /^tcs-[0-9a-f]{16}-sell$/);
  assert.equal(record.live, true);
  assert.equal(record.exitPrice, 104.5);
  // net = 51.99 - 0.05 (fee sell) - 50 (modal) - 0.05 (fee buy) = 1.89
  assert.ok(Math.abs(record.netUsdt - 1.89) < 1e-9);
  assert.equal(state.position, null);
  assert.equal(state.pendingOrder, null);
});
