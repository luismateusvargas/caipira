// caipira/ast.js — bridge to the caipira-ast binary and queries over the
// symbol index it keeps in each <workspace>.db.
//
// Writes go through the binary (index, update-file), which owns parsing and
// the three-tier gate: (size, mtime) first, sha256 second, tree-sitter last.
// Reads are plain SQL over ast_files, ast_symbols, ast_edges and
// ast_symbols_fts, so a query never spawns a process.
//
// The binary reports failures as one JSON line on stderr plus an exit code;
// every failure surfaces here as an AstEngineError with a stable `code`.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { ROOT, canonicalKey, openWorkspaceDb } = require('./workspace');
const { logError } = require('./errors');
// Dependency-free, so install can name packaged assets before dependencies exist.
const { platformBinaryName } = require('./runtime');

const BIN_NAME = process.platform === 'win32' ? 'caipira-ast.exe' : 'caipira-ast';
const MAX_ALTERNATIVES = 49;
const CRATE_DIR = path.join(__dirname, 'rust', 'caipira-ast');
const INSTALLED_BIN = path.join(ROOT, 'bin', BIN_NAME);
const LOCAL_BIN = path.join(__dirname, 'bin', BIN_NAME);
const DEFAULT_TIMEOUT_MS = 120000;
const MAX_BUFFER = 256 * 1024 * 1024;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const MAX_TEXT = 500;
const SYNC_FAILURE_SAMPLES = 3;
// Codex cuts the middle out of long tool results, so a big symbol is cut here, where the cut can be named.
const MAX_SOURCE_LINES = 200;
const MAX_SOURCE_CHARS = 9000;

const ENGINE_CODES = new Set(['invalid_argument', 'unsupported', 'io', 'database', 'parse']);
const UPDATE_STATUSES = new Set(['added', 'updated', 'unchanged', 'removed', 'ignored']);
const STAT_FIELDS = ['parsed', 'skipped', 'hash_matched', 'removed', 'failed', 'relinked', 'symbols_total', 'edges_total', 'duration_ms'];

/**
 * A caipira-ast failure. `code` is one of: binary_missing, timeout,
 * bad_output, failed, invalid_argument, unsupported, io, database, parse.
 */
