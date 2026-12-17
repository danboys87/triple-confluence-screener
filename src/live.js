'use strict';
// Modul live spot Bitget API v2. Hanya dipakai bila LIVE_TRADING=true dan
// ketiga key lengkap (lihat config.js). Key hanya dari env yang diisi
// Danang sendiri di Railway Variables. JANGAN log key/secret/passphrase/
// signature di mana pun.
//
// CATATAN JUJUR: modul ini belum teruji dengan order asli. Endpoint dan
// field mengikuti dokumentasi Bitget API v2 spot; uji kecil dulu sebelum
// modal dinaikkan.
const crypto = require('crypto');

const BASE = 'https://api.bitget.com';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Signature Bitget: base64(HMAC-SHA256(secret, timestamp+method+path+body)).
// path termasuk query string bila ada.
function sign(secret, timestamp, method, requestPath, body = '') {
  const prehash = `${timestamp}${String(method).toUpperCase()}${requestPath}${body || ''}`;
  return crypto.createHmac('sha256', secret).update(prehash).digest('base64');
}

// clientOid deterministik dari id posisi/sinyal: retry dengan id yang sama
// tidak membuat order dobel di exchange. attempt naik hanya bila order
// sebelumnya terbukti cancelled/rejected.
function clientOidFor(positionId, side, attempt = 0) {
  const hash = crypto.createHash('sha256').update(String(positionId)).digest('hex').slice(0, 16);
  return `tcs-${hash}-${side}${attempt > 0 ? `-${attempt}` : ''}`;
}

// Floor quantity ke presisi simbol, hindari artefak float.
function floorToPrecision(qty, precision) {
  const p = Math.max(0, Math.min(12, Number(precision) || 0));
  const factor = 10 ** p;
  return Math.floor((Number(qty) || 0) * factor) / factor;
}

function formatQty(qty, precision) {
  const p = Math.max(0, Math.min(12, Number(precision) || 0));
  return floorToPrecision(qty, p).toFixed(p);
}

// --- Pengaman murni -------------------------------------------------------

