/**
 * src/views/chapters.js
 *
 * The chapters view: what happened, grouped the way a reader thinks.
 * Session first, then chapter, where a chapter is one operator prompt and
 * everything the agent did in response to it.
 *
 * WHY THIS EXISTS
 *   The chain answers "which sessions ran and what did each touch". It has
 *   no per-turn rows at all, so it cannot answer "what was the third thing I
 *   asked for, and what did that one touch". The Codex app shows exactly that
 *   list per turn. Lotor, as the witness, should be the thing that produces it
 *   across runtimes, and should say plainly which parts of it are witnessed.
 *
 * WHERE THE DATA COMES FROM, AND WHAT THAT MEANS
 *   Chapters are derived from TRANSCRIPTS on disk, not from the chain. For a
 *   Claude Code session the chain's `session-open` row carries the transcript
 *   path and the session receipt carries `transcriptHash`, so the transcript
 *   can be located and checked against what the receipt bound. For a Codex
 *   session there is no chain row at all: the rollout file is read from disk
 *   and nothing attests it. Both facts are printed in the report's own output.
 *
 * WHAT IS DELIBERATELY NOT CARRIED
 *   A chapter title is the first ~80 characters of the operator's own prompt.
 *   Nothing else textual crosses into this view: no assistant text, no tool
 *   parameters beyond the file paths that Edit/Write already put in `touched`.
 *   Receipts carry digests, not content, and this view keeps that discipline
 *   even though it is reading the raw transcript.
 *
 * CLAUDE CODE TRANSCRIPT SHAPE (read 2026-09-07 from a live
 * ~/.claude/projects/<project>/<session>.jsonl, first 30 lines)
 *   - Operator prompts: `type: "user"`, `message.role: "user"`, and
 *     `message.content` is either a string or an array of `{type:"text"}`.
 *   - Tool results: also `message.role: "user"`, but `message.content` is an
 *     array of `{type:"tool_result"}` items. Not a prompt.
 *   - `attachment` rows (hook output, environment, instructions) have no
 *     `message` at all. `queue-operation`, `last-prompt`, `custom-title`,
 *     `atis-latch` rows likewise. All skipped.
 *   - Sub-agent lines carry `isSidechain: true`. Their "user" messages are the
 *     agent prompting itself, not the operator, so they never start a chapter.
 *     Their tool calls are counted into the chapter that was open.
 *   - Timestamps are `timestamp` on real transcripts, `createdAt` on the
 *     repo's fixtures. Either is accepted, `createdAt` first (same rule as
 *     src/parser/index.js entryTimestamp).
 *
 * CODEX ROLLOUT SHAPE (read 2026-09-07 from
 * memory/imports/codex/2026/09/06/rollout-2026-09-06T00-00-21-*.jsonl and
 * rollout-2026-09-06T17-26-02-*.jsonl, redacted to keys and lengths)
 *   Every line is `{ timestamp, ordinal, type, payload }`.
 *   - `session_meta`: payload.session_id / id, cwd, originator, source,
 *     thread_source (cli | vscode | automation | subagent), git.
 *   - `world_state`: payload.state.model names the model.
 *   - `event_msg` with payload.type `task_started` / `task_complete`
 *     bracket a turn and carry `turn_id`. `turn_context` repeats turn_id.
 *   - `response_item` with payload.type `message` and payload.role `user`
 *     is the input side. It is NOT always the operator: the harness injects
 *     AGENTS.md text, plugin recommendations and environment context as user
 *     messages too. They are told apart by
 *     `payload.internal_chat_message_metadata_passthrough.content_item_kinds`,
 *     an array aligned with `payload.content`: operator items are `user.text`
 *     / `user.image`; injected ones are `agents_md.instructions`,
 *     `plugins.recommendations`, `environments.environment_context`,
 *     `goal.internal_context`. A user message is a chapter boundary only if
 *     at least one kind starts with `user.`. When the kinds array is absent
 *     the fallback is: an `input_text` item whose text does not open with
 *     `<` or `# AGENTS.md`.
 *   - `response_item` / `message` / role `assistant`: one assistant turn.
 *   - `response_item` / `function_call` (name, arguments: JSON string) and
 *     `custom_tool_call` (name, input: string) are tool calls. Seen names:
 *     exec_command, exec, apply_patch, spawn_agent, send_message,
 *     automation_update. Outputs come as `function_call_output` /
 *     `custom_tool_call_output`, whose `output` is either a string or an
 *     array of `{text}` chunks (joined with newlines when read). Each
 *     answer carries the call's `call_id`. Shapes seen on real rollouts:
 *     shell and patch tools answer `Exit code: N`; the `exec` tool answers
 *     `Script completed` when its script finished and `Script failed` when
 *     it did not (with a `Script error:` line for the cause).
 *   - Touched paths come from apply_patch bodies: `*** Add File:`,
 *     `*** Update File:`, `*** Delete File:` lines. Codex has no structured
 *     file_path parameter, so this is a text match on the patch header and
 *     is a heuristic, named as such in KNOWN-LIMITS. Patches arrive two
 *     ways: a call named `apply_patch`, or one named `exec` whose input
 *     script contains the patch body. A header sits in one of two shapes,
 *     decided by the character before it: after a real newline (or at the
 *     start of the body) the patch text is raw, so backslashes are literal;
 *     anything else means the header sits inside a JS/JSON string literal,
 *     where `\n` is two characters and a pair of backslashes means one.
 *   - A patch is SETTLED where the rollout states the outcome: an
 *     `apply_patch` answer opening `Exit code: 0` is landed, one opening
 *     `apply_patch verification failed` (or a non-zero exit, or status
 *     `failed`) is refused; an `exec` answer opening `Script completed` is
 *     landed, and one opening `Script failed` whose `Script error:` line is
 *     followed by `apply_patch verification failed` is refused — but only
 *     for a script with exactly one `*** Begin Patch`. Any other exec
 *     failure may have landed the patch already, so those attempts stay
 *     unsettled: listed in `touched`, never in `refused`. A script that
 *     catches its own patch error answers `Script completed` and so reads
 *     as landed.
 *   - Sub-agent rollouts (`thread_source: subagent`) replay the parent's
 *     operator prompts with identical timestamps before their own work. They
 *     chapter the same way; the meta line says they are sub-agents.
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
// Default import only: older Node has no `zstdDecompressSync`, and a named
// import of it would fail to load the module there.
import zlib from 'node:zlib';
import { typeOf, resolveSince } from './since.js';

const TITLE_LEN = 80;

/** Collapse whitespace and cut to the title length. Operator words only. */
function makeTitle(text) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  if (flat.length <= TITLE_LEN) return flat;
  return flat.slice(0, TITLE_LEN - 1).trimEnd() + '…';
}

