import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createStore, loadChain } from '../src/store/index.js';
import { findUnclosedSessions, renderMorningAfter } from '../src/views/index.js';

/** Build a session-open chain entry. */
function open(seq, id, ts, source = 'startup') {
  return {
    seq,
    timestamp: ts,
    payload: {
      type: 'session-open',
      sessionId: id,
      source,
      cwd: '/repo',
      timestamp: ts,
      policy: { mode: 'loose' }
    }
  };
}

/** Build a close (session receipt) chain entry. */
function close(seq, id, ts) {
  return {
    seq,
    timestamp: ts,
    payload: { session: { id } }
  };
}

/** Fresh temp home for renders that need a baseDir on disk. */
function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lotor-morning-'));
}

describe('morning-after honesty', () => {
  const tempDirs = [];
  function home() {
    const dir = tempHome();
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs) {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    tempDirs.length = 0;
  });

  it('1. open then close: closed, nothing unclosed or reopened', () => {
    const entries = [
      open(0, 'sess-a', '2026-12-20T08:00:00.000Z', 'resume'),
      close(1, 'sess-a', '2026-12-20T09:00:00.000Z')
    ];
    const r = findUnclosedSessions(entries);
    assert.equal(r.opened, 1);
    assert.equal(r.closed, 1);
    assert.equal(r.unclosed.length, 0);
    assert.equal(r.reopened.length, 0);
  });

  it('2. open, close, open(resume) that died: reopened with the resume info', () => {
    const entries = [
      open(0, 'sess-b', '2026-12-20T08:00:00.000Z', 'resume'),
      close(1, 'sess-b', '2026-12-20T09:00:00.000Z'),
      open(2, 'sess-b', '2026-12-21T07:30:00.000Z', 'resume')
    ];
    const r = findUnclosedSessions(entries);
    assert.equal(r.opened, 1);
    assert.equal(r.closed, 0);
    assert.equal(r.unclosed.length, 0);
    assert.equal(r.reopened.length, 1);
    assert.equal(r.reopened[0].sessionId, 'sess-b');
    assert.equal(r.reopened[0].timestamp, '2026-12-21T07:30:00.000Z');
    assert.equal(r.reopened[0].source, 'resume');
    assert.equal(r.reopened[0].seq, 2);
    assert.equal(r.reopened[0].cwd, '/repo');
    assert.equal(r.reopened[0].mode, 'loose');
  });

  it('3. open, close, open, close: closed cleanly again', () => {
    const entries = [
      open(0, 'sess-c', '2026-12-20T08:00:00.000Z', 'resume'),
      close(1, 'sess-c', '2026-12-20T09:00:00.000Z'),
      open(2, 'sess-c', '2026-12-20T10:00:00.000Z', 'resume'),
      close(3, 'sess-c', '2026-12-20T11:00:00.000Z')
    ];
    const r = findUnclosedSessions(entries);
    assert.equal(r.opened, 1);
    assert.equal(r.closed, 1);
    assert.equal(r.unclosed.length, 0);
    assert.equal(r.reopened.length, 0);
  });

  it('4. open, close, open(resume), open(compact): keeps the FIRST post-close open', () => {
    const entries = [
      open(0, 'sess-d', '2026-12-20T08:00:00.000Z', 'resume'),
      close(1, 'sess-d', '2026-12-20T09:00:00.000Z'),
      open(2, 'sess-d', '2026-12-21T07:30:00.000Z', 'resume'),
      open(3, 'sess-d', '2026-12-21T08:00:00.000Z', 'compact')
    ];
    const r = findUnclosedSessions(entries);
    assert.equal(r.reopened.length, 1);
    assert.equal(r.reopened[0].source, 'resume', 'the first open after the close wins');
    assert.equal(r.reopened[0].timestamp, '2026-12-21T07:30:00.000Z');
    assert.equal(r.closed, 0);
  });

  it('5. mixed chain: only the reopened id is flagged', () => {
    const entries = [
      open(0, 'sess-clean', '2026-12-20T08:00:00.000Z'),
      close(1, 'sess-clean', '2026-12-20T09:00:00.000Z'),
      open(2, 'sess-reop', '2026-12-20T10:00:00.000Z'),
      close(3, 'sess-reop', '2026-12-20T11:00:00.000Z'),
      open(4, 'sess-reop', '2026-12-21T07:00:00.000Z', 'resume')
    ];
    const r = findUnclosedSessions(entries);
    assert.equal(r.opened, 2);
    assert.equal(r.closed, 1);
    assert.equal(r.unclosed.length, 0);
    assert.equal(r.reopened.length, 1);
    assert.equal(r.reopened[0].sessionId, 'sess-reop');
    assert.ok(!r.reopened.some(s => s.sessionId === 'sess-clean'), 'the cleanly closed id stays clean');
  });

  it('6a. render of the reopen case shows Reopened and Closed cleanly 0, never UNCLOSED', () => {
    const entries = [
      open(0, 'sess-b', '2026-12-20T08:00:00.000Z', 'resume'),
      close(1, 'sess-b', '2026-12-21T07:00:00.000Z'),
      open(2, 'sess-b', '2026-12-21T07:30:00.000Z', 'resume')
    ];
    const view = renderMorningAfter(entries, home());
    assert.match(view, /Reopened, no close since:\s+1/);
    assert.match(view, /Closed cleanly:\s+0/);
    assert.doesNotMatch(view, /UNCLOSED/);
  });

  it('6b. render of the clean case never mentions Reopened', () => {
    const entries = [
      open(0, 'sess-a', '2026-12-20T08:00:00.000Z', 'resume'),
      close(1, 'sess-a', '2026-12-20T09:00:00.000Z')
    ];
    const view = renderMorningAfter(entries, home());
    assert.doesNotMatch(view, /Reopened/);
  });

  it('7. no keys directory: Not verified, never BROKEN', () => {
    const dir = home();
    const view = renderMorningAfter([], dir);
    assert.match(view, /Not verified/);
    assert.match(view, /no public key available/);
    assert.doesNotMatch(view, /BROKEN/);
  });

  it('8. unreadable key file: Not verified, never BROKEN', () => {
    const dir = home();
    fs.mkdirSync(path.join(dir, 'keys'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'keys', 'chain.pub'), 'not a key', 'utf-8');
    const view = renderMorningAfter([], dir);
    assert.match(view, /Not verified/);
    assert.doesNotMatch(view, /BROKEN/);
  });

  it('9. a real chain verifies, and a tampered payload reads BROKEN', () => {
    const dir = home();
    const store = createStore(dir);

    const entry = store.appendReceipt({
      session: { id: 'sess-real', model: 'test-model' },
      ran: [], touched: [], failed: [], cost: {},
      counts: { turns: 0, toolCalls: 0, failures: 0 }
    });
    assert.ok(entry, 'an entry must be appended');

    const intact = renderMorningAfter(loadChain(dir), dir);
    assert.match(intact, /Chain intact/);
    assert.doesNotMatch(intact, /Not verified/);

    const chain = loadChain(dir);
    chain[0].payload.session.model = 'tampered-model';
    const broken = renderMorningAfter(chain, dir);
    assert.match(broken, /Chain BROKEN/);
    assert.doesNotMatch(broken, /Not verified/);
  });
});