function jakartaDate(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

// Rugi close hari ini (WIB) dari riwayat; hanya hitungan negatif.
function dailyClosedPnlUsdt(history, now = new Date()) {
  const today = jakartaDate(now);
  return (history || [])
    .filter((h) => h.closedAt && jakartaDate(new Date(h.closedAt)) === today)
    .reduce((sum, h) => sum + (Number(h.netUsdt) || 0), 0);
}

// Alasan open baru diblokir, atau null bila boleh. Exit posisi terbuka
// TIDAK pernah diblokir pengaman ini.
function openBlockReason(cfg, state, now = new Date()) {
  if (cfg.killSwitch) return 'KILL_SWITCH aktif';
  if (state?.pendingOrder) {
    return `order ${state.pendingOrder.side} ${state.pendingOrder.symbol} belum final (${state.pendingOrder.clientOid})`;
  }
  if (state?.liveOpenBlock) return state.liveOpenBlock;
  const limit = Number(cfg.maxDailyLossUsdt);
  if (limit > 0) {
    const pnlToday = dailyClosedPnlUsdt(state?.history, now);
    if (pnlToday <= -limit) {
      return `batas rugi harian tercapai (PnL close hari ini ${pnlToday.toFixed(2)} USDT <= -${limit})`;
    }
  }
  return null;
}

// --- Parsing order detail -------------------------------------------------

function parseFeeUsdt(order) {
  if (!order) return null;
  if (order.fee != null && Number.isFinite(Number(order.fee))) return Number(order.fee);
  // feeDetail Bitget bisa berupa JSON string: {"newFees":{"c":"USDT","fee":"0.05"}}
  try {
    const detail = typeof order.feeDetail === 'string'
      ? JSON.parse(order.feeDetail) : order.feeDetail;
    const fees = detail?.newFees || detail;
    if (fees && (fees.c === 'USDT' || fees.coin === 'USDT')
      && Number.isFinite(Number(fees.fee))) return Number(fees.fee);
  } catch { /* fee tidak diketahui */ }
  return null;
}

function parseFeeBase(order, baseCoin) {
  try {
    const detail = typeof order?.feeDetail === 'string'
      ? JSON.parse(order.feeDetail) : order?.feeDetail;
    const fees = detail?.newFees || detail;
    if (fees && (fees.c === baseCoin || fees.coin === baseCoin)
      && Number.isFinite(Number(fees.fee))) return Number(fees.fee);
  } catch { /* abaikan */ }
  return 0;
}

const FINAL_STATUSES = new Set(['filled', 'full-fill', 'full_fill', 'cancelled', 'canceled', 'rejected', 'failed']);
function isFilled(order) {
  return ['filled', 'full-fill', 'full_fill'].includes(String(order?.status || '').toLowerCase());
}
function isFinal(order) {
  return FINAL_STATUSES.has(String(order?.status || '').toLowerCase());
}

function normalizeOrder(raw) {
  if (!raw) return null;
  return {
    orderId: raw.orderId || null,
    clientOid: raw.clientOid || null,
    symbol: raw.symbol || null,
    side: raw.side || null,
    status: String(raw.status || '').toLowerCase(),
    priceAvg: Number(raw.priceAvg) || 0,
    baseVolume: Number(raw.baseVolume) || 0,
    quoteVolume: Number(raw.quoteVolume) || 0,
    feeUsdt: parseFeeUsdt(raw),
    raw,
  };
}

// --- Client ----------------------------------------------------------------

class BitgetLiveClient {
  constructor(cfg, { fetchImpl = fetch, now = () => Date.now(), log = () => {} } = {}) {
    this.apiKey = cfg.bitgetApiKey;
    this.apiSecret = cfg.bitgetApiSecret;
    this.passphrase = cfg.bitgetApiPassphrase;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.log = log;
  }

  async request(method, requestPath, bodyObj = null) {
    const body = bodyObj ? JSON.stringify(bodyObj) : '';
    const timestamp = String(this.now());
    const signature = sign(this.apiSecret, timestamp, method, requestPath, body);
    let res;
    try {
      res = await this.fetchImpl(BASE + requestPath, {
        method,
        headers: {
          'content-type': 'application/json',
          'ACCESS-KEY': this.apiKey,
          'ACCESS-SIGN': signature,
          'ACCESS-TIMESTAMP': timestamp,
          'ACCESS-PASSPHRASE': this.passphrase,
          locale: 'en-US',
        },
        ...(body ? { body } : {}),
      });
    } catch (e) {
      // Error jaringan: order mungkin sudah sampai exchange. Tandai tidak
      // pasti supaya pemanggil mengecek order existing sebelum retry.
      const err = new Error(`jaringan ke Bitget gagal: ${e.message}`);
      err.uncertain = true;
      throw err;
    }
    let json = null;
    try { json = await res.json(); } catch { /* respons bukan JSON */ }
    if (!res.ok || !json || json.code !== '00000') {
      const err = new Error(
        `Bitget ${method} ${requestPath.split('?')[0]} gagal: HTTP ${res.status}`
        + (json ? ` code=${json.code} msg=${json.msg || ''}` : ''));
      err.definite = true; // exchange menjawab: order tidak diterima
      err.code = json?.code;
      throw err;
    }
    return json.data;
  }

  async symbolInfo(symbol) {
    const data = await this.request(
      'GET', `/api/v2/spot/public/symbols?symbol=${encodeURIComponent(symbol)}`);
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw new Error(`simbol ${symbol} tidak ditemukan di Bitget spot`);
    return {
      symbol: row.symbol,
      baseCoin: row.baseCoin,
      quoteCoin: row.quoteCoin,
      status: row.status,
      quantityPrecision: Number(row.quantityPrecision),
      pricePrecision: Number(row.pricePrecision),
      minTradeUsdt: Number(row.minTradeUSDT) || 0,
    };
  }

  async balances() {
    const data = await this.request('GET', '/api/v2/spot/account/assets');
    return (data || []).map((r) => ({
      coin: r.coin,
      available: Number(r.available) || 0,
      frozen: Number(r.frozen) || 0,
      total: (Number(r.available) || 0) + (Number(r.frozen) || 0),
    }));
  }

  async openOrders(symbol = null) {
    const q = symbol ? `?symbol=${encodeURIComponent(symbol)}` : '';
    const data = await this.request('GET', `/api/v2/spot/trade/unfilled-orders${q}`);
    const rows = Array.isArray(data) ? data : (data?.orderList || []);
    return rows.map(normalizeOrder);
  }

  async orderByClientOid(symbol, clientOid) {
    const q = new URLSearchParams({ symbol, clientOid });
    try {
      const data = await this.request('GET', `/api/v2/spot/trade/orderInfo?${q}`);
      const row = Array.isArray(data) ? data[0] : data;
      return row ? normalizeOrder(row) : null;
    } catch (e) {
      if (/not exist|not found|no order|does not exist/i.test(e.message)) return null;
      throw e;
    }
  }

  // Kirim order market dengan clientOid deterministik. Saat error jaringan
  // (tidak pasti), cek order existing dulu; hanya kirim ulang bila exchange
  // memastikan order itu tidak ada. Tidak pernah kirim ulang membabi buta.
  async placeMarketOrder({ symbol, side, size, clientOid }) {
    const payload = {
      symbol, side, orderType: 'market', size: String(size), clientOid,
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const data = await this.request('POST', '/api/v2/spot/trade/place-order', payload);
        return { orderId: data?.orderId || null, clientOid, placed: true };
      } catch (e) {
        if (e.definite) throw e;
        const existing = await this.orderByClientOid(symbol, clientOid).catch(() => undefined);
        if (existing) {
          this.log(`order ${clientOid} ternyata sudah ada di exchange (status ${existing.status}), tidak kirim ulang`);
          return { orderId: existing.orderId, clientOid, placed: false, existing };
        }
        if (existing === undefined) {
          const err = new Error(
            `status order ${clientOid} tidak diketahui (jaringan gagal dan cek order gagal); `
            + 'tidak kirim ulang, tandai pending');
          err.uncertain = true;
          throw err;
        }
        // Exchange memastikan order tidak ada: aman kirim ulang sekali.
        if (attempt === 1) throw e;
      }
    }
    throw new Error(`order ${clientOid} gagal dikirim`);
  }

  // Tunggu order final (filled/cancelled). Mengembalikan order terakhir;
  // bila belum final setelah attempts, statusnya apa adanya (pending).
  async waitForOrder(symbol, clientOid, { attempts = 6, delayMs = 1000 } = {}) {
    let order = null;
    for (let i = 0; i < attempts; i++) {
      order = await this.orderByClientOid(symbol, clientOid);
      if (order && isFinal(order)) return order;
      if (i < attempts - 1) await sleep(delayMs);
    }
    return order;
  }

  // Rekonsiliasi sebelum open: saldo USDT cukup, tidak ada order terbuka
  // tak dikenal, tidak ada saldo coin lain tak dikenal (sub-account khusus
  // bot diasumsikan bersih selain USDT dan posisi yang sedang dipegang).
  async reconcileBeforeOpen({ modalUsdt, knownBaseCoin = null }) {
    const reasons = [];
    const balances = await this.balances();
    const usdt = balances.find((b) => b.coin === 'USDT');
    if (!usdt || usdt.available < modalUsdt) {
      reasons.push(
        `saldo USDT tersedia ${usdt ? usdt.available.toFixed(2) : '0'} < modal ${modalUsdt.toFixed(2)} USDT`);
    }
    const unknown = balances.filter((b) => b.coin !== 'USDT'
      && b.coin !== knownBaseCoin && b.total > 1e-8);
    if (unknown.length) {
      reasons.push(
        `saldo tak dikenal di akun: ${unknown.map((b) => `${b.coin} ${b.total}`).join(', ')}`
        + ' — open diblokir, aset tidak disentuh');
    }
    const open = await this.openOrders();
    if (open.length) {
      reasons.push(
        `ada ${open.length} order terbuka tak dikenal (${open.map((o) => o.clientOid || o.orderId).join(', ')})`
        + ' — open diblokir');
    }
    return { ok: reasons.length === 0, reasons, balances };
  }

  // Verifikasi posisi terbuka di state terhadap saldo exchange saat start.
  async verifyOpenPosition(position) {
    if (!position) return { ok: true, reasons: [] };
    const balances = await this.balances();
    const base = balances.find((b) => b.coin === position.baseCoin);
    const reasons = [];
    if (!base || base.total < (position.qty || 0) * 0.99) {
      reasons.push(
        `saldo ${position.baseCoin} di exchange (${base ? base.total : 0}) lebih kecil dari qty posisi `
        + `state (${position.qty}) — periksa manual, open baru diblokir`);
    }
    const unknown = balances.filter((b) => b.coin !== 'USDT'
      && b.coin !== position.baseCoin && b.total > 1e-8);
    if (unknown.length) {
      reasons.push(`saldo tak dikenal di akun: ${unknown.map((b) => b.coin).join(', ')}`);
    }
    return { ok: reasons.length === 0, reasons };
  }
}

// Validasi simbol + minimum sebelum order. Mengembalikan alasan gagal/null.
function symbolBlockReason(info, modalUsdt) {
  if (!info) return 'info simbol tidak tersedia';
  if (info.status !== 'online') return `simbol ${info.symbol} status ${info.status}, bukan online`;
  if (info.quoteCoin !== 'USDT') return `quote ${info.quoteCoin} bukan USDT`;
  if (modalUsdt < info.minTradeUsdt) {
    return `modal ${modalUsdt.toFixed(2)} USDT di bawah minimum order ${info.minTradeUsdt} USDT (${info.symbol})`;
  }
  return null;
}

module.exports = {
  sign, clientOidFor, floorToPrecision, formatQty,
  jakartaDate, dailyClosedPnlUsdt, openBlockReason,
  parseFeeUsdt, parseFeeBase, isFilled, isFinal, normalizeOrder,
  BitgetLiveClient, symbolBlockReason,
};
