/**
 * test/tower-recorded-owner.test.js
 *
 * WO-TOWER-OWNER-01: the tower reads a gate row's recorded session id.
 *
 * WHAT WAS WRONG
 *   Gate rows written since 2026-09-07 carry `sessionId` on the payload
 *   (limit 35; the attribution split is limit 74). tower/lineage-server.mjs
 *   ignored it: buildLineage() handed EVERY gate row to whichever session
 *   opened most recently before it, so with two sessions running, session
 *   A's denial was shown on session B, and buildEvents() left `sessionId`
 *   null on gate rows, so /api/events?session=X never returned one.
 *
 * THE RULE BEING TESTED
 *   Same rule as src/views/since.js: a gate row is placed under the session
 *   its own non-empty string `sessionId` names, attribution 'recorded'.
 *   Absent, null, empty and non-string mean no recorded owner; only those
 *   rows fall back to the ACTIVE-AT-TIME time join, marked attribution
 *   'time'. Egress rows never carry an owner in either spelling, and one
 *   present on the payload is not read as one. A recorded owner with no open
 *   and no close on the chain is still listed, windowed at its first gate
 *   event. The id is the hook's self-report (KNOWN-LIMITS 1): a record of
 *   what the hook said, not a proof.
 *
 * HOW IT RUNS
 *   The server reads LOTOR_HOME/receipts/chain.jsonl and binds as soon as it
 *   starts, so the fixture is written to a temp home first and the server is
 *   spawned as a child process on a free port, awaited on its startup line.
 *   This reader checks hash links only, never signatures, so the fixture is
 *   a properly hash-linked chain of unsigned entries.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'tower', 'lineage-server.mjs');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lotor-tower-owner-'));

const A = 'sess-aaa-tower';
const B = 'sess-bbb-tower';
const C = 'sess-ccc-tower';

// Chain order matters, as does which sessions have opened by each row: A
// opens first, B second, and every no-owner row sits after both opens, so the
// old code's time join put A's owned rows on B too. The one exception is the
// Edit denial at the head: it precedes every open, so no session is active at
// its timestamp and it must land on NO session, attributed to nothing.
// Timestamps ascend with the rows; ms since epoch, the shape the reader stores.
const T0 = 1790573118054;
const FIXTURE = [
  // A denial before any session has opened: no opener precedes it, so the time
  // join has no session to place it on.
  { label: 'deny-edit', payload: {
    type: 'gated-action', decision: 'denied', action: 'Edit', ruleId: 'self-mod',
    reason: 'no approval token provided', timestamp: T0
  } },
  { label: 'open-A', payload: { type: 'session-open', sessionId: A, source: 'startup', cwd: '/work/a', timestamp: T0 + 1000 } },
  { label: 'open-B', payload: { type: 'session-open', sessionId: B, source: 'startup', cwd: '/work/b', timestamp: T0 + 2000 } },
  // The live case: A's denial, written while B is the most recent opener.
  { label: 'deny-A', payload: {
    type: 'gated-action', decision: 'denied', action: 'Bash', ruleId: 'self-mod',
    sessionId: A, reason: 'no approval token provided', timestamp: T0 + 3000
  } },
  // Written before 2026-09-07 shape: no sessionId key at all.
  { label: 'deny-nokey', payload: {
    type: 'gated-action', decision: 'denied', action: 'PowerShell', ruleId: 'self-mod',
    reason: 'no approval token provided', timestamp: T0 + 4000
  } },
  // Written after limit 35 by a hook that had no id: the key is null.
  { label: 'deny-null', payload: {
    type: 'gated-action', decision: 'denied', action: 'Bash', ruleId: 'egress-other',
    sessionId: null, reason: 'no approval token provided', timestamp: T0 + 5000
  } },
  { label: 'warn-A', payload: {
    type: 'policy-warn', ruleId: 'both-layers-permissive', sessionId: A,
    tool: 'Bash', timestamp: T0 + 6000
  } },
  // Egress rows never carry an owner; a stray id on the payload is not one.
  { label: 'egress-stray', payload: {
    type: 'egress-event', ruleId: 'egress-other', tool: 'Bash',
    sessionId: A, responseOk: true, timestamp: T0 + 7000
  } },
  // A recorded owner with no open and no close on the chain at all.
  { label: 'deny-C', payload: {
    type: 'gated-action', decision: 'denied', action: 'Write', ruleId: 'self-mod',
    sessionId: C, reason: 'no approval token provided', timestamp: T0 + 8000
  } }
];

// seqOf: the chain seq a fixture row lands on (writeChain assigns seq 1..n in
// FIXTURE order). Denials can share action and ruleId; only the seq tells
// them apart.
const seqOf = label => FIXTURE.findIndex(r => r.label === label) + 1;

// Hash-linked, unsigned: this reader checks prevHash against the previous
// entry's hash and never a signature, so the link is what must be real.
function writeChain() {
  const dir = path.join(TEST_HOME, 'receipts');
  fs.mkdirSync(dir, { recursive: true });
  const lines = [];
  let prev = '0'.repeat(64);
  FIXTURE.forEach((row, i) => {
    const hash = crypto.createHash('sha256')
      .update(JSON.stringify(row.payload) + (T0 + i)).digest('hex');
    lines.push(JSON.stringify({
      seq: i + 1, timestamp: row.payload.timestamp ?? T0 + i,
      prevHash: prev, hash, payload: row.payload
    }));
    prev = hash;
  });
  fs.writeFileSync(path.join(dir, 'chain.jsonl'), lines.join('\n') + '\n', 'utf8');
}

// Get a free port, then release it for the child to bind. The bind/race
// window is the standard cost of 0-port discovery.
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      // Release the port before handing it to the child: an unclosed probe
      // server holds the bind and the child dies on EADDRINUSE.
      srv.close(() => resolve(port));
    });
  });
}

let child = null;
let PORT = null;

async function startServer() {
  writeChain();
  PORT = await freePort();
  child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, LOTOR_HOME: TEST_HOME, LINEAGE_PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  // Collect the child's stderr so an early exit reports why it died.
  let stderrText = '';
  child.stderr.on('data', d => { stderrText += String(d); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('lineage-server did not report startup within 10s')), 10000);
    child.stdout.on('data', d => {
      if (String(d).includes('lineage tower on')) { clearTimeout(timer); resolve(); }
    });
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`lineage-server exited before startup line (code ${code}):\n${stderrText}`));
    });
  });
}

async function api(p) {
  const res = await fetch(`http://127.0.0.1:${PORT}${p}`);
  return res.json();
}

before(async () => {
  await startServer();
});

after(async () => {
  // An exit listener waits for a child that is never killed: the run hangs
  // forever. Register first, then kill, then await the exit. A child that is
  // already gone (exitCode or signalCode non-null) needs neither.
  if (child && child.exitCode === null && child.signalCode === null) {
    const gone = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await gone;
  }
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('WO-TOWER-OWNER-01: the tower reads a gate row\'s recorded session id', () => {

  it('puts a denial with sessionId A on A (recorded), not on the most recent opener B', async () => {
    const { sessions } = await api('/api/lineage');
    const sA = sessions.find(s => s.id === A);
    assert.ok(sA, 'A is listed');
    assert.equal(sA.gate.denied, 1);
    const deny = sA.gateEvents.find(g => g.kind === 'gate' && g.decision === 'denied');
    assert.equal(deny.attribution, 'recorded');
    const sB = sessions.find(s => s.id === B);
    // B still shows the two no-owner denials by time join, so its denied count
    // is not the tell; the tell is that A's denial itself is not on B.
    assert.ok(!sB.gateEvents.some(g => g.seq === seqOf('deny-A')),
      'before the fix A\'s denial landed on B by time join; seq ' + seqOf('deny-A') + ' must be on A only');
  });

  it('time-joins rows with no recorded id (absent key, null id) to B, labeled time', async () => {
    const { sessions } = await api('/api/lineage');
    const sB = sessions.find(s => s.id === B);
    const joined = sB.gateEvents.filter(g => g.attribution === 'time');
    assert.equal(joined.length, 3,
      'the two denials with no recorded id and the egress row are all time-joined to B');
    for (const label of ['deny-nokey', 'deny-null']) {
      assert.ok(joined.some(g => g.kind === 'gate' && g.seq === seqOf(label)),
        `${label} is on B with attribution 'time'`);
    }
    // timeJoined counts every time-attributed event on the session, the
    // egress row included: that is the set the UI marks as a guess.
    assert.equal(sB.gate.timeJoined, 3);
    // Both no-owner denials are placed on B by the time join, so B's denied
    // count is 2 — and none of them recorded.
    assert.equal(sB.gate.denied, 2);
    const recordedDenied = sB.gateEvents
      .filter(g => g.kind === 'gate' && g.decision === 'denied' && g.attribution !== 'time');
    assert.equal(recordedDenied.length, 0, 'B carries no recorded denial');
  });

  it('puts a policy-warn with sessionId A on A, and an egress row with a stray id on B by time', async () => {
    const { sessions } = await api('/api/lineage');
    const sA = sessions.find(s => s.id === A);
    const warn = sA.gateEvents.find(g => g.kind === 'warn');
    assert.ok(warn, 'the warn is on A');
    assert.equal(warn.attribution, 'recorded');
    const sB = sessions.find(s => s.id === B);
    const egress = sB.gateEvents.find(g => g.kind === 'egress');
    assert.ok(egress, 'the egress row is time-joined to B, the most recent opener');
    assert.equal(egress.attribution, 'time');
    assert.ok(!sA.gateEvents.some(g => g.kind === 'egress'),
      'the stray sessionId on an egress payload is not read as an owner');
  });

  it('lists a recorded owner C with no open and no close, windowed at its first gate event', async () => {
    const { sessions } = await api('/api/lineage');
    const sC = sessions.find(s => s.id === C);
    assert.ok(sC, 'C is listed, not lost: its denial is recorded evidence of work');
    assert.ok(typeof sC.startTs === 'number' && Number.isFinite(sC.startTs),
      'startTs is the numeric timestamp of its first gate event');
    assert.equal(sC.startTs, T0 + 8000);
    assert.equal(sC.hasClose, false);
    assert.equal(sC.gateEvents.length, 1);
    assert.equal(sC.gateEvents[0].attribution, 'recorded');
  });

  it('GET /api/events?session=A returns A\'s open row, denial and warn, and none of the unowned rows', async () => {
    const data = await api('/api/events?session=' + encodeURIComponent(A));
    assert.equal(data.error, null);
    // total is 3, not 2: A's own session-open row matches the filter too.
    assert.deepEqual(
      data.events.map(e => e.seq).sort((a, b) => a - b),
      [seqOf('open-A'), seqOf('deny-A'), seqOf('warn-A')],
      'A\'s open row, its denial and its warn, in chain order and nothing else'
    );
    const kinds = new Set(data.events.map(e => e.kind));
    assert.ok(kinds.has('denied'), 'A\'s denial is returned by the session filter');
    assert.ok(kinds.has('warn'), 'A\'s warn is returned by the session filter');
    assert.ok(!kinds.has('egress'), 'no egress row in A\'s filtered view');
    assert.ok(data.events.every(e => e.sessionId === A),
      'every returned row names A itself: the no-key and null-id rows have no owner to match on');
    // And over the whole chain, the egress row stays null-identified even
    // though its payload carried a stray sessionId.
    const all = await api('/api/events?limit=500');
    const egressRow = all.events.find(e => e.kind === 'egress');
    assert.ok(egressRow);
    assert.equal(egressRow.sessionId, null);
  });

  it('a no-owner event before every open is on no session; stats count placed rows only', async () => {
    const { sessions, stats } = await api('/api/lineage');
    // The Edit denial at the chain head precedes every session-open: the time
    // join has no opener before it, so it lands on no session at all.
    const editSeq = seqOf('deny-edit');
    assert.ok(!sessions.some(s => s.gateEvents.some(g => g.seq === editSeq)),
      'the Edit denial before every open is on no session, not on a guessed opener');
    assert.equal(stats.unattributedGateEvents, 1,
      'exactly one event is placed on no session');
    const onSessions = sessions.flatMap(s => s.gateEvents)
      .filter(g => g.attribution === 'time').length;
    assert.equal(stats.timeJoinedGateEvents, onSessions,
      'stats.timeJoinedGateEvents counts placed rows only: unattributed rows are not time-attributed');
    assert.equal(stats.timeJoinedGateEvents, 3);
  });
});