function newChapter(index, startedAt, title) {
  return {
    index,
    startedAt: startedAt ?? null,
    endedAt: startedAt ?? null,
    title,
    turns: 0,
    toolCalls: 0,
    tools: {},
    touched: [],
    failures: 0
  };
}

function parseLines(jsonlText) {
  return String(jsonlText ?? '')
    .split('\n')
    .filter(l => l.trim())
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

/** Shared accumulator: chapters open on demand, activity lands on the open one. */
function makeBook() {
  const chapters = [];
  let current = null;
  const open = (ts, title) => {
    current = newChapter(chapters.length + 1, ts, title);
    chapters.push(current);
    return current;
  };
  // Activity before any operator prompt (a resumed session, a hook-driven
  // start) still needs a home. It gets an untitled chapter rather than being
  // dropped, because dropped activity is the one thing this view must not do.
  const ensure = ts => current ?? open(ts, null);
  const touch = (ts) => { if (current && ts) current.endedAt = ts; };
  return {
    chapters,
    open,
    turn(ts) { const c = ensure(ts); c.turns++; touch(ts); },
    call(ts, name) {
      const c = ensure(ts);
      c.toolCalls++;
      const key = name || 'unknown';
      c.tools[key] = (c.tools[key] ?? 0) + 1;
      touch(ts);
    },
    path(ts, p) {
      const c = ensure(ts);
      if (p && !c.touched.includes(p)) c.touched.push(p);
      touch(ts);
      return c;
    },
    fail(ts) { const c = ensure(ts); c.failures++; touch(ts); }
  };
}

/**
 * Shared settle bookkeeping, one copy for both runtimes: a file path was
 * attempted, an answer later says how it went, and the mark is per chapter
 * and path. `ok` is sticky within a chapter, the same rule the parser
 * applies: one landed write is a write. `refused` is stamped only on a
 * chapter that has one, in `touched` order, so an unmarked chapter keeps
 * exactly the shape it has always had. The attempt is settled into the
 * chapter where it was made, even if the answer arrives after the next
 * prompt opened a new one.
 */
function makeSettler() {
  const attempts = new Map();
  const settled = new Map(); // chapter -> Map(path -> 'ok' | 'error')
  return {
    remember(id, record) { if (id) attempts.set(id, record); },
    get(id) { return attempts.get(id) ?? null; },
    settle(id, errored) {
      const a = attempts.get(id);
      if (!a) return;
      let m = settled.get(a.chapter);
      if (!m) { m = new Map(); settled.set(a.chapter, m); }
      for (const path of a.paths) {
        if (!errored) m.set(path, 'ok');
        else if (m.get(path) !== 'ok') m.set(path, 'error');
      }
    },
    stamp(chapters) {
      for (const c of chapters) {
        const m = settled.get(c);
        const refused = m ? c.touched.filter(p => m.get(p) === 'error') : [];
        if (refused.length) c.refused = refused;
      }
    }
  };
}

/* ------------------------------------------------------------------ */
/* Claude Code                                                         */
/* ------------------------------------------------------------------ */

const CLAUDE_TS = e => e?.createdAt || e?.timestamp || null;

/**
 * Harness-injected wrappers that ride inside a user message but are not the
 * operator speaking. Stripped before deciding whether any prompt text is left.
 */
const CLAUDE_NOISE = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/g,
  /<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g,
  /<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g,
  /<local-command-stderr>[\s\S]*?<\/local-command-stderr>/g
];