class AstEngineError extends Error {
  /**
   * @param {string} code Stable failure category.
   * @param {string} message Human-readable detail.
   * @param {{exitCode?: number|null}} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AstEngineError';
    this.code = code;
    this.exitCode = details.exitCode ?? null;
  }
}

// ── the binary ──

function isExecutable(file) {
  try {
    fs.accessSync(file, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The caipira-ast binary to run: CAIPIRA_AST_BIN when set, else the
 * matching package asset, the installed copy under <CAIPIRA_HOME>/bin, or a
 * release or debug build in rust/caipira-ast/target.
 * @returns {string}
 * @throws {AstEngineError} binary_missing when none exists.
 */
function resolveBinary() {
  const override = process.env.CAIPIRA_AST_BIN;
  if (override) {
    if (isExecutable(override)) return override;
    throw new AstEngineError('binary_missing', `CAIPIRA_AST_BIN does not point at an executable: ${override}`);
  }
  const packagedName = platformBinaryName();
  const candidates = [...new Set([
    packagedName && path.join(__dirname, 'bin', packagedName),
    INSTALLED_BIN,
    LOCAL_BIN,
    path.join(CRATE_DIR, 'target', 'release', BIN_NAME),
    path.join(CRATE_DIR, 'target', 'debug', BIN_NAME)
  ].filter(Boolean))];
  const found = candidates.find(isExecutable);
  if (!found) {
    throw new AstEngineError('binary_missing', `caipira-ast not found (looked in ${candidates.join(', ')}) — run: caipira install`);
  }
  return found;
}

// Readers do not launch an engine, but their diagnostic should still name
// the executable the bridge would resolve. Failed resolution keeps its candidate.
function journal(operation, error, binary) {
  if (!binary) {
    try { binary = resolveBinary(); }
    catch { binary = process.env.CAIPIRA_AST_BIN || INSTALLED_BIN; }
  }
  logError({ component: 'ast', operation, error, binary: path.resolve(binary) });
}

function engineFailure(error) {
  if (error.code === 'ENOENT' || error.code === 'EACCES') {
    return new AstEngineError('binary_missing', `caipira-ast could not start: ${error.message}`);
  }
  if (error.code === 'ETIMEDOUT') {
    return new AstEngineError('timeout', 'caipira-ast timed out');
  }
  const stderr = String(error.stderr || '').trim();
  const lastLine = stderr.split('\n').filter(Boolean).pop() || '';
  let report = null;
  try { report = JSON.parse(lastLine); } catch { /* clap usage errors are plain text */ }
  const exitCode = typeof error.status === 'number' ? error.status : null;
  if (report && ENGINE_CODES.has(report.error)) {
    return new AstEngineError(report.error, String(report.message || report.error), { exitCode });
  }
  const code = exitCode === 2 ? 'invalid_argument' : 'failed';
  return new AstEngineError(code, stderr || error.message, { exitCode });
}

/**
 * Runs one caipira-ast subcommand and parses its JSON result.
 * @param {string[]} args
 * @param {{timeoutMs?: number, bin?: string}} [opts]
 * @returns {any}
 * @throws {AstEngineError}
 */
function runEngine(args, opts = {}) {
  const bin = opts.bin || resolveBinary();
  let stdout;
  try {
    stdout = execFileSync(bin, args, {
      encoding: 'utf8',
      timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
  } catch (error) {
    throw engineFailure(error);
  }
  try {
    return JSON.parse(stdout);
  } catch {
    throw new AstEngineError('bad_output', 'caipira-ast printed something other than JSON');
  }
}

// ── validation ──

function requireText(name, value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
    throw new AstEngineError('invalid_argument', `${name} must be a non-empty string`);
  }
  return value;
}

function badOutput(what) {
  return new AstEngineError('bad_output', `caipira-ast returned a malformed ${what}`);
}

function checkStats(value) {
  if (!value || typeof value !== 'object') throw badOutput('index result');
  for (const field of STAT_FIELDS) {
    if (!Number.isInteger(value[field]) || value[field] < 0) throw badOutput(`index result (${field})`);
  }
  return value;
}

function checkUpdate(value) {
  const diff = value && value.diff;
  const valid = value && UPDATE_STATUSES.has(value.status) && typeof value.path === 'string'
    && Number.isInteger(value.relinked) && value.relinked >= 0
    && diff && ['added', 'removed', 'modified'].every(key => Array.isArray(diff[key]));
  if (!valid) throw badOutput('update-file result');
  return value;
}

function boundedInt(name, value, fallback, max) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new AstEngineError('invalid_argument', `${name} must be an integer between 0 and ${max}`);
  }
  return value;
}

function optionalText(name, value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > MAX_TEXT) {
    throw new AstEngineError('invalid_argument', `${name} must be a string of at most ${MAX_TEXT} characters`);
  }
  return value;
}

// ── writes, through the binary ──

// The binary creates the ast tables itself, but going through the JS
// migrations first keeps the database at the current schema version and
// registers WAL mode exactly as every other opener does.
function prepareDb(dbFile) {
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  openWorkspaceDb(dbFile).close();
}

/**
 * Incrementally indexes every supported source file in a workspace.
 * When a directory cannot be read, `failed` counts it and nothing is pruned
 * (`removed` is 0) until a later sync can read everything. `relinked`
 * counts unchanged files whose cross-file edges were updated, without being
 * read, because a file they import entered or left the index.
 * @param {string} workspaceRoot Absolute workspace root.
 * @param {string} dbFile The workspace database.
 * @param {{timeoutMs?: number, bin?: string}} [opts]
 * @returns {{parsed: number, skipped: number, hash_matched: number, removed: number,
 *   failed: number, relinked: number, symbols_total: number, edges_total: number,
 *   duration_ms: number, failures?: {path: string, message: string}[]}}
 * @throws {AstEngineError}
 */
