'use strict';
const fs = require('fs');
const path = require('path');

function statePath(cfg) { return path.join(cfg.dataDir, 'state.json'); }

function emptyState() {
  return {
    position: null,
    history: [],
    closedPnlUsdt: 0,
    lastScan: null,
  };
}

function loadState(cfg) {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath(cfg), 'utf8'));
    return { ...emptyState(), ...raw };
  } catch {
    return emptyState();
  }
}

function saveState(cfg, state) {
  fs.mkdirSync(cfg.dataDir, { recursive: true });
  const tmp = statePath(cfg) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, statePath(cfg));
}

module.exports = { loadState, saveState, emptyState };