/**
 * @returns {string|null} operator text of a user line, or null if it is not one
 *
 * Exported so src/reasoning decides "is the operator speaking" with the same
 * noise strippers as the chapters view (one copy of the rule, no drift).
 */
export function claudeUserText(entry) {
  const m = entry?.message;
  if (!m || m.role !== 'user') return null;
  let text;
  if (typeof m.content === 'string') {
    text = m.content;
  } else if (Array.isArray(m.content)) {
    const texts = m.content.filter(i => i?.type === 'text' && typeof i.text === 'string');
    if (texts.length === 0) return null; // tool_result-only, or image-only
    text = texts.map(i => i.text).join('\n');
  } else {
    return null;
  }
  for (const re of CLAUDE_NOISE) text = text.replace(re, '');
  return text.trim() === '' ? null : text;
}

const FILE_TOOLS = { Edit: 'file_path', Write: 'file_path', NotebookEdit: 'notebook_path' };

/**
 * @param {string} jsonlText raw Claude Code transcript
 * @returns {Array} chapters
 */
export function chaptersFromClaudeTranscript(jsonlText) {
  const book = makeBook();
  // Limit 76. A file tool's tool_use is an attempt, and the tool_result that
  // answers it says how it went. The settler holds the attempt and marks it
  // ok or error per chapter and path; the settle/refused logic is shared
  // with the Codex side (one copy, no drift).
  const settler = makeSettler();
  for (const e of parseLines(jsonlText)) {
    const msg = e?.message;
    if (!msg) continue;
    const ts = CLAUDE_TS(e);

    if (msg.role === 'user') {
      if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
          if (item?.type === 'tool_result') settler.settle(item.tool_use_id, item.is_error === true);
        }
      }
      if (e.isSidechain !== true) {
        const text = claudeUserText(e);
        if (text !== null) { book.open(ts, makeTitle(text)); continue; }
      }
      if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
          if (item?.type === 'tool_result' && item.is_error === true) book.fail(ts);
        }
      }
      continue;
    }

    if (msg.role === 'assistant') {
      book.turn(ts);
      if (!Array.isArray(msg.content)) continue;
      for (const item of msg.content) {
        if (item?.type !== 'tool_use') continue;
        book.call(ts, item.name);
        const key = FILE_TOOLS[item.name];
        const p = key ? item.input?.[key] : undefined;
        if (typeof p === 'string' && p) {
          const chapter = book.path(ts, p);
          settler.remember(item.id, { chapter, paths: [p] });
        }
      }
    }
  }
  settler.stamp(book.chapters);
  return book.chapters;
}

/* ------------------------------------------------------------------ */
/* Codex                                                               */
/* ------------------------------------------------------------------ */

function codexUserText(payload) {
  const content = Array.isArray(payload?.content) ? payload.content : [];
  const kinds = payload?.internal_chat_message_metadata_passthrough?.content_item_kinds;
  if (Array.isArray(kinds)) {
    if (!kinds.some(k => typeof k === 'string' && k.startsWith('user.'))) return null;
    // Prefer the item the harness itself labelled as operator text.
    for (let i = 0; i < content.length; i++) {
      if (kinds[i] === 'user.text' && typeof content[i]?.text === 'string' && content[i].text.trim()) {
        return content[i].text;
      }
    }
    const any = content.find(c => c?.type === 'input_text' && typeof c.text === 'string' && c.text.trim());
    return any ? any.text : '(image)';
  }
  // No kinds array: fall back to the shape of the text.
  const plain = content.find(c =>
    c?.type === 'input_text' && typeof c.text === 'string' &&
    c.text.trim() !== '' &&
    !c.text.trimStart().startsWith('<') &&
    !c.text.trimStart().startsWith('# AGENTS.md'));
  return plain ? plain.text : null;
}

