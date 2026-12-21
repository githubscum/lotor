#!/usr/bin/env node

/**
 * src/mcp/server.js
 *
 * MCP server exposing tools:
 *   - query_receipts
 *   - verify_chain
 *   - gated_action (WO-B4: fail-closed with approval)
 *
 * Uses stdio transport (standard for local MCP servers).
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createStore } from '../store/index.js';
import { gatedAction, isApprovalKeyInitialized } from '../gate/index.js';
import { resolveHome } from '../home.js';
import { loadPolicy } from '../policy/index.js';
import { snapshotHookRegistration } from '../registration.js';
import { sinceReport } from '../views/since.js';
import { liveReport } from '../views/live.js';
import { captureBuildIdentity, checkFreshness } from './build-identity.js';
import * as crypto from 'node:crypto';

// Initialize store under the canonical Lotor home
const store = createStore(resolveHome());

/**
 * The repository this server was loaded from, and the build it is.
 *
 * KNOWN-LIMITS 41: this process is spawned once by the client and outlives
 * every session in it, so a fix under src/ is invisible here until the client
 * restarts, and until now nothing in a response said which build answered. A
 * pre-fix answer was once read as a live defect and reported as a finding.
 *
 * Captured once, at load, because that is the moment whose code this process
 * is actually running.
 */
const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUILD = captureBuildIdentity(REPO_ROOT);

/**
 * The stamp attached to every tool response.
 *
 * Short by design: a reader scanning an answer needs the build and whether it
 * is still current, not a manifest. `sourceDigest` is truncated for reading;
 * `buildFull` is not, so the truncation is never the only value available
 * (limit 50's lesson: a shortened digest that looks comparable and is not).
 */
function buildStamp() {
  const fresh = checkFreshness(BUILD, REPO_ROOT);
  const stamp = {
    version: BUILD.version,
    build: BUILD.sourceDigest ? BUILD.sourceDigest.slice(0, 12) : null,
    buildFull: BUILD.sourceDigest,
    startedAt: BUILD.startedAt,
    pid: BUILD.pid,
    sourceChangedSinceStart: fresh.stale
  };
  if (fresh.stale !== false) {
    // Silent when the process matches disk: a warning that fires with nothing
    // to report is limit 39, and this file is not going to add another one.
    stamp.warning = fresh.reason;
  }
  return stamp;
}

/**
 * Attach the build stamp to a tool result without colliding with its fields.
 * Non-objects are wrapped rather than mangled.
 */
function withBuild(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { result, _lotorBuild: buildStamp() };
  }
  return { ...result, _lotorBuild: buildStamp() };
}

/**
 * Carry a payload field onto a summary exactly as written.
 *
 * KNOWN-LIMITS 74. `sessionId` on a gate row has three states and they are
 * different facts:
 *   key absent  the row predates limit 35 (2026-09-07), or its writer never
 *               sets one
 *   null        the writer set the key and had no id to put in it
 *   a string    the session that caused the row
 * A truthiness check collapses the first two, and omitting the field (what the
 * gated-action and policy-warn cases did until 2026-09-28) collapses all three
 * into absent, which is how a session-filtered query came to drop every gate
 * row a session had. `hasOwn`, so null survives as null and absent stays
 * absent. JSON.stringify keeps a null and drops an undefined, so the same
 * distinction reaches the wire.
 */
function asWritten(p, key) {
  return Object.hasOwn(p, key) ? { [key]: p[key] } : {};
}

/**
 * KNOWN-LIMITS 76. `touchedCount` counts attempts. This says how many of them
 * the harness answered with an error. A receipt written before 2026-10-19
 * carries no `outcome` on any item, and for that receipt the number is
 * unrecorded rather than zero, so the field is omitted. Absent is not zero.
 */
function touchedRefusedField(touched) {
  if (!Array.isArray(touched)) return {};
  const items = touched.filter(t => t && typeof t === 'object');
  if (!items.some(t => Object.hasOwn(t, 'outcome'))) return {};
  return { touchedRefused: items.filter(t => t.outcome === 'error').length };
}

