/**
 * A resumed session must show in the live view.
 *
 * WHAT WAS WRONG
 *   `liveReport` skipped every session with ANY close receipt. But SessionEnd
 *   fires more than once per session (KNOWN-LIMITS 5): a session can close, be
 *   resumed (a new session-open row, same sessionId), and keep working. The
 *   resumed session vanished from the live view and its new work went unnoticed.
 *
 * THE RULE BEING TESTED
 *   A session is live if its latest open is newer than its latest close, and
 *   the transcript has grown past the receipted count. A close with no later
 *   open is still the end; a reopened session whose transcript has not grown
 *   since the last receipt is still nothing to say. Fixtures follow test case
 *   "j" in known-limits-76-touched-outcome.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { liveReport, renderLive } from '../src/views/live.js';
import { parseSession } from '../src/parser/index.js';
import { createStore } from '../src/store/index.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** One assistant turn carrying a single tool_use (mirrors the limit-76 fixture). */
function turnUse(name, id, input) {
  return JSON.stringify({
    message: {
      role: 'assistant',
      model: 'test-model-v1',
      content: [{ type: 'tool_use', name, id, input }]
    }
  });
}

/** One user turn carrying a single tool_result. */
function turnResult(id) {
  return JSON.stringify({
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }]
    }
  });
}

const OPEN_LINES = (id) => [
  JSON.stringify({ cwd: '/w', type: 'user', message: { role: 'user', content: 'go' } }),
  turnUse('Edit', `edit-${id}`, { file_path: '/w/src/first.js' }),
  turnResult(`edit-${id}`)
].join('\n') + '\n';

const MORE_TOOL_LINES = (id) => [
  turnUse('Edit', `edit-${id}`, { file_path: '/w/src/next.js' }),
  turnResult(`edit-${id}`)
].map(l => l + '\n').join('');

/**
 * Receipts appended within the same millisecond share a timestamp, and the
 * reopen must beat the close strictly (`o.at > close.at`). Wait until the
 * wall clock has moved by at least 5 ms.
 */
async function sleepMs(min) {
  const start = Date.now();
  while (Date.now() - start < min) {
    await new Promise(r => setTimeout(r, 2));
  }
}

/** Append a session-open receipt for a transcript. */
function openSession(home, sessionId, transcriptPath) {
  createStore(home).appendReceipt({
    type: 'session-open', sessionId, source: 'startup', cwd: '/w',
    transcriptPath
  });
}

/** Append a close receipt for a session, receipted at the file's current size; return the receipt's timestamp. */
function closeSession(home, sessionId, transcriptPath) {
  const text = fs.readFileSync(transcriptPath, 'utf-8');
  const n = parseSession(text).counts.transcriptEntries;
  const entry = createStore(home).appendReceipt({
    session: { id: sessionId },
    counts: { transcriptEntries: n }
  });
  return entry.timestamp;
}