/**
 * Which shape a patch header sits in is decided by the character immediately
 * before `*** `: at the start of the body or after a real newline the patch
 * is raw text — backslashes are literal and the path runs to the end of the
 * line. Anything else — typically the `n` of an escaped `\n` — means the
 * header sits inside a JS/JSON string literal, where `\n` and `\r` are two
 * characters, a pair of backslashes means one, and the path ends at the
 * next escaped newline, double quote, real newline or the end of the body.
 */
const PATCH_FILE_RAW = /(?<=^|\n)\*\*\* (?:Add|Update|Delete) File: ([^\n]+)/g;
const PATCH_FILE_ESCAPED =
  /(?<!^|\n)\*\*\* (?:Add|Update|Delete) File: ((?:[^\n"\\]|\\\\)+?)(?=\\n|\\r|"|\n|$)/g;

/** The raw text of a tool call: patch bodies live in either field. */
function codexCallBody(payload) {
  return typeof payload.input === 'string'
    ? payload.input
    : (typeof payload.arguments === 'string' ? payload.arguments : '');
}

/** An answer's `output` read as text; anything without text is empty. */
function codexOutputText(output) {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    return output.filter(i => typeof i?.text === 'string').map(i => i.text).join('\n');
  }
  return '';
}

/** Paths named in an apply_patch body, wherever it sits in the call. */
function codexPatchPaths(payload) {
  const raw = codexCallBody(payload);
  if (!raw.includes('*** ')) return [];
  const hits = [];
  for (const m of raw.matchAll(PATCH_FILE_RAW)) hits.push({ i: m.index, p: m[1], esc: false });
  for (const m of raw.matchAll(PATCH_FILE_ESCAPED)) hits.push({ i: m.index, p: m[1], esc: true });
  hits.sort((a, b) => a.i - b.i);
  const out = [];
  for (const h of hits) {
    // Escaped shape: each pair of backslashes is one. Raw shape: reported
    // as written, no unescaping. Paths keep the slashes and case they had.
    const p = (h.esc ? h.p.replace(/\\\\/g, '\\') : h.p).trim();
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * How an answer settles a remembered patch call: 'ok', 'error', or null for
 * unsettled — the rollout never said whether the patch landed.
 */
function codexPatchOutcome(name, patches, text, payload) {
  if (name === 'apply_patch') {
    if (payload.status === 'failed') return 'error';
    const m = /^Exit code:\s*(-?\d+)/.exec(text);
    if (m) return Number(m[1]) === 0 ? 'ok' : 'error';
    if (text.startsWith('apply_patch verification failed')) return 'error';
    return null;
  }
  if (name === 'exec') {
    if (text.startsWith('Script completed')) return 'ok';
    // A script that failed at its patch AND the line after `Script error:`
    // names the refusal, with exactly one patch in the body: that patch is
    // refused. A script that failed for another reason may have landed its
    // patch already (and one that catches its own patch error reads as
    // landed), and with more than one patch some may have landed: unsettled.
    if (patches === 1 && text.startsWith('Script failed')) {
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('Script error:') &&
            lines[i + 1]?.startsWith('apply_patch verification failed')) return 'error';
      }
    }
    return null;
  }
  return null;
}

/**
 * @param {string} jsonlText raw Codex rollout
 * @returns {Array} chapters
 */
export function chaptersFromCodexRollout(jsonlText) {
  const book = makeBook();
  // Limit 76. A patch call whose answer says how it went is settled, the
  // same settle/refused logic the Claude side applies (one copy). The
  // answer carries the call's `call_id`, and its opening text tells landed
  // from refused; anything else stays unsettled and its paths stay in `touched`.
  const settler = makeSettler();
  for (const o of parseLines(jsonlText)) {
    if (o?.type !== 'response_item') continue;
    const p = o.payload || {};
    const ts = o.timestamp || null;
    switch (p.type) {
      case 'message':
        if (p.role === 'user') {
          const text = codexUserText(p);
          if (text !== null) book.open(ts, makeTitle(text));
        } else if (p.role === 'assistant') {
          book.turn(ts);
        }
        break;
      case 'function_call':
      case 'custom_tool_call': {
        book.call(ts, p.name);
        let chapter = null;
        const paths = codexPatchPaths(p);
        for (const path of paths) chapter = book.path(ts, path);
        if (chapter && p.call_id) {
          // A patch attempt carries its chapter, its paths, its tool name
          // and how many discrete patches the body held (the exec settle
          // rule only trusts a one-patch script).
          const body = codexCallBody(p);
          settler.remember(p.call_id, {
            chapter, paths, name: p.name,
            patches: (body.match(/\*\*\* Begin Patch/g) || []).length
          });
        }
        break;
      }
      case 'function_call_output':
      case 'custom_tool_call_output': {
        // Failures: one per answer that ran, whatever the shape.
        const text = codexOutputText(p.output);
        const m = /^Exit code:\s*(-?\d+)/.exec(text);
        if ((m && Number(m[1]) !== 0) ||
            text.startsWith('Script failed') ||
            text.startsWith('apply_patch verification failed') ||
            p.status === 'failed') book.fail(ts);
        const attempt = settler.get(p.call_id);
        if (attempt) {
          const outcome = codexPatchOutcome(attempt.name, attempt.patches, text, p);
          if (outcome) settler.settle(p.call_id, outcome === 'error');
        }
        break;
      }
      default:
        break;
    }
  }
  settler.stamp(book.chapters);
  return book.chapters;
}

/** Session-level facts from a rollout, for the report header. Metadata only. */
export function codexRolloutMeta(jsonlText) {
  const meta = {
    sessionId: null, cwd: null, model: null, originator: null,
    source: null, threadSource: null, startedAt: null, endedAt: null
  };
  for (const o of parseLines(jsonlText)) {
    if (o?.timestamp) {
      if (!meta.startedAt) meta.startedAt = o.timestamp;
      meta.endedAt = o.timestamp;
    }
    const p = o?.payload || {};
    if (o?.type === 'session_meta') {
      meta.sessionId = p.session_id ?? p.id ?? null;
      meta.cwd = p.cwd ?? null;
      meta.originator = p.originator ?? null;
      meta.source = p.source ?? null;
      meta.threadSource = p.thread_source ?? null;
    } else if (o?.type === 'world_state' && !meta.model) {
      meta.model = p.state?.model ?? null;
    }
  }
  return meta;
}

/* ------------------------------------------------------------------ */
/* Binding                                                             */
/* ------------------------------------------------------------------ */

export const CHAPTERS_SCHEMA = 'chapters/1';

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const sorted = {};
  for (const k of Object.keys(value).sort()) sorted[k] = canonicalize(value[k]);
  return sorted;
}

