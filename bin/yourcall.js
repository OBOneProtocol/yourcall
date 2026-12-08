#!/usr/bin/env node
'use strict';

const [major] = process.versions.node.split('.').map(Number);
if (major < 22) {
  process.stderr.write(`yourcall needs Node 22 or newer. This is Node ${process.versions.node}.\n`);
  process.exit(1);
}

require('../src/cli/index').main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => { process.stderr.write(`yourcall hit a problem it did not expect: ${e && e.message ? e.message : e}\n`); process.exit(1); }
);
