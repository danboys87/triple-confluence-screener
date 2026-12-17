'use strict';
// Bot Triple Confluence Screener: scan 4 jam (1 menit setelah candle
// tutup WIB), cek posisi tiap 5 menit, dashboard sederhana.
// Default paper/dry-run. Live spot Bitget hanya bila LIVE_TRADING=true
// dan ketiga key lengkap di env (lihat src/live.js, src/config.js).
const http = require('http');
const crypto = require('crypto');
const engine = require('./engine');
const strategy = require('./strategy');
const clients = require('./clients');
const { loadState, saveState } = require('./state');
const { effectiveConfig, saveSettings } = require('./settings');
const { COMPOUND_PCTS, LIQUIDITY_THRESHOLDS_USDT, EXIT_TARGET_RS } = require('./config');
const live = require('./live');

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

const modeLabel = (cfg) => (cfg.liveTrading ? 'LIVE' : 'PAPER');
let sharedLiveClient = null;
function liveClient(cfg, deps = {}) {
  if (deps.liveClient) return deps.liveClient;
  if (!sharedLiveClient) sharedLiveClient = new live.BitgetLiveClient(cfg, { log });
  return sharedLiveClient;
}

// --- Scan screener -------------------------------------------------------

async function evaluateSymbol(symbol, ticker, cfg) {
  const candles = await clients.candles4h(symbol, cfg.candleLimit);
  if (candles.length < 80) return null;
  const result = engine.analyzeCandles(candles, { engineLag: 0 });
  const signal = [...result.signals].reverse().find((s) => s.direction === 'BUY');
  if (!signal) return null;
  const ageCandles = (candles.length - 1) - signal.barIndex;
  if (ageCandles > cfg.maxSignalAgeCandles + 3) return null; // sinyal basi, abaikan
  const marketPrice = ticker?.last > 0 ? ticker.last : candles[candles.length - 1].close;
  const tp1Touched = candles.slice(signal.barIndex + 1).some((c) => c.high >= signal.tp1);
  const drift = strategy.driftR(marketPrice, signal.referenceEntry, signal.riskDistance);
  const status = strategy.signalStatus({ driftR: drift, tp1Touched, ageCandles }, cfg);

  const sigBar = result.bars[signal.barIndex];
  const sigCandle = candles[signal.barIndex];
  const prevVols = candles.slice(Math.max(0, signal.barIndex - 20), signal.barIndex)
    .map((c) => c.volume);
  const avgVol = prevVols.length ? prevVols.reduce((a, b) => a + b, 0) / prevVols.length : 0;
  let ema50Daily = null;
  try {
    ema50Daily = strategy.ema(await clients.dailyCloses(symbol), 50);
  } catch { /* EMA50 hanya konteks/filter opsional */ }

  const base = {
    symbol,
    status,
    ageCandles,
    driftR: drift,
    marketPrice,
    referenceEntry: signal.referenceEntry,
    riskDistance: signal.riskDistance,
    refStopLoss: signal.stopLoss,
    refTp1: signal.tp1,
    refTp2: signal.tp2,
    refTp3: signal.tp3,
    bullAges: signal.bullAges,
    rsi: sigBar?.rsi ?? 50,
    signalCandleMomentumAtr: signal.atr > 0
      ? (sigCandle.close - sigCandle.open) / signal.atr : 0,
    signalCandleVolumeRatio: avgVol > 0 ? sigCandle.volume / avgVol : 0,
    volume24hUsdt: ticker?.volume24hUsdt || 0,
    ema50Daily,
    signalBarTime: signal.barTime,
  };
  const { total, parts } = strategy.scoreSignal(base);
  base.score = total;
  base.scoreParts = parts;
  base.filterReasons = strategy.entryFilterReasons(base, cfg);
  // Level realistis dari harga pasar sekarang, jarak R sama.
  Object.assign(base, (() => {
    const lv = strategy.levelsFromEntry(marketPrice, signal.riskDistance);
    return { entry: lv.entry, stopLoss: lv.stopLoss, tp1: lv.tp1, tp2: lv.tp2, tp3: lv.tp3 };
  })());
  return base;
}

async function scan(baseCfg, deps = {}) {
  const cfg = effectiveConfig(baseCfg);
  const state = loadState(cfg);
  const spot = await clients.spotSymbols();
  const tickers = await clients.spotTickers();
  const universe = await clients.getUniverse(cfg, spot);
  log(`scan: universe ${universe.symbols.length} pair (${universe.source} ${universe.date})`);

  const signals = [];
  let checked = 0;
  for (const symbol of universe.symbols) {
    try {
      const s = await evaluateSymbol(symbol, tickers.get(symbol), cfg);
      checked++;
      if (s) signals.push(s);
    } catch (e) {
      log(`scan ${symbol} gagal: ${e.message}`);
    }
    await clients.sleep(120); // jaga rate limit API publik
  }
  signals.sort((a, b) => b.score - a.score);

  let opened = null;
  if (!state.position) {
    const pick = strategy.pickEntryCandidate(signals, cfg);
    if (pick) {
      const equity = strategy.equityUsdt(state, cfg);
      const modal = strategy.positionSizeUsdt(equity, cfg);
      if (modal > 0 && equity > 0) {
        opened = cfg.liveTrading
          ? await openLivePosition(cfg, state, pick, modal, deps)
          : await openPaperPosition(cfg, state, pick, modal);
      }
    }
  }

  state.lastScan = {
    at: new Date().toISOString(),
    checked,
    universeSize: universe.symbols.length,
    signals,
    hiddenTerlambat: signals.filter((s) => s.status === 'Terlambat').length,
    openedSymbol: opened?.symbol || null,
  };
  saveState(cfg, state);
  const layak = signals.filter((s) => s.status === 'Layak').length;
  const tunggu = signals.filter((s) => s.status === 'Tunggu').length;
  log(`scan selesai: ${checked} pair, Layak ${layak}, Tunggu ${tunggu}, Terlambat ${state.lastScan.hiddenTerlambat}${opened ? `, dibuka ${opened.symbol}` : ''}`);
  return state.lastScan;
}