/**
 * The canonical text a receipt would bind: the chapter list with every
 * title removed, keys sorted at every depth, arrays in order. Titles are
 * operator words and never enter the chain; everything else in a chapter
 * is counts, timestamps and paths, which `touched` already puts there.
 *
 * `refused` is removed too. chapters/1 digests are already on the chain and
 * were taken without it, so including it would make every old receipt with a
 * refused write read DOES NOT match. The marks are bound only through the
 * transcript hash, not through this digest.
 */
export function chaptersCanonical(chapters) {
  const rows = (Array.isArray(chapters) ? chapters : []).map(c => {
    const { title, refused, ...rest } = c;
    return canonicalize(rest);
  });
  return JSON.stringify(rows);
}

/**
 * `{ schema, count, digest }`, same shape as the thoughts binding that
 * src/ingest/index.js writes into `cost.thoughts`. This is what the queued
 * proposal (proposals/chapters-witness-2026-09-07.md) would put on the
 * session receipt. Exported now so the view can verify it once it lands.
 */
export function chaptersBinding(chapters) {
  const text = chaptersCanonical(chapters);
  return {
    schema: CHAPTERS_SCHEMA,
    count: Array.isArray(chapters) ? chapters.length : 0,
    digest: crypto.createHash('sha256').update(text, 'utf8').digest('hex')
  };
}

/* ------------------------------------------------------------------ */
/* Report                                                              */
/* ------------------------------------------------------------------ */

const CODEX_CAVEAT =
  'Codex rollouts are read from disk and are not attested by the chain. ' +
  'No session-open, no receipt, no transcript hash: nothing here is witnessed.';

const isoToMs = iso => {
  const n = Date.parse(iso ?? '');
  return Number.isNaN(n) ? null : n;
};

