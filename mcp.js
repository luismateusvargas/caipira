#!/usr/bin/env node
// caipira/mcp.js — stdio MCP server with embedding-powered search
// Loads @xenova/transformers lazily. Backfills embeddings on idle.
// Tools: see tools/list below

const path = require('path');
const os = require('os');
const fs = require('fs');
const { logError } = require('./errors');
const { version } = require('./package.json');

let MemoryStore, redactPrivate, ensureWorkspace, openWorkspaceDb, machineId, listWorkspaces, canonicalKey;
let FactStore, searchWorkspaces, syncWorkspaceAst, updateFileAst, searchSymbols, inspectSymbol, symbolSource;
let moduleFailure = null;
try {
  ({ MemoryStore, redactPrivate } = require('./store'));
  ({ ensureWorkspace, openWorkspaceDb, machineId, listWorkspaces, canonicalKey } = require('./workspace'));
  ({ FactStore, searchWorkspaces, MAX_RULE_CHARS } = require('./facts'));
  ({ syncWorkspaceAst, updateFileAst, searchSymbols, inspectSymbol, symbolSource } = require('./ast'));
  // Force the lazy native binding load inside this guarded startup boundary.
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch (error) {
  moduleFailure = error;
  journal('load modules', error);
}

function journal(operation, error, payload) {
  logError({ component: 'mcp', operation, error, payload });
}

let embedderPromise = null;
let backfillTimer = null;

// ── workspace-scoped fact access ──
//
// The MCP server runs as its own process with no SessionStart hook of its own,
// so it provisions the workspace itself rather than assuming a hook got there
// first. Connections are cached per workspace: resolving is cheap, opening is not.
const factConnections = new Map();

// `caipira prune --apply` can delete a workspace database under a running
// server, and ensureWorkspace() then provisions a fresh file at the same path.
// A cached handle would keep reading and writing the unlinked file, so each
// cache entry remembers which file it opened and is dropped once that changes.
function fileIdentity(dbFile) {
  try { return fs.statSync(dbFile).ino; } catch { return null; }
}

function isStale(entry, dbFile) {
  const identity = fileIdentity(dbFile);
  return identity === null || identity !== entry.identity;
}

function factsFor(cwd) {
  const workspace = ensureWorkspace(cwd || process.cwd());
  let entry = factConnections.get(workspace.dbFile);
  if (entry && isStale(entry, workspace.dbFile)) {
    try { entry.db.close(); } catch {}
    factConnections.delete(workspace.dbFile);
    entry = null;
  }
  if (!entry) {
    const db = openWorkspaceDb(workspace.dbFile);
    entry = {
      db, identity: fileIdentity(workspace.dbFile),
      store: new FactStore(db, { machine: machineId(), agent: 'mcp', root: workspace.root })
    };
    factConnections.set(workspace.dbFile, entry);
  }
  return { workspace, facts: entry.store };
}

function closeFactConnections() {
  for (const entry of factConnections.values()) {
    try { entry.db.close(); } catch {}
  }
  factConnections.clear();
}

// Observations live in the same per-workspace database the hooks write to.
// A bare MemoryStore() would open the legacy data.db instead, which the hooks
// no longer touch — search and backfill would then see an empty corpus.
const memoryStores = new Map();

function memoryAt(dbFile) {
  let entry = memoryStores.get(dbFile);
  if (entry && isStale(entry, dbFile)) {
    try { entry.memory.close(); } catch {}
    memoryStores.delete(dbFile);
    entry = null;
  }
  if (!entry) {
    const memory = new MemoryStore({ dbPath: dbFile });
    entry = { memory, identity: fileIdentity(dbFile) };
    memoryStores.set(dbFile, entry);
  }
  return entry.memory;
}

function memoryFor(cwd) {
  return memoryAt(ensureWorkspace(cwd || process.cwd()).dbFile);
}

function closeMemoryStores() {
  for (const entry of memoryStores.values()) {
    try { entry.memory.close(); } catch {}
  }
  memoryStores.clear();
}

function closeAll() {
  closeMemoryStores();
  closeFactConnections();
}

// Before every symbol answer: shell commands, git and other agents change files
// without a hook, and a long session would hand out old line ranges. Unchanged
// files cost one stat each, about 12 ms for 800 files.
function ensureAstIndex(workspace) {
  syncWorkspaceAst(workspace.root, workspace.dbFile);
}

function resolveSymbolEvidence(workspace, db, selectors) {
  const resolved = [];
  for (const selector of selectors) {
    if (!nonEmptyString(selector)) throw new Error('evidence_symbols must contain non-empty strings');
    const split = selector.indexOf('::');
    const line = selector.match(/^(.+):(\d+)$/);
    const relPath = split > 0 ? selector.slice(0, split) : line ? line[1] : null;
    if (!relPath || path.isAbsolute(relPath) || relPath.split(/[\\/]/).includes('..')) {
      throw new Error(`evidence symbol needs a workspace-relative source path: ${selector}`);
    }
    const absolute = path.resolve(workspace.root, relPath);
    updateFileAst(workspace.root, workspace.dbFile, absolute);
    const found = inspectSymbol(db, selector);
    if (!found || found.symbol.path !== relPath.replace(/\\/g, '/')) {
      throw new Error(`symbol not found: ${selector}`);
    }
    resolved.push({ path: found.symbol.path, qualifiedName: found.symbol.qualified_name,
      signatureHash: found.symbol.signature_hash });
  }
  return [...new Map(resolved.map(symbol =>
    [`${symbol.path}::${symbol.qualifiedName}`, symbol])).values()];
}

const MODEL = 'Xenova/all-MiniLM-L6-v2';
const MODEL_DIM = 384;

// ── Debug traffic log ──
//
// Opt-in only: raw stdio carries prompts and tool output. Lives under
// CAIPIRA_HOME when that is set, so test runs never write into the install.
const DEBUG_TRAFFIC = process.env.CAIPIRA_DEBUG === '1';
const TRAFFIC_LOG = process.env.CAIPIRA_HOME
  ? path.join(path.resolve(process.env.CAIPIRA_HOME), 'logs', 'mcp_traffic.log')
  : path.join(__dirname, 'logs', 'mcp_traffic.log');
const TRAFFIC_LOG_MAX_BYTES = 5 * 1024 * 1024;

function logTraffic(direction, data) {
  if (!DEBUG_TRAFFIC || moduleFailure) return;
  try {
    fs.mkdirSync(path.dirname(TRAFFIC_LOG), { recursive: true });
    let size = 0;
    try { size = fs.statSync(TRAFFIC_LOG).size; } catch {}
    if (size >= TRAFFIC_LOG_MAX_BYTES) fs.renameSync(TRAFFIC_LOG, `${TRAFFIC_LOG}.1`);
    fs.appendFileSync(TRAFFIC_LOG, `[${new Date().toISOString()}] ${direction}: ${redactPrivate(String(data))}\n`);
  } catch (e) {
    // Diagnostics must never take the server down with them.
    journal('traffic log', e);
    console.error('[caipira] traffic log write failed:', e.message);
  }
}

// ── Embedder (lazy, cached) ──

// The bundled model ships next to this file; ~/.caipira/models is the
// fallback for a checkout run without one.
function modelDirectory() {
  if (process.env.CAIPIRA_MODEL_PATH) return path.resolve(process.env.CAIPIRA_MODEL_PATH);
  const bundled = path.join(__dirname, 'models');
  return fs.existsSync(bundled) ? bundled : path.join(os.homedir(), '.caipira', 'models');
}

// Concurrent first requests share one pipeline load rather than racing to
// load the model several times. A failed load is forgotten so a later call
// can retry it.
function getEmbedder() {
  if (!embedderPromise) {
    embedderPromise = loadEmbedder().catch(error => {
      journal('load embedder', error);
      embedderPromise = null;
      throw error;
    });
  }
  return embedderPromise;
}

async function loadEmbedder() {
  const transformers = require('@xenova/transformers');
  const directory = modelDirectory();
  transformers.env.localModelPath = directory;
  transformers.env.cacheDir = directory;
  transformers.env.allowLocalModels = true;
  transformers.env.allowRemoteModels = false;
  transformers.env.useFS = true;
  transformers.env.useFSCache = true;
  const extractor = await transformers.pipeline('feature-extraction', MODEL, { quantized: true });

  console.error('[caipira] embedder loaded:', MODEL);
  return {
    model: MODEL,
    dim: MODEL_DIM,
    embed: async (text) => {
      const out = await extractor(text, { pooling: 'mean', normalize: true });
      return new Float32Array(out.data);
    }
  };
}

// ── Backfill ──

const BACKFILL_BATCH = 50;

// Every registered workspace is backfilled, not just the one this server was
// started in: hooks from any client write to any workspace, and a workspace
// nobody has searched yet should still be ready when someone does.
async function backfillMissing() {
  if (moduleFailure) return;
  let count = 0;
  let more = false;
  for (const row of listWorkspaces()) {
    if (!fs.existsSync(row.db_file)) continue;
    let memory;
    try {
      memory = memoryAt(row.db_file);
    } catch (e) {
      journal('open backfill workspace', e);
      console.error('[caipira] backfill skipped', row.db_file, ':', e.message);
      continue;
    }
    const missing = memory.observationsMissingEmbeddings(BACKFILL_BATCH, MODEL);
    if (missing.length === 0) continue;
    if (missing.length === BACKFILL_BATCH) more = true;

    const emb = await getEmbedder();
    for (const obs of missing) {
      try {
        const vec = await emb.embed(obs.content);
        memory.putEmbedding(obs.id, MODEL, vec);
        count++;
      } catch (e) {
        journal('embed observation', e);
        console.error('[caipira] embed failed for obs', obs.id, ':', e.message);
      }
    }
  }
  if (count > 0) console.error(`[caipira] backfilled ${count} embeddings`);
  // A full batch means there is likely more; keep going without waiting for
  // the next request to come in.
  if (more) scheduleBackfill();
}

function scheduleBackfill() {
  if (backfillTimer) clearTimeout(backfillTimer);
  backfillTimer = setTimeout(() => {
    backfillMissing().catch(e => {
      journal('backfill', e);
      console.error('[caipira] backfill error:', e.message);
    });
  }, 5000); // 5s after last activity
}

// ── MCP protocol ──

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

process.stdin.setEncoding('utf8');
let buf = '';
process.stdin.on('data', chunk => {
  buf += chunk;
  const lines = buf.split('\n');
  buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    logTraffic('IN', line);
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      journal('parse request', e);
      logTraffic('IN-ERR', e.message);
      respondError(null, -32700, 'Parse error: ' + e.message);
      continue;
    }
    if (!isPlainObject(msg) || typeof msg.method !== 'string') {
      respondError(isPlainObject(msg) && msg.id !== undefined ? msg.id : null, -32600, 'Invalid Request');
      continue;
    }
    // handle() is async: without this a throw inside it is an unhandled
    // rejection, which takes the whole server down.
    handle(msg).catch(err => {
      journal(msg.method, err, msg);
      respondError(msg.id ?? null, -32603, err.message);
    });
  }
});

