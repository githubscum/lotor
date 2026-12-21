/**
 * A window start the view cannot read is refused, not widened to the whole
 * chain (WO-SINCE-UNREADABLE-01).
 *
 * `resolveSince` used to return null for values it could not read — a string
 * `Date.parse` rejects, a non-finite number, a `{ seq }` that is not on the
 * chain — and null means "from the beginning". So an unreadable value silently
 * reported the entire chain as if that were the window asked for, saying
 * nothing. These tests hold the refusal: unreadable throws, readable keeps the
 * exact old behavior, and the MCP server survives the refused call.
 *
 * All rows here are synthetic.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createStore } from '../src/store/index.js';
import { sinceReport, resolveSince } from '../src/views/since.js';
import { chaptersReport } from '../src/views/chapters.js';

const chain = () => [
  { seq: 1, timestamp: 1000, payload: { type: 'session-open', sessionId: 'A' } },
  { seq: 2, timestamp: 1100, payload: { session: { id: 'A' }, counts: { toolCalls: 3, turns: 2 }, touched: [] } },
  { seq: 3, timestamp: 2000, payload: { type: 'session-open', sessionId: 'B' } },
  { seq: 4, timestamp: 2100, payload: { session: { id: 'B' }, counts: { toolCalls: 1, turns: 1 }, touched: [] } }
];

/** Every spelling of "since I cannot read what you gave me". */
const UNREADABLE = [
  '4h', 'yesterday', 'last 4', '12', 'item 2026', 'Dec 20 2026', '12/20/2026',
  '2026-02-31', '2026-02-31 09:00', '2026-13-01', '2026-12-21 09:00 CST',
  '1766300000000', '', NaN, Infinity, -Infinity, true, [], {}, { seq: '3' }
];

test('an unreadable since value throws a RangeError instead of reporting the whole chain', () => {
  for (const v of UNREADABLE) {
    assert.throws(() => sinceReport(chain(), { since: v }), RangeError,
      `RangeError expected for ${JSON.stringify(String(v))}`);
    assert.throws(() => sinceReport(chain(), { since: v }), /cannot read since value/,
      'the refusal message names the unreadable value');
  }
});

test('chaptersReport refuses an unreadable since value the same way', () => {
  for (const v of UNREADABLE) {
    assert.throws(() => chaptersReport(chain(), { since: v }), RangeError,
      `RangeError expected for ${JSON.stringify(String(v))}`);
    assert.throws(() => chaptersReport(chain(), { since: v }), /cannot read since value/,
      'the refusal message names the unreadable value');
  }
});

test('a seq that is not on the chain throws, naming the seq, in both reports', () => {
  assert.throws(() => sinceReport(chain(), { since: { seq: 99 } }), /no chain row has seq 99/);
  assert.throws(() => chaptersReport(chain(), { since: { seq: 99 } }), /no chain row has seq 99/);
});

test('readable since values are unchanged', () => {
  assert.equal(sinceReport(chain(), { since: undefined }).window.entryCount, 4);
  assert.equal(sinceReport(chain(), { since: null }).window.entryCount, 4);
  assert.equal(sinceReport(chain(), { since: 2000 }).window.entryCount, 2);
  assert.equal(sinceReport(chain(), { since: new Date(2000).toISOString() }).window.entryCount, 2);
  assert.equal(sinceReport(chain(), { since: { seq: 3 } }).window.entryCount, 2);
  assert.equal(sinceReport(chain(), { since: '2026' }).window.entryCount, 0, "'2026' parses and is after every row");

  assert.equal(resolveSince(undefined, chain()), null, 'undefined still means "from the beginning"');
  assert.equal(resolveSince(null, chain()), null, 'null still means "from the beginning"');
});

test('every ISO spelling resolves to the instant Date.parse gives it', () => {
  const SPELLINGS = [
    '2026', '2026-12', '2026-12-21', '2024-02-29', '2026-12-21 09:00',
    '2026-12-21T09:00', '2026-12-21T09:00:00Z', '2026-12-21T09:00:00.000-06:00',
    '2026-12-21T09:00-0600'
  ];
  for (const s of SPELLINGS) {
    assert.equal(resolveSince(s, chain()), Date.parse(s), `${s} keeps the instant its spelling names`);
  }
  assert.equal(
    resolveSince(' 2026-12-21T09:00:00Z ', chain()),
    Date.parse('2026-12-21T09:00:00Z'),
    'surrounding whitespace does not change what the ISO string resolves to'
  );
});

test('the refusal message shows the rejected value back', () => {
  let msg;
  try { sinceReport(chain(), { since: '4h' }); } catch (e) {
    msg = e.message;
  }
  assert.match(msg, /cannot read since value "4h"/, "the string appears quoted as the JSON spelling");

  try { sinceReport(chain(), { since: NaN }); } catch (e) {
    msg = e.message;
  }
  assert.match(msg, /cannot read since value NaN:/, 'NaN shows as NaN, not null');

  // A 5000-character argument must not be echoed in full.
  try { sinceReport(chain(), { since: 'x'.repeat(5000) }); } catch (e) {
    msg = e.message;
  }
  assert.ok(msg.length < 400, `one line, cut short (got ${msg.length} characters)`);

  // JSON.stringify can throw; the refusal must still be a RangeError.
  assert.throws(() => sinceReport(chain(), { since: 10n }), RangeError, 'a BigInt throws RangeError, not TypeError');
  const circular = {}; circular.self = circular;
  assert.throws(() => sinceReport(chain(), { since: circular }), RangeError,
    'a circular object throws RangeError, not TypeError');
});

describe('MCP stdio e2e: sessions_since refuses an unreadable since and survives', () => {
  let tempDir;
  let client;
  let transport;

  before(async () => {
    // Same pattern as test/mcp-e2e.test.js: isolated temp dir, the real store
    // API seeds it, and the server is spawned over real stdio pointed at it so
    // the repo's receipts/ and keys/ are never touched.
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'since-unreadable-e2e-'));

    const store = createStore(tempDir);
    store.appendReceipt({
      session: { id: 'sess-since', model: 'e2e-model' },
      ran: [],
      touched: [],
      failed: [],
      cost: {},
      counts: { turns: 1, toolCalls: 1, failures: 0 }
    });

    const SERVER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'mcp', 'server.js');
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_PATH],
      cwd: tempDir,
      env: { ...process.env, LOTOR_HOME: tempDir }
    });
    client = new Client(
      { name: 'since-unreadable-e2e-client', version: '1.0.0' },
      { capabilities: {} }
    );
    await client.connect(transport);
  });

  after(async () => {
    if (client) await client.close();
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('an unreadable since rejects over the wire; the server still answers readable asks', async () => {
    await assert.rejects(
      () => client.callTool({ name: 'sessions_since', arguments: { since: '4h' } }),
      /cannot read since value "4h"/,
      'the rejected value is named in the error the server returns'
    );

    // The server survived the refused call: an omitted since reads as a
    // legitimate window and returns the whole seeded chain.
    const res = await client.callTool({ name: 'sessions_since', arguments: {} });
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.window.entryCount, 1);

    // The same with a readable window start one hour ago.
    const res2 = await client.callTool({
      name: 'sessions_since',
      arguments: { since: new Date(Date.now() - 60 * 60 * 1000).toISOString() }
    });
    const parsed2 = JSON.parse(res2.content[0].text);
    assert.equal(parsed2.window.entryCount, 1);
  }, { timeout: 30000 });
});
