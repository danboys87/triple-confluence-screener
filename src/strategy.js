'use strict';
// Logika murni screener + paper trade Triple Confluence (persis Space terakhir).
// Tanpa I/O agar mudah dites.

const clamp01 = (v) => Math.max(0, Math.min(1, v));

// Status sinyal dari geseran harga pasar terhadap entry referensi close[1],
// dalam satuan R (riskDistance referensi).
// Layak <= toleransi (0,25R); Tunggu toleransi..1R; Terlambat >1R,
// TP1 referensi sudah tersentuh, atau umur sinyal lewat batas entry.
function signalStatus({ driftR, tp1Touched, ageCandles }, cfg) {
  if (tp1Touched || ageCandles > cfg.maxSignalAgeCandles || driftR > 1) return 'Terlambat';
  if (driftR <= cfg.driftToleranceR) return 'Layak';
  return 'Tunggu';
}

function driftR(marketPrice, referenceEntry, riskDistance) {
  if (!(riskDistance > 0)) return Infinity;
  return (marketPrice - referenceEntry) / riskDistance;
}

const fmtUsdt = (v) => `$${Math.round(Number(v) || 0).toLocaleString('id-ID')}`;
const fmtNum = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return '-';
  return n >= 1 ? n.toFixed(4).replace(/\.?0+$/, '') : n.toPrecision(4);
};

// Filter entry sesuai toggle aktif: likuiditas (toggle + ambang) dan
// tren EMA50 harian. Filter mati tidak menggagalkan. Alasan menyebut
// nilai aktual supaya kartu sinyal jelas.
function entryFilterReasons(signal, cfg) {
  const reasons = [];
  if (cfg.liquidityFilter !== false
    && !(signal.volume24hUsdt >= cfg.minVolume24hUsdt)) {
    reasons.push(`likuiditas ${fmtUsdt(signal.volume24hUsdt)} < ${fmtUsdt(cfg.minVolume24hUsdt)}`);
  }
  if (cfg.trendFilterEma50) {
    if (signal.ema50Daily == null) {
      reasons.push('EMA50 harian tidak diketahui (data candle harian tidak cukup)');
    } else if (!(signal.marketPrice > signal.ema50Daily)) {
      reasons.push(`di bawah EMA50 harian (harga ${fmtNum(signal.marketPrice)} < EMA50 ${fmtNum(signal.ema50Daily)})`);
    }
  }
  return reasons;
}

// Skor ranking 0-100 transparan seperti Space:
// kerapatan konfluensi 25, geseran entry 25, lebar risiko 15, zona RSI 10,
// momentum candle sinyal 10, likuiditas 5, tren EMA50 harian 5,
// volume candle sinyal 5.
function scoreSignal(s) {
  const ages = s.bullAges || [5, 5, 5];
  const avgAge = ages.reduce((a, b) => a + Math.min(b, 5), 0) / 3;
  const confluence = 25 * clamp01(1 - avgAge / 5);

  const drift = 25 * clamp01(1 - Math.abs(s.driftR) / 1);

  // Lebar risiko ideal sekitar 1-3% dari entry; terlalu sempit dimakan fee,
  // terlalu lebar berarti stop jauh.
  const widthPct = (s.riskDistance / s.referenceEntry) * 100;
  let riskWidth;
  if (widthPct >= 1 && widthPct <= 3) riskWidth = 15;
  else if (widthPct < 1) riskWidth = 15 * clamp01(widthPct / 1);
  else riskWidth = 15 * clamp01(1 - (widthPct - 3) / 7);

  // Zona RSI sehat untuk long: 50-70 penuh, menipis di luar itu.
  const rsi = s.rsi ?? 50;
  let rsiZone;
  if (rsi >= 50 && rsi <= 70) rsiZone = 10;
  else if (rsi < 50) rsiZone = 10 * clamp01(1 - (50 - rsi) / 25);
  else rsiZone = 10 * clamp01(1 - (rsi - 70) / 20);

  const momentum = 10 * clamp01(s.signalCandleMomentumAtr ?? 0);
  const liquidity = 5 * clamp01(Math.log10(Math.max(s.volume24hUsdt || 0, 1) / 1e5) / 2);
  const trend = s.ema50Daily == null ? 2.5 : (s.marketPrice > s.ema50Daily ? 5 : 0);
  const candleVolume = 5 * clamp01((s.signalCandleVolumeRatio ?? 0) / 2);

  const parts = {
    confluence, drift, riskWidth, rsiZone, momentum, liquidity, trend, candleVolume,
  };
  const total = Object.values(parts).reduce((a, b) => a + b, 0);
  return { total, parts };
}

