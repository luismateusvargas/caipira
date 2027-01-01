// End-to-end: drive mcp.js over real stdio, exactly as a client would.
require('./fixtures').ensureIsolatedHome();
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

const ROOT = require('path').join(__dirname, '..');
const NODE = process.execPath;
const D = require('better-sqlite3');
const { MemoryStore } = require(ROOT + '/store.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpws-'));
fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"testws"}');
const evidence = path.join(tmp, 'server.js');
fs.writeFileSync(evidence, 'const PORT = 3000;\n');

let pass = 0, fail = 0;
const check = (label, cond, extra) => {
  if (cond) { pass++; console.log('  ok   ' + label); }
  else { fail++; console.log('  FAIL ' + label + (extra !== undefined ? ' -> ' + extra : '')); }
};

const RPC_TIMEOUT_MS = 10000;
const INITIALIZE = { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } };

// One mcp.js child over stdio. A child that dies before stop() fails the suite
// and rejects every pending call at once, so a crash can neither hang the run
// nor let it pass on whatever checks happened to finish first.
function startServer(extraEnv = {}) {
  const child = spawn(NODE, [ROOT + '/mcp.js'], {
    cwd: tmp,
    env: { ...process.env, CAIPIRA_MODEL_PATH: ROOT + '/models', CAIPIRA_DEBUG: '', ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const pending = new Map();
  let out = '', seq = 0, exited = null, stopping = false;

  const rejectAll = reason => {
    for (const entry of pending.values()) entry.reject(new Error(reason));
    pending.clear();
  };
  child.on('error', error => {
    exited = 'mcp.js failed to start: ' + error.message;
    rejectAll(exited);
  });
  child.on('exit', (code, signal) => {
    exited = `mcp.js exited (code ${code}, signal ${signal})`;
    if (stopping) return;
    fail++;
    console.log('  FAIL ' + exited + ' before the suite stopped it');
    rejectAll(exited);
  });
  child.stdout.on('data', d => {
    out += d;
    const lines = out.split('\n');
    out = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const entry = pending.get(msg.id);
      if (entry) { pending.delete(msg.id); entry.resolve(msg); }
    }
  });
  child.stderr.on('data', d => { if (/error|Error/.test(String(d))) console.log('  [stderr]', String(d).trim()); });

  // `id` is the id the response will carry: null for a request the server
  // cannot attribute to anything.
  function send(id, line) {
    if (exited) return Promise.reject(new Error(exited));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`no response to request ${id} within ${RPC_TIMEOUT_MS}ms`));
      }, RPC_TIMEOUT_MS);
      pending.set(id, {
        resolve: msg => { clearTimeout(timer); resolve(msg); },
        reject: error => { clearTimeout(timer); reject(error); }
      });
      child.stdin.write(line + '\n');
    });
  }

  const call = (method, params) => {
    const id = ++seq;
    return send(id, JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  };
  const raw = (line, id = null) => send(id, line);
  const tool = async (name, args) => {
    const r = await call('tools/call', { name, arguments: args });
    if (r.error) return { __error: r.error.message };
    return JSON.parse(r.result.content[0].text);
  };
  const stop = () => new Promise(resolve => {
    stopping = true;
    if (exited) return resolve();
    child.once('exit', () => resolve());
    child.kill();
  });
  return { call, raw, tool, stop };
}

const server = startServer();
const { call, tool } = server;