/**
 * The chain holds several kinds of entry and they do not share a shape.
 *
 *   (untyped)      the original session receipt. No `type` field, because it
 *                  predates typed payloads. Carries session, counts, touched.
 *   session-open   written at session start. sessionId at payload level.
 *   gated-action   a gate decision. decision, action (tool name), reason.
 *   policy-warn    a rule that warned rather than gated. ruleId.
 *   egress-event   something left the machine.
 *   ledger-head    a chain-head anchor.
 *
 * ABSENT IS NOT ZERO, and this is the whole reason this function was rewritten.
 *
 * The previous version mapped every entry through one shape with `|| 0` on the
 * counts, so a gate denial and a session that genuinely did nothing were
 * reported identically: `toolCalls: 0, touchedCount: 0`, no type, no way to
 * tell them apart. On 2026-07-26 an agent queried this surface to find out what
 * a concurrent session had built, got twelve consecutive rows of zeros, and
 * concluded the chain was empty. It was not: 771 entries, intact, ~67 of them
 * carrying real work counts. The data was there and the answer was unavailable.
 *
 * A counting product whose readout cannot distinguish "nothing happened" from
 * "this kind of row has no counts" is not counting. So a field that does not
 * apply to a row is now OMITTED rather than zeroed, and every row says what it
 * is.
 */
function summarizeEntry(entry) {
  const p = entry.payload || {};
  // Two discriminator conventions live in the same chain, found 2026-07-26
  // while auditing coverage:
  //   `type`  camelCase payloads written by the gate and the hooks
  //   `kind`  snake_case payloads written by the attempt-ledger work
  // Reading only one of them labels the other as unknown, which is the same
  // absent-is-not-zero failure in a different costume. An untyped payload
  // carrying `session` is the original receipt shape and predates both.
  const type = p.type ?? p.kind ?? (p.session ? 'session' : 'unknown');

  const base = { seq: entry.seq, timestamp: entry.timestamp, type, hash: entry.hash };

  switch (type) {
    case 'session': {
      const s = p.session || {};
      const c = p.counts || {};
      return {
        ...base,
        sessionId: s.id,
        model: s.model,
        // subsession is meaningfully null on a top-level session, so it is
        // reported rather than omitted.
        subsession: s.subsession ?? null,
        ...(typeof c.turns === 'number' ? { turns: c.turns } : {}),
        ...(typeof c.toolCalls === 'number' ? { toolCalls: c.toolCalls } : {}),
        ...(typeof c.failures === 'number' ? { failures: c.failures } : {}),
        ...(typeof c.transcriptEntries === 'number'
          ? { transcriptEntries: c.transcriptEntries } : {}),
        ...(Array.isArray(p.touched) ? { touchedCount: p.touched.length } : {}),
        ...touchedRefusedField(p.touched)
      };
    }

    case 'session-open':
      return {
        ...base,
        ...asWritten(p, 'sessionId'),
        ...(p.source ? { source: p.source } : {}),
        ...(p.cwd ? { cwd: p.cwd } : {})
      };

    case 'gated-action':
      // decision + action + reason (or approvalNonce, which is not surfaced) is
      // what the gate records, plus two fields this case used to drop:
      //   sessionId  every shape since limit 35 (2026-09-07); null when the
      //              writer had none (a hook call without session_id, or the
      //              gated_action tool). See asWritten.
      //   ruleId     every shape since the 2026-08-15 enrichment; null when the
      //              call came through gated_action rather than a rule. The
      //              comment here said there was no rule id on this payload,
      //              which stopped being true on that date.
      // A row written before a field's date has no key for it and reports none.
      return {
        ...base,
        ...asWritten(p, 'sessionId'),
        ...asWritten(p, 'ruleId'),
        ...(p.decision ? { decision: p.decision } : {}),
        ...(p.action ? { action: p.action } : {}),
        ...(p.reason ? { reason: p.reason } : {})
      };

    case 'policy-warn':
      // Only the both-layers-permissive warn carries sessionId today; the other
      // warn shapes have no key and report none.
      return {
        ...base,
        ...asWritten(p, 'sessionId'),
        ...(p.ruleId ? { ruleId: p.ruleId } : {})
      };

    default:
      // Unknown or future types still report their type and anything from the
      // small set of fields that recur across payloads. Silently dropping a row
      // would be worse than describing it thinly. The attempt-ledger's
      // `ledger-head` rows land here and carry no session id in either
      // spelling (checked against the live chain 2026-09-28), so none is
      // reported and no snake_case mapping is invented for one.
      return {
        ...base,
        ...asWritten(p, 'sessionId'),
        ...(p.ruleId ? { ruleId: p.ruleId } : {}),
        ...(p.decision ? { decision: p.decision } : {}),
        ...(p.action ? { action: p.action } : {})
      };
  }
}

