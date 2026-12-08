'use strict';
// Child process for crash tests: writes audit events in a tight loop until killed.
const { Audit, readKey } = require('../../src/core/audit');
const { layout } = require('../../src/core/paths');

const l = layout(process.argv[2]);
const audit = Audit.open(l, readKey(l.key));
process.stdout.write('ready\n');
for (let i = 0; ; i++) {
  audit.append('gate_shown', { run: 'r-0001', step: `s-${i}`, category: 'push', action_hash: 'x'.repeat(64) });
  if (i % 50 === 0) process.stdout.write(`n=${audit.n}\n`);
}