// Modal posisi berikutnya. Tetap: selalu positionUsdt. Compounding:
// persen equity (equity = initial + PnL close), lantai 10 USDT.
function positionSizeUsdt(equityUsdt, cfg) {
  if (!cfg.compounding) return cfg.positionUsdt;
  return Math.max(10, (equityUsdt * cfg.compoundPct) / 100);
}

function equityUsdt(state, cfg) {
  return cfg.initialEquityUsdt + (state.closedPnlUsdt || 0);
}

// Level dari entry aktual, jarak R sama dengan referensi.
function levelsFromEntry(entry, riskDistance) {
  return {
    entry,
    riskDistance,
    stopLoss: entry - riskDistance,
    tp1: entry + riskDistance,
    tp2: entry + 2 * riskDistance,
    tp3: entry + 3 * riskDistance,
  };
}

// Target exit penuh terkunci di posisi saat dibuka (2R atau 3R).
// Posisi lama tanpa field exitTargetR = TP2, seperti aturan semula.
function exitTargetR(pos) {
  return Number(pos?.exitTargetR) === 3 ? 3 : 2;
}

// Keputusan exit satu posisi pada harga live, mengikuti target terkunci
// posisi itu (bukan setting dashboard sekarang).
// Urutan: exit penuh TP2/TP3 -> stop (SL -1R / impas setelah TP1) -> tandai TP1.
function exitDecision(pos, price) {
  const targetR = exitTargetR(pos);
  const targetPrice = targetR === 3
    ? (pos.tp3 ?? pos.entry + 3 * pos.riskDistance)
    : pos.tp2;
  if (price >= targetPrice) {
    return { action: 'close', reason: `TP${targetR}`, exitPrice: targetPrice };
  }
  const stop = pos.tpHit >= 1 ? pos.entry : pos.stopLoss;
  if (price <= stop) {
    return pos.tpHit >= 1
      ? { action: 'close', reason: 'impas (stop setelah TP1)', exitPrice: pos.entry }
      : { action: 'close', reason: 'SL', exitPrice: pos.stopLoss };
  }
  if (pos.tpHit < 1 && price >= pos.tp1) return { action: 'tp1', reason: 'TP1 tersentuh, stop ke impas' };
  return { action: 'hold', reason: 'dalam posisi' };
}

// PnL paper: gross dari qty, fee estimasi 0,1%/sisi dipotong terpisah.
function closePnl(pos, exitPrice, cfg) {
  const qty = pos.modalUsdt / pos.entry;
  const grossUsdt = qty * (exitPrice - pos.entry);
  const feeUsdt = cfg.feeRate * pos.modalUsdt + cfg.feeRate * qty * exitPrice;
  const netUsdt = grossUsdt - feeUsdt;
  return {
    qty,
    grossUsdt,
    feeUsdt,
    netUsdt,
    pnlR: pos.riskDistance > 0 ? (exitPrice - pos.entry) / pos.riskDistance : 0,
    result: /impas/.test(pos.exitReason || '') ? 'impas' : (netUsdt > 0 ? 'menang' : 'kalah'),
  };
}

function ema(values, length) {
  if (!values || values.length < length) return null;
  const k = 2 / (length + 1);
  let out = values.slice(0, length).reduce((a, b) => a + b, 0) / length;
  for (let i = length; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

// Kandidat entry: Layak, umur <= batas, lolos filter; skor tertinggi menang.
function pickEntryCandidate(signals, cfg) {
  const eligible = (signals || []).filter((s) =>
    s.status === 'Layak'
    && s.ageCandles <= cfg.maxSignalAgeCandles
    && entryFilterReasons(s, cfg).length === 0);
  eligible.sort((a, b) => b.score - a.score);
  return eligible[0] || null;
}

module.exports = {
  signalStatus, driftR, entryFilterReasons, scoreSignal,
  positionSizeUsdt, equityUsdt, levelsFromEntry, exitDecision, exitTargetR,
  closePnl, ema, pickEntryCandidate,
};