/**
 * Tool handler: sessions_since
 *
 * The cross-session answer. `query_receipts` returns rows; this returns what
 * those rows MEAN, grouped by session, which is the unit a reader thinks in.
 *
 * WHY IT IS AN MCP TOOL AND NOT ONLY A CLI
 *   An agent mid-session will not shell out to run a view. It will call a tool
 *   or it will guess. On 2026-07-26 one asserted three times that something did
 *   not exist while another session's receipt, and a file that session had
 *   written, both said otherwise. Putting this where the agent already looks is
 *   the entire point of the item.
 *
 * Defaults to the last 24 hours, because "while I was not looking" is almost
 * always since yesterday rather than since the beginning of the chain.
 */
const DEFAULT_SINCE_MS = 24 * 60 * 60 * 1000;

function handleSessionsSince(args) {
  const { since, excludeSessionId, includeQuiet, limit } = args || {};
  const entries = store.reload();

  const report = sinceReport(entries, {
    since: since ?? Date.now() - DEFAULT_SINCE_MS,
    excludeSessionId,
    includeQuiet: Boolean(includeQuiet)
  });

  // A long window can carry a lot of sessions. Truncate the list rather than
  // the report, and say so, because a silently shortened answer is the same
  // class of failure this whole item exists to fix.
  if (limit && typeof limit === 'number' && report.sessions.length > limit) {
    report.truncated = {
      shown: limit,
      of: report.sessions.length,
      note: 'Session list truncated by the limit argument. Raise it or narrow the window.'
    };
    report.sessions = report.sessions.slice(-limit);
  }

  return report;
}

/**
 * Tool handler: sessions_live
 *
 * What the other windows are doing RIGHT NOW.
 *
 * `sessions_since` reads the chain, and the chain only learns about a session
 * when it ends. With three windows open concurrently that answers nothing about
 * the two you are not looking at. This reads their live transcripts instead,
 * whose paths their own session-open receipts already recorded.
 *
 * Awareness, not evidence: unsigned, not in the chain, and changing as you read.
 */
function handleSessionsLive(args) {
  const { excludeSessionId, staleAfterMinutes, withinHours } = args || {};
  return liveReport(resolveHome(), {
    excludeSessionId,
    ...(typeof staleAfterMinutes === 'number' ? { staleAfterMs: staleAfterMinutes * 60000 } : {}),
    ...(typeof withinHours === 'number' ? { withinMs: withinHours * 3600000 } : {})
  });
}

/**
 * Tool handler: query_receipts
 * Returns receipt summaries from the persisted chain (most recent first).
 * Optional filter by sessionId, which matches session receipts, session-open,
 * and gate decisions and warnings that carry the id (KNOWN-LIMITS 74).
 */
function handleQueryReceipts(args) {
  const { limit, sessionId } = args || {};

  // Reload to get latest
  const entries = store.reload();

  let receipts = entries.map(summarizeEntry);

  // Filter by sessionId if provided. session-open, gated-action and the
  // both-layers-permissive policy-warn carry it at payload level and the
  // session receipt carries it under session.id; summarizeEntry normalises all
  // of them onto `sessionId`, so one comparison covers them. The filter can
  // only be as complete as the summary: until 2026-09-28 the gate cases
  // dropped the field and this returned a session's open and close rows with
  // none of its denials (KNOWN-LIMITS 74). A gate row written before
  // 2026-09-07 carries no id and matches no filter; a null id matches none.
  if (sessionId) {
    receipts = receipts.filter(r => r.sessionId === sessionId);
  }

  // Most recent first (highest seq first)
  receipts.reverse();

  // Apply limit if provided
  if (limit && typeof limit === 'number') {
    receipts = receipts.slice(0, limit);
  }

  return { receipts };
}

/**
 * Tool handler: verify_chain
 * Verifies chain integrity using stored public key.
 */
function handleVerifyChain() {
  // Reload to get latest chain state (ensures fresh view for verification)
  store.reload();
  const result = store.verify();
  return {
    ok: result.ok,
    brokenAt: result.brokenAt ?? null,
    reason: result.reason ?? null,
    entryCount: store.entries.length
  };
}

/**
 * Tool handler: lotor_status
 * First-run visibility: reports the runtime home, chain state, and whether the
 * human-signature gate is set up. Meant to be called at session start.
 */