function readFileSafe(p) {
  try { return fs.readFileSync(p); } catch { return null; }
}

// The zstd magic, first four bytes of every zstd frame.
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * Walk RFC 8878 frame structure and slice out each complete zstd frame.
 * Node's zstdDecompressSync will not do this alone: on a cut file it returns
 * the partial bytes with no error, and on two frames back to back it returns
 * only the first. Codex's files carry no checksum and some no content size,
 * so the only honest whole-file check is to walk the blocks ourselves.
 * @param {Buffer} bytes
 * @returns {Array<Buffer>|null} one subarray per complete frame, or null if
 *   the bytes are not exactly a run of one or more complete frames
 */
function zstdFrames(bytes) {
  const frames = [];
  let pos = 0;
  while (pos < bytes.length) {
    const start = pos;
    // 5 bytes minimum: the magic, then the frame header descriptor.
    if (pos + 5 > bytes.length) return null;
    if (!bytes.subarray(pos, pos + 4).equals(ZSTD_MAGIC)) return null;
    const d = bytes[pos + 4];
    const single = (d >> 5) & 1;
    const fcs = d >> 6;
    const checksum = (d >> 2) & 1;
    // Magic and descriptor, a window byte unless single-segment, the
    // dictionary id, then the content size. Size flag 0 means one byte when
    // single-segment and no field at all otherwise.
    pos += 5 + (single ? 0 : 1) + [0, 1, 2, 4][d & 3] + (fcs === 0 ? single : [0, 2, 4, 8][fcs]);
    for (;;) {
      // Block header: 3 bytes. A read past the end throws, so bound first.
      if (pos + 3 > bytes.length) return null;
      const h = bytes.readUIntLE(pos, 3);
      pos += 3;
      const last = h & 1;
      const type = (h >> 1) & 3;
      const size = h >> 3;
      if (type === 3) return null; // reserved
      pos += type === 1 ? 1 : size; // an RLE block stores one byte
      if (pos > bytes.length) return null;
      if (last) break;
    }
    if (checksum) {
      pos += 4;
      if (pos > bytes.length) return null;
    }
    frames.push(bytes.subarray(start, pos));
  }
  return frames;
}

/**
 * Read transcript bytes as text, decompressing zstd frames when any are
 * detected by content. Codex compresses old rollouts to *.jsonl.zst; a plain
 * toString('utf8') on those yields garbage, so the reason names that instead
 * of the session reading as one with no chapters.
 * @param {Buffer} bytes
 * @returns {{ text: string|null, reason: string|null }}
 */
function transcriptText(bytes) {
  // Detect by the magic bytes, not the file name: a compressed file can sit
  // under a .jsonl name and a plain one under .zst.
  if (!bytes.subarray(0, 4).equals(ZSTD_MAGIC)) {
    return { text: bytes.toString('utf8'), reason: null };
  }
  if (typeof zlib.zstdDecompressSync !== 'function') {
    return { text: null, reason: 'transcript is zstd-compressed and this Node version cannot read it' };
  }
  try {
    // The frame walk exists because Node returns a partial result without an
    // error on a truncated or multi-frame file, losing both silently.
    const frames = zstdFrames(bytes);
    if (frames === null) {
      return { text: null, reason: 'transcript is zstd-compressed and could not be decompressed' };
    }
    const parts = frames.map(frame => zlib.zstdDecompressSync(frame));
    // One toString on the whole: a character can be split across frames.
    return { text: Buffer.concat(parts).toString('utf8'), reason: null };
  } catch {
    return { text: null, reason: 'transcript is zstd-compressed and could not be decompressed' };
  }
}

/**
 * Build the report.
 *
 * @param {Array}  entries chain entries, oldest first
 * @param {object} opts
 * @param {number|string|{seq:number}} [opts.since]
 * @param {string} [opts.sessionId]        only this session
 * @param {Array<{runtime:string,path:string}>} [opts.extraTranscripts]
 *        transcripts not on the chain (Codex rollouts). Reported unwitnessed.
 */
