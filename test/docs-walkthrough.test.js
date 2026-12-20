/**
 * test/docs-walkthrough.test.js
 *
 * WHY THIS FILE EXISTS
 *   DEMO.md and MCP-SETUP.md are prose a human executes, and nothing kept
 *   them in line with the code they quote. DEMO.md's Reset step deleted
 *   `receipts` and `keys` in the repo folder, where the store stopped
 *   living when resolveHome() moved it to LOTOR_HOME / ~/.lotor, so it
 *   reset nothing; with the variable unset, the steps appended to the
 *   reader's REAL chain, and step 1 exited 2 for anyone who already had an
 *   approval key. MCP-SETUP.md listed four tools where the server has six.
 *
 *   A doc that is wrong fails silently. These tests walk the docs the way a
 *   reader would: DEMO.md's unattended steps are run exactly as the doc
 *   gives them, against a throwaway store, and each quoted output is
 *   compared with what the CLI actually prints; the tool list MCP-SETUP.md
 *   advertises is compared, in order, with what the MCP server lists and
 *   with manifest.json. Where the doc and the code disagree, the test
 *   fails. Style follows test/grant-cli.test.js: spawn the real CLIs the
 *   way a person runs them, never against real state.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_PATH = path.join(REPO_ROOT, 'DEMO.md');
const MCP_SETUP_PATH = path.join(REPO_ROOT, 'MCP-SETUP.md');
const MANIFEST_PATH = path.join(REPO_ROOT, 'manifest.json');
const SERVER_PATH = path.join(REPO_ROOT, 'src', 'mcp', 'server.js');

let store;
let fakeHome;

/** Read a doc and normalise CRLF to LF, so line assertions hold on every platform. */
function readDoc(p) {
  return fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
}

/** The text of a `## Title` section, up to the next `## ` heading. */
function section(text, title) {
  const re = /^## (.+)$/gm;
  const headings = [];
  let m;
  while ((m = re.exec(text)) !== null) headings.push({ title: m[1], index: m.index });
  const idx = headings.findIndex(h => h.title === title);
  assert.ok(idx !== -1, `doc must contain a "## ${title}" section`);
  const start = headings[idx].index;
  const end = idx + 1 < headings.length ? headings[idx + 1].index : text.length;
  return text.slice(start, end);
}

/** Collapse runs of whitespace so quoted output can be matched regardless of column padding. */
function squeeze(s) {
  return s.replace(/\s+/g, ' ').trim();
}

/** The first `npm run` command line quoted in a section, or null. */
function firstNpmRunLine(sectionText) {
  const fence = /```[^\n]*\n([\s\S]*?)```/g;
  let m;
  while ((m = fence.exec(sectionText)) !== null) {
    for (const line of m[1].split('\n')) {
      const t = line.trim();
      if (t.startsWith('npm run')) return t;
    }
  }
  return null;
}

/**
 * The arguments DEMO.md gives one step, to pass straight to the script its
 * npm script maps to. Parsed, not hardcoded, so fixing the doc here and
 * breaking it there shows up the way docs rot should.
 */
function demoStepArgs(demoText, title, scriptName) {
  const cmd = firstNpmRunLine(section(demoText, title));
  assert.ok(cmd, `the "${title}" section must quote an npm run command`);
  const tokens = cmd.split(/\s+/);
  assert.ok(
    tokens.length >= 3 && tokens[0] === 'npm' && tokens[1] === 'run' && tokens[2] === scriptName,
    `the "${title}" command must run npm run ${scriptName}, got: ${cmd}`
  );
  const rest = tokens.slice(3);
  if (rest[0] === '--') rest.shift(); // npm's own separator
  return rest;
}

/** The first ```json block quoted in a section, parsed. */
function quotedJson(sectionText, title) {
  const fence = /```json\n([\s\S]*?)```/;
  const m = sectionText.match(fence);
  assert.ok(m, `the "${title}" section must quote a JSON block`);
  return JSON.parse(m[1]);
}