// JSON-RPC 2.0: notifications (no id) are never replied to.
function send(id, body) {
  if (id === undefined) return;
  const payload = JSON.stringify({ jsonrpc: '2.0', id, ...body });
  logTraffic('OUT', payload);
  process.stdout.write(payload + '\n');
}

function respond(id, result) {
  send(id, { result });
}

function respondError(id, code, message) {
  send(id, { error: { code, message } });
}

async function handle(msg) {
  const { id, method, params } = msg;
  scheduleBackfill();

  // JSON-RPC 2.0: Notifications have no id and MUST NOT be replied to
  if (id === undefined) {
    return;
  }

  switch (method) {
    case 'ping':
      respond(id, {});
      break;

    // server/discover belongs to MCP 2026-07-28. It must stay an unknown method
    // here: that error is what sends newer clients back to initialize.
    case 'initialize':
      respond(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'caipira', version },
        instructions: 'Caipira is the memory and map of this workspace, shared by all agents. Before a task or question: search_facts. To find code or a document section: workspace_symbols, then inspect_symbol, which returns its source, callers and facts. When something is settled: record_fact; when a fact is wrong: update_fact. When the user says how things must be done: record_rule. When you learn something about them or their plans: record_memory. When work stays unfinished: record_handoff. After a pull or large edit: check_drift. At the end: retro. History of earlier sessions: search, get_observations, list_sessions, timeline. Other projects: list_workspaces.'
      });
      break;

    case 'notifications/initialized':
      break;

    case 'tools/list':
      respond(id, {
        tools: [
          {
            name: 'search',
            description: 'Search what happened in earlier sessions of every agent here: prompts, tool calls, final messages. Use it when search_facts has no answer, e.g. "was this tried before", "what did the last session finish", "when did this break". Returns snippets with ids; pass the useful ids to get_observations for the full text. All words must match, so give 1-3 specific keywords. not_shown is the number of matches the limit left out.',
            inputSchema: {
              type: 'object',
              properties: {
                query: { type: 'string', description: 'Search terms. Multi-word = AND (all must match). Falls back to OR substring search when no FTS5 hits. Prefer 1-3 keywords for best results.' },
                limit: { type: 'number', description: 'Max results (default 10)', default: 10 },
                cwd: { type: 'string', description: 'Workspace path (defaults to the server working directory)' }
              },
              required: ['query']
            }
          },
          {
            name: 'get_observations',
            description: 'The full text of observations found by search or timeline, by id. Use it when a snippet looks relevant but is cut. expand=true turns the stored abbreviations back into plain words.',
            inputSchema: {
              type: 'object',
              properties: {
                ids: { type: 'array', items: { type: 'number' }, description: 'Observation IDs to retrieve' },
                expand: { type: 'boolean', description: 'Expand compressed abbreviations (default false)' },
                cwd: { type: 'string', description: 'Workspace path (defaults to the server working directory)' }
              },
              required: ['ids']
            }
          },
          {
            name: 'list_sessions',
            description: 'The most recent sessions here, with client, start time and a summary of the tools, files and symbols each touched. Use it to see who worked last and to get the session id that timeline needs.',
            inputSchema: {
              type: 'object',
              properties: {
                limit: { type: 'number', description: 'Max sessions (default 20)', default: 20 },
                cwd: { type: 'string', description: 'Workspace path (defaults to the server working directory)' }
              }
            }
          },
          {
            name: 'timeline',
            description: 'What one session did, step by step. Use it to continue interrupted work or to find where a session went wrong. The session id comes from list_sessions or a search result.',
            inputSchema: {
              type: 'object',
              properties: {
                session_id: { type: 'string', description: 'Session ID' },
                limit: { type: 'number', description: 'Max results (default 20)', default: 20 },
                cwd: { type: 'string', description: 'Workspace path (defaults to the server working directory)' }
              },
              required: ['session_id']
            }
          },
          {
            name: 'record_fact',
            description: 'Record a durable fact about this workspace the moment it is settled, without being asked: the cause of an error that took more than one try; a command, order or setting that must be a certain way; a choice between options and why; and where a part of the project stands. An order from the user goes in record_rule, what you learn about them in record_memory, unfinished work in record_handoff. Test: would the next agent lose time without it? Skip what the code, git log or an existing fact already says; if search_facts shows one that covers it, use update_fact. If a skill, instruction or script should change so it cannot happen again, name that in `improves`. For a fact about one function or one document section, prefer `evidence_symbols` to `evidence`, so other edits in that file do not flag it. List the files the fact came from in `evidence` — caipira fingerprints them, so a later session can trust the fact without opening them, and is told to re-read exactly the ones that changed. Body is stored verbatim.',
            inputSchema: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: ['decision', 'constraint', 'preference', 'status', 'gotcha'], description: 'decision = a choice made; constraint = a limit of the code or a service that must be respected; preference = use record_rule or record_memory instead; status = current state of a part of the project (expires); gotcha = a trap to avoid' },
                title: { type: 'string', description: 'Short handle, a few words' },
                body: { type: 'string', description: 'The full statement, including the reasoning. Stored verbatim, except that the inside of <private>...</private> is replaced by "redacted".' },
                summary: { type: 'string', description: 'One line. This is what gets injected into future sessions, so make it self-contained.' },
                evidence: { type: 'array', items: { type: 'string' }, description: 'Absolute paths of files this fact was derived from' },
                evidence_ranges: { type: 'array', items: { type: 'object', properties: {
                  path: { type: 'string', description: 'Absolute source file path' },
                  start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 }
                }, required: ['path', 'start_line', 'end_line'] },
                description: 'Inclusive source line ranges linked to a fact' },
                evidence_symbols: { type: 'array', items: { type: 'string' }, description: 'Workspace-relative path::qualified_name or path:line, e.g. "src/store.ts::UserStore.add" or "docs/plan.md::Parts > Part 3"' },
                scope: { type: 'string', description: 'Optional sub-path this fact applies to' },
                confidence: { type: 'number', description: '0..1, default 1.0' },
                ttl_days: { type: 'number', description: 'Re-verify after this many days. Defaults to 14 for status, none otherwise.' },
                supersedes: { type: 'number', description: 'Fact id this replaces. The old fact is kept and marked superseded.' },
                improves: { type: 'string', description: 'Absolute path of the skill, instruction file or script this lesson should change, or the MCP tool or command it is about. retro lists the lesson until update_fact sets improved.' },
                session_id: { type: 'string', description: 'Session the fact came from, if known' },
                cwd: { type: 'string', description: 'Workspace path (defaults to the server working directory)' }
              },
              required: ['kind', 'title', 'body']
            }
          },
          {
            name: 'record_rule',
            description: 'Record an order of the user that every agent must obey in this workspace, such as "never commit", "comments are in English", "code is only in Python", "textures are made in Substance Painter". Every rule is sent in full to every agent at every session start, so record one only when the user said it or confirmed it, for more than the task at hand; signs are always, never, only, from now on, use X for Y, or a correction of how you worked. Do it at once, unasked. It is a rule if it says what to do or not to do; if it only says what is true (who the user is, a goal, a deadline, where something lives), use record_memory. The same title replaces the rule or memory of that title. Only the user can lift a rule: then update_fact with state=revoked.',
            inputSchema: {
              type: 'object',
              properties: {
                title: { type: 'string', description: 'The rule in 2-5 words, e.g. "never-commit"' },
                summary: { type: 'string', maxLength: MAX_RULE_CHARS, description: 'The complete order in one line that can be obeyed without reading the body, at most ' + MAX_RULE_CHARS + ' characters' },
                body: { type: 'string', description: 'The order, its limits and exceptions, and why: what the user said, and when' },
                cwd: { type: 'string', description: 'Workspace path (defaults to the server working directory)' }
              },
              required: ['title', 'summary', 'body']
            }
          },
          {
            name: 'record_memory',
            description: 'Remember something that is true about the user or their work, for every later session of every agent here. The session start names each memory by title, and a prompt that touches it brings its summary. Use it unasked, the moment you learn it: who the user is, what they know and how they work; a goal, deadline or plan that neither code nor git shows; why they chose something; where something outside the repository lives. If it says what agents must do or not do, it is a rule: use record_rule. If it was learned from the code, use record_fact. Most sessions teach none to three; skip what only this conversation needs. The same title replaces the memory of that title; update_fact corrects one, or removes it with state=revoked.',
            inputSchema: {
              type: 'object',
              properties: {
                title: { type: 'string', description: '2-5 words that someone working on the topic would use, e.g. "launch-video-deadline": the session start shows only this, and prompts are matched against it' },
                summary: { type: 'string', description: 'One self-contained line: what to know' },
                body: { type: 'string', description: 'The memory, then why (what the user said, and when) and how to apply it. Write dates out. Stored verbatim, except the inside of <private>...</private>.' },
                cwd: { type: 'string', description: 'Workspace path (defaults to the server working directory)' }
              },
              required: ['title', 'summary', 'body']
            }
          },
          {
            name: 'record_handoff',
            description: 'Leave unfinished work so that another session or agent can continue it without this conversation; it is shown at the next session start. Use it when you stop with work open, when the context is nearly full, and after each large step of long work. Keep one title per piece of work: the same title replaces the earlier handoff. None for finished work; when the work of a handoff is done, call update_fact with state=revoked.',
            inputSchema: {
              type: 'object',
              properties: {
                title: { type: 'string', description: 'The piece of work, the same every time, e.g. "login rewrite"' },
                summary: { type: 'string', description: 'One line: where it stands and the next step' },
                body: { type: 'string', description: 'The goal; what is done and how it was checked; what is not; the exact next step; files, branch and commit; what failed and why; open questions for the user. Under 1,000 characters it is shown whole.' },
                cwd: { type: 'string', description: 'Workspace path (defaults to the server working directory)' }
              },
              required: ['title', 'summary', 'body']
            }
          },
          {
            name: 'search_facts',
            description: 'Look up what is already settled about this workspace before you search or read code: decisions, constraints, traps others already hit, the user\'s rules, memories and open handoffs. Give 1-3 keywords, such as a type, file or tool name, not a sentence; when no fact has all of them, facts with any of them are returned (match: "any"), so check that those are relevant. A fact without a drift warning can be acted on without re-reading its files. Ranked by trust (relevance x still-true). Prefer this over `search` when you need what was decided rather than what happened. Results carry evidence_status: a fact whose files changed is flagged and ranked down, and evidence_status.unchecked counts symbol evidence that could not be re-read just now, so such a fact is unverified rather than current. Defaults to this workspace; pass scope="all" to search every registered workspace when the current one has no answer and another project likely solved the same problem.',
            inputSchema: {
              type: 'object',
              properties: {
                query: { type: 'string', description: '1-3 keywords, e.g. "UserStore" or "login timeout"' },
                limit: { type: 'number', default: 10, description: 'Most facts to return' },
                include_stale: { type: 'boolean', description: 'Include facts needing review (default true)' },
                scope: {
                  type: 'string',
                  enum: ['workspace', 'all'],
                  description: 'workspace (default) searches only here. "all" searches every registered workspace; each result carries the workspace it came from. Facts from another workspace were settled against a different codebase — treat them as precedent to check, not as settled truth here.'
                },
                cwd: { type: 'string', description: 'Workspace path (defaults to the server working directory)' }
              },
              required: ['query']
            }
          },
          {
            name: 'update_fact',
            description: 'Correct or reaffirm a fact. When what you see contradicts a fact, correct it at once. When a fact is flagged NEEDS REVIEW and you have checked that it still holds, set state=active. When a lesson from retro has been worked in, set improved=true. Use state=revoked when a fact is no longer true and nothing replaces it; use record_fact with `supersedes` when something does.',
            inputSchema: {
              type: 'object',
              properties: {
                id: { type: 'number', description: 'Fact id, from search_facts, retro or inspect_symbol' },
                kind: { type: 'string', enum: ['decision', 'constraint', 'preference', 'status', 'gotcha', 'rule', 'memory'], description: 'As in record_fact; rule or memory to move an entry between record_rule and record_memory' },
                title: { type: 'string', description: 'Short handle, a few words' },
                body: { type: 'string', description: 'The full corrected statement; replaces the old one' },
                summary: { type: 'string', description: 'The one line future sessions see' },
                scope: { type: 'string', description: 'Sub-path this fact applies to' },
                evidence: { type: 'array', items: { type: 'string' }, description: 'Replaces this machine\'s evidence files; each is re-fingerprinted' },
                evidence_ranges: { type: 'array', items: { type: 'object', properties: {
                  path: { type: 'string', description: 'Absolute source file path' },
                  start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 }
                }, required: ['path', 'start_line', 'end_line'] },
                description: 'Replaces the linked line ranges; [] removes them' },
                evidence_symbols: { type: 'array', items: { type: 'string' }, description: 'Replaces the linked symbols and their files, as path::qualified_name or path:line; [] removes them' },
                state: { type: 'string', enum: ['active', 'needs_review', 'superseded', 'revoked', 'proposed'], description: 'active = checked again and still true, which clears a drift warning; revoked = no longer true' },
                confidence: { type: 'number', description: '0..1' },
                ttl_days: { type: 'number', description: 'Re-verify after this many days' },
                improves: { type: 'string', description: 'Skill, instruction file, script or command this lesson should change; opens the lesson again' },
                improved: { type: 'boolean', description: 'true once the lesson has been worked into what it improves' },
                cwd: { type: 'string', description: 'Workspace path (defaults to the server working directory)' }
              },
              required: ['id']
            }
          },
          {
            name: 'retro',
            description: 'Use at the end of a task or plan, before a handoff: list the open lessons of this workspace, grouped by the skill, script or command each should improve, with their linked files and symbols. For each one, edit the target so the mistake cannot repeat, then call update_fact with improved=true; revoke a lesson that proves wrong.',
            inputSchema: { type: 'object', properties: { cwd: { type: 'string', description: 'Workspace path (defaults to the server working directory)' } } }
          },
          {
            name: 'check_drift',
            description: 'Use after a pull, merge or large edit, and before relying on facts for something important: re-verify facts against their evidence files and report which have drifted. Returns the specific files that changed — read those, not the whole workspace. This is the cheap way to find out what you actually need to look at.',
            inputSchema: {
              type: 'object',
              properties: {
                ids: { type: 'array', items: { type: 'number' }, description: 'Specific facts to verify (default: all active)' },
                cwd: { type: 'string', description: 'Workspace path (defaults to the server working directory)' }
              }
            }
          },
          {
            name: 'workspace_symbols',
            description: 'Find where code is defined, instead of grepping or opening files. Two uses: query = part of a function, type or method name finds its definitions anywhere; path_prefix = one file outlines that file. Search for the most specific name you know: a general word such as "build" matches hundreds. not_shown is the number of matches the limit left out. Results are grouped by file; each symbol has its id, line range, signature and first doc words. Then pass the id to inspect_symbol for the code and callers. Markdown headings (kind section), YAML keys (key) and list entries with an id or name (entry) are symbols too: outline a plan or spec with path_prefix and read only the section you need. The index is brought up to date at every call, so results include edits made a moment ago. Covers JavaScript, TypeScript, Vue, Python, Rust, Go, C, C++, C#, HLSL, ShaderLab, shell, PostgreSQL, Markdown and YAML. For text inside function bodies or paragraphs, use grep.',
            inputSchema: { type: 'object', properties: {
              query: { type: 'string', description: 'A name or part of one, e.g. "addUser"; words from the signature or doc comment also match' },
              kind: { type: 'string', description: 'Only this kind: function, method, class, struct, interface, trait, enum, type, union, const, variable, section, key or entry' },
              path_prefix: { type: 'string', description: 'Workspace-relative folder or file, e.g. "src/store.ts"' },
              public_only: { type: 'boolean', description: 'Leave out private symbols (default false)' },
              limit: { type: 'integer', minimum: 0, maximum: 500, description: 'Most symbols to return (default 50)' },
              cwd: { type: 'string', description: 'Workspace path (defaults to the server working directory)' }
            } }
          },
          {
            name: 'inspect_symbol',
            description: 'One symbol, complete, instead of opening its file: its source code (or the text of a document section), signature and parameters, who calls it (check this before you change it), what it calls, the types it uses and is used by, inheritance, its file imports, and the facts recorded about it. callers with resolved=false match by name only and may belong to another symbol of that name. Empty lists are left out; not_shown says how many rows a very long list lacks. source comes last: "path:first-last", then the lines as they are on disk now; a long one is cut and says which lines are missing. For a large class or document, inspect the member or subsection instead.',
            inputSchema: { type: 'object', properties: {
              symbol: { oneOf: [{ type: 'string' }, { type: 'integer' }], description: 'Id from workspace_symbols, "Type.method", a plain name, "path/file.cs::Type.method", or "path/file.cs:120" for the symbol around that line' },
              path: { type: 'string', description: 'Workspace-relative file, to choose between symbols of the same name' },
              source: { type: 'boolean', description: 'false leaves the code out, when only callers or facts are needed (default true)' },
              cwd: { type: 'string', description: 'Workspace path (defaults to the server working directory)' }
            }, required: ['symbol'] }
          },
          {
            name: 'list_workspaces',
            description: 'Every project Caipira knows, with its root path. Use it to get the cwd for asking another project\'s memory or symbols; pass that cwd to any other tool.',
            inputSchema: { type: 'object', properties: {} }
          }
        ]
      });
      break;

    case 'tools/call':
      await handleToolCall(id, params);
      break;

    default:
      respondError(id, -32601, `Method not found: ${method}`);
  }
}

