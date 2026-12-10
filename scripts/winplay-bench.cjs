#!/usr/bin/env node
'use strict';

const {main} = require('../src/bench/cli.cjs');

main().then(code => {
  process.exitCode = code;
}).catch(error => {
  console.error(error?.stack || String(error));
  process.exitCode = 1;
});
