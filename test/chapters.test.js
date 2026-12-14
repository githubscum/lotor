/**
 * test/chapters.test.js
 *
 * The chapters view: one operator prompt, one chapter, across runtimes.
 *
 * WHAT THESE HOLD
 *   - A chapter starts at operator text and nowhere else. Tool results,
 *     harness noise wrapped in <system-reminder>, and sub-agent prompts
 *     (isSidechain) never start one.
 *   - Counts inside chapters add up to the counts the session receipt
 *     carries, because the receipt is what the chain witnesses and a chapter
 *     list that disagreed with it would be two stories about one session.
 *   - Codex rollouts chapter on the harness's own `user.*` content kinds, so
 *     injected AGENTS.md / plugin text does not masquerade as a prompt.
 *   - The report says which sessions are witnessed and which are not, and a
 *     Codex session is never witnessed.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  chaptersFromClaudeTranscript,
  chaptersFromCodexRollout,
  codexRolloutMeta,
  chaptersReport,
  renderChapters,
  chaptersCanonical,
  chaptersBinding,
  CHAPTERS_SCHEMA
} from '../src/views/chapters.js';
import { parseSession } from '../src/parser/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLAUDE_FIXTURE = path.join(HERE, '..', 'test-data', 'sample-session-chapters.jsonl');
const CODEX_FIXTURE = path.join(HERE, '..', 'test-data', 'sample-codex-rollout.jsonl');

const claudeText = () => fs.readFileSync(CLAUDE_FIXTURE, 'utf8');
const codexText = () => fs.readFileSync(CODEX_FIXTURE, 'utf8');

describe('chaptersFromClaudeTranscript', () => {
  it('opens a chapter at each operator prompt and nowhere else', () => {
    const ch = chaptersFromClaudeTranscript(claudeText());
    assert.equal(ch.length, 2, 'tool_result-only, noise-only and sidechain user lines do not start chapters');
    assert.equal(ch[0].index, 1);
    assert.equal(ch[1].index, 2);
    assert.equal(ch[0].title, 'Please fix the config flag and clean the temp dir');
    assert.equal(ch[1].title, 'Now read the README and summarise', 'whitespace collapsed');
  });

  it('attributes turns, tool calls, touched paths and failures to the open chapter', () => {
    const [a, b] = chaptersFromClaudeTranscript(claudeText());
    assert.equal(a.turns, 3);
    assert.equal(a.toolCalls, 2);
    assert.deepEqual(a.tools, { Edit: 1, Bash: 1 });
    assert.deepEqual(a.touched, ['/home/demo/project/config.js']);
    assert.equal(a.failures, 1);
    assert.equal(a.startedAt, '2026-09-06T10:00:01.000Z');
    assert.equal(a.endedAt, '2026-09-06T10:00:06.000Z');

    // Sub-agent work lands in the chapter that was open, not in a chapter of
    // its own: the operator asked once.
    assert.equal(b.turns, 2);
    assert.deepEqual(b.tools, { Read: 1, Write: 1 });
    assert.deepEqual(b.touched, ['/home/demo/project/notes.md']);
    assert.equal(b.failures, 0);
  });

  it('chapter counts sum to the receipt counts the chain witnesses', () => {
    const ch = chaptersFromClaudeTranscript(claudeText());
    const receipt = parseSession(claudeText());
    const sum = k => ch.reduce((n, c) => n + c[k], 0);
    assert.equal(sum('turns'), receipt.counts.turns);
    assert.equal(sum('toolCalls'), receipt.counts.toolCalls);
    assert.equal(sum('failures'), receipt.counts.failures);
  });

  it('carries no text other than the title', () => {
    for (const c of chaptersFromClaudeTranscript(claudeText())) {
      const keys = Object.keys(c).sort();
      assert.deepEqual(keys, ['endedAt', 'failures', 'index', 'startedAt', 'title', 'toolCalls', 'tools', 'touched', 'turns']);
      const blob = JSON.stringify({ ...c, title: '' });
      assert.ok(!blob.includes('const DEBUG'), 'tool params must not leak');
      assert.ok(!blob.includes('On it.'), 'assistant text must not leak');
    }
  });

  it('cuts titles at about 80 characters', () => {
    const long = 'x'.repeat(300);
    const line = JSON.stringify({ type: 'user', message: { role: 'user', content: long }, timestamp: '2026-09-06T10:00:00.000Z' });
    const [c] = chaptersFromClaudeTranscript(line + '\n');
    assert.ok(c.title.length <= 80, `title length ${c.title.length}`);
  });

  it('activity before any prompt gets an untitled chapter rather than being dropped', () => {
    const lines = [
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', id: 'r', input: { file_path: '/x' } }] }, timestamp: '2026-09-06T10:00:00.000Z' },
      { type: 'user', message: { role: 'user', content: 'now do the thing' }, timestamp: '2026-09-06T10:00:01.000Z' }
    ].map(l => JSON.stringify(l)).join('\n');
    const ch = chaptersFromClaudeTranscript(lines);
    assert.equal(ch.length, 2);
    assert.equal(ch[0].title, null);
    assert.equal(ch[0].toolCalls, 1);
    assert.equal(ch[1].title, 'now do the thing');
  });

  it('handles the repo fixture shape (createdAt, no type field) and empty input', () => {
    const legacy = fs.readFileSync(path.join(HERE, '..', 'test-data', 'sample-session.jsonl'), 'utf8');
    const ch = chaptersFromClaudeTranscript(legacy);
    assert.equal(ch.length, 1, 'no operator text in that fixture: one untitled chapter holds the work');
    assert.equal(ch[0].title, null);
    assert.equal(ch[0].toolCalls, 4);
    assert.deepEqual(chaptersFromClaudeTranscript(''), []);
    assert.deepEqual(chaptersFromClaudeTranscript('not json\n'), []);
  });
});

describe('chaptersFromCodexRollout', () => {
  it('chapters on user.* content kinds, not on injected harness text', () => {
    const ch = chaptersFromCodexRollout(codexText());
    assert.equal(ch.length, 2, 'the AGENTS.md injection and the developer message are not chapters');
    assert.equal(ch[0].title, 'Patch the readme title');
    assert.equal(ch[1].title, 'Look at this screenshot');
  });

  it('counts calls, patch-header paths and non-zero exit codes', () => {
    const [a, b] = chaptersFromCodexRollout(codexText());
    assert.equal(a.turns, 1);
    assert.equal(a.toolCalls, 2);
    assert.deepEqual(a.tools, { apply_patch: 1, exec_command: 1 });
    assert.deepEqual(a.touched, ['/work/README.md']);
    assert.equal(a.failures, 1, 'Exit code: 1 is a failure');
    assert.equal(a.startedAt, '2026-09-06T12:00:01.000Z');
    assert.equal(a.endedAt, '2026-09-06T12:00:06.000Z');
    assert.equal(b.turns, 1);
    assert.equal(b.toolCalls, 0);
  });

  it('finds patch paths inside a JSON-escaped function_call arguments string', () => {
    const line = JSON.stringify({
      timestamp: '2026-09-06T12:00:00.000Z', type: 'response_item',
      payload: { type: 'function_call', name: 'apply_patch', call_id: 'c',
        arguments: JSON.stringify({ input: '*** Begin Patch\n*** Add File: /work/new.txt\n+hi\n*** End Patch' }) }
    });
    const [c] = chaptersFromCodexRollout(line);
    assert.deepEqual(c.touched, ['/work/new.txt']);
  });

  it('falls back on text shape when the kinds array is absent', () => {
    const mk = (text) => JSON.stringify({
      timestamp: '2026-09-06T12:00:00.000Z', type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }
    });
    assert.equal(chaptersFromCodexRollout(mk('<environment_context>x</environment_context>')).length, 0);
    assert.equal(chaptersFromCodexRollout(mk('# AGENTS.md instructions for /w')).length, 0);
    assert.equal(chaptersFromCodexRollout(mk('do the thing')).length, 1);
  });

  it('reads session metadata without content', () => {
    const m = codexRolloutMeta(codexText());
    assert.equal(m.sessionId, 'codex-001');
    assert.equal(m.cwd, '/work');
    assert.equal(m.model, 'gpt-5.3-codex-spark');
    assert.equal(m.threadSource, 'cli');
    assert.equal(m.startedAt, '2026-09-06T12:00:00.000Z');
    assert.equal(m.endedAt, '2026-09-06T12:10:02.000Z');
  });

  // Patch settle scenarios, one prompt, a patch call and the answer with
  // the same call_id. Output shapes measured on real rollouts: a string, or
  // an array of {text} chunks; apply_patch answers open with `Exit code: N`
  // or `apply_patch verification failed`; exec answers with `Script
  // completed` / `Script failed` (+ `Script error:` and its cause).
  const rl = (ts, payload) => JSON.stringify({ timestamp: ts, type: 'response_item', payload });
  const prompt = (text, ts) => rl(ts, {
    type: 'message', role: 'user',
    content: [{ type: 'input_text', text }],
    internal_chat_message_metadata_passthrough: { content_item_kinds: ['user.text'] }
  });
  const patchCall = (callId, name, body, ts) => rl(ts, {
    type: 'custom_tool_call', id: `ctc-${callId}`, call_id: callId, name, input: body
  });
  const patchAnswer = (callId, output, ts) => rl(ts, {
    type: 'custom_tool_call_output', id: `ctco-${callId}`, call_id: callId, output
  });
  const patchBody = '*** Begin Patch\n*** Add File: /work/a.txt\n+hi\n*** End Patch';
  const twoPatchBody = `${patchBody}\n*** Begin Patch\n*** Add File: /work/b.txt\n+hi\n*** End Patch`;
  const refusedText = 'apply_patch verification failed: /work/a.txt did not verify';
  const scriptRefused = 'Script failed\npatch log\nScript error:\napply_patch verification failed: /work/a.txt did not verify';
  const scriptOtherError = 'Script failed\nScript error:\nexited with code 12';
  const T = ts => `2026-09-06T12:00:${String(ts).padStart(2, '0')}.000Z`;

  it('an apply_patch answer opening Exit code: 0 settles landed and leaves no refused key', () => {
    const [c] = chaptersFromCodexRollout([
      prompt('Patch a file', T(1)),
      patchCall('call-1', 'apply_patch', patchBody, T(2)),
      patchAnswer('call-1', 'Exit code: 0\nWall time: 0.1 seconds\nOutput:\nSuccess. Updated the following files:\nM /work/a.txt', T(3))
    ].join('\n'));
    assert.deepEqual(c.touched, ['/work/a.txt']);
    assert.equal('refused' in c, false, 'landed: no refused key, not just an empty one');
    assert.equal(c.failures, 0);
  });

  it('an apply_patch answer opening apply_patch verification failed settles refused', () => {
    const [c] = chaptersFromCodexRollout([
      prompt('Patch a file', T(1)),
      patchCall('call-1', 'apply_patch', patchBody, T(2)),
      patchAnswer('call-1', refusedText, T(3))
    ].join('\n'));
    assert.deepEqual(c.touched, ['/work/a.txt'], 'the attempt is still recorded');
    assert.deepEqual(c.refused, ['/work/a.txt']);
  });

  it('an exec patch refusal read from array output settles refused', () => {
    const [c] = chaptersFromCodexRollout([
      prompt('Patch a file', T(1)),
      patchCall('call-1', 'exec', patchBody, T(2)),
      patchAnswer('call-1', [{ text: scriptRefused }, { text: 'stderr: retry exhausted' }], T(3))
    ].join('\n'));
    assert.deepEqual(c.refused, ['/work/a.txt'], 'array output is read as one text, chunks joined');
    assert.equal(c.failures, 1, 'the joined text opens Script failed, so it counts');
  });

  it('an exec script that failed for another reason stays unsettled and counts one failure', () => {
    const [c] = chaptersFromCodexRollout([
      prompt('Patch a file', T(1)),
      patchCall('call-1', 'exec', patchBody, T(2)),
      patchAnswer('call-1', scriptOtherError, T(3))
    ].join('\n'));
    assert.deepEqual(c.touched, ['/work/a.txt'], 'the attempt is still recorded');
    assert.equal('refused' in c, false, 'unsettled: the patch may have landed before the crash');
    assert.equal(c.failures, 1);
  });

  it('an exec patch refusal in a two-patch script stays unsettled', () => {
    const [c] = chaptersFromCodexRollout([
      prompt('Patch two files', T(1)),
      patchCall('call-1', 'exec', twoPatchBody, T(2)),
      patchAnswer('call-1', scriptRefused, T(3))
    ].join('\n'));
    assert.equal('refused' in c, false, 'with two patches, some may have landed');
    assert.deepEqual(c.touched, ['/work/a.txt', '/work/b.txt']);
  });

  it('ok is sticky per chapter and path, refused then landed and landed then refused', () => {
    const refusedThenLanded = chaptersFromCodexRollout([
      prompt('Patch a file', T(1)),
      patchCall('call-1', 'apply_patch', patchBody, T(2)),
      patchAnswer('call-1', refusedText, T(3)),
      patchCall('call-2', 'apply_patch', patchBody, T(4)),
      patchAnswer('call-2', 'Exit code: 0', T(5))
    ].join('\n'));
    assert.equal('refused' in refusedThenLanded[0], false, 'the landed answer sticks over the refusal');

    const landedThenRefused = chaptersFromCodexRollout([
      prompt('Patch a file', `2026-09-06T12:01:01.000Z`),
      patchCall('call-1', 'apply_patch', patchBody, `2026-09-06T12:01:02.000Z`),
      patchAnswer('call-1', 'Exit code: 0', `2026-09-06T12:01:03.000Z`),
      patchCall('call-2', 'apply_patch', patchBody, `2026-09-06T12:01:04.000Z`),
      patchAnswer('call-2', refusedText, `2026-09-06T12:01:05.000Z`)
    ].join('\n'));
    assert.equal('refused' in landedThenRefused[0], false, 'the landed answer sticks over the refusal');
  });

  it('an answer arriving after the next prompt settles the chapter where the attempt was made', () => {
    const ch = chaptersFromCodexRollout([
      prompt('Patch a file', T(1)),
      patchCall('call-1', 'apply_patch', patchBody, T(2)),
      prompt('Second prompt, same path', T(4)),
      patchAnswer('call-1', refusedText, T(5))
    ].join('\n'));
    assert.equal(ch.length, 2);
    assert.deepEqual(ch[0].refused, ['/work/a.txt'], 'the first chapter is settled, not the open one');
    assert.equal('refused' in ch[1], false);
    assert.deepEqual(ch[1].touched, []);
  });

  it('a patch with no answer keeps the path in touched and never marks refused', () => {
    const [c] = chaptersFromCodexRollout([
      prompt('Patch a file', T(1)),
      patchCall('call-1', 'apply_patch', patchBody, T(2))
    ].join('\n'));
    assert.deepEqual(c.touched, ['/work/a.txt']);
    assert.equal('refused' in c, false, 'unanswered is unmarked, not refused');
  });

  it('failures count one per answer, for a refusal, an exec refusal and an exec other-failure', () => {
    const [c] = chaptersFromCodexRollout([
      prompt('Patch a file', T(1)),
      patchCall('call-1', 'apply_patch', patchBody, T(2)),
      patchAnswer('call-1', refusedText, T(3)),
      patchCall('call-2', 'exec', patchBody, T(4)),
      patchAnswer('call-2', scriptRefused, T(5)),
      patchCall('call-3', 'exec', patchBody, T(6)),
      patchAnswer('call-3', scriptOtherError, T(7))
    ].join('\n'));
    assert.equal(c.failures, 3, 'at most one per answer, one for each');
  });

  it('chaptersBinding digest is the same with and without refused', () => {
    const ch = chaptersFromCodexRollout([
      prompt('Patch a file', T(1)),
      patchCall('call-1', 'apply_patch', patchBody, T(2)),
      patchAnswer('call-1', refusedText, T(3))
    ].join('\n'));
    assert.ok(ch[0].refused?.length, 'the scenario really carries a refusal');
    const bare = ch.map(c => { const { refused, ...rest } = c; return rest; });
    assert.equal(chaptersBinding(ch).digest, chaptersBinding(bare).digest);
  });

  it('renderChapters prints the refused count for a Codex chapter', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lotor-codex-settle-'));
    try {
      const rolloutFile = path.join(dir, 'rollout-settle.jsonl');
      fs.writeFileSync(rolloutFile, [
        JSON.stringify({
          timestamp: '2026-09-06T12:00:00.000Z', ordinal: 0, type: 'session_meta',
          payload: { session_id: 'codex-777', id: 'codex-777', cwd: '/work', originator: 'Codex CLI', source: 'cli', thread_source: 'cli' }
        }),
        prompt('Patch a file', T(1)),
        patchCall('call-1', 'apply_patch', patchBody, T(2)),
        patchAnswer('call-1', refusedText, T(3))
      ].join('\n'));
      const r = chaptersReport([], { extraTranscripts: [{ runtime: 'codex', path: rolloutFile }] });
      assert.match(renderChapters(r), /1 file, 1 refused/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Backslash paths in patch headers (WO-L76-PATHS). A header sits in one of
  // two shapes, decided by the character before it: after a real newline the
  // patch text is raw, so backslashes are literal; after the two characters
  // backslash + `n` it sits inside a JS/JSON string literal, where `\\` pairs
  // unescape to one backslash. String.raw and explicit doubling keep the
  // bytes the tests mean.
  const rawBackslashBody = String.raw`*** Begin Patch
*** Add File: C:\new\readme.txt
+hi
*** End Patch`;

  it('a raw apply_patch body keeps a backslash path literal', () => {
    const [c] = chaptersFromCodexRollout([
      prompt('Write a file', T(1)),
      patchCall('call-1', 'apply_patch', rawBackslashBody, T(2)),
      patchAnswer('call-1', 'Exit code: 0', T(3))
    ].join('\n'));
    assert.deepEqual(c.touched, ['C:\\new\\readme.txt'],
      'raw: the \\n and \\r lookalikes inside the path are literal bytes, not escapes');
  });

  it('an exec script whose patch string escapes newlines unescapes backslash pairs', () => {
    const script = String.raw`apply_patch << 'PATCH'
"*** Begin Patch\n*** Add File: C:\\new\\readme.txt\n+hi\n*** End Patch"
PATCH`;
    const [c] = chaptersFromCodexRollout([
      prompt('Write a file', T(1)),
      patchCall('call-1', 'exec', script, T(2)),
      patchAnswer('call-1', 'Script completed\nwall 0.0s', T(3))
    ].join('\n'));
    assert.deepEqual(c.touched, ['C:\\new\\readme.txt'],
      'escaped: the \\\\ pairs in the script unescape to single backslashes');
  });

  it('a function_call whose JSON arguments carry the patch unescapes backslash pairs', () => {
    const line = JSON.stringify({
      timestamp: T(2), type: 'response_item',
      payload: { type: 'function_call', name: 'apply_patch', call_id: 'call-3',
        arguments: JSON.stringify({ input: '*** Begin Patch\n*** Add File: C:\\new\\readme.txt\n+hi\n*** End Patch' }) }
    });
    const [c] = chaptersFromCodexRollout([
      prompt('Write a file', T(1)),
      line
    ].join('\n'));
    assert.deepEqual(c.touched, ['C:\\new\\readme.txt'], 'JSON string escaping folds to single backslashes');
  });

  it('a raw patch whose lines end CRLF reports no trailing carriage return', () => {
    const body = '*** Begin Patch\r\n*** Add File: C:\\new\\readme.txt\r\n+hi\r\n*** End Patch';
    const [c] = chaptersFromCodexRollout([
      prompt('Write a file', T(1)),
      patchCall('call-1', 'apply_patch', body, T(2)),
      patchAnswer('call-1', 'Exit code: 0', T(3))
    ].join('\n'));
    assert.deepEqual(c.touched, ['C:\\new\\readme.txt'], 'the trailing \\r is trimmed, the path is whole');
  });

  it('a refused raw patch with a backslash path is both touched and refused', () => {
    const [c] = chaptersFromCodexRollout([
      prompt('Write a file', T(1)),
      patchCall('call-1', 'apply_patch', rawBackslashBody, T(2)),
      patchAnswer('call-1', 'apply_patch verification failed: C:\\new\\readme.txt did not verify', T(3))
    ].join('\n'));
    assert.deepEqual(c.touched, ['C:\\new\\readme.txt']);
    assert.deepEqual(c.refused, ['C:\\new\\readme.txt']);
  });

  it('an escaped body with one backslash and one forward-slash file lists both in order', () => {
    const body = String.raw`"*** Begin Patch\n*** Add File: C:\\new\\readme.txt\n*** Update File: /work/b.txt\n+hi\n*** End Patch"`;
    const [c] = chaptersFromCodexRollout([
      prompt('Write two files', T(1)),
      patchCall('call-1', 'apply_patch', body, T(2)),
      patchAnswer('call-1', 'Exit code: 0', T(3))
    ].join('\n'));
    assert.deepEqual(c.touched, ['C:\\new\\readme.txt', '/work/b.txt']);
  });
});

describe('chaptersBinding (what the queued proposal would put on the receipt)', () => {
  it('binds the chapter list with titles removed, so no operator text reaches the chain', () => {
    const ch = chaptersFromClaudeTranscript(claudeText());
    const text = chaptersCanonical(ch);
    assert.ok(!text.includes('Please fix'), 'title must not be in the canonical text');
    assert.ok(!text.includes('"title"'), 'title key must not be in the canonical text');
    assert.ok(text.includes('/home/demo/project/config.js'), 'paths are already on receipts and stay');
    const b = chaptersBinding(ch);
    assert.equal(b.schema, CHAPTERS_SCHEMA);
    assert.equal(b.count, 2);
    assert.match(b.digest, /^[0-9a-f]{64}$/);
  });

  it('is stable under key order and changes when a count changes', () => {
    const ch = chaptersFromClaudeTranscript(claudeText());
    const reordered = ch.map(c => {
      const { title, turns, ...rest } = c;
      return { ...rest, turns, title: 'renamed' };
    });
    assert.equal(chaptersBinding(reordered).digest, chaptersBinding(ch).digest, 'titles and key order do not move the digest');
    const bumped = ch.map((c, i) => i === 0 ? { ...c, toolCalls: c.toolCalls + 1 } : c);
    assert.notEqual(chaptersBinding(bumped).digest, chaptersBinding(ch).digest);
    assert.equal(chaptersBinding([]).count, 0);
    assert.equal(chaptersBinding(null).count, 0);
  });
});

describe('chaptersReport', () => {
  let tmp;
  let transcript;
  let hash;
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lotor-chapters-'));
    transcript = path.join(tmp, 'chap-001.jsonl');
    fs.copyFileSync(CLAUDE_FIXTURE, transcript);
    hash = crypto.createHash('sha256').update(fs.readFileSync(transcript)).digest('hex');
  });
  after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const at = (ms, payload, seq) => ({ seq, timestamp: ms, hash: 'h', payload });
  const T0 = Date.parse('2026-09-06T10:00:00.000Z');

  function chain() {
    return [
      at(T0, { type: 'session-open', sessionId: 'chap-001', source: 'startup', cwd: '/home/demo/project', transcriptPath: transcript }, 1),
      at(T0 + 1000, { type: 'session-open', sessionId: 'gone-002', source: 'startup', cwd: '/x', transcriptPath: path.join(tmp, 'does-not-exist.jsonl') }, 2),
      at(T0 + 2000, { type: 'session-open', sessionId: 'nopath-003', source: 'startup', cwd: '/y' }, 3),
      at(T0 + 3000, { type: 'gated-action', decision: 'denied', action: 'Bash', reason: 'no token' }, 4),
      at(T0 + 600000, {
        session: { id: 'chap-001', model: 'claude-sonnet-5' },
        counts: { turns: 5, toolCalls: 4, failures: 1 },
        touched: [{ path: '/home/demo/project/config.js' }],
        transcriptHash: hash
      }, 5),
      at(T0 + 700000, { type: 'session-open', sessionId: 'late-004', source: 'startup', cwd: '/z', transcriptPath: transcript }, 6)
    ];
  }

  it('locates the transcript through session-open and marks the receipted session witnessed', () => {
    const r = chaptersReport(chain());
    const s = r.sessions.find(x => x.sessionId === 'chap-001');
    assert.ok(s);
    assert.equal(s.runtime, 'claude-code');
    assert.equal(s.witnessed, true);
    assert.equal(s.receiptSeq, 5);
    assert.equal(s.model, 'claude-sonnet-5');
    assert.equal(s.transcriptHashMatches, true);
    assert.equal(s.chapters.length, 2);
    assert.equal(s.reason, null);
  });

  it('reports a session whose transcript is missing, with a reason and no chapters', () => {
    const r = chaptersReport(chain());
    const gone = r.sessions.find(x => x.sessionId === 'gone-002');
    assert.equal(gone.chapters, null);
    assert.match(gone.reason, /not found/);
    const nopath = r.sessions.find(x => x.sessionId === 'nopath-003');
    assert.equal(nopath.chapters, null);
    assert.match(nopath.reason, /transcriptPath/);
  });

  it('a session with a transcript but no receipt is unwitnessed and says so', () => {
    const r = chaptersReport(chain());
    const late = r.sessions.find(x => x.sessionId === 'late-004');
    assert.equal(late.witnessed, false);
    assert.equal(late.transcriptHashMatches, null, 'no receipt, no hash to compare');
    assert.ok(late.chapters.length > 0);
    assert.ok(late.caveats.some(c => /unwitnessed/.test(c)));
  });

  it('flags a transcript that no longer matches the receipt hash', () => {
    const rows = chain();
    rows[4].payload.transcriptHash = 'f'.repeat(64);
    const r = chaptersReport(rows);
    const s = r.sessions.find(x => x.sessionId === 'chap-001');
    assert.equal(s.witnessed, true);
    assert.equal(s.transcriptHashMatches, false);
    assert.ok(s.caveats.some(c => /differ/.test(c)));
  });

  it('verifies a chapters binding on the receipt when one is present (none is written today)', () => {
    const rows = chain();
    const expected = chaptersBinding(chaptersFromClaudeTranscript(claudeText()));
    rows[4].payload.chapters = expected;
    let s = chaptersReport(rows).sessions.find(x => x.sessionId === 'chap-001');
    assert.equal(s.chaptersDigestMatches, true);
    assert.match(renderChapters(chaptersReport(rows)), /chapter digest matches/);

    rows[4].payload.chapters = { ...expected, digest: '0'.repeat(64) };
    s = chaptersReport(rows).sessions.find(x => x.sessionId === 'chap-001');
    assert.equal(s.chaptersDigestMatches, false);

    const plain = chaptersReport(chain()).sessions.find(x => x.sessionId === 'chap-001');
    assert.equal(plain.chaptersDigestMatches, null, 'absent is absent, not false');
    assert.match(renderChapters(chaptersReport(chain())), /binds the session, not the chapter list/);
  });

  it('since narrows by chain row time, and sessionId narrows to one', () => {
    const r = chaptersReport(chain(), { since: T0 + 650000 });
    assert.deepEqual(r.sessions.map(s => s.sessionId), ['late-004']);
    const one = chaptersReport(chain(), { sessionId: 'chap-001' });
    assert.deepEqual(one.sessions.map(s => s.sessionId), ['chap-001']);
    const iso = chaptersReport(chain(), { since: '2026-09-06T10:11:40.000Z' });
    assert.deepEqual(iso.sessions.map(s => s.sessionId), ['late-004']);
  });

  it('extra Codex transcripts are reported unwitnessed with the caveat spelled out', () => {
    const r = chaptersReport(chain(), { extraTranscripts: [{ runtime: 'codex', path: CODEX_FIXTURE }] });
    const c = r.sessions.find(x => x.runtime === 'codex');
    assert.ok(c, 'codex session present');
    assert.equal(c.sessionId, 'codex-001');
    assert.equal(c.witnessed, false);
    assert.equal(c.receiptSeq, null);
    assert.equal(c.model, 'gpt-5.3-codex-spark');
    assert.equal(c.chapters.length, 2);
    assert.ok(c.caveats.some(t => /not attested by the chain/.test(t)));
    assert.ok(r.caveats.some(t => /Codex/.test(t)), 'report-level caveat names Codex');
  });

  it('a missing extra transcript is a reason, not a throw', () => {
    const r = chaptersReport([], { extraTranscripts: [{ runtime: 'codex', path: path.join(tmp, 'nope.jsonl') }] });
    assert.equal(r.sessions.length, 1);
    assert.equal(r.sessions[0].chapters, null);
    assert.match(r.sessions[0].reason, /not found/);
  });

  // WO-L76-ZST: Codex compresses old rollouts to *.jsonl.zst, so the extra
  // transcript loop must decompress a zstd frame instead of reading garbage.
  const zstdSkip = typeof zlib.zstdCompressSync === 'function'
    ? false
    : 'this Node version has no zstdCompressSync to build the fixture with';

  it('a zstd-compressed Codex rollout reads the same as the plain file', { skip: zstdSkip }, () => {
    const zst = path.join(tmp, 'rollout-zst.jsonl.zst');
    fs.writeFileSync(zst, zlib.zstdCompressSync(fs.readFileSync(CODEX_FIXTURE)));
    const r = chaptersReport([], { extraTranscripts: [{ runtime: 'codex', path: zst }] });
    const plain = codexRolloutMeta(codexText());
    const s = r.sessions.find(x => x.runtime === 'codex');
    assert.ok(s, 'codex session present');
    assert.deepEqual(s.chapters, chaptersFromCodexRollout(codexText()));
    assert.equal(s.sessionId, plain.sessionId);
    assert.equal(s.model, plain.model);
    assert.equal(s.opened, Date.parse(plain.startedAt));
    assert.equal(s.closed, Date.parse(plain.endedAt));
    assert.equal(s.reason, null);
    assert.ok(s.caveats.some(t => /not attested by the chain/.test(t)), 'still unwitnessed');
  });

  it('a compressed rollout saved under a .jsonl name reads the same: detection is by content', { skip: zstdSkip }, () => {
    // The name lies about the bytes, so only the magic can decide.
    const zst = path.join(tmp, 'rollout-compressed.jsonl');
    fs.writeFileSync(zst, zlib.zstdCompressSync(fs.readFileSync(CODEX_FIXTURE)));
    const r = chaptersReport([], { extraTranscripts: [{ runtime: 'codex', path: zst }] });
    const s = r.sessions.find(x => x.runtime === 'codex');
    assert.ok(s, 'codex session present');
    assert.deepEqual(s.chapters, chaptersFromCodexRollout(codexText()));
    assert.equal(s.reason, null);
  });

  it('a truncated compressed rollout is a reason, not a throw', { skip: zstdSkip }, () => {
    const compressed = zlib.zstdCompressSync(fs.readFileSync(CODEX_FIXTURE));
    const zst = path.join(tmp, 'rollout-truncated.jsonl.zst');
    fs.writeFileSync(zst, compressed.subarray(0, Math.floor(compressed.length / 2)));
    const r = chaptersReport([], { extraTranscripts: [{ runtime: 'codex', path: zst }] });
    const s = r.sessions.find(x => x.runtime === 'codex');
    assert.ok(s, 'codex session present');
    assert.equal(s.chapters, null);
    assert.match(s.reason, /could not be decompressed/);
  });

  // WO-L76-ZST part 2: zstdDecompressSync reports no error on a cut file
  // (it returns the partial bytes) or on two frames back to back (it returns
  // only the first), so the chapters code must walk the frame structure itself.
  const fillerText = () => {
    let text = codexText();
    while (text.length <= 600000) {
      text += '{"type":"filler","x":"' + crypto.randomBytes(32).toString('hex') + '"}\n';
    }
    return text;
  };

  it('a cut that leaves blocks decodable is a reason: the partial bytes say nothing', { skip: zstdSkip }, () => {
    const compressed = zlib.zstdCompressSync(Buffer.from(fillerText(), 'utf8'));
    const cut = compressed.subarray(0, Math.floor(compressed.length * 0.9));
    const zst = path.join(tmp, 'rollout-cut.jsonl.zst');
    fs.writeFileSync(zst, cut);
    // The premise, stated and wrapped: today's Node yields partial bytes with
    // no error on this cut, which is the silent loss the test pins. A future
    // Node that throws here decompresses differently out of the box; only the
    // throw is forgiven, a premise that quietly fails still fails the test.
    try {
      assert.ok(zlib.zstdDecompressSync(cut).length > 0);
    } catch (e) {
      if (e.code === 'ERR_ASSERTION') throw e;
    }
    const r = chaptersReport([], { extraTranscripts: [{ runtime: 'codex', path: zst }] });
    const s = r.sessions.find(x => x.runtime === 'codex');
    assert.ok(s, 'codex session present');
    assert.equal(s.chapters, null);
    assert.match(s.reason, /could not be decompressed/);
  });

  it('the same file cut by its last byte alone is a reason too', { skip: zstdSkip }, () => {
    const compressed = zlib.zstdCompressSync(Buffer.from(fillerText(), 'utf8'));
    const zst = path.join(tmp, 'rollout-lastbyte.jsonl.zst');
    fs.writeFileSync(zst, compressed.subarray(0, compressed.length - 1));
    const r = chaptersReport([], { extraTranscripts: [{ runtime: 'codex', path: zst }] });
    const s = r.sessions.find(x => x.runtime === 'codex');
    assert.ok(s, 'codex session present');
    assert.equal(s.chapters, null);
    assert.match(s.reason, /could not be decompressed/);
  });

  it('two frames back to back read whole: the walk takes both', { skip: zstdSkip }, () => {
    // zstdDecompressSync alone returns only the first frame, so this asserts
    // the full text survived: both frames decompressed and joined.
    const bytes = fs.readFileSync(CODEX_FIXTURE);
    const mid = Math.floor(bytes.length / 2);
    const zst = path.join(tmp, 'rollout-two-frames.jsonl.zst');
    fs.writeFileSync(zst, Buffer.concat([
      zlib.zstdCompressSync(bytes.subarray(0, mid)),
      zlib.zstdCompressSync(bytes.subarray(mid))
    ]));
    const r = chaptersReport([], { extraTranscripts: [{ runtime: 'codex', path: zst }] });
    const s = r.sessions.find(x => x.runtime === 'codex');
    assert.ok(s, 'codex session present');
    assert.deepEqual(s.chapters, chaptersFromCodexRollout(codexText()));
    assert.equal(s.reason, null);
  });

  it('a complete frame followed by stray bytes is a reason: the tail was lost silently', { skip: zstdSkip }, () => {
    const zst = path.join(tmp, 'rollout-stray.jsonl.zst');
    fs.writeFileSync(zst, Buffer.concat([
      zlib.zstdCompressSync(fs.readFileSync(CODEX_FIXTURE)),
      Buffer.from('tail')
    ]));
    const r = chaptersReport([], { extraTranscripts: [{ runtime: 'codex', path: zst }] });
    const s = r.sessions.find(x => x.runtime === 'codex');
    assert.ok(s, 'codex session present');
    assert.equal(s.chapters, null);
    assert.match(s.reason, /could not be decompressed/);
  });

  it('a frame with a content checksum reads whole', { skip: zstdSkip }, () => {
    // Each frame ends in 4 checksum bytes the frame header does not count;
    // a walker that forgets them loses its place and never finds frame two.
    const bytes = fs.readFileSync(CODEX_FIXTURE);
    const withChecksum = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
    const compressed = zlib.zstdCompressSync(bytes, withChecksum);
    assert.equal((compressed[4] >> 2) & 1, 1, 'checksum flag set in the frame descriptor');
    const mid = Math.floor(bytes.length / 2);
    const zst = path.join(tmp, 'rollout-checksum.jsonl.zst');
    fs.writeFileSync(zst, Buffer.concat([
      zlib.zstdCompressSync(bytes.subarray(0, mid), withChecksum),
      zlib.zstdCompressSync(bytes.subarray(mid), withChecksum)
    ]));
    const r = chaptersReport([], { extraTranscripts: [{ runtime: 'codex', path: zst }] });
    const s = r.sessions.find(x => x.runtime === 'codex');
    assert.ok(s, 'codex session present');
    assert.deepEqual(s.chapters, chaptersFromCodexRollout(codexText()));
    assert.equal(s.reason, null);
  });

  it('a checksum frame with its checksum cut off or wrong is a reason', { skip: zstdSkip }, () => {
    const compressed = zlib.zstdCompressSync(fs.readFileSync(CODEX_FIXTURE), {
      params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 }
    });
    const flipped = Buffer.from(compressed);
    flipped[flipped.length - 1] ^= 0xff;
    const variants = [
      ['last byte cut', compressed.subarray(0, compressed.length - 1)],
      ['all four checksum bytes cut', compressed.subarray(0, compressed.length - 4)],
      ['last byte flipped', flipped]
    ];
    for (const [name, bytes] of variants) {
      const zst = path.join(tmp, 'rollout-checksum-bad.jsonl.zst');
      fs.writeFileSync(zst, bytes);
      const r = chaptersReport([], { extraTranscripts: [{ runtime: 'codex', path: zst }] });
      const s = r.sessions.find(x => x.runtime === 'codex');
      assert.ok(s, 'codex session present: ' + name);
      assert.equal(s.chapters, null, name);
      assert.match(s.reason, /could not be decompressed/, name);
    }
  });

  // Block header, 3 bytes little-endian: (size << 3) | (type << 1) | last.
  const blockHeader = (size, type, last) => {
    const h = Buffer.alloc(3);
    h.writeUIntLE((size << 3) | (type << 1) | last, 0, 3);
    return h;
  };

  it('a repeated-byte block is one stored byte, whatever length it declares', { skip: zstdSkip }, () => {
    // Hand-built frame: a raw block with the whole fixture, then an RLE
    // block of 50000 newline bytes stored as a single byte. The chapters
    // must not change just because the decompressed tail grew.
    const bytes = fs.readFileSync(CODEX_FIXTURE);
    const frame = Buffer.concat([
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x58]),
      blockHeader(bytes.length, 0, 0),
      bytes,
      blockHeader(50000, 1, 1),
      Buffer.from([0x0a])
    ]);
    const zst = path.join(tmp, 'rollout-rle.jsonl.zst');
    fs.writeFileSync(zst, frame);
    const r = chaptersReport([], { extraTranscripts: [{ runtime: 'codex', path: zst }] });
    const s = r.sessions.find(x => x.runtime === 'codex');
    assert.ok(s, 'codex session present');
    assert.deepEqual(s.chapters, chaptersFromCodexRollout(codexText()));
    assert.equal(s.reason, null);
    // Minus its last byte the RLE block is missing the byte it stores.
    const zstCut = path.join(tmp, 'rollout-rle-cut.jsonl.zst');
    fs.writeFileSync(zstCut, frame.subarray(0, frame.length - 1));
    const rCut = chaptersReport([], { extraTranscripts: [{ runtime: 'codex', path: zstCut }] });
    const sCut = rCut.sessions.find(x => x.runtime === 'codex');
    assert.ok(sCut, 'codex session present');
    assert.equal(sCut.chapters, null);
    assert.match(sCut.reason, /could not be decompressed/);
  });

  it('a dictionary id field is stepped over, and an unknown dictionary is a reason', { skip: zstdSkip }, () => {
    // Hand-built frames, one raw last block each. A 4-byte id of zero means
    // no dictionary and must be stepped over; a 1-byte id of 7 names one
    // this reader has never been given.
    const bytes = fs.readFileSync(CODEX_FIXTURE);
    const noDictionary = Buffer.concat([
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x03, 0x58, 0x00, 0x00, 0x00, 0x00]),
      blockHeader(bytes.length, 0, 1),
      bytes
    ]);
    const unknownDictionary = Buffer.concat([
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x01, 0x58, 0x07]),
      blockHeader(bytes.length, 0, 1),
      bytes
    ]);
    const zst = path.join(tmp, 'rollout-dict-none.jsonl.zst');
    fs.writeFileSync(zst, noDictionary);
    const r = chaptersReport([], { extraTranscripts: [{ runtime: 'codex', path: zst }] });
    const s = r.sessions.find(x => x.runtime === 'codex');
    assert.ok(s, 'codex session present');
    assert.deepEqual(s.chapters, chaptersFromCodexRollout(codexText()));
    assert.equal(s.reason, null);
    const zstUnknown = path.join(tmp, 'rollout-dict-unknown.jsonl.zst');
    fs.writeFileSync(zstUnknown, unknownDictionary);
    const rUnknown = chaptersReport([], { extraTranscripts: [{ runtime: 'codex', path: zstUnknown }] });
    const sUnknown = rUnknown.sessions.find(x => x.runtime === 'codex');
    assert.ok(sUnknown, 'codex session present');
    assert.equal(sUnknown.chapters, null);
    assert.match(sUnknown.reason, /could not be decompressed/);
  });

  it('a magic-bytes file on a Node without zstdDecompressSync says so, without a compressor', () => {
    const zst = path.join(tmp, 'rollout-noreader.jsonl.zst');
    fs.writeFileSync(zst, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00]));
    const reader = zlib.zstdDecompressSync;
    zlib.zstdDecompressSync = undefined;
    try {
      const r = chaptersReport([], { extraTranscripts: [{ runtime: 'codex', path: zst }] });
      const s = r.sessions.find(x => x.runtime === 'codex');
      assert.ok(s, 'codex session present');
      assert.equal(s.chapters, null);
      assert.match(s.reason, /this Node version cannot read it/);
    } finally {
      zlib.zstdDecompressSync = reader;
    }
  });

  it('renders one line per chapter and ends with what it cannot tell you', () => {
    const r = chaptersReport(chain(), { extraTranscripts: [{ runtime: 'codex', path: CODEX_FIXTURE }] });
    const text = renderChapters(r);
    assert.match(text, /#1 {3}\d\d:\d\d {2}"Please fix the config flag and clean the temp dir" {2}\(2 tool calls, 1 file, 1 failed\)/);
    assert.match(text, /"Now read the README and summarise" {2}\(2 tool calls, 1 file\)/);
    assert.match(text, /"Patch the readme title"/);
    assert.match(text, /witnessed {3}yes {2}\(receipt seq 5\), transcript hash matches/);
    assert.match(text, /witnessed {3}NO/);
    assert.match(text, /chapters {4}none: transcript not found on disk/);
    assert.match(text, /not attested by the chain/);
    assert.match(text, /WHAT THIS DOES NOT TELL YOU/);
    assert.match(text, /Intent is not recorded/);
    assert.match(text, /operator's own words, quoted/);
    assert.match(text, /Codex sessions are not on the chain/);
    assert.match(text, /self-attested/);
    assert.ok(!text.includes('On it.'), 'assistant text never renders');
  });
});