async function openPaperPosition(cfg, state, pick, modal) {
  const lv = strategy.levelsFromEntry(pick.marketPrice, pick.riskDistance);
  state.position = {
    symbol: pick.symbol,
    modalUsdt: modal,
    sizingMode: cfg.compounding ? `compounding ${cfg.compoundPct}%` : 'tetap',
    exitTargetR: strategy.exitTargetR({ exitTargetR: cfg.exitTargetR }),
    ...lv,
    tpHit: 0,
    score: pick.score,
    openedAt: new Date().toISOString(),
    lastPrice: pick.marketPrice,
  };
  log(`BUKA paper ${pick.symbol} modal ${modal.toFixed(2)} USDT @ ${lv.entry} skor ${pick.score.toFixed(1)} exit TP${state.position.exitTargetR}`);
  await clients.notifyTelegram(cfg,
    `[PAPER] Buka ${pick.symbol} ${modal.toFixed(2)} USDT @ ${lv.entry} SL ${lv.stopLoss} TP${state.position.exitTargetR} ${state.position.exitTargetR === 3 ? lv.tp3 : lv.tp2}`);
  return state.position;
}

// Buka posisi live: pengaman -> rekonsiliasi -> validasi simbol/minimum ->
// market buy by quote amount -> catat fill aktual. Order belum final
// ditandai pendingOrder dan memblokir open baru sampai jelas.
async function openLivePosition(cfg, state, pick, modal, deps = {}) {
  const block = live.openBlockReason(cfg, { ...state, liveOpenBlock: null });
  if (block) {
    log(`open live ${pick.symbol} diblokir: ${block}`);
    return null;
  }
  const client = liveClient(cfg, deps);
  const recon = await client.reconcileBeforeOpen({ modalUsdt: modal });
  if (!recon.ok) {
    for (const r of recon.reasons) log(`rekonsiliasi open ${pick.symbol}: ${r}`);
    return null;
  }
  if (state.liveOpenBlock) state.liveOpenBlock = null; // rekonsiliasi lolos lagi
  const info = await client.symbolInfo(pick.symbol);
  const symbolBlock = live.symbolBlockReason(info, modal);
  if (symbolBlock) {
    log(`open live diblokir: ${symbolBlock}`);
    return null;
  }
  const positionId = `${pick.symbol}-${pick.signalBarTime}`;
  const attempt = state.orderAttempts?.[positionId] || 0;
  const clientOid = live.clientOidFor(positionId, 'buy', attempt);
  const pending = {
    side: 'buy', symbol: pick.symbol, clientOid, positionId, attempt,
    modalUsdt: modal, riskDistance: pick.riskDistance, score: pick.score,
    signalPrice: pick.marketPrice,
    sizingMode: cfg.compounding ? `compounding ${cfg.compoundPct}%` : 'tetap',
    exitTargetR: strategy.exitTargetR({ exitTargetR: cfg.exitTargetR }),
    baseCoin: info.baseCoin, quantityPrecision: info.quantityPrecision,
    placedAt: new Date().toISOString(),
  };
  state.pendingOrder = pending;
  saveState(cfg, state); // catat sebelum kirim: restart tidak kehilangan jejak
  try {
    await client.placeMarketOrder({
      symbol: pick.symbol, side: 'buy', size: modal.toFixed(2), clientOid,
    });
  } catch (e) {
    if (e.definite) {
      state.pendingOrder = null;
      saveState(cfg, state);
      log(`order buy ${pick.symbol} ditolak exchange: ${e.message}`);
      return null;
    }
    log(`order buy ${pick.symbol} status tidak pasti: ${e.message} — pending, open baru diblokir`);
    return null;
  }
  const order = await client.waitForOrder(pick.symbol, clientOid);
  return settleBuyOrder(cfg, state, pending, order);
}

// Selesaikan pending buy dari order detail. Filled -> posisi terbuka dari
// fill aktual. Cancelled/rejected -> pending dibersihkan, attempt naik.
// Belum final -> pending tetap, open baru terblokir.
async function settleBuyOrder(cfg, state, pending, order) {
  if (order && live.isFilled(order) && order.priceAvg > 0) {
    const feeBase = live.parseFeeBase(order.raw, pending.baseCoin);
    const qty = Math.max(0, order.baseVolume - feeBase);
    const entry = order.priceAvg;
    const lv = strategy.levelsFromEntry(entry, pending.riskDistance);
    const slippagePct = pending.signalPrice > 0
      ? ((entry - pending.signalPrice) / pending.signalPrice) * 100 : 0;
    if (Math.abs(slippagePct) > cfg.maxSlippagePct) {
      log(`PERINGATAN slippage buy ${pending.symbol}: fill ${entry} vs harga sinyal `
        + `${pending.signalPrice} (${slippagePct.toFixed(2)}% > ${cfg.maxSlippagePct}%). `
        + 'Order market sudah terisi, ini deteksi saja, bukan pencegahan.');
    }
    state.position = {
      id: pending.positionId,
      live: true,
      symbol: pending.symbol,
      baseCoin: pending.baseCoin,
      quantityPrecision: pending.quantityPrecision,
      qty,
      modalUsdt: order.quoteVolume > 0 ? order.quoteVolume : pending.modalUsdt,
      sizingMode: pending.sizingMode,
      exitTargetR: strategy.exitTargetR(pending),
      ...lv,
      tpHit: 0,
      score: pending.score,
      openedAt: new Date().toISOString(),
      lastPrice: entry,
      buyClientOid: pending.clientOid,
      buyOrderId: order.orderId,
      buyFeeUsdt: order.feeUsdt,
      signalPrice: pending.signalPrice,
      entrySlippagePct: slippagePct,
    };
    state.pendingOrder = null;
    saveState(cfg, state);
    log(`BUKA LIVE ${pending.symbol} modal ${state.position.modalUsdt.toFixed(2)} USDT `
      + `qty ${qty} @ ${entry} skor ${Number(pending.score).toFixed(1)}`);
    await clients.notifyTelegram(cfg,
      `[LIVE] Buka ${pending.symbol} ${state.position.modalUsdt.toFixed(2)} USDT @ ${entry} SL ${lv.stopLoss} TP${state.position.exitTargetR} ${state.position.exitTargetR === 3 ? lv.tp3 : lv.tp2}`);
    return state.position;
  }
  if (order && live.isFinal(order)) {
    state.orderAttempts = state.orderAttempts || {};
    state.orderAttempts[pending.positionId] = (pending.attempt || 0) + 1;
    state.pendingOrder = null;
    saveState(cfg, state);
    log(`order buy ${pending.symbol} berakhir ${order.status}, tidak ada posisi dibuka`);
    return null;
  }
  log(`order buy ${pending.symbol} belum final (status ${order?.status || 'tidak diketahui'}), pending`);
  return null;
}

