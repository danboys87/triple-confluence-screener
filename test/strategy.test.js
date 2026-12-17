'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const s = require('../src/strategy');

const cfg = {
  driftToleranceR: 0.25, maxSignalAgeCandles: 2,
  minVolume24hUsdt: 1_000_000, trendFilterEma50: false,
  positionUsdt: 50, compounding: false, compoundPct: 100,
  initialEquityUsdt: 50, feeRate: 0.001,
};

test('status Layak/Tunggu/Terlambat dari geseran R', () => {
  assert.equal(s.signalStatus({ driftR: 0.1, tp1Touched: false, ageCandles: 0 }, cfg), 'Layak');
  assert.equal(s.signalStatus({ driftR: 0.25, tp1Touched: false, ageCandles: 2 }, cfg), 'Layak');
  assert.equal(s.signalStatus({ driftR: -0.5, tp1Touched: false, ageCandles: 1 }, cfg), 'Layak');
  assert.equal(s.signalStatus({ driftR: 0.5, tp1Touched: false, ageCandles: 1 }, cfg), 'Tunggu');
  assert.equal(s.signalStatus({ driftR: 1, tp1Touched: false, ageCandles: 1 }, cfg), 'Tunggu');
  assert.equal(s.signalStatus({ driftR: 1.01, tp1Touched: false, ageCandles: 0 }, cfg), 'Terlambat');
  assert.equal(s.signalStatus({ driftR: 0.1, tp1Touched: true, ageCandles: 0 }, cfg), 'Terlambat');
  assert.equal(s.signalStatus({ driftR: 0.1, tp1Touched: false, ageCandles: 3 }, cfg), 'Terlambat');
});

test('filter likuiditas wajib, EMA50 hanya bila aktif', () => {
  const sig = { volume24hUsdt: 500_000, marketPrice: 10, ema50Daily: 9 };
  assert.equal(s.entryFilterReasons(sig, cfg).length, 1);
  assert.equal(s.entryFilterReasons({ ...sig, volume24hUsdt: 2_000_000 }, cfg).length, 0);
  const withTrend = { ...cfg, trendFilterEma50: true };
  assert.equal(s.entryFilterReasons({ ...sig, volume24hUsdt: 2e6, ema50Daily: 11 }, withTrend).length, 1);
  assert.equal(s.entryFilterReasons({ ...sig, volume24hUsdt: 2e6, ema50Daily: null }, withTrend).length, 1);
  assert.equal(s.entryFilterReasons({ ...sig, volume24hUsdt: 2e6 }, withTrend).length, 0);
});

test('sizing tetap vs compounding persen equity', () => {
  assert.equal(s.positionSizeUsdt(200, cfg), 50);
  assert.equal(s.positionSizeUsdt(20, cfg), 50);
  assert.equal(s.positionSizeUsdt(200, { ...cfg, compounding: true, compoundPct: 100 }), 200);
  assert.equal(s.positionSizeUsdt(200, { ...cfg, compounding: true, compoundPct: 50 }), 100);
  assert.equal(s.positionSizeUsdt(200, { ...cfg, compounding: true, compoundPct: 25 }), 50);
  assert.equal(s.positionSizeUsdt(8, { ...cfg, compounding: true, compoundPct: 25 }), 10); // lantai
  assert.equal(s.equityUsdt({ closedPnlUsdt: 12.5 }, cfg), 62.5);
});

test('exit SL, impas setelah TP1, TP2 penuh', () => {
  const lv = s.levelsFromEntry(100, 5);
  const pos = { ...lv, tpHit: 0 };
  assert.deepEqual(s.exitDecision(pos, 94).reason, 'SL');
  assert.equal(s.exitDecision(pos, 94).exitPrice, 95);
  assert.equal(s.exitDecision(pos, 106).action, 'tp1');
  assert.equal(s.exitDecision(pos, 111).reason, 'TP2');
  assert.equal(s.exitDecision(pos, 111).exitPrice, 110);
  const afterTp1 = { ...lv, tpHit: 1 };
  const impas = s.exitDecision(afterTp1, 99);
  assert.match(impas.reason, /impas/);
  assert.equal(impas.exitPrice, 100);
  assert.equal(s.exitDecision(afterTp1, 103).action, 'hold');
});

test('PnL close memotong fee 0,1%/sisi terpisah', () => {
  const pos = { entry: 100, modalUsdt: 50, riskDistance: 5, exitReason: 'TP2' };
  const pnl = s.closePnl(pos, 110, cfg);
  assert.equal(pnl.grossUsdt, 5);
  assert.ok(Math.abs(pnl.feeUsdt - (0.05 + 0.055)) < 1e-9);
  assert.ok(Math.abs(pnl.netUsdt - 4.895) < 1e-9);
  assert.equal(pnl.pnlR, 2);
  assert.equal(pnl.result, 'menang');
  const impas = s.closePnl({ ...pos, exitReason: 'impas (stop setelah TP1)' }, 100, cfg);
  assert.equal(impas.result, 'impas');
  assert.ok(impas.netUsdt < 0); // fee tetap dipotong
});