function syncWorkspaceAst(workspaceRoot, dbFile, opts = {}) {
  let binary = opts.bin;
  try {
    requireText('workspaceRoot', workspaceRoot);
    requireText('dbFile', dbFile);
    prepareDb(dbFile);
    binary = path.resolve(opts.bin || resolveBinary());
    const stats = checkStats(runEngine(['index', '--workspace', workspaceRoot, '--db', dbFile], { ...opts, bin: binary }));
    if (stats.failed) {
      const sample = (Array.isArray(stats.failures) ? stats.failures : []).slice(0, SYNC_FAILURE_SAMPLES);
      journal('index partial', new AstEngineError('io', `${stats.failed} unreadable path(s): ${JSON.stringify(sample)}`), binary);
    }
    return stats;
  } catch (error) {
    journal('index', error, binary);
    throw error;
  }
}

/**
 * Re-indexes one file and returns the symbol diff against what was stored.
 * A file a full sync would skip (ignore rules, hidden or node_modules
 * directories, oversized) is never parsed: status `ignored`, and any rows
 * it had are deleted.
 * @param {string} workspaceRoot Absolute workspace root.
 * @param {string} dbFile The workspace database.
 * @param {string} filePath Absolute, or relative to the workspace root.
 * @param {{timeoutMs?: number, bin?: string}} [opts]
 * @returns {{status: 'added'|'updated'|'unchanged'|'removed'|'ignored', path: string,
 *   diff: {added: object[], removed: object[], modified: {before: object, after: object}[]},
 *   relinked: number, duration_ms: number}}
 * @throws {AstEngineError} unsupported for a non-source file, invalid_argument for a path
 *   through a symlink, io when it is missing and was never indexed.
 */
function updateFileAst(workspaceRoot, dbFile, filePath, opts = {}) {
  let binary = opts.bin;
  try {
    requireText('workspaceRoot', workspaceRoot);
    requireText('dbFile', dbFile);
    requireText('filePath', filePath);
    prepareDb(dbFile);
    const args = ['update-file', '--workspace', workspaceRoot, '--db', dbFile, '--file', filePath];
    binary = path.resolve(opts.bin || resolveBinary());
    return checkUpdate(runEngine(args, { ...opts, bin: binary }));
  } catch (error) {
    // Non-source and previously unindexed missing files are normal tool edits.
    if (error.code !== 'unsupported' && error.code !== 'io') journal('update-file', error, binary);
    throw error;
  }
}

/**
 * Parses one file without touching any database.
 * @param {string} workspaceRoot Absolute workspace root.
 * @param {string} filePath Absolute, or relative to the workspace root.
 * @param {{timeoutMs?: number, bin?: string}} [opts]
 * @returns {{path: string, language: string, symbols: object[], edges: object[]}}
 * @throws {AstEngineError} invalid_argument for a path through a symlink.
 */
function parseFileAst(workspaceRoot, filePath, opts = {}) {
  let binary = opts.bin;
  try {
    requireText('workspaceRoot', workspaceRoot);
    requireText('filePath', filePath);
    binary = path.resolve(opts.bin || resolveBinary());
    const snapshot = runEngine(['parse-file', '--workspace', workspaceRoot, '--file', filePath], { ...opts, bin: binary });
    if (!snapshot || !Array.isArray(snapshot.symbols) || !Array.isArray(snapshot.edges)) throw badOutput('snapshot');
    return snapshot;
  } catch (error) {
    journal('parse-file', error, binary);
    throw error;
  }
}

// ── reads, in SQL ──

