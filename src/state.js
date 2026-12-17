'use strict';
const fs = require('fs');
const path = require('path');

function statePath(cfg) { return path.join(cfg.dataDir, 'state.json'); }

function stateMode(cfg) { return cfg?.liveTrading ? 'live' : 'paper'; }

function emptyState(cfg) {
  return {
    mode: stateMode(cfg),
    position: null,
    history: [],
    closedPnlUsdt: 0,
    lastScan: null,
    pendingOrder: null,
    orderAttempts: {},
    liveOpenBlock: null,
  };
}

function loadState(cfg) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(statePath(cfg), 'utf8'));
  } catch {
    return emptyState(cfg);
  }
  // State lama tanpa field mode = buku paper. Buku paper tidak boleh
  // dipakai live (dan sebaliknya): tolak dengan pesan jelas.
  const existingMode = raw.mode || 'paper';
  const expected = stateMode(cfg);
  if (existingMode !== expected) {
    throw new Error(
      `State di DATA_DIR adalah buku ${existingMode}, tapi bot jalan mode ${expected}. `
      + 'Pakai DATA_DIR bersih / service terpisah untuk live, jangan campur buku paper dan live.');
  }
  return { ...emptyState(cfg), ...raw, mode: existingMode };
}

function saveState(cfg, state) {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const tmp = statePath(cfg) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, statePath(cfg));
}

module.exports = { loadState, saveState, emptyState, stateMode };
