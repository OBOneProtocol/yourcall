'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { ControlServer, newAddress, sendMessage, sameToken } = require('../src/core/control');

async function serve(t, handlers = {}) {
  const addr = newAddress('r-0001');
  const server = new ControlServer({
    address: addr.address, dir: addr.dir, token: 'right-token',
    onStop: handlers.onStop || (() => {}), onHook: handlers.onHook || (async () => ({ decision: 'approved' })),
  });
  await server.listen();
  t.after(() => server.close());
  return addr;
}

test('a stop request with the right token is accepted', async (t) => {
  let stopped = 0;
  const addr = await serve(t, { onStop: () => { stopped++; } });
  const r = await sendMessage(addr.address, { type: 'stop', token: 'right-token' }, { timeoutMs: 2000 });
  assert.equal(r.ok, true);
  assert.equal(stopped, 1);
});

test('a wrong or missing token is refused and nothing runs', async (t) => {
  let stopped = 0;
  let hooked = 0;
  const addr = await serve(t, { onStop: () => { stopped++; }, onHook: async () => { hooked++; return { decision: 'approved' }; } });
  for (const msg of [{ type: 'stop', token: 'wrong' }, { type: 'stop' }, { type: 'hook', token: 'x', input: {} }]) {
    const r = await sendMessage(addr.address, msg, { timeoutMs: 2000 });
    assert.equal(r.ok, false);
    assert.notEqual(r.decision, 'approved');
  }
  assert.equal(stopped + hooked, 0);
});

test('a hook handler that throws is a denial', async (t) => {
  const addr = await serve(t, { onHook: async () => { throw new Error('boom'); } });
  const r = await sendMessage(addr.address, { type: 'hook', token: 'right-token', input: {} }, { timeoutMs: 2000 });
  assert.equal(r.decision, 'denied');
});

test('the socket lives in a private folder (POSIX)', async (t) => {
  if (process.platform === 'win32') return t.skip('named pipes on Windows');
  const addr = await serve(t);
  assert.equal(fs.statSync(addr.dir).mode & 0o777, 0o700);
  assert.ok(addr.address.length < 100, 'socket path must stay under the OS limit');
});

test('token comparison is exact', () => {
  assert.equal(sameToken('a', 'a'), true);
  assert.equal(sameToken('a', 'b'), false);
  assert.equal(sameToken('a', 'aa'), false);
  assert.equal(sameToken(undefined, 'a'), false);
});