// Accepts a database path or an already-open better-sqlite3 handle, which is
// used as-is and left open. A path that does not exist yields `fallback`
// rather than creating an empty database.
function withDb(dbFile, fallback, fn) {
  if (dbFile && typeof dbFile.prepare === 'function') return fn(dbFile);
  requireText('dbFile', dbFile);
  if (!fs.existsSync(dbFile)) return fallback;
  const db = openWorkspaceDb(dbFile);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const SYMBOL_COLUMNS = ['id', 'path', 'name', 'qualified_name', 'kind', 'is_public', 'start_line', 'end_line',
  'params_json', 'return_type', 'doc_summary', 'signature_text', 'signature_hash'].map(c => `s.${c}`).join(', ');

function rowToSymbol(row) {
  let params = [];
  try { params = JSON.parse(row.params_json); } catch (error) {
    journal('decode parameters', error);
  }
  const { params_json: _, ...rest } = row;
  return { ...rest, is_public: row.is_public === 1, params };
}

function escapeLike(text) {
  return text.replace(/[\\%_]/g, ch => `\\${ch}`);
}

// A trigram FTS5 phrase matches the text as a substring, case-insensitively.
function ftsPhrase(text) {
  return `"${text.replace(/"/g, '""')}"`;
}

/**
 * Searches a workspace's symbols. With `query` of 3+ characters the search
 * is a substring match over name, qualified name, signature, doc and path
 * (exact names first); shorter queries match name or qualified name.
 * @param {string|object} dbFile Database path or open better-sqlite3 handle.
 * @param {{query?: string, kind?: string, path?: string, publicOnly?: boolean,
 *   limit?: number, offset?: number}} [filters] `path` matches a file or a directory prefix.
 * @returns {object[]} Symbols with parsed `params` and boolean `is_public`.
 * @throws {AstEngineError} invalid_argument for malformed filters.
 */
function queryWorkspaceSymbols(dbFile, filters = {}) {
  return searchSymbols(dbFile, filters).symbols;
}

/** The same search, with `total`: how many symbols match without the limit. @returns {{symbols: object[], total: number}} */
function searchSymbols(dbFile, filters = {}) {
  if (!filters || typeof filters !== 'object') throw new AstEngineError('invalid_argument', 'filters must be an object');
  const query = optionalText('query', filters.query);
  const kind = optionalText('kind', filters.kind);
  const pathFilter = optionalText('path', filters.path);
  const limit = boundedInt('limit', filters.limit, DEFAULT_LIMIT, MAX_LIMIT);
  const offset = boundedInt('offset', filters.offset, 0, 1e9);

  return withDb(dbFile, { symbols: [], total: 0 }, db => {
    const where = [];
    const args = { limit, offset };
    if (kind) { where.push('s.kind = @kind'); args.kind = kind; }
    if (pathFilter) {
      const prefix = pathFilter.replace(/\/+$/, '');
      where.push("(s.path = @path OR s.path LIKE @pathPrefix ESCAPE '\\')");
      args.path = prefix;
      args.pathPrefix = `${escapeLike(prefix)}/%`;
    }
    if (filters.publicOnly === true) where.push('s.is_public = 1');

    let from, order;
    if (query && [...query].length >= 3) {
      args.match = ftsPhrase(query);
      args.exact = query;
      from = `FROM ast_symbols_fts
             JOIN ast_symbols s ON s.id = ast_symbols_fts.rowid
             WHERE ast_symbols_fts MATCH @match${where.length ? ` AND ${where.join(' AND ')}` : ''}`;
      order = '(lower(s.name) = lower(@exact)) DESC, bm25(ast_symbols_fts), s.path, s.start_line';
    } else {
      if (query) {
        args.like = `%${escapeLike(query)}%`;
        where.push("(s.name LIKE @like ESCAPE '\\' OR s.qualified_name LIKE @like ESCAPE '\\')");
      }
      from = `FROM ast_symbols s ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
      order = 's.path, s.start_line';
    }
    const symbols = db.prepare(`SELECT ${SYMBOL_COLUMNS} ${from} ORDER BY ${order} LIMIT @limit OFFSET @offset`)
      .all(args).map(rowToSymbol);
    const total = !offset && symbols.length < limit ? symbols.length
      : db.prepare(`SELECT COUNT(*) AS n ${from}`).get(args).n;
    return { symbols, total };
  });
}

const SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?|vue|pyi?|rs|go|c|cc|cpp|cxx|h|hh|hpp|hxx|cs|hlsli?|cginc|compute|shader|sh|bash|sql|md|markdown|ya?ml)$/i;
// What the parser calls Markdown headings and YAML keys and entries.
const DOCUMENT_KINDS = ['section', 'key', 'entry'];

// Selectors: a symbol id; "path::qualified.name"; "path:line" for the
// innermost symbol enclosing that line; a bare qualified or simple name; or
// {id} / {path, qualified_name} / {path, name}. Rust and C++ names contain "::" too, so the
// first "::" splits off a path only when what precedes it is a source file.
function findSymbols(db, selector) {
  const select = `SELECT ${SYMBOL_COLUMNS} FROM ast_symbols s`;
  if (Number.isInteger(selector) || (typeof selector === 'string' && /^\d+$/.test(selector))) {
    return db.prepare(`${select} WHERE s.id = ?`).all(Number(selector));
  }
  if (selector && typeof selector === 'object') {
    if (Number.isInteger(selector.id)) return db.prepare(`${select} WHERE s.id = ?`).all(selector.id);
    const qualified = selector.qualified_name ?? selector.qualifiedName;
    requireText('selector.path', selector.path);
    if (selector.name !== undefined) {
      const name = requireText('selector.name', selector.name);
      return db.prepare(`${select} WHERE s.path = ? AND (s.qualified_name = ? OR s.name = ?)
        ORDER BY (s.qualified_name = ?) DESC, s.start_line`)
        .all(selector.path, name, name, name);
    }
    requireText('selector.qualified_name', qualified);
    return db.prepare(`${select} WHERE s.path = ? AND s.qualified_name = ? ORDER BY s.start_line`).all(selector.path, qualified);
  }
  const text = requireText('selector', selector);
  if (text.length > MAX_TEXT) throw new AstEngineError('invalid_argument', 'selector is too long');
  const lineMatch = text.match(/^(.+):(\d+)$/);
  if (lineMatch && SOURCE_EXTENSION.test(lineMatch[1])) {
    return db.prepare(`${select} WHERE s.path = ? AND s.start_line <= ? AND s.end_line >= ?
                       ORDER BY (s.end_line - s.start_line), s.start_line DESC LIMIT 1`)
      .all(lineMatch[1], Number(lineMatch[2]), Number(lineMatch[2]));
  }
  const split = text.indexOf('::');
  if (split > 0 && SOURCE_EXTENSION.test(text.slice(0, split))) {
    return db.prepare(`${select} WHERE s.path = ? AND s.qualified_name = ? ORDER BY s.start_line`)
      .all(text.slice(0, split), text.slice(split + 2));
  }
  return db.prepare(`${select} WHERE s.qualified_name = @t OR s.name = @t
                     ORDER BY s.kind IN (${DOCUMENT_KINDS.map(k => `'${k}'`).join(', ')}), (s.qualified_name = @t) DESC, s.is_public DESC, s.path, s.start_line`)
    .all({ t: text });
}

function symbolIdFor(db, targetPath, targetSymbol) {
  if (!targetPath) return null;
  const row = db.prepare(`SELECT id FROM ast_symbols WHERE path = ? AND (qualified_name = ? OR name = ?)
                          ORDER BY (qualified_name = ?) DESC, start_line LIMIT 1`)
    .get(targetPath, targetSymbol, targetSymbol, targetSymbol);
  return row ? row.id : null;
}

/**
 * Everything known about one symbol: its signature, who calls it, what it
 * calls, the types it uses and is used by, inheritance in both directions,
 * its file's import edges, and facts anchored to it.
 *
 * Callers are matched by resolved target (`resolved: true`) or, for calls
 * the parser could not resolve to a file, by name (`resolved: false`), so
 * the latter can include same-named symbols elsewhere.
 * @param {string|object} dbFile Database path or open better-sqlite3 handle.
 * @param {string|number|object} selector See findSymbols above.
 * @param {{limit?: number, workspaceRoot?: string}} [opts] Cap on each related list (default 100);
 *   workspaceRoot resolves absolute file evidence paths for line-range facts.
 * @returns {object|null} null when nothing matches.
 * @throws {AstEngineError} invalid_argument for a malformed selector.
 */
function inspectSymbol(dbFile, selector, opts = {}) {
  const limit = boundedInt('limit', opts.limit, 100, MAX_LIMIT);
  return withDb(dbFile, null, db => {
    const matches = findSymbols(db, selector).map(rowToSymbol);
    if (matches.length === 0) return null;
    const [symbol, ...others] = matches;
    const names = { path: symbol.path, qn: symbol.qualified_name, name: symbol.name };
    const notShown = {};
    const cut = (list, rows, most = limit) => {
      if (rows.length > most) notShown[list] = rows.length - most;
      return rows.slice(0, most);
    };
    const suffixes = {
      dot: `%.${escapeLike(symbol.name)}`,
      colon: `%::${escapeLike(symbol.name)}`
    };

    const callers = cut('callers', db.prepare(`
      SELECT source_path AS path, source_symbol AS symbol, line, target_path IS NOT NULL AS resolved
      FROM ast_edges
      WHERE edge_kind = 'calls' AND (
        (target_path = @path AND target_symbol IN (@qn, @name))
        OR (target_path IS NULL AND (target_symbol IN (@qn, @name)
            OR target_symbol LIKE @dot ESCAPE '\\' OR target_symbol LIKE @colon ESCAPE '\\'))
      )
      ORDER BY resolved DESC, source_path, line
    `).all({ ...names, ...suffixes })).map(row => ({ ...row, resolved: row.resolved === 1 }));

    const outgoing = (list, kinds) => cut(list, db.prepare(`
      SELECT target_path, target_symbol, edge_kind, line FROM ast_edges
      WHERE source_path = @path AND source_symbol = @qn AND edge_kind IN (${kinds.map(k => `'${k}'`).join(', ')})
      ORDER BY line
    `).all(names)).map(row => ({ ...row, symbol_id: symbolIdFor(db, row.target_path, row.target_symbol) }));

    const incoming = (list, kinds) => cut(list, db.prepare(`
      SELECT source_path AS path, source_symbol AS symbol, edge_kind, line FROM ast_edges
      WHERE edge_kind IN (${kinds.map(k => `'${k}'`).join(', ')})
        AND ((target_path = @path AND target_symbol IN (@qn, @name))
             OR (target_path IS NULL AND target_symbol IN (@qn, @name)))
      ORDER BY source_path, line
    `).all(names));

    const file = db.prepare('SELECT path, language, size, mtime_ms, indexed_at FROM ast_files WHERE path = ?').get(symbol.path) || null;
    const imports = cut('imports', db.prepare(`SELECT target_path, target_symbol, line FROM ast_edges
                                WHERE source_path = ? AND edge_kind = 'imports' ORDER BY line`).all(symbol.path));
    const importedBy = cut('imported_by', db.prepare(`SELECT source_path AS path, target_symbol AS specifier, line FROM ast_edges
                                   WHERE target_path = ? AND edge_kind = 'imports' ORDER BY source_path, line`).all(symbol.path));

    const facts = db.prepare(`
      SELECT f.id AS fact_id, f.kind, f.title, f.summary, f.state, e.signature_hash
      FROM fact_symbol_evidence e JOIN facts f ON f.id = e.fact_id
      WHERE e.path = ? AND e.qualified_name = ? AND f.state IN ('active', 'needs_review')
      ORDER BY f.updated_at DESC
    `).all(symbol.path, symbol.qualified_name)
      .map(row => ({ ...row, evidence_status: row.signature_hash === symbol.signature_hash ? 'current' : 'drifted' }));
    if (opts.workspaceRoot) {
      const source = canonicalKey(path.resolve(opts.workspaceRoot, symbol.path));
      const ranged = db.prepare(`SELECT f.id AS fact_id, f.kind, f.title, f.summary, f.state,
        e.start_line, e.end_line, e.path FROM fact_evidence e JOIN facts f ON f.id = e.fact_id
        WHERE e.start_line IS NOT NULL AND e.end_line IS NOT NULL
          AND e.start_line <= ? AND e.end_line >= ?
          AND f.state IN ('active', 'needs_review') ORDER BY f.updated_at DESC`)
        .all(symbol.end_line, symbol.start_line)
        // The fact may name the file through a symlink, as with /tmp on macOS.
        .filter(row => canonicalKey(row.path) === source);
      const attached = new Set(facts.map(f => f.fact_id));
      for (const { path: _path, ...row } of ranged) {
        if (!attached.has(row.fact_id)) facts.push({ ...row, evidence_status: 'file_range' });
      }
    }

    const detail = {
      symbol,
      alternatives: cut('alternatives', others, MAX_ALTERNATIVES).map(s => ({ id: s.id, path: s.path, qualified_name: s.qualified_name, kind: s.kind })),
      callers,
      callees: outgoing('callees', ['calls']),
      uses_types: outgoing('uses_types', ['uses_type']),
      used_by: incoming('used_by', ['uses_type']),
      inherits: outgoing('inherits', ['extends', 'implements']),
      inherited_by: incoming('inherited_by', ['extends', 'implements']),
      file: file && { ...file, imports, imported_by: importedBy },
      facts
    };
    // Only when a list was cut: how many rows each one lacks.
    return Object.keys(notShown).length ? { not_shown: notShown, ...detail } : detail;
  });
}

/**
 * A symbol's own lines, as they are on disk now.
 * @param {string} workspaceRoot Absolute workspace root.
 * @param {{path: string, start_line: number, end_line: number}} symbol From an index synced just now.
 * @returns {string|null} "path:first-last" and the lines, cut at MAX_SOURCE_LINES or
 *   MAX_SOURCE_CHARS with a note naming the lines left to read; null when the file cannot be read.
 */
function symbolSource(workspaceRoot, symbol) {
  let lines;
  try {
    lines = fs.readFileSync(path.join(workspaceRoot, symbol.path), 'utf8').split(/\r?\n/);
  } catch (error) {
    journal('read source', error);
    return null;
  }
  const last = Math.min(lines.length, symbol.end_line);
  const kept = [];
  let size = 0;
  for (const line of lines.slice(symbol.start_line - 1, Math.min(last, symbol.start_line - 1 + MAX_SOURCE_LINES))) {
    size += line.length + 1;
    if (size > MAX_SOURCE_CHARS) break;
    kept.push(line);
  }
  const end = symbol.start_line + kept.length - 1;
  const rest = end < last
    ? `\n(cut: lines ${end + 1}-${last} are not shown; inspect a symbol inside it, or read those lines)` : '';
  return `${symbol.path}:${symbol.start_line}-${Math.max(end, symbol.start_line)}\n${kept.join('\n')}${rest}`;
}

/**
 * One file's symbols and import edges in both directions.
 * @param {string|object} dbFile Database path or open better-sqlite3 handle.
 * @param {string} relPath Workspace-relative file path.
 * @returns {{file: object, symbols: object[], imports: object[], imported_by: object[]}|null}
 *   null when the file is not indexed.
 */
function fileEdges(dbFile, relPath) {
  requireText('relPath', relPath);
  return withDb(dbFile, null, db => {
    const file = db.prepare('SELECT path, language, size, mtime_ms, content_sha256, indexed_at FROM ast_files WHERE path = ?').get(relPath);
    if (!file) return null;
    return {
      file,
      symbols: db.prepare(`SELECT ${SYMBOL_COLUMNS} FROM ast_symbols s WHERE s.path = ? ORDER BY s.start_line`).all(relPath).map(rowToSymbol),
      imports: db.prepare(`SELECT target_path, target_symbol, line FROM ast_edges
                           WHERE source_path = ? AND edge_kind = 'imports' ORDER BY line`).all(relPath),
      imported_by: db.prepare(`SELECT source_path AS path, target_symbol AS specifier, line FROM ast_edges
                               WHERE target_path = ? AND edge_kind = 'imports' ORDER BY source_path, line`).all(relPath)
    };
  });
}

module.exports = {
  AstEngineError,
  INSTALLED_BIN,
  CRATE_DIR,
  resolveBinary,
  platformBinaryName,
  syncWorkspaceAst,
  updateFileAst,
  // The acceptance criteria's name for updateFileAst.
  updateFileSymbols: updateFileAst,
  parseFileAst,
  queryWorkspaceSymbols,
  searchSymbols,
  inspectSymbol,
  symbolSource,
  DOCUMENT_KINDS,
  fileEdges
};