/** The script a package.json entry runs, as { entry, presetArgs }. */
function packageScript(name) {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const line = pkg.scripts && pkg.scripts[name];
  assert.ok(line, `package.json must map a "${name}" script`);
  const tokens = line.split(/\s+/);
  assert.strictEqual(tokens[0], 'node', `the "${name}" script must run node`);
  return { entry: path.join(REPO_ROOT, tokens[1]), presetArgs: tokens.slice(2) };
}

/** The run env every unattended step and the MCP client use: throwaway store, throwaway home. */
function isolatedEnv() {
  return {
    ...process.env,
    LOTOR_HOME: store,
    HOME: fakeHome,
    USERPROFILE: fakeHome
  };
}

before(() => {
  store = fs.mkdtempSync(path.join(os.tmpdir(), 'lotor-demo-store-'));
  fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lotor-demo-home-'));
});

after(() => {
  try { fs.rmSync(store, { recursive: true, force: true }); } catch { /* best effort */ }
  try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch { /* best effort */ }
});

describe('DEMO.md selects a throwaway store before any command writes', () => {
  it('sets and exports LOTOR_HOME before the first npm run', () => {
    const text = readDoc(DEMO_PATH);
    const ps = text.indexOf('$env:LOTOR_HOME =');
    const bash = text.indexOf('export LOTOR_HOME=');
    const firstRun = text.indexOf('npm run');
    assert.notStrictEqual(ps, -1, 'the PowerShell export must appear');
    assert.notStrictEqual(bash, -1, 'the bash export must appear');
    assert.ok(ps < firstRun, 'the PowerShell export must come before the first npm run');
    assert.ok(bash < firstRun, 'the bash export must come before the first npm run');
  });
});

describe('DEMO.md never deletes a store by a bare or variable path', () => {
  it('every delete line names the demo store in full', () => {
    const text = readDoc(DEMO_PATH);
    const deletes = text
      .split('\n')
      .filter(l => l.includes('rm -rf') || l.includes('Remove-Item -Recurse'));
    assert.ok(deletes.length >= 1, 'at least one delete line is expected in DEMO.md');
    for (const line of deletes) {
      assert.ok(
        line.includes('lotor-demo'),
        `a delete line must name the demo path in full, never a bare or variable path: ${line.trim()}`
      );
      assert.ok(
        !line.includes('$LOTOR_HOME'),
        `a delete line must not expand the store variable: ${line.trim()}`
      );
      assert.ok(
        !line.includes('-Force $env:LOTOR_HOME'),
        `a delete line must not delete whatever LOTOR_HOME points at: ${line.trim()}`
      );
    }
  });
});

