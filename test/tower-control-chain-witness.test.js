// tower-control-chain-witness.test.js - the control page's chain witness must
// not overclaim. The scan in buildControl() is hash-LINK only (prevHash vs the
// previous stored hash); it recomputes nothing and verifies no signatures. The
// witness must say exactly that, and an empty chain must not read 'intact'.
//
// Spawns tower/lineage-server.mjs against a temp LOTOR_HOME per case and reads
// /api/control over localhost.

import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import net from 'node:net';
import { createHash } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, '..', 'tower', 'lineage-server.mjs');
const GENESIS = '0'.repeat(64);

function entryPath(home) { return join(home, 'receipts', 'chain.jsonl'); }

function writeChain(home, entries) {
  mkdirSync(join(home, 'receipts'), { recursive: true });
  writeFileSync(entryPath(home), entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''));
}

function makeEntries() {
  const payload = () => ({ type: 'session-open', sessionId: 's1', timestamp: 1790573118054 });
  const entries = [];
  let prev = GENESIS;
  for (let seq = 1; seq <= 3; seq++) {
    const p = { ...payload(), seq };
    const hash = createHash('sha256').update(prev + JSON.stringify(p)).digest('hex');
    entries.push({ seq, prevHash: prev, hash, payload: p });
    prev = hash;
  }
  return entries;
}

function startServer(home) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => {
        const child = spawn(process.execPath, [SERVER], {
          env: { ...process.env, LOTOR_HOME: home, LINEAGE_PORT: String(port) }
        });
        const timer = setTimeout(() => reject(new Error('server did not print a startup line within 10s')), 10_000);
        child.stdout.once('data', () => { clearTimeout(timer); resolve({ child, port }); });
        child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited early (code ${code})`)); });
      });
    });
  });
}

let child = null;

beforeEach(() => { child = null; });

after(() => {
  if (child && child.exitCode === null) child.kill();
});

test('an empty chain is reported as empty, not intact', async () => {
  const home = mkdtempSync(join(os.tmpdir(), 'lotor-control-witness-'));
  try {
    writeChain(home, []);
    const started = await startServer(home); child = started.child;
    const res = await fetch(`http://127.0.0.1:${started.port}/api/control`);
    const body = await res.json();
    const chain = body.witnesses.find(w => w.id === 'chain');
    assert.ok(chain, 'chain witness present');
    assert.equal(chain.status, 'empty');
    assert.ok(chain.detail.includes('nothing to check'), `detail: ${chain.detail}`);
    assert.ok(!chain.detail.includes('intact'), `detail must not say intact: ${chain.detail}`);
  } finally {
    if (child && child.exitCode === null) { const done = new Promise(r => child.once('exit', r)); child.kill(); await done; }
    rmSync(home, { recursive: true, force: true });
  }
});

test('a linked chain is reported as hash links intact, with the scan stated honestly', async () => {
  const home = mkdtempSync(join(os.tmpdir(), 'lotor-control-witness-'));
  try {
    writeChain(home, makeEntries());
    const started = await startServer(home); child = started.child;
    const res = await fetch(`http://127.0.0.1:${started.port}/api/control`);
    const body = await res.json();
    const chain = body.witnesses.find(w => w.id === 'chain');
    assert.ok(chain, 'chain witness present');
    assert.equal(chain.status, 'hash links intact');
    assert.ok(chain.detail.includes('3 receipts'), `detail: ${chain.detail}`);
    assert.ok(chain.detail.includes('signatures not checked'), `detail: ${chain.detail}`);
    assert.ok(chain.detail.includes('verify_chain'), `detail: ${chain.detail}`);
    assert.ok(!chain.detail.includes('hash-link verified'), `detail: ${chain.detail}`);
    assert.ok(!chain.detail.includes('signed at the time'), `detail: ${chain.detail}`);
    assert.ok(!chain.detail.includes('detects alteration'), `detail: ${chain.detail}`);
  } finally {
    if (child && child.exitCode === null) { const done = new Promise(r => child.once('exit', r)); child.kill(); await done; }
    rmSync(home, { recursive: true, force: true });
  }
});

test('a wrong prevHash is still reported as broken', async () => {
  const home = mkdtempSync(join(os.tmpdir(), 'lotor-control-witness-'));
  try {
    const entries = makeEntries();
    entries[1] = { ...entries[1], prevHash: 'f'.repeat(64) };
    writeChain(home, entries);
    const started = await startServer(home); child = started.child;
    const res = await fetch(`http://127.0.0.1:${started.port}/api/control`);
    const body = await res.json();
    const chain = body.witnesses.find(w => w.id === 'chain');
    assert.ok(chain, 'chain witness present');
    assert.equal(chain.status, 'broken');
    assert.ok(chain.detail.includes('BROKEN at seq'), `detail: ${chain.detail}`);
  } finally {
    if (child && child.exitCode === null) { const done = new Promise(r => child.once('exit', r)); child.kill(); await done; }
    rmSync(home, { recursive: true, force: true });
  }
});

test('an edited payload with its stored hash left alone still passes the scan - documented, not caught', async () => {
  const home = mkdtempSync(join(os.tmpdir(), 'lotor-control-witness-'));
  try {
    const entries = makeEntries();
    entries[0] = { ...entries[0], payload: { ...entries[0].payload, sessionId: 'forged' } };
    writeChain(home, entries);
    const started = await startServer(home); child = started.child;
    const res = await fetch(`http://127.0.0.1:${started.port}/api/control`);
    const body = await res.json();
    const chain = body.witnesses.find(w => w.id === 'chain');
    assert.ok(chain, 'chain witness present');
    assert.equal(chain.status, 'hash links intact');
    assert.ok(chain.detail.includes('not recomputed'), `detail: ${chain.detail}`);
  } finally {
    if (child && child.exitCode === null) { const done = new Promise(r => child.once('exit', r)); child.kill(); await done; }
    rmSync(home, { recursive: true, force: true });
  }
});