// --- Cek posisi ----------------------------------------------------------

async function closePosition(cfg, state, reason, exitPrice, deps = {}) {
  const pos = state.position;
  if (cfg.liveTrading && pos.live) {
    return closeLivePosition(cfg, state, reason, exitPrice, deps);
  }
  pos.exitReason = reason;
  const pnl = strategy.closePnl(pos, exitPrice, cfg);
  const record = {
    symbol: pos.symbol,
    modalUsdt: pos.modalUsdt,
    sizingMode: pos.sizingMode,
    exitTargetR: strategy.exitTargetR(pos),
    entry: pos.entry,
    exitPrice,
    reason,
    tpHit: pos.tpHit,
    grossUsdt: pnl.grossUsdt,
    feeUsdt: pnl.feeUsdt,
    netUsdt: pnl.netUsdt,
    pnlR: pnl.pnlR,
    result: pnl.result,
    openedAt: pos.openedAt,
    closedAt: new Date().toISOString(),
  };
  state.history.unshift(record);
  state.closedPnlUsdt = (state.closedPnlUsdt || 0) + pnl.netUsdt;
  state.position = null;
  saveState(cfg, state);
  log(`TUTUP paper ${record.symbol} (${reason}) @ ${exitPrice} PnL net ${pnl.netUsdt.toFixed(2)} USDT`);
  await clients.notifyTelegram(cfg,
    `[PAPER] Tutup ${record.symbol} (${reason}) PnL net ${pnl.netUsdt.toFixed(2)} USDT`);
  return record;
}

// Tutup posisi live: market sell seluruh qty (floor ke presisi simbol).
// Belum final -> pendingOrder, posisi tetap terbuka di state, open baru
// terblokir sampai order jelas.
async function closeLivePosition(cfg, state, reason, triggerPrice, deps = {}) {
  const pos = state.position;
  if (state.pendingOrder) {
    log(`close live ${pos.symbol} menunggu order pending ${state.pendingOrder.clientOid} final`);
    return null;
  }
  const client = liveClient(cfg, deps);
  const qty = live.floorToPrecision(pos.qty, pos.quantityPrecision);
  if (!(qty > 0)) {
    log(`close live ${pos.symbol} gagal: qty ${pos.qty} jadi 0 setelah floor presisi ${pos.quantityPrecision}`);
    return null;
  }
  const attempt = state.orderAttempts?.[`${pos.id}-sell`] || 0;
  const clientOid = live.clientOidFor(pos.id, 'sell', attempt);
  const pending = {
    side: 'sell', symbol: pos.symbol, clientOid, positionId: pos.id, attempt,
    reason, triggerPrice, qty, placedAt: new Date().toISOString(),
  };
  state.pendingOrder = pending;
  saveState(cfg, state);
  try {
    await client.placeMarketOrder({
      symbol: pos.symbol, side: 'sell',
      size: live.formatQty(qty, pos.quantityPrecision), clientOid,
    });
  } catch (e) {
    if (e.definite) {
      state.pendingOrder = null;
      saveState(cfg, state);
      log(`order sell ${pos.symbol} ditolak exchange: ${e.message} — posisi tetap terbuka, dicoba lagi cek berikutnya`);
      return null;
    }
    log(`order sell ${pos.symbol} status tidak pasti: ${e.message} — pending`);
    return null;
  }
  const order = await client.waitForOrder(pos.symbol, clientOid);
  return settleSellOrder(cfg, state, pending, order);
}

