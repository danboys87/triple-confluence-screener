'use strict';
// Bot paper Triple Confluence Screener: scan 4 jam (1 menit setelah candle
// tutup WIB), cek posisi tiap 5 menit, dashboard sederhana.
// Dry-run/paper saja — tidak ada order asli, tidak ada API key.
const http = require('http');
const crypto = require('crypto');
const engine = require('./engine');
const strategy = require('./strategy');
const clients = require('./clients');
const { loadState, saveState } = require('./state');
const { effectiveConfig, saveSettings } = require('./settings');
const { COMPOUND_PCTS } = require('./config');

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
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

async function scan(baseCfg) {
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
        const lv = strategy.levelsFromEntry(pick.marketPrice, pick.riskDistance);
        state.position = {
          symbol: pick.symbol,
          modalUsdt: modal,
          sizingMode: cfg.compounding ? `compounding ${cfg.compoundPct}%` : 'tetap',
          ...lv,
          tpHit: 0,
          score: pick.score,
          openedAt: new Date().toISOString(),
          lastPrice: pick.marketPrice,
        };
        opened = state.position;
        log(`BUKA paper ${pick.symbol} modal ${modal.toFixed(2)} USDT @ ${lv.entry} skor ${pick.score.toFixed(1)}`);
        await clients.notifyTelegram(cfg,
          `[PAPER] Buka ${pick.symbol} ${modal.toFixed(2)} USDT @ ${lv.entry} SL ${lv.stopLoss} TP2 ${lv.tp2}`);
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

// --- Cek posisi ----------------------------------------------------------

async function closePosition(cfg, state, reason, exitPrice) {
  const pos = state.position;
  pos.exitReason = reason;
  const pnl = strategy.closePnl(pos, exitPrice, cfg);
  const record = {
    symbol: pos.symbol,
    modalUsdt: pos.modalUsdt,
    sizingMode: pos.sizingMode,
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

async function checkPosition(baseCfg) {
  const cfg = effectiveConfig(baseCfg);
  const state = loadState(cfg);
  if (!state.position) return null;
  const tickers = await clients.spotTickers();
  const price = tickers.get(state.position.symbol)?.last;
  if (!(price > 0)) return null;
  state.position.lastPrice = price;
  const decision = strategy.exitDecision(state.position, price);
  if (decision.action === 'close') {
    return closePosition(cfg, state, decision.reason, decision.exitPrice);
  }
  if (decision.action === 'tp1') {
    state.position.tpHit = 1;
    log(`${state.position.symbol} TP1 tersentuh, stop digeser ke impas ${state.position.entry}`);
  }
  saveState(cfg, state);
  return null;
}

async function manualClose(baseCfg) {
  const cfg = effectiveConfig(baseCfg);
  const state = loadState(cfg);
  if (!state.position) return { ok: false, detail: 'tidak ada posisi terbuka' };
  const tickers = await clients.spotTickers();
  const price = tickers.get(state.position.symbol)?.last;
  if (!(price > 0)) return { ok: false, detail: 'harga tidak tersedia, posisi tidak ditutup' };
  const record = await closePosition(cfg, state, 'manual (dashboard)', price);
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

  const posCard = pos ? `
    <div class="card">
      <div class="row"><strong>${escapeHtml(pos.symbol)}</strong>
      <span class="badge">LONG paper</span></div>
      <div class="grid">
        <div><span>Modal</span><strong>${money(pos.modalUsdt)} (${escapeHtml(pos.sizingMode)})</strong></div>
        <div><span>Entry</span><strong>${fmtPrice(pos.entry)}</strong></div>
        <div><span>Harga terakhir</span><strong>${fmtPrice(pos.lastPrice)}</strong></div>
        <div><span>PnL floating</span><strong class="${cls(st.floating?.netUsdt || 0)}">${signed(st.floating?.netUsdt || 0)}</strong></div>
        <div><span>SL</span><strong>${fmtPrice(pos.tpHit >= 1 ? pos.entry : pos.stopLoss)}${pos.tpHit >= 1 ? ' (impas)' : ''}</strong></div>
        <div><span>TP1 / TP2</span><strong>${fmtPrice(pos.tp1)} / ${fmtPrice(pos.tp2)}</strong></div>
        <div><span>Skor entry</span><strong>${Number(pos.score || 0).toFixed(1)}</strong></div>
        <div><span>Dibuka</span><strong>${fmtTimeWib(pos.openedAt)}</strong></div>
      </div>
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

  const signalRows = visibleSignals.length ? visibleSignals.map((s) => `
    <div class="card">
      <div class="row"><strong>${escapeHtml(s.symbol)}</strong>
      <span class="badge ${s.status === 'Layak' ? 'green' : 'amber'}">${s.status}</span>
      <span>skor ${s.score.toFixed(1)}</span></div>
      <div class="grid">
        <div><span>Umur</span><strong>${s.ageCandles} candle</strong></div>
        <div><span>Geser dari close[1]</span><strong>${s.driftR >= 0 ? '+' : ''}${s.driftR.toFixed(2)}R</strong></div>
        <div><span>Harga pasar</span><strong>${fmtPrice(s.marketPrice)}</strong></div>
        <div><span>Referensi close[1]</span><strong>${fmtPrice(s.referenceEntry)}</strong></div>
        <div><span>Entry / SL</span><strong>${fmtPrice(s.entry)} / ${fmtPrice(s.stopLoss)}</strong></div>
        <div><span>TP1 / TP2 / TP3</span><strong>${fmtPrice(s.tp1)} / ${fmtPrice(s.tp2)} / ${fmtPrice(s.tp3)}</strong></div>
        <div><span>Volume 24j</span><strong>${money(s.volume24hUsdt)}</strong></div>
        <div><span>Filter entry</span><strong>${s.filterReasons.length ? escapeHtml(s.filterReasons.join('; ')) : 'lolos'}</strong></div>
      </div>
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
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-top:10px}
.grid span{display:block;color:#8b949e;font-size:12px}
.badge{background:#21262d;border-radius:999px;padding:2px 10px;font-size:12px}
.badge.green{background:#14301f;color:#3ddc84}.badge.amber{background:#3a2d10;color:#e3b341}
.badge.paper{background:#1c2b4a;color:#79b8ff}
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
<div class="row"><h1>Triple Confluence Screener</h1><span class="badge paper">PAPER</span></div>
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
    ? `${scan.checked} pair dicek · ${visibleSignals.length} sinyal Layak/Tunggu · ${scan.hiddenTerlambat} sinyal terlambat disembunyikan`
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
    skor tertinggi, maks 1 posisi, filter likuiditas volume 24 jam &ge; 1 juta USDT.</p>
    <p>Exit: SL -1R, setelah TP1 stop impas, exit penuh TP2 +2R (TP3 referensi).
    Fee estimasi 0,1%/sisi. Modal tetap ${money(cfg.positionUsdt)} atau compounding
    persen equity, bisa diganti di Dashboard.</p>
    <p class="note">Dry-run/paper saja. Tidak ada order asli dan tidak ada API key di bot ini.</p>
  </div>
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
        return res.end(JSON.stringify({ ok: true, paper: true }));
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
          paper: true,
          equityUsdt: st.equity,
          closedPnlUsdt: st.state.closedPnlUsdt,
          position: st.state.position,
          floating: st.floating,
          history: st.state.history.slice(0, 30),
          lastScan: st.state.lastScan,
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
        && (url.pathname === '/settings/sizing' || url.pathname === '/position/close')) {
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
        if (url.pathname === '/settings/sizing') {
          const patch = {};
          if (params.compounding !== undefined) {
            patch.compounding = params.compounding === true || params.compounding === 'true';
          }
          if (params.compoundPct !== undefined) patch.compoundPct = Number(params.compoundPct);
          saveSettings(baseCfg, patch);
          log(`setting modal diubah: ${JSON.stringify(patch)}`);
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

async function run(cfg) {
  const server = createDashboardServer(cfg);
  await new Promise((resolve) => server.listen(cfg.port, resolve));
  log(`dashboard http://localhost:${cfg.port} (PAPER)`);
  const eff = effectiveConfig(cfg);
  log(`modal: ${eff.compounding ? `compounding ${eff.compoundPct}% equity` : `tetap ${eff.positionUsdt} USDT`}`);

  let scanning = false;
  const safeScan = async (why) => {
    if (scanning) return;
    scanning = true;
    try { await scan(cfg); } catch (e) { log(`scan (${why}) gagal: ${e.message}`); }
    scanning = false;
  };
  const safeCheck = async () => {
    try { await checkPosition(cfg); } catch (e) { log(`cek posisi gagal: ${e.message}`); }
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
  createDashboardServer, dashboardStatus, isScanMinute, jakartaParts, log,
};
