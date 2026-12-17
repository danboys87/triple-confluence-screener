'use strict';
const { loadConfig } = require('./config');
const { run, log } = require('./bot');

run(loadConfig()).catch((e) => {
  log(`gagal start: ${e.stack || e.message}`);
  process.exit(1);
});