test('skor ranking memilih kandidat Layak tertinggi yang lolos filter', () => {
  const mk = (symbol, score, extra = {}) => ({
    symbol, score, status: 'Layak', ageCandles: 1,
    volume24hUsdt: 5_000_000, marketPrice: 10, ema50Daily: 9, ...extra,
  });
  const pick = s.pickEntryCandidate([
    mk('AAAUSDT', 60),
    mk('BBBUSDT', 80, { volume24hUsdt: 100 }), // gagal likuiditas
    mk('CCCUSDT', 75),
    mk('DDDUSDT', 90, { status: 'Tunggu' }),
    mk('EEEUSDT', 95, { ageCandles: 3 }),
  ], cfg);
  assert.equal(pick.symbol, 'CCCUSDT');
});

test('skor 0-100 dengan rincian komponen', () => {
  const { total, parts } = s.scoreSignal({
    bullAges: [0, 1, 2], driftR: 0.1, riskDistance: 2, referenceEntry: 100,
    rsi: 60, signalCandleMomentumAtr: 0.8, volume24hUsdt: 5_000_000,
    marketPrice: 101, ema50Daily: 95, signalCandleVolumeRatio: 1.6,
  });
  assert.ok(total > 0 && total <= 100);
  assert.equal(Object.keys(parts).length, 8);
});

test('toggle likuiditas mati meloloskan volume kecil; ambang mengubah gerbang', () => {
  const sig = { volume24hUsdt: 283_847, marketPrice: 10, ema50Daily: 9 };
  const on = { ...cfg, liquidityFilter: true, minVolume24hUsdt: 1_000_000 };
  const reasons = s.entryFilterReasons(sig, on);
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /likuiditas \$283\.847 < \$1\.000\.000/);
  // Mati: tidak ada gerbang likuiditas berapa pun volumenya.
  assert.equal(s.entryFilterReasons(sig, { ...on, liquidityFilter: false }).length, 0);
  assert.equal(s.entryFilterReasons({ ...sig, volume24hUsdt: 0 }, { ...on, liquidityFilter: false }).length, 0);
  // Ambang 500 ribu vs 2 juta mengubah hasil untuk volume yang sama.
  const mid = { ...sig, volume24hUsdt: 750_000 };
  assert.equal(s.entryFilterReasons(mid, { ...on, minVolume24hUsdt: 500_000 }).length, 0);
  assert.equal(s.entryFilterReasons(mid, { ...on, minVolume24hUsdt: 1_000_000 }).length, 1);
  const big = { ...sig, volume24hUsdt: 1_500_000 };
  assert.equal(s.entryFilterReasons(big, { ...on, minVolume24hUsdt: 1_000_000 }).length, 0);
  assert.equal(s.entryFilterReasons(big, { ...on, minVolume24hUsdt: 2_000_000 }).length, 1);
});

test('EMA50 nyala memblokir di bawah EMA dan data tidak cukup, dengan nilai aktual', () => {
  const on = { ...cfg, liquidityFilter: false, trendFilterEma50: true };
  const below = s.entryFilterReasons({ volume24hUsdt: 0, marketPrice: 0.653, ema50Daily: 0.7 }, on);
  assert.equal(below.length, 1);
  assert.match(below[0], /di bawah EMA50 harian \(harga 0\.6530 < EMA50 0\.7000\)/);
  const unknown = s.entryFilterReasons({ volume24hUsdt: 0, marketPrice: 10, ema50Daily: null }, on);
  assert.equal(unknown.length, 1);
  assert.match(unknown[0], /tidak diketahui/);
  assert.equal(s.entryFilterReasons({ volume24hUsdt: 0, marketPrice: 11, ema50Daily: 10 }, on).length, 0);
  // Mati: di bawah EMA pun lolos.
  assert.equal(s.entryFilterReasons(
    { volume24hUsdt: 0, marketPrice: 9, ema50Daily: 10 },
    { ...on, trendFilterEma50: false }).length, 0);
});

test('exit TP3 menutup di +3R bukan +2R; posisi lama terkunci TP2', () => {
  const lv = s.levelsFromEntry(100, 5); // TP1 105, TP2 110, TP3 115
  const tp3 = { ...lv, tpHit: 1, exitTargetR: 3 };
  assert.equal(s.exitDecision(tp3, 111).action, 'hold'); // lewat TP2, belum TP3
  const close3 = s.exitDecision(tp3, 116);
  assert.equal(close3.reason, 'TP3');
  assert.equal(close3.exitPrice, 115);
  // Lompat langsung melewati TP3 sebelum TP1 tercatat: tetap close TP3.
  assert.equal(s.exitDecision({ ...lv, tpHit: 0, exitTargetR: 3 }, 120).reason, 'TP3');
  // SL/impas sama untuk target TP3.
  assert.equal(s.exitDecision({ ...lv, tpHit: 0, exitTargetR: 3 }, 94).reason, 'SL');
  assert.match(s.exitDecision(tp3, 99).reason, /impas/);
  // Posisi lama tanpa exitTargetR = TP2, walau setting sekarang TP3.
  const legacy = { ...lv, tpHit: 1 };
  assert.equal(s.exitTargetR(legacy), 2);
  assert.equal(s.exitDecision(legacy, 111).reason, 'TP2');
  assert.equal(s.exitDecision(legacy, 111).exitPrice, 110);
});
