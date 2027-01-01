---
name: caipira
description: How to use Caipira, the shared memory and code map of every project. Load it at the start of every session, before the first step, again after every compaction, and whenever the text under "Caipira: ask before you open" is no longer in your context.
---

# Caipira: ask before you open

Caipira is the shared local-first cross-agent memory for Claude Code, Codex and Antigravity, and the map of this workspace. Its index follows every edit, whoever makes it, so an answer shows the file as it is now. If your client defers its tools, load them now.

| You want to | Call |
|---|---|
| know what is settled, before a task or at an unfamiliar error | `search_facts {query:"login timeout"}`: 1-3 specific words; `scope:"all"` asks every project |
| know what earlier sessions did, when no fact covers it | `search {query}`, then `get_observations {ids, expand:true}` for the full text of the few that matter; `list_sessions`, then `timeline {session_id}` to continue interrupted work |
| find a function, type, heading or rule | `workspace_symbols {query:"parseConfig"}` |
| see what a file or document contains | `workspace_symbols {path_prefix:"docs/plan.md"}`, then read only the section you need |
| read, change or check one symbol | `inspect_symbol {symbol:"src/store.ts::UserStore.add"}`; also `"UserStore.add"`, `"src/store.ts:120"` or a heading. Gives source, callers, callees, types and facts |
| know only who uses it | the same with `source:false` |
| ask about another project | `list_workspaces`, then its root as `cwd` |
| find text inside a body, or data | `rg`: the index does not hold it |

Use the most specific name you know; a general word such as "build" is the last resort. In Codex code mode: `text((await tools.mcp__caipira__inspect_symbol({symbol})).content[0].text)`.

## What an answer proves

- A fact is settled when nothing marks it: act on it, do not re-read its files. Marked NEEDS REVIEW, `drifted`, with `stale_files` or with `unchecked` above 0, it is a claim: check the symbol, then `update_fact` (`state:"active"` if it holds, else the correction).
- `match:"any"`: no fact has all your words; these share only some, so judge whether they fit.
- What a hook shows is a selection: summaries, titles, and lists that end with how many they leave out. Get the full text with `search_facts` before acting on a line that touches your task.
- `not_shown:N`: N more exist. Narrow the search before you conclude anything from the list. A long source is cut too and names its missing lines.
- A caller with `resolved:true` is certain; `resolved:false` matches by name only, so inspect that caller.
- Uses of fields, constants and data files are not tracked. Settle "nobody uses this" with `rg`.

## By role

- **Planner**: inspect every symbol the plan names, so its signatures and numbers are current.
- **Coder**: inspect a symbol before changing it. Done when every certain caller still holds or is changed too.
- **Tester**: inspect the changed symbol and its callers; test it the way a user or caller reaches it.
- **Reviewer**: every sentence of the plan, commit message and comments is a claim. Inspect the symbol that would make it true and cite `path:line`. Done when each changed member is inspected and each caller outside the change has a verdict: holds or breaks.

## Rules, memories, handoffs

Your client's own memory is not shared with the other agents: record here instead, unasked, the moment you learn it. Sort it with one question: does it say what agents must do or not do, or what is true?

- **An order is a rule**: `record_rule {title, summary, body}`. "Never commit", "comments in English", "only Python", "textures in Substance Painter". Signs: always, never, only, from now on, use X for Y, a correction of how you worked. Every agent gets every rule in full, so the summary must be the complete order; why goes in the body. Obey them all; only the user lifts one. A rule marked as not sent yet counts too: read it.
- **Knowledge is a memory**: `record_memory {title, summary, body}`. Who the user is and how they work, a goal, a deadline, a plan, where something outside the repository lives. The session start only names them: before work that a title touches, `search_facts {query: title}`. Check that a file or command it names still exists.
- **Unfinished work is a handoff**: `record_handoff {title, summary, body}` when you stop with work open, when the context is nearly full, and after each large step of long work: done and checked, not done, the exact next step, files, branch and commit, what failed. Done: `update_fact {id, state:"revoked"}`.
- The same title replaces the old one. What you learned from the code is a fact, below. Skip what only this conversation needs.

## Leave it better

- Settled something the next agent would lose time without (an error that took more than one try, a rule, a choice and its reason): `record_fact` at that moment, unasked, with `evidence_symbols` or `evidence`, and `improves` naming the skill or script to change. If a fact already covers it, `update_fact`: leave the evidence fields out to keep its links, since each one you pass replaces the old list. If it replaces a fact, `supersedes`. Never write a password or token in a fact; if one must be mentioned, wrap it in `<private>…</private>` and only a visible "redacted" is saved.
- After a pull, merge or large edit: `check_drift`.
- At the end of a plan: `retro` lists the open lessons. Work each into the file it names, then `update_fact {id, improved:true}`.