describe("the demo's unattended steps do what DEMO.md says", () => {
  // Steps 1 and 4 (npm run approve:init / npm run approve) prompt for a
  // passphrase at a TTY, so they cannot run unattended; they are skipped
  // here. The unattended steps 2, 3 and 6 run exactly as the doc gives
  // them, against a throwaway store.
  it('step 2 ingests, step 3 denies, step 6s view matches the quoted counts', () => {
    const demo = readDoc(DEMO_PATH);

    // Step 2: ingest.
    const ingestScript = packageScript('ingest');
    const ingestArgs = demoStepArgs(demo, 'Step 2: Ingest a synthetic session', 'ingest');
    const ingest = spawnSync(
      process.execPath,
      [ingestScript.entry, ...ingestScript.presetArgs, ...ingestArgs],
      { encoding: 'utf8', cwd: REPO_ROOT, env: isolatedEnv() }
    );
    assert.strictEqual(ingest.status, 0, `ingest must exit 0, got ${ingest.status}: ${ingest.stderr}`);
    assert.match(
      ingest.stdout,
      /^Ingested session \S+ subsession=\d+ seq=0 hash=[0-9a-f]{16}\.\.\./,
      `the ingest line must match the shape DEMO.md quotes, got: ${ingest.stdout.trim()}`
    );

    // Step 3: gate without a token, denied.
    const gateScript = packageScript('gate');
    const gateArgs = demoStepArgs(demo, 'Step 3: Attempt a gated action WITHOUT approval', 'gate');
    const gate = spawnSync(
      process.execPath,
      [gateScript.entry, ...gateScript.presetArgs, ...gateArgs],
      { encoding: 'utf8', cwd: REPO_ROOT, env: isolatedEnv() }
    );
    const gateJson = JSON.parse(gate.stdout);
    assert.deepStrictEqual(
      gateJson,
      quotedJson(section(demo, 'Step 3: Attempt a gated action WITHOUT approval'), 'Step 3'),
      `the gate denial must equal the JSON block DEMO.md quotes, got: ${gate.stdout.trim()}`
    );

    // Step 6: the morning-after view. After the unattended steps the chain
    // holds 2 entries (the session receipt plus the denial), not the 3 the
    // full demo shows after its attended step 5.
    const receiptsScript = packageScript('receipts');
    const receiptsArgs = demoStepArgs(demo, 'Step 6: View receipts', 'receipts');
    const receipts = spawnSync(
      process.execPath,
      [receiptsScript.entry, ...receiptsScript.presetArgs, ...receiptsArgs],
      { encoding: 'utf8', cwd: REPO_ROOT, env: isolatedEnv() }
    );
    assert.strictEqual(receipts.status, 0, `view.js must exit 0, got ${receipts.status}: ${receipts.stderr}`);
    const seen = squeeze(receipts.stdout);
    assert.ok(seen.includes('Total chain entries: 2'), `expected 2 total entries, got: ${seen}`);
    assert.ok(seen.includes('Session receipts: 1'), `expected 1 session receipt, got: ${seen}`);
    assert.ok(seen.includes('Approved: 0'), `expected 0 approved, got: ${seen}`);
    assert.ok(seen.includes('Denied: 1'), `expected 1 denied, got: ${seen}`);

    // The integrity line, quoted out of DEMO.md step 6 rather than
    // hardcoded, so a doc fix upstream is followed rather than fought.
    const bullets = section(demo, 'Step 6: View receipts')
      .split('\n')
      .filter(l => l.trim().startsWith('- '))
      .map(l => squeeze(l).replace(/^- /, ''));
    const integrity = bullets.find(b => b.includes('Chain intact'));
    assert.ok(integrity, 'DEMO.md step 6 must quote an integrity line');
    assert.ok(
      seen.includes(squeeze(integrity)),
      `the view must print the integrity line DEMO.md quotes (${integrity}), got: ${seen}`
    );

    // Nothing may have leaked into the fake home: LOTOR_HOME is set, so
    // ~/.lotor must never be created by any of the three steps.
    assert.strictEqual(
      fs.existsSync(path.join(fakeHome, '.lotor')),
      false,
      'no step may write to ~/.lotor while LOTOR_HOME points at the demo store'
    );
  });
});

describe('MCP-SETUP.md and manifest.json list exactly the tools the server lists', () => {
  it("lists the server's tools, in the server's order", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_PATH],
      env: isolatedEnv()
    });
    const client = new Client({ name: 'docs-walkthrough', version: '0.0.0' });
    let serverTools;
    try {
      await client.connect(transport);
      const res = await client.listTools();
      serverTools = res.tools.map(t => t.name);
    } finally {
      try { await client.close(); } catch { /* best effort */ }
    }

    const bullets = [];
    for (const line of section(readDoc(MCP_SETUP_PATH), 'Tools Available').split('\n')) {
      const m = line.match(/^- `([a-z_]+)`:/);
      if (m) bullets.push(m[1]);
    }

    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    const manifestTools = manifest.tools.map(t => t.name);

    assert.ok(serverTools.length >= 1, 'the server must list its tools');
    assert.deepStrictEqual(
      bullets,
      serverTools,
      `MCP-SETUP.md "Tools Available" must list the server's tools in its order; server lists ${serverTools.join(', ')}`
    );
    assert.deepStrictEqual(
      manifestTools,
      serverTools,
      `manifest.json must list the server's tools in its order; server lists ${serverTools.join(', ')}`
    );
  });
});