// Argument checks for the fields each tool cannot run without. Returns the
// problem as a message, or null when the arguments are usable.
const MAX_IDS = 500;
const nonEmptyString = value => typeof value === 'string' && value.trim().length > 0;
const validIds = ids => Array.isArray(ids) && ids.length <= MAX_IDS && ids.every(Number.isInteger);

function invalidArguments(name, args) {
  if (args.cwd !== undefined && typeof args.cwd !== 'string') return 'cwd must be a string';
  switch (name) {
    case 'search':
    case 'search_facts':
      return nonEmptyString(args.query) ? null : 'Missing required parameter: query';
    case 'get_observations':
      return validIds(args.ids) ? null : `ids must be an array of at most ${MAX_IDS} integer ids`;
    case 'check_drift':
      return args.ids === undefined || validIds(args.ids) ? null : `ids must be an array of at most ${MAX_IDS} integer ids`;
    case 'timeline':
      return nonEmptyString(args.session_id) ? null : 'Missing required parameter: session_id';
    case 'update_fact':
      if (!Number.isInteger(args.id)) return 'id must be an integer fact id';
      // The evidence fields are those of record_fact.
      // falls through
    case 'record_fact':
      if (args.evidence_symbols !== undefined &&
          (!Array.isArray(args.evidence_symbols) || !args.evidence_symbols.every(nonEmptyString))) {
        return 'evidence_symbols must be an array of symbol selectors';
      }
      if (args.evidence_ranges !== undefined &&
          (!Array.isArray(args.evidence_ranges) || args.evidence_ranges.some(range =>
            !isPlainObject(range) || !nonEmptyString(range.path) || !path.isAbsolute(range.path) ||
            !Number.isSafeInteger(range.start_line) || !Number.isSafeInteger(range.end_line) ||
            range.start_line < 1 || range.end_line < range.start_line))) {
        return 'evidence_ranges must contain absolute paths and valid inclusive line ranges';
      }
      if (args.evidence_ranges && new Set(args.evidence_ranges.map(range => canonicalKey(range.path))).size !== args.evidence_ranges.length) {
        return 'evidence_ranges may list each file once';
      }
      return null;
    case 'record_rule':
    case 'record_memory':
    case 'record_handoff':
      for (const field of ['title', 'summary', 'body']) {
        if (!nonEmptyString(args[field])) return `Missing required parameter: ${field}`;
      }
      return null;
    case 'inspect_symbol':
      return (nonEmptyString(args.symbol) || Number.isInteger(args.symbol)) &&
        (args.path === undefined || nonEmptyString(args.path)) &&
        (args.source === undefined || typeof args.source === 'boolean')
        ? null : 'symbol must be a name or integer id; path must be a non-empty string; source must be boolean';
    case 'workspace_symbols':
      for (const field of ['query', 'kind', 'path_prefix']) {
        if (args[field] !== undefined && typeof args[field] !== 'string') return `${field} must be a string`;
      }
      if (args.public_only !== undefined && typeof args.public_only !== 'boolean') return 'public_only must be boolean';
      return args.limit === undefined || (Number.isInteger(args.limit) && args.limit >= 0 && args.limit <= 500)
        ? null : 'limit must be an integer from 0 to 500';
    default:
      return null;
  }
}

