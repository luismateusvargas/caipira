# Caipira

**Shared memory for Claude Code, Codex, and Antigravity.** What one agent learns, the others know, and Caipira flags it when the code behind it changes. Local SQLite, no daemon, no cloud.

![Caipira demo: an agent records a decision, another agent recalls it, a code change flags it for review, and the blast radius of a function is shown](https://raw.githubusercontent.com/luismateusvargas/caipira/master/docs/images/demo.gif)

```sh
npm install --global @luismateusvargas/caipira
caipira install
```

You need Node.js 20 or newer and network access for the first install. The package is about 222 MB unpacked, because it bundles the embedding model and prebuilt binaries. See [Installation](#installation) for supported platforms and what the installer changes.

## Why Caipira

- **One memory for every agent.** Record a decision in Claude Code and get it back in Codex or Antigravity.
- **Facts that know when they are stale.** A fact can be tied to a file or a function. If that function's signature changes, the fact is marked `NEEDS REVIEW`. An edit inside its body does not raise a false alarm.
- **Code answers without opening the file.** Agents can ask for a function's signature, source, callers, and callees across 13 language families, and for one section of a Markdown or YAML file.
- **A map you can explore.** `caipira explore` shows your files, symbols, and facts, and what a change can reach.
- **Yours.** Everything is stored in SQLite on your machine. Only `caipira install` uses the network.

![Territory map of Caipira's own source code](https://raw.githubusercontent.com/luismateusvargas/caipira/master/docs/images/map.png)

## Numbers From Real Use

One day (2026-12-30) in one private project, with Caipira active in both clients:

| | Claude Code | Codex |
| :--- | ---: | ---: |
| Sessions | 17 | 93 |
| Model calls | 418 | 1,254 |
| Input tokens | 65.5 M | 65.5 M |
| Input read from prompt cache | 94.3% | 93.1% |

Codex called `inspect_symbol` 89 times. In the 88 calls that could be matched to a file, the median answer was 3,161 characters and the median file was 30,171 bytes.

**These numbers do not show savings.** There was no run without Caipira to compare with, the clients do their own prompt caching, and Codex also ran commands on every one of those files in the same session.

---

## Runtime Layout & Prerequisites

The npm package includes the global `caipira` bootstrap command, five prebuilt AST binaries, the production Explorer UI, and the local ONNX model. A host **Node.js >=20** and npm are needed only to bootstrap installation; the package has no runtime dependencies and global npm installation runs no native builds. No Rust toolchain, frontend build, or manual model download is needed.

The first `caipira install` needs network access to download **Node 22.23.4**, verify its pinned SHA-256 checksum, and install the locked runtime dependencies using that runtime's bundled npm. This includes the required `better-sqlite3` 12.9.0 native addon. Later installs reuse an intact runtime and unchanged, healthy dependencies without downloading them again.

Supported runtime targets are exactly:

| Operating system | C library | Architectures |
| :--- | :--- | :--- |
| Linux | glibc | x64, arm64 |
| Linux | musl | x64 only |
| macOS | — | x64, arm64 |
| Windows | — | x64, arm64 |

These are seven targets. Linux musl ARM64 and all other unlisted hosts are refused before installation writes. The Linux AST assets use static musl builds under the existing `linux-x64` and `linux-arm64` names. Linux is verified end to end; macOS, Windows, and release automation are checked at contract level only.

The installer keeps the deployed runtime and user data under `~/.caipira`:

```text
~/.caipira/
├── caipira.sh                  # Linux/macOS CLI launcher (uses bundled Node 22)
├── caipira.cmd                 # Windows CLI launcher (uses bundled Node 22)
├── runtime.js                  # Shared pinned runtime provisioning and validation
├── install.js                  # Installer, uninstaller, doctor, status, logs, prune, mode, explore CLI
├── node22/                     # Checksum-verified Node 22.23.4 runtime and bundled npm
├── package.json                # Deployed runtime dependency manifest
├── package-lock.json           # Locked runtime dependencies
├── errors.js                   # Structured, redacted error journal; rotates at 2 MB with one backup
├── mcp.js                      # Stdio MCP server (15 tools)
├── ast.js                      # Bridge to caipira-ast + in-process SQLite symbol queries
├── explore-server.js           # Local HTTP API & static bundle server for `caipira explore`
├── workspace.js                # Workspace root resolution & master.db registry
├── migrate.js                  # Transactional schema migrations (master v1 + workspace v1..v7)
├── store.js                    # Observation storage, redaction, FTS5 + hybrid embedding search
├── facts.js                    # Verbatim facts, file + symbol evidence verification, RRF recall
├── inject.js                   # Coverage + trust prompt-injection gate & session-start recall
├── compress.js                 # Boundary-protected prose compressor & FTS query builders
├── hooks/
│   └── universal-hook.js       # Cross-client lifecycle hook adapter (AST deltas & session digests)
├── bin/
│   └── caipira-ast             # Prebuilt Rust tree-sitter AST indexer for this host
├── explore-ui/
│   └── dist/                   # Prebuilt production UI bundle served by explore-server.js
├── node_modules/               # Locked dependencies installed with the bundled Node 22 npm
└── models/
    └── Xenova/all-MiniLM-L6-v2/ # Local quantized ONNX embedding model
```

Every Caipira command, hook, and MCP server runs on the deployment's pinned Node 22.23.4, never the host interpreter. The launchers do **not** fall back to Node on `PATH`: if the bundled runtime is missing, they exit with a request to run `caipira install`. Host Node upgrades and moving or deleting a source checkout do not affect registered hooks or MCP paths.

---

## Installation

Install the package globally and run its installer:

```sh
npm install --global @luismateusvargas/caipira
caipira install
```

The host Node.js >=20 starts the installer only; install provisions the deployment's own Node 22.23.4 and runtime dependencies before registering clients. Keep network access available for this first run.

From a source checkout on Linux, macOS, or Windows, run this command at the repository root, even when there is no existing `node22` or `node_modules` directory:

```sh
node bin/caipira-cli.js install
```

The installer detects Claude Code from `~/.claude/` or `~/.claude.json`, Codex from `~/.codex/` or `~/.codex/config.toml`, and Antigravity from `~/.gemini/` or `~/.gemini/config`. Absent clients are skipped without creating configuration directories. To select clients explicitly:

```sh
caipira install --clients claude-code,codex
caipira install --clients all --accept-risk
```

Aliases `claude` and `agy` are accepted. The list restricts registration to those clients. Each install records this selection (or the detected set when `--clients` is omitted), and `doctor` checks only those recorded clients; others are reported as not selected, never as failures. Older installs with no record retain detection-based checks. Configuring an undetected client requires `--accept-risk` or an interactive `[y/N]` confirmation. Without agreement, the installer exits with code 1 before deployment or client configuration changes.

On Linux and macOS, installation creates `~/.local/bin/caipira` and, when that directory is absent from PATH, adds one marked block to your shell startup file: `.bashrc` for bash, `.zshrc` for zsh, `.config/fish/conf.d/caipira.fish` for fish, or `.profile` for other shells. Bash on macOS also uses the first existing login file among `.bash_profile`, `.bash_login` and `.profile`, creating `.bash_profile` only when none exists. Existing content, permissions and symlinks are preserved; repeated installs keep a single block. Backups stay beside the startup path in your home directory. If a startup target cannot be written, installation keeps the launcher and prints a warning with the manual PATH command. On Windows, installation adds the deployment directory (normally `%USERPROFILE%\.caipira`) to the User `PATH` and broadcasts the environment change. Open a new terminal or `cmd` window to use `caipira`; no manual startup-file edit or sign-out is needed during normal installation. If the Windows notification fails, the registry update is kept and a warning explains that signing out completes the change. Then `caipira explore --no-open` works from any directory and selects that directory's workspace.

`caipira uninstall` removes Caipira's marked startup blocks, deleting regular startup files left empty only when the install created them. It also removes the Caipira-owned fish startup file when empty. Other pre-existing empty files are preserved with their permissions. Symlinks and their targets are kept, including empty targets; unwritable startup files produce a warning while uninstall continues. On Windows it removes only the matching deployment entry from User PATH and broadcasts the change again. Missing entries and unmarked files are left alone.

Installing from a separate checkout synchronizes the core JavaScript runtime, hooks, installer, launchers, runtime package metadata, built UI, and AST executable into `~/.caipira` (or `CAIPIRA_HOME`). Both npm and checkout installs provision the same pinned Node 22.23.4 and locked dependencies. Dependency upgrades are staged, validated by opening an in-memory SQLite database in a fresh bundled-runtime process, and swapped into place transactionally; failure keeps the previous dependencies. Existing databases, logs, and model files are preserved. Missing optional AST or UI assets produce warnings and retain deployed copies when available; they do not prevent client registration.

### What `install` Does
- Downloads and checksum-verifies Node 22.23.4 when needed, then installs locked dependencies with its bundled npm and verifies that native SQLite opens `:memory:`. Existing valid runtime and dependency installs are reused; obsolete bundled Node releases are removed only after successful installation and registration.
- Installs the matching prebuilt `caipira-ast` asset without `cargo`; source checkouts continue to build it with `cargo build --release` when no packaged binary is present.
- Copies the packaged Explorer UI and ONNX model into the deployment. Source checkouts can still build the UI when no prebuilt bundle is present.
- Stages the complete checkout runtime before promoting files by rename, restores the previous runtime if promotion fails, and replaces the UI bundle without leaving obsolete assets. Optional UI/AST assets unavailable in the checkout retain their deployed copies. A failed rollback retains recovery files and reports their location.
- Creates runtime directories (`logs/`).
- Installs the user PATH launcher and atomically registers the `caipira` stdio MCP server and lifecycle hooks for detected or explicitly selected clients (saving a `.caipira-backup` copy before modifying any file):
  - **Claude Code**: `~/.claude.json` and `~/.claude/settings.json`
  - **Codex**: `~/.codex/config.toml`
  - **Antigravity**: `~/.gemini/config/mcp_config.json` and `~/.gemini/config/hooks.json`
- Verify the installation at any time with:
  ```sh
  ~/.caipira/caipira.sh doctor
  ```

---

## Usage

### CLI Commands

Run via `~/.caipira/caipira.sh <command>` on Linux/macOS or `caipira.cmd <command>` on Windows:

| Command | Description |
| :--- | :--- |
| `install [--clients <list>] [--accept-risk]` | Provision pinned Node 22.23.4 and locked dependencies, synchronize the runtime and optional AST/UI assets, install the PATH launcher, and register detected or selected clients. |
| `explore [flags]` | Incrementally index the target workspace and launch the local graph & symbol inspector UI (`--port 4777`, `--host 127.0.0.1`, `--workspace <path>`, `--no-open`). |
| `doctor` | Verify deployed Node 22.23.4 and native SQLite, ONNX model, `caipira-ast` binary, `explore-ui/dist` bundle, `master.db`, all workspace databases, selected client configs, and active mode; warn about dangling registry rows and non-empty error logs. |
| `status` | Display current compression mode, retained error count, and aggregated counts of workspaces, observations, embeddings, facts, and recent sessions. |
| `retro` | Print the open lessons of the current workspace, grouped by the skill, script or command each should improve. |
| `logs [--limit N] [--clear]` | Show the newest 20 errors (or N) with sanitized one-line reproduction commands; `--clear` removes the journal and backup. Works even when native SQLite cannot load. |
| `mode <lite\|full\|ultra>` | Set the active prose compression intensity for newly recorded observations. |
| `prune` | Dry-run report of dangling workspace registry rows (whose project root is no longer found) and unclaimed `.db` files. `doctor` shows these as a warning. |
| `prune --apply` | Remove dangling registry rows and move their `.db` / `-wal` / `-shm` files, and any unclaimed `.db` files, into `database/archive/<timestamp>/`. Nothing is deleted: a moved, renamed, or unmounted project also looks gone, so its memory stays recoverable. Move a file back into `database/` to restore it, or delete the archive yourself. |
| `uninstall` | Remove Caipira MCP and hook registrations from Claude Code, Codex, and Antigravity (leaves `~/.caipira/database/` untouched). |

### Launching the Visual Explorer (`caipira explore`)

```sh
# Index the current working directory's workspace and open http://127.0.0.1:4777/
~/.caipira/caipira.sh explore

# Inspect a specific workspace on a custom port without opening a browser tab
~/.caipira/caipira.sh explore --workspace /path/to/repo --port 4888 --no-open
```

### MCP Tools

Once registered, Caipira exposes **15 tools** to your coding agent over MCP. Every tool except `list_workspaces` takes an optional `cwd`, the path of the workspace to ask (default: the server's working directory):

#### Knowledge Layer (Facts)
- **`record_fact`**: Record a durable workspace fact (`kind`: `'decision' | 'constraint' | 'preference' | 'status' | 'gotcha'`, `title`, `body`, optional `summary`, `evidence` array of file paths, `evidence_symbols` array of symbol selectors like `"src/store.ts::UserStore.addUser"`, `evidence_ranges` array of `{ path, start_line, end_line }`, `scope`, `confidence` `0..1`, `ttl_days`, `supersedes`, `improves`).
- **`record_rule`**: Record an order of the user for this project, such as "never commit" or "only Python" (`title`, `summary` of at most 300 characters, `body`). Every agent gets every rule in full at every session start. The same title replaces the old rule or memory, which is kept as history.
- **`record_memory`**: Remember what is true about the user or their work: who they are, goals, deadlines, places outside the repository (`title`, `summary`, `body`). The session start names every memory; a prompt that touches one brings its summary.
- **`record_handoff`**: Leave unfinished work for the next session or agent (`title`, `summary`, `body`). The next session start shows it until `update_fact` sets `state: 'revoked'`; after 14 days it is marked for review.
- **`search_facts`**: Search durable facts ranked by trust (`relevance × freshness`). All words must match; when no fact has them all, up to five facts with any of them are returned and marked `match: "any"`. Supports `include_stale` (default `true`) and `scope` (`'workspace'` default, or `'all'` to fuse results across every registered workspace via Reciprocal Rank Fusion). Each result keeps `state`, `trust`, and `stale_files` and adds the evidence check's `evidence_status`, whose `unchecked` count is symbol evidence the parser could not re-read just now: such a fact is unverified, not current, and no drift is assumed for it.
- **`update_fact`**: Revise a fact in place (`kind`, `title`, `body`, `summary`, `scope`, `evidence`, `evidence_symbols`, `evidence_ranges`, `confidence`, `ttl_days`, `improves`, `improved`) or transition its `state` (`'active' | 'needs_review' | 'superseded' | 'revoked' | 'proposed'`). Setting `state: 'active'` re-baselines local file and symbol evidence fingerprints and renews TTL verification. Each evidence field replaces what was linked before.
- **`retro`**: List the lessons whose `improves` target (a skill, script or command, set with `record_fact`) has not been changed yet, grouped by target and with their linked files and symbols. After editing the target, close the lesson with `update_fact` and `improved: true`.
- **`check_drift`**: Re-verify active facts against their on-disk evidence files and AST symbol signatures (`stat` + `sha256` + `signature_hash` + `ttl_days`) and return only the drifted facts alongside `files_to_reread`.
- **`list_workspaces`**: List all registered workspaces in `master.db` with their root paths, database files, and last-seen timestamps. Pass a root as `cwd` to any other tool to ask that project.

#### Structural Code Intelligence Layer (AST Symbols)
- **`workspace_symbols`**: Find definitions by `query` (FTS5 over name, qualified name, signature, and docstring) or outline one file or folder with `path_prefix`, filtered by `kind`, `public_only`, and `limit`. The answer is `{files}`, with `not_shown` (the exact number of further matches) and a `hint` when the limit cut it; `search` (`{results}`), `list_sessions` (`{sessions}`), `timeline` (`{observations}`) and `search_facts` do the same, and `inspect_symbol` gives `not_shown` per list. Results are grouped by file with each symbol's id, line range, signature, and first doc words. The index is synced at every call.
- **`inspect_symbol`**: Get a symbol's source code, contract and relationships without opening the file. `symbol` is an id, `"path/to/file.ts::Qualified.name"`, `"path/to/file.ts:line"`, or a name, optionally narrowed by `path`. Returns the signature, `params`, `return_type`, `doc_summary`, `callers`, `callees`, type use, inheritance, file imports, and anchored `facts` with live `evidence_status`; empty lists are left out. `source` comes last in the same JSON object (`path:first-last`, then the lines on disk), cut at 200 lines or 9,000 characters with a note naming the missing lines; `source: false` leaves it out.

#### Episodic Layer (Observations & Sessions)
- **`search`**: Hybrid FTS5 BM25 + 384-dim cosine similarity search over session observations and session digests (with automatic substring `LIKE` fallback).
- **`get_observations`**: Fetch specific observation rows by ID (`ids` array, up to 500), with optional `expand: true` to expand lexicon abbreviations back to full prose.
- **`list_sessions`**: List recent coding sessions with client (`ide`), `cwd`, start/end timestamps, and session IDs.
- **`timeline`**: Retrieve chronological observations for a given `session_id`.

### Privacy Redaction (`<private>`)

Any text wrapped in `<private>...</private>` inside prompts, tool outputs, or summaries is stripped before observation storage, session digest synthesis, or debug traffic logging:

```text
Connected to staging DB with token <private>sk-live-secret</private>.
```

In a fact the secret is removed too, but the tag stays as `<private>redacted</private>`, so whoever reads the fact in `caipira explore` sees that something was redacted. A fact with an unclosed `<private>` is refused.

---

## How It Works

Caipira gives **Claude Code**, **Codex**, and **Antigravity** a shared, persistent, per-workspace SQLite second brain and structural code intelligence layer. During agent sessions, there is no background daemon, no cloud dependency, and no external vector database—everything runs locally over `stdio`, direct SQLite (`better-sqlite3` with WAL + FTS5), a compiled Rust `tree-sitter` AST engine (`caipira-ast`), and a local quantized ONNX embedding model (`Xenova/all-MiniLM-L6-v2`). When you want to inspect or curate a workspace visually, `caipira explore` launches an on-demand local graph and symbol workbench on `127.0.0.1:4777`.

Coding sessions across different AI clients normally lose context as soon as a transcript ends—forcing every new session to re-read files, re-trace call graphs, and re-derive architecture decisions from scratch. Caipira solves this through five core mechanisms:

### 1. Two-Tier Memory Architecture (`facts.js` + `store.js`)
Caipira separates **what happened** from **what is currently true**:

- **Facts (`facts.js` — Standing Knowledge Layer)**:
  - Durable statements of current truth (`decision`, `constraint`, `preference`, `status`, `gotcha`, `rule`, `memory`, `handoff`) stored **verbatim** so exact technical terms, paths, and identifiers are never altered.
  - **Two-tier file evidence (`fact_evidence`)**: When a fact is recorded with `evidence: ["/abs/path/to/file.js"]`, Caipira stores the file's `size`, `mtime`, and `sha256`. On subsequent checks, `fs.statSync` acts as a microsecond fast gate; only if `size` or `mtime` moved does Caipira compute `sha256` to verify whether content changed.
  - **Symbol-level AST signature anchors (`fact_symbol_evidence`)**: Facts can be anchored to specific symbols (`evidence_symbols: ["src/store.ts::UserStore.addUser"]`) or line ranges (`evidence_ranges: [{ path, start_line, end_line }]`). Writes (`record_fact`, `update_fact`, and Explore mutations) fail closed if an anchored file cannot be re-parsed. On subsequent checks, internal edits to a function body that leave its normalized `signature_hash` intact **do not** trigger false drift—the file hash is automatically re-baselined while keeping the fact `active`. Only when the anchored symbol's signature changes or the symbol is removed does Caipira flip the fact to `needs_review`; if the parser is unavailable or hits its deadline (`AstRefreshScope`), unchecked symbol anchors are reported via `unchecked` rather than silently trusted or falsely marked drifted.
- **Observations & Session Digests (`store.js` — Episodic Layer)**:
  - Append-only log of session prompts, tool calls, model invocations, and session summaries captured automatically by lifecycle hooks.
  - Automatically strips `<private>...</private>` blocks and compresses prose (`compress.js`) while strictly preserving code fences, inline code, URLs, file paths, dates, versions, numbers, and identifiers.
  - At `Stop` / `SessionEnd`, Caipira deterministically synthesizes a multi-turn **`session_digest`** observation (intent, key decisions, modified files/symbols, and verification commands) and records touched files/symbols in `session_touches`.
  - Indexed with dual-form FTS5 (`porter unicode61`, matching both abbreviated and expanded lexicon forms) and backfilled on idle with 384-dimensional local embeddings for hybrid BM25 + cosine similarity search.

### 2. Polyglot Incremental Rust AST Engine (`rust/caipira-ast` + `ast.js`)
- A standalone Rust binary (`caipira-ast`) powered by `tree-sitter`, `ignore`, and `rayon` indexes **13 language families**:
  - **JavaScript** (`.js`, `.mjs`, `.cjs`)
  - **TypeScript** (`.ts`, `.mts`, `.cts`)
  - **React JSX / TSX** (`.jsx`, `.tsx`)
  - **Vue 3 SFCs** (`.vue`, with line-preserving masking of non-`<script>` / `<script setup>` blocks so line numbers match the original file)
  - **Python** (`.py`)
  - **Rust** (`.rs`)
  - **Go** (`.go`)
  - **C / C++** (`.c`, `.h`, `.cpp`, `.cc`, `.cxx`, `.hpp`, `.hh`)
  - **C#** (`.cs`; names are qualified by type, not by namespace, and calls into other files are matched by name)
  - **HLSL** (`.hlsl`, `.hlsli`, `.cginc`, `.compute`)
  - **Unity ShaderLab** (`.shader`: the HLSL blocks at their original lines, and the shader itself with its material properties)
  - **Shell** (`.sh`, `.bash`: functions, the calls between them, and sourced files)
  - **PostgreSQL and PL/pgSQL** (`.sql`: tables with their columns, views, types, functions, and the tables and functions a body uses)
- **Markdown** (`.md`, `.markdown`) headings and **YAML** (`.yaml`, `.yml`) keys and labelled list entries are symbols too (`section`, `key`, `entry`), named by their path (`docs/plan.md::Parts > Part 3`; the document's title is left out). Their `signature_hash` covers the whole section, so a fact anchored to one drifts when that section's text changes. They are never public, which keeps them out of the startup map. Lock files (`*-lock.yaml`) are skipped.
- Extracts structured symbols (`function`, `method`, `class`, `struct`, `interface`, `trait`, `enum`, `type`, `union`, `const`), structured parameters (`name`, `type_annotation`, `default_value`), `return_type`, `doc_summary`, normalized `signature_text`, 64-bit truncated SHA-256 `signature_hash` (`hex::encode(&Sha256::digest(&payload)[..8])`), and dependency edges (`calls`, `imports`, `uses_type`, `extends`, `implements`).
- **Three-tier incremental sync**: `(size, mtime_ms)` fast gate → `sha256` content gate → `tree-sitter` parse only on modified files, plus probe-based cross-file relinking (`ast_links` / `ast_link_probes`) so newly added or edited exports automatically resolve callers and importers across the workspace. Stored symbol rows (`1`-based line spans and `params_json`) are validated on read so corrupt rows fail transactionally without partial writes.
- **Always current symbols**: Every symbol call first syncs the index, which costs one `stat` per unchanged file (about 12 ms for 800 files), so long sessions see edits made by shell commands, git, or other agents. The searches themselves (`workspace_symbols`, `inspect_symbol`) run as pure in-process SQLite queries (`ast_files`, `ast_symbols`, `ast_edges`, `ast_symbols_fts`) in `ast.js`.

### 3. High-Precision Prompt Injection & Subpath Recall (`inject.js`)
- **Silence by default on prompts**: Prompt-driven injection (`buildPromptInjection`) gates independently on **term coverage** (`MIN_COVERAGE = 0.4` over meaningful domain terms) and **evidence trust** (`MIN_TRUST = 0.25`, combining state weight, confidence, evidence freshness, and TTL). Unrelated prompts inject `null`.
- **Subpath-aware session start (`buildInjection`)**: Boosts facts whose evidence files or symbol anchors lie under the session's active subdirectory (`+0.25`; the workspace root, cwd, and existing evidence files are compared by their real paths, so a workspace registered or recorded through any symlink keeps its locality, while deleted evidence is compared as recorded), flags every fact in `needs_review` state or with changed evidence as `(NEEDS REVIEW)`, includes recent episodic session digests (`Recent sessions:`), and injects the workspace's global public symbol map (`Workspace symbols:`) as `- path::qualified_name (kind Lstart-end)` lines within a 9,500-byte budget for the whole startup message (at most 64,000 via `opts.budget`), because Claude Code and Codex cut longer hook output. When the map does not fit, symbols are kept by priority — active subpath, then incoming call/type/import fan-in, then shallower paths — printed in deterministic `(subpath, path, line)` order, and closed with a `(... N more public symbols omitted to fit budget; use workspace_symbols or inspect_symbol)` notice, which still appears under the header when not even one symbol fits. A block that cannot be read is left out and reported on stderr while the others are kept.
- **Rules first, memories by name**: The session start sends all rules in full before anything else; rules that do not fit, or that another agent records meanwhile, come with the next message. Then come open handoffs (the newest whole when it is short) and the titles of the memories. To use Caipira instead of a client's own memory, turn that one off; in Claude Code, set `"autoMemoryEnabled": false` in `~/.claude/settings.json`.
- **No silent cuts**: The session start opens by telling the agent to load the `caipira` skill, now and after every compaction, and that what follows is a selection. Every shortened list of facts, memories, sessions, callers or changed symbols ends with the number left out and the tool that gives them.
- **Told once per session**: The `session_shown` table records which facts a session was given, so later hooks do not repeat them. An edited or newly drifted fact is given again, and so is everything after a compaction that starts the session anew. A write that puts a fact in doubt is reported with that same tool call.
- **Cache-safe prompt turns**: `UserPromptSubmit` and later Antigravity `PreInvocation` steps inject only prompt-matched facts (`Caipira recalled facts:`) and drift notices. They never repeat `Workspace symbols:` or `Recent sessions:`, so the conversation prefix stays cacheable and an unrelated prompt injects nothing.

### 4. Fail-Open Cross-Client Lifecycle Adapter (`hooks/universal-hook.js`)
- A single hook adapter handles lifecycle payloads for Claude Code, Codex, and Antigravity (`SessionStart`, `UserPromptSubmit`, `PostToolUse`, `PreInvocation`, `PostInvocation`, `Stop`, `SessionEnd`).
- **The skill is always there**: every session starts with [`skills/caipira/SKILL.md`](skills/caipira/SKILL.md), which teaches when to call which tool and what an answer proves. `caipira install` deploys it and the session-start hook gives it whole, so no agent has to load it; Claude Code fires that hook again after a compaction. It is the only copy of these instructions: edit it there.
- **Once-per-session context**: `SessionStart` (Claude Code, Codex) and the first `PreInvocation` (Antigravity) incrementally sync the workspace AST index (`caipira-ast index`, 5 s timeout), re-verify every fact, and inject standing facts, recent session digests, and the global public symbol map once. If `caipira-ast` is missing, times out, or fails, the hook logs to stderr and injects from the existing index; a sync that could not read some paths keeps their previous symbols and logs a bounded warning. `UserPromptSubmit` injects only prompt-matched facts and drift notices.
- **Bounded startup**: All parser work for recall — the sync, then any per-file re-index an evidence check needs (2 s each, at most once per file per run) — ends within 9 s of the hook starting, below the 15 s hook timeout the installer registers. After a parser timeout or a missing parser nothing more is spawned, and symbol evidence that could not be re-checked keeps its fact from counting as verified: in standing, prompt, and Antigravity first-step recall it is marked `(NEEDS REVIEW — symbol evidence could not be checked)`.
- **Real-time AST delta & blast-radius reminders**: On `PostToolUse` file writes (`Edit`, `Write`, `edit_file`, `write_file`, `MultiEdit`, `apply_patch`), Caipira runs `caipira-ast update-file` (<50 ms). When a modified or removed symbol's signature changes and has callers or anchored facts, the hook emits a concise model-visible reminder (`hookSpecificOutput.additionalContext` / `injectSteps`) showing the before/after signature, affected callers, and facts moved to `needs_review`.
- Always exits `0` with valid client JSON so a memory or parser error can never block your coding client. Malformed or non-object input, wrongly typed fields, and storage failures get the client's plain acknowledgement (`{}` for Codex and Antigravity, `{"continue":true}` for Claude Code); the details go to stderr only.

### 5. Interactive Graph & Symbol Workbench (`caipira explore`)
- Launches a local HTTP server (`explore-server.js` on `127.0.0.1:4777`) serving a compiled React 19 + TypeScript + HTML5 Canvas application (`explore-ui/dist`) styled in a dark-gray (`#0d0e11` / `#14161b` / `#1c1f26`) and crimson (`#7f1d1d` / `#b91c1c` / `#dc2626`) palette:
  - **Territory Map**: The graph is laid out like a game map rather than a force cloud. Directories become nested regions, chains of single-child directories merge (`sota_app/src`), each file is a card listing its symbols (long files wrap into columns), facts sit in a `Knowledge` region by category with drifted ones first, and sessions sit newest first in `Sessions`. The layout is deterministic and overlap-free, and labels never collide. Detail follows the zoom: from afar you see regions and their names, nearer you see file cards, and close up you see symbol names with caller counts. Drag to pan, use the wheel or `+`/`-` to zoom, double-click to travel into a region or card, click a region too small to show its content to zoom into it, and use the minimap or the "you are here" trail to jump. Hovering or selecting a node draws its own links, colour-coded by kind, and labels where they lead. Hovering a region header draws that region's routes to the rest of the map. The side panel toggles layers (files, unindexed files, symbols, facts, superseded facts — hidden by default — and sessions) and link kinds, can draw routes between regions, and holds a region tree that hides a region or travels to it. The explorer requests up to 5,000 nodes per graph.
  - **4 Graph Perspectives**: `Unified` (files, symbols, facts, and sessions), `Architecture` (code structure, call graph, imports, type dependencies, and inheritance), `Knowledge` (standing facts, sessions, and evidence targets), and `Impact` (1–3 hop blast-radius neighborhood around any focused symbol). Fact nodes carry `symbolAnchors` (counted from the stored anchors, whatever edges a view or cap keeps) and `uncheckedSymbols`; an anchored fact whose count is positive or unknown is drawn with a dashed outline and described `Evidence not checked` on hover and in its summary, while `trust` stays the stored score.
  - **Madar-Style Symbol Inspector Drawer**: Inspects any symbol's `RECEIVES (INPUTS)` (parameter names, clickable workspace type annotations, default values), `RETURNS (OUTPUT)`, docstring summary, `CALLED BY (UPSTREAM)` and `CALLS (DOWNSTREAM)` (including unique member-call resolution), `TYPE CONNECTIONS`, `LINKED FACTS` (with live drift badges, `Focus Impact`, and `+ Attach Fact`; each carries `unchecked_symbols` beside the index comparison in `evidence_status`, so a signature match whose evidence was not re-read is marked `Evidence not checked` and labelled as last indexed), and a workspace-confined source code preview.
  - **Live Knowledge Board**: See and change what the agents hold: one click shows the `Rules`, `Memories` or `Handoffs`, and each can be written, edited, archived and restored (`Archived` filter). Open sessions hear of a new, changed or removed rule with their next message. Browse, search, and filter facts by category (`decision`, `constraint`, `preference`, `status`, `gotcha`, `rule`, `memory`, `handoff`) and state (`active`, `needs_review`, `superseded`, `revoked`). Create facts anchored to symbols or files, edit in place, supersede with a replacement fact, archive (`revoked`), reaffirm drifted facts (re-indexing evidence files via `caipira-ast` and re-baselining `signature_hash` + `sha256`), or trigger an explicit `Re-check Drift`. Each fact from `/api/facts` carries `uncheckedSymbols`: how many symbol anchors the newest check covering the fact (a re-check, a text search — including candidates it checked but did not return — or a write that re-read its anchors; kept per workspace database) could not re-read from source, or `null` when no check covered the fact. A symbol's `current` compares its anchor with the indexed signature, so the board marks an anchored fact whose count is positive or unknown `Evidence not checked` and labels its trust unverified, separately from `NEEDS REVIEW` and `changed`.
  - **Omni-Search (`Ctrl+K` / `Cmd+K`)**: Instant search across symbol names, parameter types, return types, file paths, and standing facts.
  - **Hardened Local Security**: Loopback binding by default, DNS-rebinding `Host` header check, same-origin `application/json` CSRF enforcement on writes, strict CSP headers, and symlink-aware workspace path confinement.

---

## Configuration

### 1. Prose Compression Mode (`lite` | `full` | `ultra`)
Set via `caipira.sh mode <lite|full|ultra>` (stored in the `active` file next to `store.js`; defaults to `full`):
- **`lite`**: Strips conversational fillers and pleasantries; abbreviates core long words (`configuration` → `config`, `implementation` → `impl`, `documentation` → `docs`, `repository` → `repo`).
- **`full`**: Also strips articles (`the`, `a`, `an`) and hedges, and applies the full technical lexicon (`database` → `db`, `authentication` → `auth`, `transaction` → `tx`, `middleware` → `mw`, `because` → `b/c`, `with` → `w/`, `without` → `w/o`, etc.).
- **`ultra`**: Maximum prose reduction for high-volume observation logs (`configuration` → `cfg`, broader hedge/filler removal).

*(Note: Code blocks, inline code, URLs, file paths, versions, dates, numbers, and camelCase/snake_case/kebab-case identifiers are always preserved untouched, and Facts in `facts.js` are always stored verbatim regardless of mode.)*

### 2. Custom Workspace Grouping (`.caipira-workspace`)
By default, `workspace.js` resolves any directory to its nearest enclosing `.git` or `.hg` root (or package manifest if not in VCS). To group multiple repositories into a single shared workspace database—or override a nested `.git` boundary—create an empty `.caipira-workspace` file in the desired root directory:

```sh
touch /path/to/workspace-root/.caipira-workspace
```

### 3. Environment Variables

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `CAIPIRA_HOME` | `~/.caipira` | Redirects databases and logs to a custom directory. During install, it also selects the runtime deployment and launcher target. Hooks, MCP and the launcher read this variable from their own environment (default `~/.caipira`); install does not register it in client configurations. |
| `CAIPIRA_AST_BIN` | `<root>/bin/caipira-ast` | Overrides the path to the `caipira-ast` executable. |
| `CAIPIRA_MODEL_PATH` | `<root>/models` or `~/.caipira/models` | Overrides the directory containing `Xenova/all-MiniLM-L6-v2`. |
| `CAIPIRA_DEBUG` | unset (`0`) | Set `CAIPIRA_DEBUG=1` to enable `<private>`-redacted MCP JSON-RPC traffic logging to `logs/mcp_traffic.log` (rotates to `.1` at 5 MB). |

Runtime failures and degraded fallbacks are recorded synchronously in `logs/errors.jsonl`, including Node version, native ABI, Caipira version, platform, and a shell reproduction hint with a synthetic payload. Private blocks and common credential formats are redacted. The journal rotates at 2 MB and keeps one backup; doctor/status count retained entries across both files. If the log directory is unavailable, hooks still return their client acknowledgement and exit successfully.

---

## Running the Test Suite

Every test suite runs against an isolated temporary `CAIPIRA_HOME` (`test/fixtures.js`) so tests never read or mutate your live `~/.caipira/database/` files:

```sh
# 1. Run all Node integration & unit suites (store, workspace, facts, inject, hooks, install, ast, symbol-recall, explore):
# From ~/.caipira (where node22/ and node_modules/ live locally):
~/.caipira/node22/node-v22.23.4-linux-x64/bin/node test/run-all.js

# From a repository checkout using ~/.caipira's runtime and dependencies:
NODE_PATH=~/.caipira/node_modules ~/.caipira/node22/node-v22.23.4-linux-x64/bin/node test/run-all.js

# 2. Run the Rust AST engine unit tests & Clippy lints:
cargo test --manifest-path rust/caipira-ast/Cargo.toml
cargo clippy --manifest-path rust/caipira-ast/Cargo.toml -- -D warnings

# 3. Run the explore-ui TypeScript typecheck, Vitest suite, and production build:
PATH="$HOME/.caipira/node22/node-v22.23.4-linux-x64/bin:$PATH" npm --prefix explore-ui run typecheck
PATH="$HOME/.caipira/node22/node-v22.23.4-linux-x64/bin:$PATH" npm --prefix explore-ui test
PATH="$HOME/.caipira/node22/node-v22.23.4-linux-x64/bin:$PATH" npm --prefix explore-ui run build
```

---

## Releasing

Releases are cut from an annotated `vX.Y.Z` tag. Set the same version in `package.json`, `package-lock.json`, `runtime/package.json`, and `runtime/package-lock.json`, commit, then tag and push:

```sh
# --cleanup=whitespace keeps Markdown headings (lines starting with #) in the notes.
git tag -a --cleanup=whitespace -F release-notes.md v2.5.0
git push origin master v2.5.0
```

The tag runs `.github/workflows/release.yml`:

1. It rejects a tag that does not match both manifests.
2. It builds and tests the five AST targets (the Linux binaries are static musl builds) and runs the Node suite on the pinned Node 22.23.4.
3. It packs the npm tarball with the prebuilt UI and checksum-verified model.
4. It publishes that tarball to npm with [trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC), so no npm token is stored, and npm adds provenance.
5. It creates the GitHub release from the same tarball, the AST binaries, and a `SHA256SUMS` file, using the tag message as the release notes.

npm accepts a trusted publisher only for a package that already exists, so the first release needs one manual step. The publish job fails with instructions, then:

```sh
# Download the run's `release` artifact, then publish its tarball once (prompts for 2FA):
npm publish luismateusvargas-caipira-2.5.0.tgz --access public
# Trust this repository's release workflow for later releases (npm 11.15.0+, 2FA):
npm trust github @luismateusvargas/caipira --file release.yml --repo luismateusvargas/caipira --allow-publish
```

Re-run the failed jobs. The publish job sees that the same tarball is already on npm and skips it, and the GitHub release is created.

---

## License

Released under the [GNU General Public License v3.0](LICENSE) (`GPL-3.0-only`).