async function settleSellOrder(cfg, state, pending, order) {
  const pos = state.position;
  if (!pos) { state.pendingOrder = null; saveState(cfg, state); return null; }
  if (order && live.isFilled(order) && order.priceAvg > 0) {
    const exitPrice = order.priceAvg;
    const sellQuote = order.quoteVolume > 0 ? order.quoteVolume : pending.qty * exitPrice;
    const buyFee = pos.buyFeeUsdt != null ? pos.buyFeeUsdt : cfg.feeRate * pos.modalUsdt;
    const sellFee = order.feeUsdt != null ? order.feeUsdt : cfg.feeRate * sellQuote;
    const feeUsdt = buyFee + sellFee;
    // PnL dari fill aktual: hasil sell bersih fee sell dikurangi modal
    // quote yang benar-benar keluar saat buy (fee buy base sudah mengurangi
    // qty; fee buy USDT ditambahkan sebagai biaya).
    const netUsdt = (sellQuote - (order.feeUsdt != null ? order.feeUsdt : sellFee))
      - pos.modalUsdt - (pos.buyFeeUsdt != null ? pos.buyFeeUsdt : 0);
    const slippagePct = pending.triggerPrice > 0
      ? ((exitPrice - pending.triggerPrice) / pending.triggerPrice) * 100 : 0;
    if (Math.abs(slippagePct) > cfg.maxSlippagePct) {
      log(`PERINGATAN slippage sell ${pos.symbol}: fill ${exitPrice} vs harga pemicu `
        + `${pending.triggerPrice} (${slippagePct.toFixed(2)}% > ${cfg.maxSlippagePct}%). Deteksi saja.`);
    }
    const record = {
      live: true,
      symbol: pos.symbol,
      modalUsdt: pos.modalUsdt,
      sizingMode: pos.sizingMode,
      exitTargetR: strategy.exitTargetR(pos),
      entry: pos.entry,
      exitPrice,
      reason: pending.reason,
      tpHit: pos.tpHit,
      qty: pending.qty,
      grossUsdt: sellQuote - pos.modalUsdt,
      feeUsdt,
      netUsdt,
      pnlR: pos.riskDistance > 0 ? (exitPrice - pos.entry) / pos.riskDistance : 0,
      result: /impas/.test(pending.reason) ? 'impas' : (netUsdt > 0 ? 'menang' : 'kalah'),
      openedAt: pos.openedAt,
      closedAt: new Date().toISOString(),
      buyClientOid: pos.buyClientOid,
      buyOrderId: pos.buyOrderId,
      sellClientOid: pending.clientOid,
      sellOrderId: order.orderId,
      exitSlippagePct: slippagePct,
    };
    state.history.unshift(record);
    state.closedPnlUsdt = (state.closedPnlUsdt || 0) + netUsdt;
    state.position = null;
    state.pendingOrder = null;
    saveState(cfg, state);
    log(`TUTUP LIVE ${record.symbol} (${pending.reason}) @ ${exitPrice} PnL net ${netUsdt.toFixed(2)} USDT`);
    await clients.notifyTelegram(cfg,
      `[LIVE] Tutup ${record.symbol} (${pending.reason}) PnL net ${netUsdt.toFixed(2)} USDT`);
    return record;
  }
  if (order && live.isFinal(order)) {
    state.orderAttempts = state.orderAttempts || {};
    state.orderAttempts[`${pending.positionId}-sell`] = (pending.attempt || 0) + 1;
    state.pendingOrder = null;
    saveState(cfg, state);
    log(`order sell ${pending.symbol} berakhir ${order.status}, posisi tetap terbuka`);
    return null;
  }
  log(`order sell ${pending.symbol} belum final (status ${order?.status || 'tidak diketahui'}), pending`);
  return null;
}

// Selesaikan pendingOrder yang tertinggal (restart / belum final kemarin)
// sebelum keputusan lain. Mengembalikan true bila masih pending.
async function resolvePendingOrder(cfg, state, deps = {}) {
  const pending = state.pendingOrder;
  if (!pending || !cfg.liveTrading) return false;
  const client = liveClient(cfg, deps);
  let order = null;
  try {
    order = await client.orderByClientOid(pending.symbol, pending.clientOid);
  } catch (e) {
    log(`cek pending order ${pending.clientOid} gagal: ${e.message} — tetap pending`);
    return true;
  }
  if (!order) {
    // Order tidak ada di exchange: kirim ulang aman dengan clientOid sama
    // lewat jalur open/close normal pada siklus berikutnya.
    log(`pending order ${pending.clientOid} tidak ditemukan di exchange, pending dibersihkan`);
    state.pendingOrder = null;
    saveState(cfg, state);
    return false;
  }
  if (pending.side === 'buy') await settleBuyOrder(cfg, state, pending, order);
  else await settleSellOrder(cfg, state, pending, order);
  return Boolean(state.pendingOrder);
}

async function checkPosition(baseCfg, deps = {}) {
  const cfg = effectiveConfig(baseCfg);
  const state = loadState(cfg);
  if (await resolvePendingOrder(cfg, state, deps)) return null;
  if (!state.position) return null;
  const tickers = await clients.spotTickers();
  const price = tickers.get(state.position.symbol)?.last;
  if (!(price > 0)) return null;
  state.position.lastPrice = price;
  const decision = strategy.exitDecision(state.position, price);
  if (decision.action === 'close') {
    return closePosition(cfg, state, decision.reason, decision.exitPrice, deps);
  }
  if (decision.action === 'tp1') {
    state.position.tpHit = 1;
    log(`${state.position.symbol} TP1 tersentuh, stop digeser ke impas ${state.position.entry}`);
  }
  saveState(cfg, state);
  return null;
}

async function manualClose(baseCfg, deps = {}) {
  const cfg = effectiveConfig(baseCfg);
  const state = loadState(cfg);
  if (await resolvePendingOrder(cfg, state, deps)) {
    return { ok: false, detail: 'ada order pending belum final, tunggu sampai jelas' };
  }
  if (!state.position) return { ok: false, detail: 'tidak ada posisi terbuka' };
  const tickers = await clients.spotTickers();
  const price = tickers.get(state.position.symbol)?.last;
  if (!(price > 0)) return { ok: false, detail: 'harga tidak tersedia, posisi tidak ditutup' };
  const record = await closePosition(cfg, state, 'manual (dashboard)', price, deps);
  if (!record) return { ok: false, detail: 'order close belum final/ditolak, posisi masih terbuka' };
  return { ok: true, detail: `posisi ${record.symbol} ditutup manual`, record };
}

// --- Penjadwalan WIB -----------------------------------------------------
// Scan 03.01/07.01/11.01/15.01/19.01/23.01 WIB; cek posisi tiap 5 menit.

const SCAN_HOURS_WIB = [3, 7, 11, 15, 19, 23];

function jakartaParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
  };
}

function isScanMinute(now = new Date()) {
  const p = jakartaParts(now);
  return SCAN_HOURS_WIB.includes(p.hour) && p.minute === 1
    ? `${p.date} ${String(p.hour).padStart(2, '0')}:01` : null;
}

// --- Dashboard -----------------------------------------------------------

const escapeHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (v) => `${v < 0 ? '-' : ''}$${Math.abs(Number(v) || 0).toFixed(2)}`;
const signed = (v) => `${v >= 0 ? '+' : '-'}${money(Math.abs(v)).slice(0)}`.replace('+-', '-');
const fmtPrice = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return '-';
  return n >= 1 ? n.toFixed(4).replace(/\.?0+$/, '') : n.toPrecision(4);
};
const cls = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
const fmtTimeWib = (iso) => iso
  ? new Date(iso).toLocaleString('id-ID', {
    timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
  }) + ' WIB' : '-';