function handleStatus() {
  const home = resolveHome();

  store.reload();
  const verifyResult = store.verify();
  const receiptCount = store.entries.length;
  const gateInitialized = isApprovalKeyInitialized(home);

  let mode = 'unknown';
  try {
    mode = loadPolicy(home).mode;
  } catch (e) {
    // best-effort; status must never throw
  }

  const hooks = snapshotHookRegistration();

  // "The approval key exists" used to be reported as "fully active", which
  // is the exact belief that let content leave this machine unsigned on
  // 2026-07-22: the key is what a signature is made of, the hooks are what
  // stops an action and asks for one. Distinguish the three states rather
  // than collapsing them.
  let message;
  if (!gateInitialized) {
    message = `The receipt log is active at ${home}, but the human-signature gate is not set up yet. Run \`npm run setup\` in a terminal to set your signing passphrase and enable signed approvals.`;
  } else if (hooks.readable && !hooks.preToolUse) {
    message = `The approval key is set, but the PreToolUse hook is not registered in your Claude Code settings, so nothing is actually gated yet. See the README install steps to register it.`;
  } else if (!hooks.readable) {
    message = `The approval key is set, but Lotor could not read your Claude Code settings to confirm the hooks are registered. If nothing seems to be gating, check the README install steps.`;
  } else {
    message = `Lotor is active in ${mode} mode. Receipts live at ${path.join(home, 'receipts', 'chain.jsonl')}.`;
  }

  return {
    home,
    receiptCount,
    chainIntact: verifyResult.ok,
    gateInitialized,
    mode,
    hooksRegistered: hooks,
    message
  };
}

/**
 * Tool handler: gated_action
 * WO-B4: fail-closed gate. Requires approval token for action execution.
 * Returns structured denial on failure (not prose the model can argue with).
 */
function handleGatedAction(args) {
  const { action, params, approvalToken } = args || {};

  if (!action) {
    return {
      decision: 'denied',
      reason: 'no action specified',
      receiptSeq: null
    };
  }

  const actionRequest = { action, params };

  // Import the chain module to create a temporary chain for the receipt
  // We use the store's chain via the internal chain instance
  const result = gatedAction(actionRequest, approvalToken, {
    append: (receipt) => store.appendReceipt(receipt)
  }, resolveHome());

  // First-run hint: if the approval gate is not initialized, tell the caller
  // how to enable signed approvals. Only added when uninitialized; existing
  // fields (decision/reason/receiptSeq) are untouched.
  if (!isApprovalKeyInitialized(resolveHome())) {
    result.hint = 'Approval gate not initialized. Run `npm run setup` in a terminal to enable human-signed approvals.';
  }

  return result;
}

/**
 * Identity reported to every client that connects.
 *
 * Read from package.json rather than hardcoded. A version literal here is a
 * second source of truth that drifts silently: it sat at 0.0.0 through the
 * 1.0.0 release and reported that to every client, while npm and the registry
 * both said otherwise. Nothing tests what a server calls itself, so the only
 * durable fix is having one place to be wrong.
 */
export function readIdentity() {
  const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  return { name: pkg.name, version: pkg.version };
}

/**
 * Create and configure the MCP server.
 */