// What a saved fact now rests on, so the caller sees whether its evidence was taken.
function evidenceOf(fact) {
  return {
    evidence: fact.evidence.map(e => e.path),
    evidence_ranges: fact.evidence.filter(e => e.start_line !== null)
      .map(e => ({ path: e.path, start_line: e.start_line, end_line: e.end_line })),
    evidence_symbols: fact.symbol_evidence.map(e => `${e.path}::${e.qualified_name}`)
  };
}

// First in the answer, and only when a limit left something out: a silent cut reads as "that is all".
function notShown(count, hint) {
  return count > 0 ? { not_shown: count, hint } : {};
}
const NARROW = 'Use a more specific name rather than a general word, or raise limit.';
const OLDER = 'These are the newest; raise limit for older ones.';

// Symbols grouped by file and without the fields only inspect_symbol needs:
// an outline has to cost less than reading the file.
function outline(symbols) {
  const files = new Map();
  for (const s of symbols) {
    if (!files.has(s.path)) files.set(s.path, []);
    const doc = s.doc_summary && (s.doc_summary.length > 100 ? `${s.doc_summary.slice(0, 100)}…` : s.doc_summary);
    files.get(s.path).push({ id: s.id, name: s.qualified_name, kind: s.kind, lines: `${s.start_line}-${s.end_line}`,
      ...(s.signature_text !== s.name ? { signature: s.signature_text } : {}), ...(doc ? { doc } : {}) });
  }
  return [...files].map(([path, list]) => ({ path, symbols: list }));
}