function dashboardStatus(baseCfg) {
  const cfg = effectiveConfig(baseCfg);
  const state = loadState(cfg);
  const equity = strategy.equityUsdt(state, cfg);
  const pos = state.position;
  let floating = null;
  if (pos && pos.lastPrice > 0) {
    const qty = pos.modalUsdt / pos.entry;
    const gross = qty * (pos.lastPrice - pos.entry);
    const fee = cfg.feeRate * pos.modalUsdt + cfg.feeRate * qty * pos.lastPrice;
    floating = { grossUsdt: gross, feeUsdt: fee, netUsdt: gross - fee };
  }
  const wins = state.history.filter((h) => h.result === 'menang').length;
  const losses = state.history.filter((h) => h.result === 'kalah').length;
  const draws = state.history.filter((h) => h.result === 'impas').length;
  return {
    cfg, state, equity, floating, wins, losses, draws,
    nextModalUsdt: strategy.positionSizeUsdt(equity, cfg),
    changeEnabled: Boolean(cfg.dashboardPassword),
  };
}

function dashboardHtml(baseCfg, csrfToken) {
  const st = dashboardStatus(baseCfg);
  const { cfg, state } = st;
  const pos = state.position;
  const scan = state.lastScan;
  const visibleSignals = (scan?.signals || []).filter((s) => s.status !== 'Terlambat');

  const posExitR = pos ? strategy.exitTargetR(pos) : null;
  const posExitPrice = pos ? (posExitR === 3 ? (pos.tp3 ?? pos.entry + 3 * pos.riskDistance) : pos.tp2) : null;
  const posCard = pos ? `
    <div class="card">
      <div class="row"><strong>${escapeHtml(pos.symbol)}</strong>
      <span class="badge">LONG ${cfg.liveTrading ? 'live' : 'paper'}</span></div>
      <div class="grid">
        <div><span>Modal</span><strong>${money(pos.modalUsdt)} (${escapeHtml(pos.sizingMode)})</strong></div>
        <div><span>Entry</span><strong>${fmtPrice(pos.entry)}</strong></div>
        <div><span>Harga terakhir</span><strong>${fmtPrice(pos.lastPrice)}</strong></div>
        <div><span>PnL floating</span><strong class="${cls(st.floating?.netUsdt || 0)}">${signed(st.floating?.netUsdt || 0)}</strong></div>
        <div><span>SL</span><strong>${fmtPrice(pos.tpHit >= 1 ? pos.entry : pos.stopLoss)}${pos.tpHit >= 1 ? ' (impas)' : ''}</strong></div>
        <div><span>TP1 / Exit penuh</span><strong>${fmtPrice(pos.tp1)} / TP${posExitR} ${fmtPrice(posExitPrice)}</strong></div>
        <div><span>Skor entry</span><strong>${Number(pos.score || 0).toFixed(1)}</strong></div>
        <div><span>Dibuka</span><strong>${fmtTimeWib(pos.openedAt)}</strong></div>
      </div>
      ${posExitR !== cfg.exitTargetR ? `<div class="note">Exit posisi ini terkunci TP${posExitR} sejak dibuka; setting sekarang TP${cfg.exitTargetR} berlaku posisi berikutnya.</div>` : ''}
      <form method="post" action="/position/close" onsubmit="return confirm('Tutup posisi ${escapeHtml(pos.symbol)} sekarang di harga pasar?')" style="margin-top:14px">
        <input type="hidden" name="csrf" value="${csrfToken}">
        <button type="submit" class="btn danger" ${st.changeEnabled ? '' : 'disabled'}>Tutup Posisi Manual</button>
      </form>
      ${st.changeEnabled ? '' : '<div class="note">Tombol close dinonaktifkan — isi DASHBOARD_PASSWORD untuk mengaktifkan.</div>'}
    </div>` : '<div class="card empty">Tidak ada posisi terbuka</div>';

  const sizingControls = `
    <div class="card">
      <div class="row"><strong>Modal posisi berikutnya: ${money(st.nextModalUsdt)}</strong>
      <span class="note">sumber: ${cfg.sizingSource}</span></div>
      <form method="post" action="/settings/sizing" style="margin-top:10px">
        <input type="hidden" name="csrf" value="${csrfToken}">
        <label class="note">Mode modal</label>
        <div class="btnrow">
          <button class="btn ${!cfg.compounding ? 'active' : ''}" name="compounding" value="false" ${st.changeEnabled ? '' : 'disabled'}>Tetap ${money(cfg.positionUsdt)}</button>
          <button class="btn ${cfg.compounding ? 'active' : ''}" name="compounding" value="true" ${st.changeEnabled ? '' : 'disabled'}>Compounding</button>
        </div>
      </form>
      <form method="post" action="/settings/sizing" style="margin-top:8px">
        <input type="hidden" name="csrf" value="${csrfToken}">
        <label class="note">Compounding: persen equity (equity sekarang ${money(st.equity)})</label>
        <div class="btnrow">
          ${COMPOUND_PCTS.map((p) => `<button class="btn ${cfg.compoundPct === p ? 'active' : ''}" name="compoundPct" value="${p}" ${st.changeEnabled ? '' : 'disabled'}>${p}%</button>`).join('')}
        </div>
      </form>
      ${st.changeEnabled ? '' : '<div class="note">Perubahan dinonaktifkan — isi DASHBOARD_PASSWORD untuk mengaktifkan.</div>'}
    </div>`;

  const liqLabel = (v) => (v >= 1_000_000 ? `≥${v / 1_000_000} juta USDT` : `≥${v / 1000} ribu USDT`);
  const toggleBtns = (name, on) => `
        <div class="btnrow">
          <button class="btn ${on ? 'active' : ''}" name="${name}" value="true" ${st.changeEnabled ? '' : 'disabled'}>Nyala</button>
          <button class="btn ${!on ? 'active' : ''}" name="${name}" value="false" ${st.changeEnabled ? '' : 'disabled'}>Mati</button>
        </div>`;
  const strategyControls = `
    <div class="card">
      <div class="row"><strong>Filter entry &amp; exit</strong>
      <span class="note">berlaku scan/posisi berikutnya</span></div>

      <form method="post" action="/settings/strategy" style="margin-top:12px">
        <input type="hidden" name="csrf" value="${csrfToken}">
        <strong>Filter likuiditas</strong>
        <div class="note">Entry hanya pair dengan volume 24 jam di atas ambang terpilih. Mati = tanpa gerbang likuiditas.</div>
        ${toggleBtns('liquidityFilter', cfg.liquidityFilter)}
      </form>
      <form method="post" action="/settings/strategy" style="margin-top:8px">
        <input type="hidden" name="csrf" value="${csrfToken}">
        <div class="btnrow">
          ${LIQUIDITY_THRESHOLDS_USDT.map((v) => `<button class="btn ${cfg.minVolume24hUsdt === v ? 'active' : ''}" name="minVolume24hUsdt" value="${v}" ${st.changeEnabled ? '' : 'disabled'}>${liqLabel(v)}</button>`).join('')}
        </div>
      </form>

      <form method="post" action="/settings/strategy" style="margin-top:14px">
        <input type="hidden" name="csrf" value="${csrfToken}">
        <strong>Filter tren EMA50 harian</strong>
        <div class="note">Nyala = entry hanya bila harga di atas EMA50 harian (candle harian tertutup). Data EMA50 tidak cukup = tidak dibuka.</div>
        ${toggleBtns('trendFilterEma50', cfg.trendFilterEma50)}
      </form>

      <form method="post" action="/settings/strategy" style="margin-top:14px">
        <input type="hidden" name="csrf" value="${csrfToken}">
        <strong>Exit penuh</strong>
        <div class="note">Posisi baru ditutup penuh di target terpilih (sebelum TP1 SL -1R, setelah TP1 stop impas). Posisi terbuka tidak berubah, exit-nya terkunci saat dibuka.</div>
        <div class="btnrow">
          ${EXIT_TARGET_RS.map((r) => `<button class="btn ${cfg.exitTargetR === r ? 'active' : ''}" name="exitTargetR" value="${r}" ${st.changeEnabled ? '' : 'disabled'}>TP${r} (+${r}R)</button>`).join('')}
        </div>
      </form>
      ${pos && posExitR !== cfg.exitTargetR ? `<div class="note">Posisi terbuka ${escapeHtml(pos.symbol)} exit-nya terkunci TP${posExitR}; setting TP${cfg.exitTargetR} berlaku posisi berikutnya.</div>` : ''}
      ${st.changeEnabled ? '' : '<div class="note">Perubahan dinonaktifkan — isi DASHBOARD_PASSWORD untuk mengaktifkan.</div>'}
    </div>`;

  const signalRows = visibleSignals.length ? visibleSignals.map((s) => `
    <div class="card">
      <div class="row"><strong>${escapeHtml(s.symbol)}</strong>
      <span class="badge ${s.status === 'Layak' ? 'green' : 'amber'}">${s.status}</span>
      <span>skor ${s.score.toFixed(1).replace('.', ',')} · umur ${s.ageCandles} candle</span></div>
      <div class="sigline">Harga ${fmtPrice(s.marketPrice)} · geser ${s.driftR >= 0 ? '+' : ''}${s.driftR.toFixed(2).replace('.', ',')}R dari close[1] ${fmtPrice(s.referenceEntry)}</div>
      <div class="sigline">Entry ${fmtPrice(s.entry)} · SL ${fmtPrice(s.stopLoss)}</div>
      <div class="sigline">TP1 ${fmtPrice(s.tp1)} · TP2 ${fmtPrice(s.tp2)} · TP3 ${fmtPrice(s.tp3)}</div>
      <div class="sigline">Volume 24j ${money(s.volume24hUsdt)} · ${s.filterReasons.length ? escapeHtml(s.filterReasons.join('; ')) : 'filter entry lolos'}</div>
    </div>`).join('')
    : '<div class="card empty">Tidak ada sinyal Layak/Tunggu pada scan terakhir</div>';

  const historyRows = state.history.length ? state.history.slice(0, 30).map((h) => `
    <div class="hrow"><span>${escapeHtml(h.symbol)} <small>${escapeHtml(h.reason)} · ${fmtTimeWib(h.closedAt)}</small></span>
    <strong class="${cls(h.netUsdt)}">${signed(h.netUsdt)}</strong></div>`).join('')
    : '<div class="empty">Belum ada posisi close</div>';

  return `<!DOCTYPE html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Triple Confluence Screener</title>
<style>
body{background:#0d1117;color:#e6edf3;font-family:system-ui,sans-serif;margin:0;padding:16px;max-width:860px;margin-inline:auto}
.card{background:#161b22;border:1px solid #30363d;border-radius:12px;padding:14px;margin:10px 0}
.row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.sigline{margin-top:6px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-top:10px}
.grid span{display:block;color:#8b949e;font-size:12px}
.badge{background:#21262d;border-radius:999px;padding:2px 10px;font-size:12px}
.badge.green{background:#14301f;color:#3ddc84}.badge.amber{background:#3a2d10;color:#e3b341}
.badge.paper{background:#1c2b4a;color:#79b8ff}
.badge.live{background:#5c2626;color:#ff8a8a}
.pos{color:#3ddc84}.neg{color:#ff8a8a}
.note{color:#8b949e;font-size:13px;margin-top:8px}
.empty{color:#8b949e;text-align:center}
.hrow{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #21262d}
.hrow small{color:#8b949e}
.btn{background:#21262d;color:#e6edf3;border:1px solid #30363d;border-radius:8px;padding:8px 14px;cursor:pointer}
.btn.active{background:#14301f;color:#3ddc84;border-color:#238636}
.btn.danger{border-color:#5c2626;color:#ff8a8a}
.btn:disabled{opacity:.45;cursor:not-allowed}
.btnrow{display:flex;gap:8px;flex-wrap:wrap;margin-top:6px}
.tabs{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}
.tab{background:#161b22;border:1px solid #30363d;color:#e6edf3;border-radius:999px;padding:8px 16px;cursor:pointer}
.tab.active{background:#21262d;border-color:#58a6ff}
section{display:none}section.active{display:block}
h1{font-size:20px;margin:0}
</style></head><body>
<div class="row"><h1>Triple Confluence Screener</h1><span class="badge ${cfg.liveTrading ? 'live' : 'paper'}">${modeLabel(cfg)}</span></div>
<div class="note">Spot Bitget 4 jam · Top 150 Marketcap · scan 03.01/07.01/11.01/15.01/19.01/23.01 WIB · cek posisi tiap 5 menit</div>
<nav class="tabs">
  ${['Dashboard', 'Screener', 'Posisi', 'Strategi'].map((t) =>
    `<button class="tab" data-tab="${t}">${t}</button>`).join('')}
</nav>

<section id="tab-Dashboard">
  <div class="grid">
    <div class="card"><span>Equity</span><strong>${money(st.equity)}</strong></div>
    <div class="card"><span>PnL close</span><strong class="${cls(state.closedPnlUsdt)}">${signed(state.closedPnlUsdt)}</strong></div>
    <div class="card"><span>Close</span><strong>${state.history.length}</strong></div>
    <div class="card"><span>Menang/Kalah/Impas</span><strong>${st.wins}/${st.losses}/${st.draws}</strong></div>
  </div>
  ${posCard}
  ${sizingControls}
  <div class="note">Scan terakhir: ${scan ? `${fmtTimeWib(scan.at)} · ${scan.checked} pair dicek` : 'belum ada'}</div>
</section>

<section id="tab-Screener">
  <div class="note" style="margin-bottom:8px">${scan
    ? `Scan terakhir ${fmtTimeWib(scan.at)} · ${scan.checked} pair dicek · ${visibleSignals.length} sinyal Layak/Tunggu · ${scan.hiddenTerlambat} sinyal terlambat disembunyikan`
    : 'Belum ada hasil scan'}</div>
  ${signalRows}
</section>

<section id="tab-Posisi">
  ${posCard}
  <div class="card"><strong>Riwayat close</strong>${historyRows}</div>
</section>

<section id="tab-Strategi">
  <div class="card">
    <p><strong>Triple Confluence</strong> spot Bitget 4 jam, long-only, Top 150 Marketcap.
    Tiga mesin searah dalam 5 bar dari candle tertutup: Cardwell RSI, Adaptive RSI,
    dan market-structure break swing 5 candle.</p>
    <p>Entry referensi close[1]; status <strong>Layak</strong> bila geseran harga pasar
    &le; 0,25R, <strong>Tunggu</strong> 0,25–1R, <strong>Terlambat</strong> di atas 1R
    atau TP1 referensi sudah tersentuh. Entry paper hanya Layak berumur &le; 2 candle,
    skor tertinggi, maks 1 posisi. Filter aktif sekarang: likuiditas
    ${cfg.liquidityFilter ? `nyala, volume 24 jam &ge; ${liqLabel(cfg.minVolume24hUsdt).slice(1)}` : 'mati'},
    tren EMA50 harian ${cfg.trendFilterEma50 ? 'nyala' : 'mati'}.</p>
    <p>Exit posisi baru: SL -1R, setelah TP1 stop impas, exit penuh
    TP${cfg.exitTargetR} +${cfg.exitTargetR}R. Fee estimasi 0,1%/sisi.
    Modal tetap ${money(cfg.positionUsdt)} atau compounding
    persen equity, bisa diganti di Dashboard.</p>
    ${cfg.liveTrading ? `<p><strong>Mode LIVE</strong> spot Bitget. Pengaman aktif:
    kill switch ${cfg.killSwitch ? 'AKTIF (open baru diblokir)' : 'mati'},
    batas rugi harian ${money(cfg.maxDailyLossUsdt)},
    peringatan slippage di atas ${cfg.maxSlippagePct}%.
    Order market buy/sell dengan clientOid deterministik, rekonsiliasi saldo
    dan order tak dikenal sebelum open. Modul live belum teruji order asli.</p>`
    : `<p class="note">Mode PAPER/dry-run. Live hanya aktif bila LIVE_TRADING=true
    dan ketiga key Bitget lengkap di Railway Variables.</p>`}
  </div>
  ${strategyControls}
</section>

<script>
const tabs=[...document.querySelectorAll('.tab')];
function show(name){
  tabs.forEach(t=>t.classList.toggle('active',t.dataset.tab===name));
  document.querySelectorAll('section').forEach(s=>s.classList.toggle('active',s.id==='tab-'+name));
  try{localStorage.setItem('tc-tab',name)}catch(e){}
}
tabs.forEach(t=>t.onclick=()=>show(t.dataset.tab));
show(localStorage.getItem('tc-tab')||'Dashboard');
setTimeout(()=>location.reload(),60000);
</script>
</body></html>`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 100_000) req.destroy(); });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function createDashboardServer(baseCfg, runtime = {}, options = {}) {
  const csrfToken = options.csrfToken || crypto.randomBytes(16).toString('hex');
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, mode: modeLabel(baseCfg).toLowerCase() }));
      }
      if (baseCfg.dashboardPassword) {
        const auth = req.headers.authorization || '';
        const decoded = Buffer.from(auth.replace(/^Basic\s+/i, ''), 'base64').toString();
        const pass = decoded.slice(decoded.indexOf(':') + 1);
        if (pass !== baseCfg.dashboardPassword) {
          res.writeHead(401, { 'www-authenticate': 'Basic realm="tc-screener"' });
          return res.end('unauthorized');
        }
      }
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(dashboardHtml(baseCfg, csrfToken));
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        const st = dashboardStatus(baseCfg);
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          mode: modeLabel(baseCfg).toLowerCase(),
          live: baseCfg.liveTrading ? {
            killSwitch: baseCfg.killSwitch,
            maxDailyLossUsdt: baseCfg.maxDailyLossUsdt,
            maxSlippagePct: baseCfg.maxSlippagePct,
            pendingOrder: st.state.pendingOrder,
            openBlock: live.openBlockReason(st.cfg, st.state),
          } : null,
          equityUsdt: st.equity,
          closedPnlUsdt: st.state.closedPnlUsdt,
          position: st.state.position,
          floating: st.floating,
          history: st.state.history.slice(0, 30),
          lastScan: st.state.lastScan,
          strategy: {
            liquidityFilter: st.cfg.liquidityFilter,
            minVolume24hUsdt: st.cfg.minVolume24hUsdt,
            trendFilterEma50: st.cfg.trendFilterEma50,
            exitTargetR: st.cfg.exitTargetR,
            source: st.cfg.settingsSource,
          },
          sizing: {
            compounding: st.cfg.compounding,
            compoundPct: st.cfg.compoundPct,
            positionUsdt: st.cfg.positionUsdt,
            nextModalUsdt: st.nextModalUsdt,
            source: st.cfg.sizingSource,
          },
        }));
      }
      if (req.method === 'POST'
        && (url.pathname === '/settings/sizing' || url.pathname === '/settings/strategy'
          || url.pathname === '/position/close')) {
        if (!baseCfg.dashboardPassword) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('Dinonaktifkan: isi DASHBOARD_PASSWORD terlebih dahulu.');
        }
        const raw = await readBody(req);
        const params = (req.headers['content-type'] || '').includes('application/json')
          ? JSON.parse(raw || '{}')
          : Object.fromEntries(new URLSearchParams(raw));
        if (params.csrf !== csrfToken) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('token CSRF tidak valid');
        }
        if (url.pathname === '/settings/sizing' || url.pathname === '/settings/strategy') {
          const patch = {};
          for (const key of ['compounding', 'liquidityFilter', 'trendFilterEma50']) {
            if (params[key] !== undefined) patch[key] = params[key] === true || params[key] === 'true';
          }
          if (params.compoundPct !== undefined) patch.compoundPct = Number(params.compoundPct);
          if (params.minVolume24hUsdt !== undefined) {
            patch.minVolume24hUsdt = Number(params.minVolume24hUsdt);
          }
          if (params.exitTargetR !== undefined) patch.exitTargetR = Number(params.exitTargetR);
          try {
            saveSettings(baseCfg, patch);
          } catch (e) {
            res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
            return res.end(e.message);
          }
          log(`setting diubah (${url.pathname}): ${JSON.stringify(patch)}`);
        } else {
          const close = runtime.manualClose || (() => manualClose(baseCfg));
          const result = await close();
          log(`close manual dari dashboard: ${result.detail}`);
          if ((req.headers.accept || '').includes('application/json')) {
            res.writeHead(result.ok ? 200 : 409, { 'content-type': 'application/json' });
            return res.end(JSON.stringify(result));
          }
        }
        res.writeHead(303, { location: '/' });
        return res.end();
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    } catch (e) {
      log(`dashboard error: ${e.stack || e.message}`);
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('error');
    }
  });
  return server;
}