export function chaptersReport(entries, opts = {}) {
  const all = Array.isArray(entries) ? entries : [];
  const sinceTs = resolveSince(opts.since, all);
  const rows = sinceTs === null ? all : all.filter(e => e.timestamp >= sinceTs);

  const sessions = new Map();
  const ensure = id => {
    if (!sessions.has(id)) {
      sessions.set(id, {
        sessionId: id, runtime: 'claude-code',
        opened: null, closed: null, source: null, cwd: null, model: null,
        transcriptPath: null, receiptSeq: null, receiptCounts: null,
        transcriptHash: null, chaptersBinding: null,
        witnessed: false, transcriptHashMatches: null, chaptersDigestMatches: null,
        chapters: null, reason: null, caveats: []
      });
    }
    return sessions.get(id);
  };

  for (const e of rows) {
    const p = e.payload || {};
    const t = typeOf(p);
    if (t === 'session-open') {
      if (!p.sessionId) continue;
      const s = ensure(p.sessionId);
      if (s.opened === null) {
        s.opened = e.timestamp;
        s.source = p.source ?? null;
        s.cwd = p.cwd ?? null;
      }
      // A resume re-opens with the same path; the latest open is the one
      // that still points at a file if the harness ever moved it.
      if (typeof p.transcriptPath === 'string' && p.transcriptPath) s.transcriptPath = p.transcriptPath;
    } else if (t === 'session') {
      const id = p.session?.id;
      if (!id) continue;
      const s = ensure(id);
      s.closed = e.timestamp;
      s.receiptSeq = e.seq;
      s.witnessed = true;
      s.model = p.session?.model ?? s.model;
      s.receiptCounts = p.counts ?? s.receiptCounts;
      if (typeof p.transcriptHash === 'string') s.transcriptHash = p.transcriptHash;
      // Not written by anything today. Read so the view verifies it the day
      // the queued proposal lands, without a second change here.
      if (p.chapters && typeof p.chapters.digest === 'string') s.chaptersBinding = p.chapters;
    }
  }

  let list = [...sessions.values()];
  if (opts.sessionId) list = list.filter(s => s.sessionId === opts.sessionId);

  for (const s of list) {
    if (!s.transcriptPath) {
      s.reason = 'no transcriptPath on any session-open row';
      continue;
    }
    const bytes = readFileSafe(s.transcriptPath);
    if (bytes === null) {
      s.reason = 'transcript not found on disk';
      continue;
    }
    s.chapters = chaptersFromClaudeTranscript(bytes.toString('utf8'));
    if (s.transcriptHash) {
      // Same bytes-first rule as bin/hook-session-end: hash the file, not
      // a string round-trip. A mismatch usually means the transcript kept
      // growing after the receipt was written (a resumed session), so it is
      // reported, not treated as tampering.
      const now = crypto.createHash('sha256').update(bytes).digest('hex');
      s.transcriptHashMatches = now === s.transcriptHash;
    }
    if (s.chaptersBinding) {
      s.chaptersDigestMatches = chaptersBinding(s.chapters).digest === s.chaptersBinding.digest;
    }
    if (!s.witnessed) s.caveats.push('no session receipt on the chain for this session; chapters are unwitnessed');
    else if (s.transcriptHashMatches === false) s.caveats.push('transcript bytes differ from what the receipt bound; chapters after the receipt are unwitnessed');
  }

  const extra = [];
  for (const x of Array.isArray(opts.extraTranscripts) ? opts.extraTranscripts : []) {
    if (!x || typeof x.path !== 'string') continue;
    const rec = {
      sessionId: null, runtime: x.runtime ?? 'unknown',
      opened: null, closed: null, source: null, cwd: null, model: null,
      transcriptPath: x.path, receiptSeq: null, receiptCounts: null,
      transcriptHash: null, chaptersBinding: null,
      witnessed: false, transcriptHashMatches: null, chaptersDigestMatches: null,
      chapters: null, reason: null, caveats: []
    };
    const bytes = readFileSafe(x.path);
    if (bytes === null) {
      rec.reason = 'transcript not found on disk';
      extra.push(rec);
      continue;
    }
    const { text, reason } = transcriptText(bytes);
    if (text === null) {
      rec.reason = reason;
      extra.push(rec);
      continue;
    }
    if (rec.runtime === 'codex') {
      const meta = codexRolloutMeta(text);
      rec.sessionId = meta.sessionId;
      rec.cwd = meta.cwd;
      rec.model = meta.model;
      rec.source = meta.threadSource ? `${meta.originator ?? 'codex'}/${meta.threadSource}` : meta.originator;
      rec.opened = isoToMs(meta.startedAt);
      rec.closed = isoToMs(meta.endedAt);
      rec.chapters = chaptersFromCodexRollout(text);
      rec.caveats.push(CODEX_CAVEAT);
    } else if (rec.runtime === 'claude-code') {
      rec.chapters = chaptersFromClaudeTranscript(text);
      rec.caveats.push('read from disk, not located through the chain; unwitnessed');
    } else {
      rec.reason = `unknown runtime "${rec.runtime}"`;
    }
    if (sinceTs !== null && rec.opened !== null && rec.opened < sinceTs) continue;
    if (opts.sessionId && rec.sessionId !== opts.sessionId) continue;
    extra.push(rec);
  }

  const out = [...list, ...extra];
  out.sort((a, b) => (a.opened ?? a.closed ?? 0) - (b.opened ?? b.closed ?? 0));

  return {
    window: {
      from: sinceTs,
      to: rows.length ? rows[rows.length - 1].timestamp : null,
      entryCount: rows.length
    },
    sessions: out,
    caveats: [
      'Intent is not recorded. A chapter shows which tools ran and which files were named, never why.',
      'A file count includes attempts. A refused file is one whose every answered write in that chapter came back as an error. Codex patches are settled only where the rollout states the outcome, and a Codex script that catches its own patch error reads as landed.',
      'A chapter title is the operator\'s own words, quoted. It is not a claim about what was done.',
      'Chapters come from transcripts on disk, not from the chain. The chain witnesses the session receipt, not this list.',
      'Codex sessions are not on the chain at all. Their chapters are unattested.',
      'Capture is self-attested. A session with no chapters means nothing was recorded, not that nothing happened.'
    ]
  };
}