async function withHome(run) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lotor-resumed-'));
  try {
    await run(home);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

describe('live view: a resumed session shows again', () => {
  it('a. open, no close: shown with no close on record', async () => {
    await withHome(async (home) => {
      const transcript = path.join(home, 'sess-a.jsonl');
      fs.writeFileSync(transcript, OPEN_LINES('live-a'));
      openSession(home, 'sess-a', transcript);

      const r = liveReport(home);
      const s = r.sessions.find(x => x.sessionId === 'sess-a');
      assert.ok(s, 'the open session is reported');
      assert.strictEqual(s.resumedAfterClose, false);
      assert.strictEqual(s.lastCloseAt, null);
    });
  });

  it('b. close, transcript grows after, no reopen: not shown', async () => {
    await withHome(async (home) => {
      const transcript = path.join(home, 'sess-b.jsonl');
      fs.writeFileSync(transcript, OPEN_LINES('live-b'));
      openSession(home, 'sess-b', transcript);
      await sleepMs(5);
      closeSession(home, 'sess-b', transcript);
      // Work after the close counts for nothing without a reopen: the only
      // open in the chain still precedes the close.
      fs.appendFileSync(transcript, MORE_TOOL_LINES('live-b-after-close'));

      const r = liveReport(home);
      assert.ok(!r.sessions.some(x => x.sessionId === 'sess-b'),
        renderLive(r) || 'no sessions at all');
    });
  });

  it('c. close, reopen, new work: shown as resumed, render says "then reopened"', async () => {
    await withHome(async (home) => {
      const transcript = path.join(home, 'sess-c.jsonl');
      fs.writeFileSync(transcript, OPEN_LINES('live-c'));
      openSession(home, 'sess-c', transcript);
      await sleepMs(5);
      const closeAt = closeSession(home, 'sess-c', transcript);
      await sleepMs(5);
      openSession(home, 'sess-c', transcript);
      fs.appendFileSync(transcript, MORE_TOOL_LINES('live-c-reopened'));

      const r = liveReport(home);
      const s = r.sessions.find(x => x.sessionId === 'sess-c');
      assert.ok(s, 'the resumed session is reported');
      assert.strictEqual(s.resumedAfterClose, true);
      assert.strictEqual(s.lastCloseAt, closeAt);
      assert.ok(typeof s.lastCloseAt === 'number');
      const out = renderLive(r);
      assert.ok(out.includes('then reopened'), out);
    });
  });

  it('d. close, reopen, transcript unchanged: not shown', async () => {
    await withHome(async (home) => {
      const transcript = path.join(home, 'sess-d.jsonl');
      fs.writeFileSync(transcript, OPEN_LINES('live-d'));
      openSession(home, 'sess-d', transcript);
      await sleepMs(5);
      closeSession(home, 'sess-d', transcript);
      await sleepMs(5);
      openSession(home, 'sess-d', transcript);

      const r = liveReport(home);
      assert.ok(!r.sessions.some(x => x.sessionId === 'sess-d'),
        'nothing new since the receipt is nothing to say');
    });
  });

  it('e. close, reopen, work, second close: not shown', async () => {
    await withHome(async (home) => {
      const transcript = path.join(home, 'sess-e.jsonl');
      fs.writeFileSync(transcript, OPEN_LINES('live-e'));
      openSession(home, 'sess-e', transcript);
      await sleepMs(5);
      closeSession(home, 'sess-e', transcript);
      await sleepMs(5);
      openSession(home, 'sess-e', transcript);
      fs.appendFileSync(transcript, MORE_TOOL_LINES('live-e-resumed'));
      await sleepMs(5);
      // The second close receipts the new work too; the session is at rest.
      closeSession(home, 'sess-e', transcript);

      const r = liveReport(home);
      assert.ok(!r.sessions.some(x => x.sessionId === 'sess-e'),
        renderLive(r) || 'no sessions at all');
    });
  });

  it('f. close, reopen, work, compact (another session-open): shown exactly once', async () => {
    await withHome(async (home) => {
      const transcript = path.join(home, 'sess-f.jsonl');
      fs.writeFileSync(transcript, OPEN_LINES('live-f'));
      openSession(home, 'sess-f', transcript);
      await sleepMs(5);
      closeSession(home, 'sess-f', transcript);
      await sleepMs(5);
      openSession(home, 'sess-f', transcript);
      fs.appendFileSync(transcript, MORE_TOOL_LINES('live-f-reopened'));
      await sleepMs(5);
      // Compaction opens the session again; the view reports one session,
      // seen through its latest open.
      openSession(home, 'sess-f', transcript);

      const r = liveReport(home);
      const rows = r.sessions.filter(x => x.sessionId === 'sess-f');
      assert.strictEqual(rows.length, 1, 'one live report row, not one per open');
      assert.strictEqual(rows[0].resumedAfterClose, true);
    });
  });
});