(async () => {
  const initialized = await call('initialize', INITIALIZE);
  check('initialize advertises the package version', initialized.result.serverInfo.version === require('../package.json').version);
  check('initialize explains facts, drift and symbol tools', ['record_fact', 'check_drift', 'workspace_symbols', 'inspect_symbol']
    .every(name => initialized.result.instructions.includes(name)), initialized.result.instructions);
  const discovered = await call('server/discover', {});
  check('discovery is refused so that newer clients fall back to initialize', discovered.error?.code === -32601, JSON.stringify(discovered));

  console.log('\n1. tools are advertised');
  const list = await call('tools/list', {});
  const names = list.result.tools.map(t => t.name);
  for (const n of ['search', 'record_fact', 'record_rule', 'record_memory', 'record_handoff', 'search_facts', 'update_fact', 'retro', 'check_drift', 'list_workspaces', 'workspace_symbols', 'inspect_symbol']) {
    check('exposes ' + n, names.includes(n));
  }
  const updateSchema = list.result.tools.find(t => t.name === 'update_fact').inputSchema.properties;
  check('update_fact advertises kind, scope and evidence', ['kind', 'scope', 'evidence'].every(k => k in updateSchema),
    Object.keys(updateSchema).join(','));

  const undescribed = list.result.tools.flatMap(t => [
    ...(t.description?.length > 30 ? [] : [t.name]),
    ...Object.entries(t.inputSchema.properties).filter(([, p]) => !p.description).map(([key]) => `${t.name}.${key}`)]);
  check('every tool and every input says what it is for', undescribed.length === 0, undescribed.join(', '));

  console.log('\n2. record_fact provisions the workspace on demand');
  const rec = await tool('record_fact', {
    kind: 'decision',
    title: 'Port stays 3000',
    body: 'The development server listens on port 3000 because the reverse proxy configuration expects it.',
    summary: 'Dev server port is 3000, fixed by the proxy config.',
    evidence: [evidence],
    session_id: 'e2e'
  });
  check('fact recorded', rec.id > 0, JSON.stringify(rec));
  check('routed to the test workspace', String(rec.workspace).toLowerCase().includes('mcpws'), rec.workspace);
  check('got its own db file', rec.db && rec.db.includes('database'), rec.db);
  check('evidence attached', rec.evidence.length === 1);

  console.log('\n2a. symbol tools and anchored fact drift');
  const source = path.join(tmp, 'symbols.js');
  fs.writeFileSync(source, 'function greet(name) { return name; }\nfunction caller() { return greet("Ada"); }\nfunction other(x) { return x; }\nmodule.exports = { greet };\n');
  const { files: symbols } = await tool('workspace_symbols', { query: 'greet', cwd: tmp });
  check('workspace_symbols finds the indexed function', Array.isArray(symbols) && symbols.some(f => f.path === 'symbols.js' && f.symbols.some(s => s.name === 'greet' && s.lines === '1-1')), JSON.stringify(symbols));
  const inspected = await tool('inspect_symbol', { symbol: 'greet', path: 'symbols.js', cwd: tmp });
  check('inspect_symbol returns signature and callers', inspected?.symbol?.signature_hash && inspected.callers.some(c => c.symbol === 'caller'), JSON.stringify(inspected));
  check('inspect_symbol exposes inputs, output, and source connections', inspected.symbol.params?.[0]?.name === 'name' &&
    'return_type' in inspected.symbol && inspected.callers.some(c => c.path === 'symbols.js') && Array.isArray(inspected.file.imports), JSON.stringify(inspected));
  const content = async args => (await call('tools/call', { name: 'inspect_symbol', arguments: { cwd: tmp, ...args } })).result.content;
  const sourceOf = async args => JSON.parse((await content(args))[0].text).source;
  const code = await sourceOf({ symbol: 'greet', path: 'symbols.js' });
  check('inspect_symbol answers in one block', (await content({ symbol: 'greet' })).length === 1);
  check('inspect_symbol returns the code',
    code === `symbols.js:1-1\n${fs.readFileSync(path.join(tmp, 'symbols.js'), 'utf8').split('\n')[0]}`, code);
  check('source: false leaves the code out', await sourceOf({ symbol: 'greet', source: false }) === undefined);

  fs.writeFileSync(path.join(tmp, 'plan.md'), `# Plan\n\n## greet\nShort.\n\n## Long\n${'text\n'.repeat(500)}\n### Last\nEnd.\n`);
  fs.writeFileSync(path.join(tmp, 'rules.yaml'), 'rules:\n  - id: R-1\n    statement: Be kind.\n');
  const { files: planned } = await tool('workspace_symbols', { path_prefix: 'plan.md', cwd: tmp });
  check('a Markdown file is outlined by its headings', planned[0]?.symbols.map(s => s.name).join('|') === 'Plan|greet|Long|Long > Last', JSON.stringify(planned));
  const section = await sourceOf({ symbol: 'plan.md::Long > Last' });
  check('one section is read by its heading', section === 'plan.md:508-509\n### Last\nEnd.', section);
  const long = await sourceOf({ symbol: 'plan.md::Long' });
  check('a long section is cut and names the missing lines', long?.endsWith('(cut: lines 206-509 are not shown; inspect a symbol inside it, or read those lines)'), long?.slice(-120));
  const rule = await sourceOf({ symbol: 'R-1' });
  check('a YAML entry is found by its id', rule === 'rules.yaml:2-3\n  - id: R-1\n    statement: Be kind.', rule);
  const [named] = await content({ symbol: 'greet' });
  check('a plain name means the function, not a heading', JSON.parse(named.text).symbol.path === 'symbols.js', named.text);
  const onSection = await tool('record_fact', { kind: 'decision', title: 'greet section', body: 'The plan keeps greet short.',
    evidence_symbols: ['plan.md::greet'], cwd: tmp });
  fs.appendFileSync(path.join(tmp, 'plan.md'), 'More.\n');
  const elsewhere = await tool('check_drift', { ids: [onSection.id], cwd: tmp });
  fs.writeFileSync(path.join(tmp, 'plan.md'), fs.readFileSync(path.join(tmp, 'plan.md'), 'utf8').replace('Short.', 'Longer.'));
  const edited = await tool('check_drift', { ids: [onSection.id], cwd: tmp });
  check('a section fact drifts only when its section changes', elsewhere.drifted.length === 0 && edited.drifted.length === 1, JSON.stringify([elsewhere, edited]));
  fs.rmSync(path.join(tmp, 'plan.md'));
  fs.rmSync(path.join(tmp, 'rules.yaml'));

  const anchored = await tool('record_fact', { kind: 'constraint', title: 'greet API', body: 'greet takes a name.',
    evidence_symbols: ['symbols.js::greet'], cwd: tmp });
  check('record_fact stores symbol evidence', anchored.evidence_symbols?.includes('symbols.js::greet'), JSON.stringify(anchored));
  const lineAnchored = await tool('record_fact', { kind: 'decision', title: 'greet line', body: 'The first line defines greet.',
    evidence_symbols: ['symbols.js:1'], cwd: tmp });
  check('line evidence resolves to the enclosing symbol', lineAnchored.evidence_symbols?.includes('symbols.js::greet'), JSON.stringify(lineAnchored));
  const attached = await tool('inspect_symbol', { symbol: 'greet', path: 'symbols.js', cwd: tmp });
  check('inspect_symbol links the active fact', attached.facts.some(f => f.fact_id === anchored.id), JSON.stringify(attached.facts));
  const ranged = await tool('record_fact', { kind: 'decision', title: 'greet implementation line',
    body: 'The first line defines greet.', evidence_ranges: [{ path: source, start_line: 1, end_line: 1 }], cwd: tmp });
  const rangeDetail = await tool('inspect_symbol', { symbol: 'greet', path: 'symbols.js', cwd: tmp });
  check('inspect_symbol links overlapping file line evidence', ranged.evidence_ranges?.length === 1 &&
    rangeDetail.facts.some(f => f.fact_id === ranged.id && f.evidence_status === 'file_range'), JSON.stringify(rangeDetail.facts));
  if (process.platform !== 'win32') {
    const alias = `${tmp}-alias`;
    fs.symlinkSync(tmp, alias);
    const aliased = await tool('record_fact', { kind: 'decision', title: 'greet through a symlink', body: 'The same line by another path.',
      evidence_ranges: [{ path: path.join(alias, 'symbols.js'), start_line: 1, end_line: 1 }], cwd: tmp });
    const seen = await tool('inspect_symbol', { symbol: 'greet', path: 'symbols.js', cwd: tmp });
    fs.unlinkSync(alias);
    check('line evidence recorded through a symlink is linked too', seen.facts.some(f => f.fact_id === aliased.id), JSON.stringify(seen.facts));
  }
  const moved = await tool('record_fact', { kind: 'decision', title: 'moved evidence', body: 'Starts on greet.',
    evidence_symbols: ['symbols.js::greet'], cwd: tmp });
  const relinked = await tool('update_fact', { id: moved.id, evidence_symbols: ['symbols.js::caller'], cwd: tmp });
  check('update_fact replaces the linked symbols', JSON.stringify(relinked.evidence_symbols) === '["symbols.js::caller"]' &&
    relinked.evidence.length === 1, JSON.stringify(relinked));
  const both = await tool('update_fact', { id: moved.id, evidence_ranges: [{ path: source, start_line: 2, end_line: 2 }], cwd: tmp });
  check('update_fact sets line ranges and keeps the symbols', both.evidence_ranges[0]?.start_line === 2 &&
    both.evidence_symbols.length === 1, JSON.stringify(both));
  const noRange = await tool('update_fact', { id: moved.id, evidence_ranges: [], cwd: tmp });
  check('removing the ranges keeps the symbol and its file', noRange.evidence_ranges.length === 0 &&
    noRange.evidence_symbols.length === 1 && noRange.evidence.length === 1, JSON.stringify(noRange));
  const badSymbol = await tool('update_fact', { id: moved.id, evidence_symbols: ['symbols.js::nope'], title: 'changed', cwd: tmp });
  const badRange = await tool('update_fact', { id: moved.id, evidence_ranges: [{ path: source, start_line: 3, end_line: 1 }], cwd: tmp });
  const bare = await tool('update_fact', { id: moved.id, evidence_symbols: [], cwd: tmp });
  check('wrong evidence is refused and changes nothing', /symbol not found/.test(badSymbol.__error) && /line ranges/.test(badRange.__error) &&
    !bare.__error, JSON.stringify([badSymbol, badRange]));
  check('an empty list removes the symbols and their file', bare.evidence_symbols.length === 0 && bare.evidence.length === 0, JSON.stringify(bare));
  const callerRange = await tool('record_fact', { kind: 'decision', title: 'caller line',
    body: 'The second line calls greet.', evidence_ranges: [{ path: source, start_line: 2, end_line: 2 }], cwd: tmp });
  const isolatedRange = await tool('inspect_symbol', { symbol: 'greet', path: 'symbols.js', cwd: tmp });
  check('a different function line is not attached', !isolatedRange.facts.some(f => f.fact_id === callerRange.id), JSON.stringify(isolatedRange.facts));
  const countFacts = () => {
    const db = new D(rec.db, { readonly: true });
    try { return db.prepare('SELECT COUNT(*) AS n FROM facts').get().n; }
    finally { db.close(); }
  };
  const beforeDuplicate = countFacts();
  const duplicateRanges = await tool('record_fact', { kind: 'decision', title: 'duplicate range sentinel',
    body: 'Two ranges in one file.', evidence_ranges: [
      { path: source, start_line: 1, end_line: 1 }, { path: source, start_line: 3, end_line: 3 }
    ], cwd: tmp });
  check('duplicate file ranges are rejected without recording a fact',
    duplicateRanges.__error?.includes('evidence_ranges may list each file once') &&
    countFacts() === beforeDuplicate, JSON.stringify(duplicateRanges));
  fs.writeFileSync(source, 'function greet(name) { return name; }\nfunction caller() { return greet("Ada"); }\nfunction other(x, y) { return x + y; }\nmodule.exports = { greet };\n');
  const unrelated = await tool('check_drift', { ids: [anchored.id], cwd: tmp });
  check('unrelated function edit leaves anchored fact clean', unrelated.drifted.length === 0, JSON.stringify(unrelated));
  fs.writeFileSync(source, 'function greet(name, suffix) { return name + suffix; }\nfunction caller() { return greet("Ada"); }\nfunction other(x, y) { return x + y; }\nmodule.exports = { greet };\n');
  const changed = await tool('check_drift', { ids: [anchored.id], cwd: tmp });
  check('changed signature reports the broken symbol', changed.drifted[0]?.broken?.[0]?.reason === 'symbol_signature_changed', JSON.stringify(changed));
  const reaffirmed = await tool('update_fact', { id: anchored.id, state: 'active', cwd: tmp });
  const baseline = await tool('check_drift', { ids: [anchored.id], cwd: tmp });
  check('explicit reaffirmation refreshes symbol evidence', reaffirmed.state === 'active' && baseline.drifted.length === 0, JSON.stringify({ reaffirmed, baseline }));
  fs.writeFileSync(source, 'function caller() { return "Ada"; }\nfunction other(x, y) { return x + y; }\nmodule.exports = { caller };\n');
  const deleted = await tool('check_drift', { ids: [anchored.id], cwd: tmp });
  check('deleted symbol reports symbol_missing', deleted.drifted[0]?.broken?.[0]?.reason === 'symbol_missing', JSON.stringify(deleted));

  console.log('\n2b. a single-file delta does not count as a full workspace index');
  const partial = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-partial-'));
  fs.writeFileSync(path.join(partial, 'package.json'), '{}');
  const alphaFile = path.join(partial, 'a.js');
  fs.writeFileSync(alphaFile, 'function alpha() { return 1; }\nmodule.exports = { alpha };\n');
  fs.writeFileSync(path.join(partial, 'b.js'), 'function beta() { return 2; }\nmodule.exports = { beta };\n');
  const partialInfo = require(ROOT + '/workspace.js').ensureWorkspace(partial);
  require(ROOT + '/ast.js').updateFileAst(partial, partialInfo.dbFile, alphaFile);
  const { files: betaSymbols } = await tool('workspace_symbols', { query: 'beta', cwd: partial });
  check('first workspace_symbols call completes a partial index',
    betaSymbols.some(f => f.path === 'b.js' && f.symbols.some(s => s.name === 'beta')), JSON.stringify(betaSymbols));
  const betaDetail = await tool('inspect_symbol', { symbol: 'beta', path: 'b.js', cwd: partial });
  check('inspect_symbol sees the completed index', betaDetail?.symbol?.name === 'beta', JSON.stringify(betaDetail));

  // Changed behind the server's back, as by a shell command or another agent.
  fs.writeFileSync(path.join(partial, 'b.js'), '// moved\n\nfunction renamed() { return 2; }\nmodule.exports = { renamed };\n');
  fs.writeFileSync(path.join(partial, 'c.js'), 'function gamma() { return 3; }\n');
  const { files: outlined } = await tool('workspace_symbols', { cwd: partial });
  const at = (file, name) => outlined.find(f => f.path === file)?.symbols.find(s => s.name === name)?.lines;
  check('a running server sees files changed without a hook', at('b.js', 'renamed') === '3-3' && !at('b.js', 'beta') && at('c.js', 'gamma') === '1-1', JSON.stringify(outlined));
  const gone = await tool('inspect_symbol', { symbol: betaDetail.symbol.id, cwd: partial });
  check('an id from before the edit is refused, not answered with another symbol', Boolean(gone.__error), JSON.stringify(gone));

  console.log('\n2b. a cut list says how much it lacks');
  const many = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpmany-'));
  fs.writeFileSync(path.join(many, 'package.json'), '{}');
  fs.writeFileSync(path.join(many, 'target.js'), 'function target() {}\nmodule.exports = { target };\n');
  fs.writeFileSync(path.join(many, 'users.js'), `const { target } = require('./target');\n${
    Array.from({ length: 107 }, (_, i) => `function widget${i}() { target(); }`).join('\n')}\n`);
  const count = answer => answer.files.reduce((n, f) => n + f.symbols.length, 0);
  const widgets = args => tool('workspace_symbols', { query: 'widget', cwd: many, ...args });
  const [cutAt50, whole, exactFit, shortQuery] = [await widgets({}), await widgets({ limit: 500 }),
    await widgets({ limit: 107 }), await widgets({ query: 'wi', limit: 7 })];
  check('workspace_symbols counts what it left out', count(cutAt50) === 50 && cutAt50.not_shown === 57 && cutAt50.hint, JSON.stringify(cutAt50).slice(0, 200));
  check('a complete list carries no note', [whole, exactFit].every(a => count(a) === 107 && !('not_shown' in a) && !('hint' in a)));
  check('a two-letter query counts too', count(shortQuery) === 7 && shortQuery.not_shown === 100, String(shortQuery.not_shown));
  const popular = await tool('inspect_symbol', { symbol: 'target.js::target', cwd: many });
  check('inspect_symbol counts the callers it left out', popular.callers.length === 100 && popular.not_shown?.callers === 7, JSON.stringify(popular.not_shown));
  check('inspect_symbol is silent when nothing is missing', !('not_shown' in await tool('inspect_symbol', { symbol: 'users.js::widget1', cwd: many })));
  let manyDb;
  for (let i = 0; i < 40; i++) manyDb = (await tool('record_fact', { kind: 'gotcha', title: `gizmo ${i}`, body: `gizmo note ${i}`, cwd: many })).db;
  const someFacts = await tool('search_facts', { query: 'gizmo', cwd: many });
  const anyFacts = await tool('search_facts', { query: 'gizmo unrelatedword', cwd: many });
  const allFacts = await tool('search_facts', { query: 'gizmo', limit: 40, cwd: many });
  check('search_facts counts what it left out', someFacts.facts.length === 10 && someFacts.not_shown === 30, String(someFacts.not_shown));
  check('search_facts counts loose matches too', anyFacts.match === 'any' && anyFacts.facts.length === 5 && anyFacts.not_shown === 35, String(anyFacts.not_shown));
  check('search_facts is silent when all are shown', allFacts.facts.length === 40 && !('not_shown' in allFacts));
  const seed = new MemoryStore({ dbPath: manyDb });
  for (let i = 0; i < 25; i++) seed.startSession({ id: `s${i}`, ide: 'test', cwd: many });
  for (let i = 0; i < 33; i++) seed.storage.insertObservation({ session_id: 's0', kind: 'note', content: `sprocket ${i}` });
  seed.close();
  const [sessionList, steps, found] = [await tool('list_sessions', { cwd: many }), await tool('timeline', { session_id: 's0', cwd: many }),
    await tool('search', { query: 'sprocket', cwd: many })];
  check('list_sessions counts older sessions', sessionList.sessions.length === 20 && sessionList.not_shown === 5, String(sessionList.not_shown));
  check('timeline counts this session only', steps.observations.length === 20 && steps.not_shown === 13, String(steps.not_shown));
  check('search counts keyword matches left out', found.results.length === 10 && found.not_shown === 23, String(found.not_shown));
  fs.rmSync(many, { recursive: true, force: true });

  console.log('\n3. search_facts finds it, in compressed and verbatim form');
  const verbatim = await tool('search_facts', { query: 'development server configuration' });
  check('verbatim query hits', verbatim.facts.some(f => f.id === rec.id), JSON.stringify(verbatim.facts.map(f => f.title)));
  // 'cfg' is a lexicon pair (configuration); dual-form search bridges it.
  const abbrev = await tool('search_facts', { query: 'cfg' });
  check('abbreviated query hits the same fact', abbrev.facts.some(f => f.id === rec.id), JSON.stringify(abbrev.facts.map(f => f.title)));
  // 'srv' is NOT in the lexicon — this documents the boundary, it is not a synonym engine.
  const notALexiconPair = await tool('search_facts', { query: 'srv' });
  check('non-lexicon abbreviation does NOT match (known limit)', notALexiconPair.facts.length === 0,
    JSON.stringify(notALexiconPair.facts.map(f => f.title)));
  check('body returned verbatim', verbatim.facts[0].body.includes('reverse proxy configuration'));
  check('trust reported', typeof verbatim.facts[0].trust === 'number' && verbatim.facts[0].trust > 0.9, verbatim.facts[0].trust);

  console.log('\n4. no drift while the file is untouched');
  let drift = await tool('check_drift', { ids: [rec.id] });
  check('nothing drifted', drift.drifted.length === 0, JSON.stringify(drift));

  console.log('\n5. editing the evidence file produces a precise re-read list');
  fs.writeFileSync(evidence, 'const PORT = 8080;\n');
  drift = await tool('check_drift', { ids: [rec.id] });
  check('drift detected', drift.drifted.length === 1, JSON.stringify(drift));
  check('names the exact file', drift.drifted[0].files_to_reread[0] === path.resolve(evidence), JSON.stringify(drift.drifted[0]));

  console.log('\n6. the stale fact announces itself instead of lying');
  const after = await tool('search_facts', { query: 'development server configuration' });
  const staleFact = after.facts.find(f => f.id === rec.id);
  check('state is needs_review', staleFact.state === 'needs_review', staleFact.state);
  check('trust dropped', staleFact.trust < 0.9, staleFact.trust);
  check('stale file surfaced in the result', staleFact.stale_files.length === 1);

  console.log('\n7. superseding through record_fact');
  const rec2 = await tool('record_fact', {
    kind: 'decision', title: 'Port moved to 8080',
    body: 'The development server now listens on port 8080.',
    summary: 'Dev server port is 8080.',
    evidence: [evidence], supersedes: rec.id
  });
  const finalSearch = await tool('search_facts', { query: 'development server port' });
  check('new fact present', finalSearch.facts.some(f => f.id === rec2.id));
  check('superseded fact hidden from search', !finalSearch.facts.some(f => f.id === rec.id),
    JSON.stringify(finalSearch.facts.map(f => f.id)));

  console.log('\n8. workspace isolation');
  const ws = await tool('list_workspaces', {});
  check('test workspace registered', ws.some(w => String(w.root).toLowerCase().includes('mcpws')));
  const otherWs = await tool('search_facts', { query: 'development server port', cwd: ROOT });
  // The other workspace may hold facts of its own from earlier suites.
  const foreign = otherWs.facts.filter(f => finalSearch.facts.some(own => own.title === f.title));
  check('facts do NOT leak into another workspace', finalSearch.facts.length > 0 && foreign.length === 0,
    JSON.stringify(otherWs.facts.map(f => f.title)));

  // Isolation is the default, but it must be escapable on request — otherwise
  // a lesson learned in one project is invisible everywhere else.
  const scoped = await tool('search_facts', {
    query: 'development server port', cwd: ROOT, scope: 'all'
  });
  check('scope=all reaches across workspaces', scoped.facts.length > 0,
    JSON.stringify(scoped).slice(0, 160));
  check('scope=all labels each result with its origin',
    scoped.facts.every(f => typeof f.workspace === 'string' && f.workspace.length > 0));
  check('scope=all reports how many workspaces it searched', scoped.searched_workspaces >= 2,
    scoped.searched_workspaces);
  check('scope=all warns that borrowed facts are not local truth',
    typeof scoped.note === 'string' && /another codebase/i.test(scoped.note), scoped.note);
  check('default scope is still isolated', foreign.length === 0 && otherWs.facts.every(f => !f.workspace));

  const loose = await tool('search_facts', { query: 'zebra development server port' });
  check('search_facts falls back to any word and says so', loose.match === 'any' && loose.facts.length > 0, JSON.stringify(loose).slice(0, 300));

  console.log('\n9. update_fact');
  const upd = await tool('update_fact', { id: rec2.id, state: 'revoked' });
  check('state changed', upd.state === 'revoked', JSON.stringify(upd));
  const afterRevoke = await tool('search_facts', { query: 'development server port' });
  check('revoked fact excluded', !afterRevoke.facts.some(f => f.id === rec2.id));

  const lesson = await tool('record_fact', { kind: 'gotcha', title: 'Lesson', body: 'Do it once.', improves: '/skills/a/SKILL.md', evidence: [evidence] });
  const opened = await tool('retro', {});
  check('retro lists the open lesson under its target', opened.open?.[0]?.improves === '/skills/a/SKILL.md' && opened.open[0].lessons[0].id === lesson.id, JSON.stringify(opened));
  await tool('update_fact', { id: lesson.id, improved: true });
  check('an improved lesson leaves the list', (await tool('retro', {})).open.length === 0);

  const memory = { title: 'reply-language', summary: 'Answer in English.', body: 'Why: the user asked.' };
  const kept = await tool('record_memory', memory);
  const again = await tool('record_memory', { ...memory, summary: 'Answer in Portuguese.' });
  check('a memory with the same title replaces the old one', again.replaced === kept.id, JSON.stringify(again));
  const handoff = await tool('record_handoff', { ...memory, summary: 'Next: run the tests.' });
  check('a handoff never replaces a memory of its title', !('replaced' in handoff), JSON.stringify(handoff));
  const replyFacts = await tool('search_facts', { query: 'reply-language' });
  check('search_facts finds the open ones only', replyFacts.facts.map(f => `${f.kind}:${f.summary}`).sort().join() ===
    'handoff:Next: run the tests.,memory:Answer in Portuguese.', JSON.stringify(replyFacts.facts));
  const savedRule = await tool('record_rule', { ...memory, summary: 'Always answer in Portuguese.' });
  check('a rule takes the place of a memory of its title', savedRule.replaced === again.id, JSON.stringify(savedRule));
  check('a memory never takes the place of a rule', !('replaced' in await tool('record_memory', memory)));
  check('a rule too long to be sent whole is refused', Boolean((await tool('record_rule', { ...memory, summary: 'x'.repeat(301) })).__error));
  check('a memory needs its one line', Boolean((await tool('record_memory', { title: 't', body: 'b' })).__error));

  console.log('\n10. errors are reported, not swallowed');
  const bad = await tool('record_fact', { kind: 'nonsense', title: 'x', body: 'y' });
  check('invalid kind rejected', Boolean(bad.__error), JSON.stringify(bad));

  console.log('\n11. malformed requests get JSON-RPC errors, not a dead server');
  const expectError = async (label, pending, code) => {
    const r = await pending;
    check(label, Boolean(r.error) && r.error.code === code, JSON.stringify(r));
  };
  await expectError('null payload -> -32600', server.raw('null'), -32600);
  await expectError('array payload -> -32600', server.raw('[1,2]'), -32600);
  await expectError('object without a method -> -32600, under its own id',
    server.raw(JSON.stringify({ jsonrpc: '2.0', id: 'no-method' }), 'no-method'), -32600);
  await expectError('unparseable line -> -32700', server.raw('{not json'), -32700);
  await expectError('tools/call without params -> -32602', call('tools/call'), -32602);
  const badArgs = [
    ['get_observations without ids', 'get_observations', {}],
    ['get_observations with non-numeric ids', 'get_observations', { ids: ['1'] }],
    ['get_observations with more than 500 ids', 'get_observations', { ids: Array.from({ length: 501 }, (_, i) => i + 1) }],
    ['timeline without session_id', 'timeline', {}],
    ['search_facts without query', 'search_facts', {}],
    ['update_fact without id', 'update_fact', { state: 'revoked' }],
    ['update_fact with a string id', 'update_fact', { id: String(rec2.id), state: 'revoked' }],
    ['a non-string cwd', 'list_sessions', { cwd: 42 }]
  ];
  for (const [label, name, args] of badArgs) {
    await expectError(label + ' -> -32602', call('tools/call', { name, arguments: args }), -32602);
  }
  const pong = await call('ping', {});
  check('server still answers afterwards', Boolean(pong.result), JSON.stringify(pong));

  console.log('\n12. traffic is logged only on request, rotated, and redacted');
  const logFile = path.join(process.env.CAIPIRA_HOME, 'logs', 'mcp_traffic.log');
  check('nothing logged without CAIPIRA_DEBUG', !fs.existsSync(logFile));
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, 'x'.repeat(5 * 1024 * 1024));
  const debug = startServer({ CAIPIRA_DEBUG: '1' });
  await debug.call('initialize', INITIALIZE);
  await debug.tool('search_facts', { query: 'port <private>hunter2-secret</private>' });
  await debug.stop();
  const logged = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  check('a full log rotates to .1', fs.existsSync(logFile + '.1') && fs.statSync(logFile + '.1').size >= 5 * 1024 * 1024);
  check('requests and responses are logged', /\] IN: /.test(logged) && /\] OUT: /.test(logged), logged.slice(0, 160));
  check('each request is logged once', (logged.match(/\] IN: /g) || []).length === 2, logged.slice(0, 300));
  check('private blocks are redacted', logged.length > 0 && !logged.includes('hunter2-secret'));

  console.log('\n13. a workspace db deleted under the server is reopened, not written blind');
  if (process.platform === 'win32') {
    console.log('  skip (an open database cannot be deleted on Windows)');
  } else {
    const pruned = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpprune-'));
    fs.writeFileSync(path.join(pruned, 'package.json'), '{}');
    const first = await tool('record_fact', { kind: 'gotcha', title: 'before prune', body: 'recorded before the db was deleted', cwd: pruned });
    await tool('list_sessions', { cwd: pruned });
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(first.db + suffix, { force: true });

    const second = await tool('record_fact', { kind: 'gotcha', title: 'after prune', body: 'recorded after the db was deleted', cwd: pruned });
    const onDisk = new D(second.db, { readonly: true });
    const titles = onDisk.prepare('SELECT title FROM facts').all().map(r => r.title);
    onDisk.close();
    check('a fact recorded afterwards lands in the file on disk', titles.includes('after prune'), JSON.stringify(titles));

    const writer = new MemoryStore({ dbPath: second.db });
    writer.startSession({ id: 'after-prune', ide: 'test', cwd: pruned });
    writer.close();
    const { sessions } = await tool('list_sessions', { cwd: pruned });
    check('observation reads see the new file', Array.isArray(sessions) && sessions.some(s => s.id === 'after-prune'),
      JSON.stringify(sessions));
    fs.rmSync(pruned, { recursive: true, force: true });
  }

  console.log('\n14. symbol evidence the parser cannot re-read is reported, not passed off as current');
  const uncheckedWs = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-unchecked-'));
  {
    fs.writeFileSync(path.join(uncheckedWs, '.caipira-workspace'), '');
    const apiFile = path.join(uncheckedWs, 'api.js');
    fs.writeFileSync(apiFile, 'function api(value) { return value; }\nmodule.exports = { api };\n');
    const info = require(ROOT + '/workspace.js').ensureWorkspace(uncheckedWs);
    require(ROOT + '/ast.js').syncWorkspaceAst(uncheckedWs, info.dbFile);
    const anchoredApi = await tool('record_fact', { kind: 'constraint', title: 'Api argument count', summary: 'Api takes one argument.',
      body: 'api takes exactly one argument.', evidence_symbols: ['api.js::api'], cwd: uncheckedWs });
    // Only the symbol anchor is left to vouch for the fact.
    await tool('update_fact', { id: anchoredApi.id, evidence: [], cwd: uncheckedWs });
    const DAY_AGO = Date.now() - 86400000;
    const writable = new D(info.dbFile);
    writable.prepare('UPDATE facts SET last_verified_at = ? WHERE id = ?').run(DAY_AGO, anchoredApi.id);
    writable.close();
    fs.writeFileSync(apiFile, 'function api(value, extra) { return value; }\nmodule.exports = { api };\n');

    const blind = startServer({ CAIPIRA_AST_BIN: path.join(uncheckedWs, 'no-such-caipira-ast') });
    try {
      await blind.call('initialize', INITIALIZE);
      const local = await blind.tool('search_facts', { query: 'api argument count', include_stale: false, cwd: uncheckedWs });
      const hit = local.facts && local.facts.find(f => f.id === anchoredApi.id);
      check('include_stale:false still returns the fact, still active', hit && hit.state === 'active', JSON.stringify(local));
      check('evidence_status reports the unchecked anchor', hit && hit.evidence_status && hit.evidence_status.unchecked === 1
        && hit.evidence_status.changed === 0 && hit.evidence_status.broken.length === 0, JSON.stringify(hit));
      check('no stale file is invented and the existing fields stay', hit && Array.isArray(hit.stale_files) && hit.stale_files.length === 0
        && typeof hit.trust === 'number' && hit.kind === 'constraint' && hit.summary === 'Api takes one argument.', JSON.stringify(hit));

      const envelope = await blind.call('tools/call', { name: 'search_facts', arguments: { query: 'api argument count', scope: 'all', cwd: tmp } });
      const text = envelope.result && envelope.result.content && envelope.result.content[0];
      check('scope:all keeps the JSON-RPC text envelope', envelope.jsonrpc === '2.0' && !envelope.error && text && text.type === 'text',
        JSON.stringify(envelope).slice(0, 200));
      const all = text ? JSON.parse(text.text) : {};
      const borrowed = all.facts && all.facts.find(f => f.id === anchoredApi.id && f.workspace === info.root);
      check('scope:all labels the result and carries its unchecked count', borrowed && borrowed.evidence_status?.unchecked === 1
        && borrowed.stale_files.length === 0, JSON.stringify(all).slice(0, 400));
    } finally {
      await blind.stop();
    }
    const kept = new D(info.dbFile, { readonly: true });
    const row = kept.prepare('SELECT state, last_verified_at FROM facts WHERE id = ?').get(anchoredApi.id);
    kept.close();
    check('SQLite: still active, last_verified_at not advanced', row.state === 'active' && row.last_verified_at === DAY_AGO, JSON.stringify(row));

    const healthy = await tool('search_facts', { query: 'api argument count', cwd: uncheckedWs });
    const seen = healthy.facts && healthy.facts.find(f => f.id === anchoredApi.id);
    check('with the parser available the anchor is checked and its change found', seen && seen.evidence_status?.unchecked === 0
      && seen.evidence_status?.broken[0]?.reason === 'symbol_signature_changed' && seen.stale_files.includes(path.join(info.root, 'api.js')), JSON.stringify(seen));
  }

  console.log('\n10. native module failure leaves MCP discovery and JSON-RPC errors usable');
  const nativeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-native-'));
  const preload = path.join(nativeHome, 'native.cjs');
  fs.writeFileSync(preload, `process.dlopen = () => {
      throw Object.assign(new Error('NODE_MODULE_VERSION 127 requires NODE_MODULE_VERSION 147 <private>hidden</private>'), {code: 'ERR_DLOPEN_FAILED'});
    };`);
  const broken = startServer({ CAIPIRA_HOME: nativeHome, NODE_OPTIONS: `--require=${JSON.stringify(preload)}`, CAIPIRA_DEBUG: '1' });
  try {
    const init = await broken.call('initialize', INITIALIZE);
    check('native failure still initializes MCP', init.result?.serverInfo.version === require('../package.json').version, JSON.stringify(init));
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await broken.call('tools/call', { name: 'list_sessions', arguments: {} });
      check(`native failure call ${attempt + 1} returns a protocol error`, response.jsonrpc === '2.0' && response.error?.code === -32000, JSON.stringify(response));
      check(`native failure call ${attempt + 1} keeps dependency details out of the client response`,
        response.error?.message === 'Caipira storage unavailable; inspect caipira logs', JSON.stringify(response));
    }
    const ping = await broken.call('ping', {});
    check('native failure keeps the server responsive', Boolean(ping.result), JSON.stringify(ping));
    const entries = fs.readFileSync(path.join(nativeHome, 'logs', 'errors.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    check('native failure is journaled once with sanitized metadata', entries.length === 1 && entries[0].component === 'mcp' &&
      entries[0].error.code === 'ERR_DLOPEN_FAILED' && entries[0].error.message.includes('NODE_MODULE_VERSION') &&
      !JSON.stringify(entries).includes('hidden'), JSON.stringify(entries));
    const logs = require('child_process').spawnSync(NODE, [ROOT + '/install.js', 'logs'], {
      encoding: 'utf8', env: { ...process.env, CAIPIRA_HOME: nativeHome, NODE_OPTIONS: `--require=${preload}` }, timeout: 10000
    });
    check('logs command works without native SQLite', logs.status === 0 && logs.stdout.includes('ERR_DLOPEN_FAILED') && logs.stdout.includes('Reproduce:'), logs.stdout + logs.stderr);
  } finally {
    await broken.stop();
    fs.rmSync(nativeHome, { recursive: true, force: true });
  }

  await server.stop();
  try { fs.rmSync(uncheckedWs, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(partial, { recursive: true, force: true }); } catch {}
  console.log('\n' + pass + ' passed, ' + fail + ' failed\n');
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error('CRASH', e.message);
  server.stop();
  process.exit(1);
});