/* ------------------------------------------------------------------ */
/* Render                                                              */
/* ------------------------------------------------------------------ */

const stamp = ms =>
  ms === null || ms === undefined ? '—' : new Date(ms).toLocaleString();

const hhmm = iso => {
  const ms = typeof iso === 'number' ? iso : isoToMs(iso);
  if (ms === null) return '--:--';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/** Human-readable render. Same plain style as renderSince. */
export function renderChapters(report) {
  const L = [];
  const w = report.window;

  L.push('');
  L.push('CHAPTERS: WHAT WAS ASKED, SESSION BY SESSION');
  L.push('='.repeat(66));
  L.push(`  window        ${stamp(w.from)}  ->  ${stamp(w.to)}`);
  L.push(`  chain rows    ${w.entryCount}`);
  L.push(`  sessions      ${report.sessions.length}`);
  L.push('');

  if (report.sessions.length === 0) {
    L.push('  No session in this window.');
    L.push('  That means nothing was RECORDED. It does not mean nothing ran.');
    L.push('');
  }

  for (const s of report.sessions) {
    L.push(`  ${s.sessionId ?? '(no session id)'}`);
    L.push(`    runtime     ${s.runtime}${s.source ? `  (${s.source})` : ''}`);
    if (s.model) L.push(`    model       ${s.model}`);
    L.push(`    opened      ${stamp(s.opened)}`);
    if (s.cwd) L.push(`    cwd         ${s.cwd}`);
    let wit = s.witnessed ? `yes  (receipt seq ${s.receiptSeq})` : 'NO';
    if (s.transcriptHashMatches === true) wit += ', transcript hash matches';
    else if (s.transcriptHashMatches === false) wit += ', transcript hash DOES NOT match';
    if (s.chaptersDigestMatches === true) wit += ', chapter digest matches';
    else if (s.chaptersDigestMatches === false) wit += ', chapter digest DOES NOT match';
    else if (s.witnessed) wit += ' (receipt binds the session, not the chapter list)';
    L.push(`    witnessed   ${wit}`);
    if (s.chapters === null) {
      L.push(`    chapters    none: ${s.reason ?? 'unknown reason'}`);
    } else if (s.chapters.length === 0) {
      L.push('    chapters    none recorded in the transcript');
    } else {
      for (const c of s.chapters) {
        const files = c.touched.length;
        const refused = c.refused?.length ?? 0;
        const title = c.title === null ? '(no prompt recorded)' : `"${c.title}"`;
        const tail = `(${c.toolCalls} tool call${c.toolCalls === 1 ? '' : 's'}, ${files} file${files === 1 ? '' : 's'}${refused ? `, ${refused} refused` : ''}${c.failures ? `, ${c.failures} failed` : ''})`;
        L.push(`    #${String(c.index).padEnd(3)} ${hhmm(c.startedAt)}  ${title}  ${tail}`);
      }
    }
    for (const c of s.caveats) L.push(`    note        ${c}`);
    L.push('');
  }

  L.push('  WHAT THIS DOES NOT TELL YOU');
  for (const c of report.caveats) L.push(`    - ${c}`);
  L.push('');

  return L.join('\n');
}