function createMcpServer() {
  const server = new Server(
    readIdentity(),
    {
      capabilities: {
        tools: {}
      }
    }
  );

  // Register tool handlers
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: 'query_receipts',
          description: 'Query receipt summaries from the persisted chain (most recent first). Never returns full file contents.',
          inputSchema: {
            type: 'object',
            properties: {
              limit: {
                type: 'number',
                description: 'Maximum number of receipts to return'
              },
              sessionId: {
                type: 'string',
                description: 'Filter by specific session ID. Matches that session\'s receipts, its open row, and its gate decisions and warnings. Gate decisions recorded before 2026-09-07 carry no session id and never match, so an older session with no gate rows here may still have had some.'
              }
            }
          }
        },
        {
          name: 'sessions_since',
          description: 'What happened while you were not looking. Summarises every session recorded in the chain since a point in time, grouped by session, with what each one ran and which files it touched. Use this BEFORE asserting that something does not exist, has not been built, or was never done: concurrent sessions cannot see each other, and the chain is the only place their work is visible. Also worth calling at the start of a session to find out what changed since the last one. Sessions that opened and did nothing are counted rather than listed. Gate decisions whose row states a session id are listed under that session; rows with no session id, including all written before 2026-09-07, are reported unattributed rather than guessed at. Reports what it cannot tell you: receipts carry which tools ran and a digest of their parameters, never intent, and capture is self-attested, so an empty result means nothing was recorded rather than nothing happened.',
          inputSchema: {
            type: 'object',
            properties: {
              since: {
                type: 'string',
                description: 'Window start as an ISO timestamp. Defaults to the last 24 hours.'
              },
              excludeSessionId: {
                type: 'string',
                description: 'Omit one session, usually your own, to see only what everyone else did.'
              },
              includeQuiet: {
                type: 'boolean',
                description: 'Include sessions that opened and did no work. Off by default; one real day produced 101 of them against 6 that did work.'
              },
              limit: {
                type: 'number',
                description: 'Cap the session list. Truncation is reported rather than silent.'
              }
            }
          }
        },
        {
          name: 'sessions_live',
          description: 'What the other windows are doing RIGHT NOW. Reads the live transcripts of sessions that have opened but not yet written a close receipt, or were reopened after one and have done new work, so it sees work in progress that the chain cannot: a receipt is only written when a session ends. Use this when you are working in more than one window, before editing a shared file, and before `git add -A` in a repo another session may be using. Reports per session: model, working directory, tool calls, files touched, and how long since it last did anything. AWARENESS, NOT EVIDENCE: these readings are unsigned, are not receipts, are not in the chain, and change as the sessions run. Absence means no open receipt, no transcript, or no work yet, and never that no session is running.',
          inputSchema: {
            type: 'object',
            properties: {
              excludeSessionId: {
                type: 'string',
                description: 'Omit one session, usually your own.'
              },
              staleAfterMinutes: {
                type: 'number',
                description: 'Idle minutes after which a session reads as stale rather than live. Default 30.'
              },
              withinHours: {
                type: 'number',
                description: 'Only consider sessions opened within this many hours. Default 24. Older transcripts are cleaned up and their absence is expected.'
              }
            }
          }
        },
        {
          name: 'verify_chain',
          description: 'Verify the integrity of the receipt chain using the stored public key. Returns ok, brokenAt, reason, and entryCount.',
          inputSchema: {
            type: 'object',
            properties: {}
          }
        },
        {
          name: 'lotor_status',
          description: 'Report Lotor runtime status: home path, receipt count, chain integrity, current herding mode (herded | grazing | loose | custom), whether the human-signature gate is set up, and whether the hooks that actually record and gate are registered in Claude Code settings. Call this at the start of a session or whenever the user asks about Lotor. If gateInitialized is false, walk the user through running `npm run setup` in a terminal to set their signing passphrase (this needs a real terminal; you cannot do it for them). If hooksRegistered.preToolUse is false, nothing is gated regardless of gateInitialized: point the user at the README install steps. Always tell the user the home path so they can see where the runtime lives.',
          inputSchema: {
            type: 'object',
            properties: {}
          }
        },
        {
          name: 'gated_action',
          description: 'Execute a gated action with approval token. FAILS CLOSED: without a valid approval token, returns decision:denied.',
          inputSchema: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                description: 'Action to execute'
              },
              params: {
                type: 'object',
                description: 'Action parameters'
              },
              approvalToken: {
                type: 'object',
                description: 'Owner-signed approval token { request, nonce, timestamp, signature }'
              }
            },
            required: ['action']
          }
        }
      ]
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    switch (name) {
      case 'query_receipts':
        return { content: [{ type: 'text', text: JSON.stringify(withBuild(handleQueryReceipts(args)), null, 2) }] };
      case 'sessions_live':
        return { content: [{ type: 'text', text: JSON.stringify(withBuild(handleSessionsLive(args)), null, 2) }] };
      case 'sessions_since':
        return { content: [{ type: 'text', text: JSON.stringify(withBuild(handleSessionsSince(args)), null, 2) }] };
      case 'verify_chain':
        return { content: [{ type: 'text', text: JSON.stringify(withBuild(handleVerifyChain()), null, 2) }] };
      case 'lotor_status':
        return { content: [{ type: 'text', text: JSON.stringify(withBuild(handleStatus()), null, 2) }] };
      case 'gated_action':
        return { content: [{ type: 'text', text: JSON.stringify(withBuild(handleGatedAction(args)), null, 2) }] };
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  });

  return server;
}

// Export handlers for testing
export {
  handleQueryReceipts,
  handleSessionsSince,
  handleSessionsLive,
  handleVerifyChain,
  handleStatus,
  handleGatedAction,
  // Exported so the per-type shaping can be tested against synthetic payloads
  // without standing up a store or a chain.
  summarizeEntry,
  // Exported so the build stamp that rides on every response can be tested
  // without standing up a transport.
  buildStamp,
  withBuild
};

// Export store for testing (allows tests to reset/reload)
export { store };

// Main entry: start stdio server
if (pathToFileURL(process.argv[1]).href === import.meta.url) {
  const server = createMcpServer();
  const transport = new StdioServerTransport();

  await server.connect(transport);
  // Server runs until stdio closes
}
