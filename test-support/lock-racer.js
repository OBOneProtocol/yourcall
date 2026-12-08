'use strict';
// Tries to take the audit lock, holds it briefly, and records when. Exit 3 if it could not.
const fs = require('node:fs');
const { Audit, readKey } = require('../src/core/audit');
const { layout } = require('../src/core/paths');
const [home, log] = process.argv.slice(2);
const l = layout(home);
let a;
try { a = Audit.open(l, readKey(l.key)); } catch { process.exit(3); }
fs.appendFileSync(log, `start ${process.pid} ${Date.now()}\n`);
setTimeout(() => { fs.appendFileSync(log, `end ${process.pid} ${Date.now()}\n`); a.close(); process.exit(0); }, 150);