async function handleToolCall(id, params) {
  if (!isPlainObject(params) || typeof params.name !== 'string') {
    respondError(id, -32602, 'tools/call needs params with a tool name');
    return;
  }
  const { name, arguments: args = {} } = params;
  if (!isPlainObject(args)) {
    respondError(id, -32602, 'arguments must be an object');
    return;
  }
  const problem = invalidArguments(name, args);
  if (problem) {
    respondError(id, -32602, problem);
    return;
  }

  try {
    if (moduleFailure) throw moduleFailure;
    let result;
    switch (name) {
      case 'search': {
        const emb = await getEmbedder().catch(() => null);
        let left = 0;
        const hits = await memoryFor(args.cwd).search(args.query, args.limit || 10, emb, count => { left = count; });
        result = { content: [{ type: 'text', text: JSON.stringify({ ...notShown(left, NARROW), results: hits }) }] };
        break;
      }
      case 'get_observations': {
        const rows = memoryFor(args.cwd).getObservations(args.ids, { expand: args.expand ?? false });
        result = { content: [{ type: 'text', text: JSON.stringify(rows) }] };
        break;
      }
      case 'list_sessions': {
        const memory = memoryFor(args.cwd);
        const sessions = memory.listSessions(args.limit || 20);
        result = { content: [{ type: 'text', text: JSON.stringify({
          ...notShown(memory.countSessions() - sessions.length, OLDER), sessions
        }) }] };
        break;
      }
      case 'timeline': {
        const memory = memoryFor(args.cwd);
        const rows = memory.timeline(args.session_id, null, args.limit || 20);
        result = { content: [{ type: 'text', text: JSON.stringify({
          ...notShown(memory.countObservations(args.session_id) - rows.length, OLDER), observations: rows
        }) }] };
        break;
      }
      case 'record_fact': {
        const { workspace, facts } = factsFor(args.cwd);
        const evidenceSymbols = args.evidence_symbols
          ? resolveSymbolEvidence(workspace, facts.db, args.evidence_symbols) : [];
        const factId = facts.record({ ...args, evidenceSymbols });
        const saved = facts.get(factId);
        result = { content: [{ type: 'text', text: JSON.stringify({
          id: factId, workspace: workspace.root, db: workspace.dbFile,
          state: saved.state, ...evidenceOf(saved)
        }) }] };
        break;
      }
      case 'record_rule':
      case 'record_memory':
      case 'record_handoff': {
        const { workspace, facts } = factsFor(args.cwd);
        const saved = facts.get(facts.recordTitled({
          kind: name.slice('record_'.length), title: args.title.trim(), summary: args.summary, body: args.body
        }));
        result = { content: [{ type: 'text', text: JSON.stringify({
          id: saved.id, workspace: workspace.root, state: saved.state, ...(saved.supersedes ? { replaced: saved.supersedes } : {})
        }) }] };
        break;
      }
      case 'search_facts': {
        const { workspace, facts } = factsFor(args.cwd);
        const states = args.include_stale === false
          ? ['active']
          : ['active', 'needs_review', 'proposed'];
        const limit = args.limit || 10;
        let total = 0;
        const onTotal = count => { total += count; };

        const render = fact => ({
          id: fact.id, kind: fact.kind, title: fact.title, summary: fact.summary, body: fact.body,
          state: fact.state, trust: Number(fact.trust.toFixed(3)),
          updated_at: fact.updated_at, updated_by: fact.updated_by,
          stale_files: fact.evidence_status.changedPaths,
          evidence_status: fact.evidence_status,
          ...(fact.workspace ? { workspace: fact.workspace } : {})
        });

        if (args.scope === 'all') {
          const hits = searchWorkspaces(args.query, { limit, states, machine: machineId(), agent: 'mcp', onTotal });
          const local = hits.filter(f => f.workspace_id === workspace.id).length;
          result = { content: [{ type: 'text', text: JSON.stringify({
            ...notShown(total - hits.length, NARROW),
            scope: 'all',
            workspace: workspace.root,
            searched_workspaces: listWorkspaces().length,
            note: local === hits.length
              ? undefined
              : 'Results marked with a different workspace were settled against another codebase. Treat them as precedent worth checking here, not as facts about this project.',
            facts: hits.map(render)
          }) }] };
          break;
        }

        let hits = facts.search(args.query, { limit, states, onTotal }), match = 'all';
        if (!hits.length) {
          hits = facts.search(args.query, { limit: Math.min(limit, 5), states, anyTerm: true, onTotal });
          match = 'any';
        }
        result = { content: [{ type: 'text', text: JSON.stringify({
          ...notShown(total - hits.length, match === 'any'
            ? 'These match only some of the words; use fewer, more specific words.' : NARROW),
          workspace: workspace.root, match,
          facts: hits.map(render)
        }) }] };
        break;
      }
      case 'update_fact': {
        const { workspace, facts } = factsFor(args.cwd);
        const evidenceSymbols = args.evidence_symbols && resolveSymbolEvidence(workspace, facts.db, args.evidence_symbols);
        const updated = facts.update(args.id, { ...args, evidenceSymbols });
        result = { content: [{ type: 'text', text: JSON.stringify({
          id: updated.id, state: updated.state, updated_at: updated.updated_at, ...evidenceOf(updated)
        }) }] };
        break;
      }
      case 'retro': {
        const { workspace, facts } = factsFor(args.cwd);
        result = { content: [{ type: 'text', text: JSON.stringify({ workspace: workspace.root, open: facts.openLessons() }) }] };
        break;
      }
      case 'check_drift': {
        const { workspace, facts } = factsFor(args.cwd);
        const checked = facts.verify(args.ids);
        result = { content: [{ type: 'text', text: JSON.stringify({
          workspace: workspace.root,
          checked: checked.length,
          drifted: checked.filter(c => c.drifted).map(c => ({
            id: c.id, title: c.title,
            fact: { id: c.id, kind: c.kind, title: c.title, summary: c.summary },
            files_to_reread: c.changedPaths, broken: c.broken
          }))
        }) }] };
        break;
      }
      case 'workspace_symbols': {
        const { workspace, facts } = factsFor(args.cwd);
        ensureAstIndex(workspace);
        const { symbols, total } = searchSymbols(facts.db, {
          query: args.query, kind: args.kind, path: args.path_prefix,
          publicOnly: args.public_only, limit: args.limit
        });
        result = { content: [{ type: 'text', text: JSON.stringify({
          ...notShown(total - symbols.length, 'Use a more specific name, path_prefix or kind, or raise limit.'),
          files: outline(symbols)
        }) }] };
        break;
      }
      case 'inspect_symbol': {
        const { workspace, facts } = factsFor(args.cwd);
        ensureAstIndex(workspace);
        const selector = args.path && typeof args.symbol === 'string'
          ? { path: args.path, name: args.symbol } : args.symbol;
        const detail = inspectSymbol(facts.db, selector, { workspaceRoot: workspace.root });
        if (detail && args.path && detail.symbol.path !== args.path) {
          throw new Error('symbol id does not belong to the requested path');
        }
        if (!detail) throw new Error('no such symbol; an id changes when its file is edited, so look the name up again');
        const output = Object.fromEntries(Object.entries(detail)
          .filter(([, value]) => !Array.isArray(value) || value.length));
        const source = args.source === false ? null : symbolSource(workspace.root, detail.symbol);
        // One block: clients that print only the first one never saw the code.
        result = { content: [{ type: 'text', text: JSON.stringify({ ...output, ...(source ? { source } : {}) }) }] };
        break;
      }
      case 'list_workspaces': {
        result = { content: [{ type: 'text', text: JSON.stringify(
          listWorkspaces().map(w => ({
            id: w.id, label: w.label, root: w.root_path,
            db: w.db_file, machine: w.machine, last_seen_at: w.last_seen_at
          }))
        ) }] };
        break;
      }
      default:
        respondError(id, -32601, `Unknown tool: ${name}`);
        return;
    }
    respond(id, result);
  } catch (err) {
    journal(name, err, { params });
    respondError(id, -32000, err === moduleFailure
      ? 'Caipira storage unavailable; inspect caipira logs' : `Tool error: ${err.message}`);
  }
}

process.on('SIGTERM', () => { closeAll(); process.exit(0); });
process.on('SIGINT', () => { closeAll(); process.exit(0); });

function processFailure(error, operation) {
  journal(operation, error);
  respondError(null, -32603, 'Caipira runtime failure; inspect caipira logs');
  closeAll();
  process.exit(0);
}

process.stdin.on('error', error => processFailure(error, 'stdin'));
process.stdout.on('error', error => { journal('stdout', error); process.exit(0); });
process.on('uncaughtException', error => processFailure(error, 'uncaughtException'));
process.on('unhandledRejection', error => processFailure(error, 'unhandledRejection'));