// --- Runner --------------------------------------------------------------

async function run(cfg, deps = {}) {
  // Tolak buku paper dipakai live (dan sebaliknya) sebelum apa pun jalan.
  const initialState = loadState(cfg);
  saveState(cfg, initialState);
  if (cfg.liveTrading) {
    const client = liveClient(cfg, deps);
    try {
      const verify = await client.verifyOpenPosition(initialState.position);
      if (!verify.ok) {
        initialState.liveOpenBlock = verify.reasons.join('; ');
        saveState(cfg, initialState);
        for (const r of verify.reasons) log(`rekonsiliasi start LIVE: ${r}`);
      } else if (initialState.liveOpenBlock) {
        initialState.liveOpenBlock = null;
        saveState(cfg, initialState);
      }
      if (initialState.pendingOrder) {
        log(`ada pending order ${initialState.pendingOrder.clientOid} dari sesi sebelumnya, `
          + 'akan diselesaikan pada cek posisi pertama; open baru terblokir sampai final');
      }
    } catch (e) {
      log(`rekonsiliasi start LIVE gagal: ${e.message} — open baru diblokir sampai rekonsiliasi lolos`);
      initialState.liveOpenBlock = `rekonsiliasi start gagal: ${e.message}`;
      saveState(cfg, initialState);
    }
  }
  const server = createDashboardServer(cfg);
  await new Promise((resolve) => server.listen(cfg.port, resolve));
  log(`dashboard http://localhost:${cfg.port} (${modeLabel(cfg)})`);
  if (cfg.liveTrading) {
    log(`LIVE spot Bitget. Kill switch ${cfg.killSwitch ? 'AKTIF' : 'mati'}, `
      + `batas rugi harian ${cfg.maxDailyLossUsdt} USDT, peringatan slippage > ${cfg.maxSlippagePct}%`);
  }
  const eff = effectiveConfig(cfg);
  log(`modal: ${eff.compounding ? `compounding ${eff.compoundPct}% equity` : `tetap ${eff.positionUsdt} USDT`}`);
  log(`filter likuiditas ${eff.liquidityFilter ? `nyala >= ${eff.minVolume24hUsdt} USDT` : 'mati'}, `
    + `EMA50 harian ${eff.trendFilterEma50 ? 'nyala' : 'mati'}, exit penuh TP${eff.exitTargetR}`);

  let scanning = false;
  const safeScan = async (why) => {
    if (scanning) return;
    scanning = true;
    try { await scan(cfg, deps); } catch (e) { log(`scan (${why}) gagal: ${e.message}`); }
    scanning = false;
  };
  const safeCheck = async () => {
    try { await checkPosition(cfg, deps); } catch (e) { log(`cek posisi gagal: ${e.message}`); }
  };

  if (cfg.runScanOnStart) safeScan('start');
  safeCheck();
  setInterval(safeCheck, 5 * 60_000);

  let lastScanSlot = null;
  setInterval(() => {
    const slot = isScanMinute();
    if (slot && slot !== lastScanSlot) {
      lastScanSlot = slot;
      safeScan(`jadwal ${slot} WIB`);
    }
  }, 20_000);

  return server;
}

module.exports = {
  run, scan, checkPosition, manualClose, closePosition,
  openLivePosition, closeLivePosition, resolvePendingOrder,
  createDashboardServer, dashboardStatus, isScanMinute, jakartaParts, log,
};
