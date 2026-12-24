# Changelog

## 0.9.1 (2026-12-24)

### Fix the Obsidian setup command in the README

The command had `--exclude "Journal"` in it, and setup stops when no folder has that name, so pasting it failed for anyone without a `Journal` folder. It is gone from the command: setup lists your folders and asks which to keep private. No code changed.

## 0.9.0 (2026-12-24)

### Add the-vault to an Obsidian vault you already use

`the-vault init --obsidian ~/MyVault` puts a vault in one new folder, `the-vault/`, inside an existing Obsidian vault. New ([Obsidian](docs/spec/obsidian.md)):

- **Your notes are searchable**, by file name, alias, tag, heading and text. A note asked for by its name or an alias comes first.
- **They are never written to.** The nightly loop reads them and writes only in `the-vault/`. The test suite runs the whole loop and checks that every original note has the same bytes and modified time.
- **Links both ways.** Its pages get `[[links]]` to your notes that they name or that cover the same ground. A link from a note to one of its pages counts in lint.
- **A note that disagrees with a page** is filed in `the-vault/proposed.md` with both sentences quoted.
- **`--exclude "Journal,Work/HR"`** keeps folders out of search and the nightly loop. Obsidian's template folders and "Excluded files" are picked up. A name that matches nothing stops `init`, and `doctor` warns about it later.
- A session started anywhere inside the Obsidian vault finds the vault in it.

A vault without a `notes:` setting works as before, apart from these fixes:

- Search finds words in any alphabet, accents included. It read only A-Z and digits.
- `git.commit` works when the vault is a folder inside a larger repository. It failed with a pathspec error. Such a vault is never pulled or pushed.
- Lint accepts a link to a page with `#` in its name, no longer stalls on a very long line of brackets, and doesn't take git's index lock.

## 0.8.0 (2026-12-18)

### Hand back the session's own record after a compaction

After a compaction the agent keeps the summary but loses what it was in the middle of: it redoes work and acts on decisions that had changed. Measured on the author's own sessions (12 real compactions, judged blind), the summary alone gave 0.50 stale actions per reply; the summary plus a searchable copy of the transcript and the last few minutes of the session handed back gave 0.04-0.07, on a stronger and a weaker model. New ([compaction, layer 6](docs/spec/compaction.md#6-hand-back-the-sessions-own-record)):

- PreCompact renders the whole session to readable text, `[L<line> <role>]` per turn, tool calls clipped to 500 characters and results to 1,500, in `<state>/compact/<session>-<n>.txt` (private: folder 0700, files 0600), plus its last 4,500 characters as `<session>-<n>.tail.txt`. Kept 14 days. One pass serves the ledger and the copy, and a later compaction renders only what is new: on a 108 MB transcript of small records, a cold PreCompact hook has p90 614 ms and the SessionStart injection p90 231 ms.
- After the compaction, SessionStart adds, first, the file's path with the rule "Before you say you don't know something, ask the user for it, redo work, or rely on a detail you are unsure of, you must first Grep that file for it (Read around the hits).", then the tail, then the existing restore. On `--resume`, the tail only if nothing was typed since.
- Works on Claude Code and Codex: one transcript reader serves the ledger, the restore, recall and the readable copy. On Codex 0.166 code mode, what a command printed is read from its `CommandExecution` event into the copy, so it is no longer missing; it is not counted as read for the ledger, since the model saw only what its script returned. Checked live on Claude Code 2.1.352 and Codex CLI 0.166.0: after the compaction, with no new message, the model quoted sentinels from the tail and grepped the copy for a fact planted earlier. Codex delivery: [Agent hosts](docs/spec/hosts.md).
- `compaction.jsonl` rows `pre-compact-lookup` and `session-start-lookup` carry `lookup: "v1"` and the size of each injected part; a SessionStart with no matching copy is logged too.
- `VAULT_LOOKUP=off` or `compaction: {lookup: false}` turns this layer off; `VAULT_COMPACTION=off` turns it off with the rest.

## 0.7.0 (2026-12-16)

The first npm release since 0.6.0. It adds compaction protection and includes everything in 0.7.0-rc.1 below, which was never published.

### Compaction protection

Claude Code replaces a long session with a summary the model writes. A name the session read survives only if the summary keeps it. New, all mechanical and fail-open ([compaction](docs/spec/compaction.md)):

- `init` writes a `## Compact Instructions` section into the vault's `CLAUDE.md` asking the summarizer for a facts ledger.
- A PreCompact hook gives the summarizer a ledger of the vault terms, IDs, URLs and files the session read since the last compaction, and saves it.
- After a compaction, what the summary dropped is put back with transcript line numbers: PostCompact compares and queues it for the next prompt or tool call (Claude Code writes the summary to disk only after SessionStart returns); on `--resume`, SessionStart compares and adds it.
- On outward writes after a compaction (pull requests, issues, comments, API writes, MCP create/send tools, curated vault pages), PreToolUse names product-like phrases the session never read and shows what it read before the compaction about the subjects the write names.
- `the-vault recall --session <id> "<terms>"` searches one session's own tool results across its compactions.
- Every layer logs to `compaction.jsonl` in the state folder, including how much of the ledger each summary kept.
- New hooks: PreCompact and PostCompact. Re-run `the-vault install` (or `install --global`) to add them; `doctor` warns while PreCompact is missing. `VAULT_COMPACTION=off` or `compaction.exclude: true` turns it off.
- Codex, with capture opted in: PreCompact saves the ledger (Codex hook output cannot add instructions to the summary), PostCompact reads the rollout's `compacted` record (when Codex keeps the summary encrypted, only the plain messages it kept are compared, and the restore says so), SessionStart (`compact`) puts back what it dropped, outward writes are checked, and `recall --session` finds rollouts. `install --host codex` adds PreCompact and PostCompact. Checked against Codex's schemas and source, not live.

## 0.7.0-rc.1

Codex support is experimental. Installing command hooks and enabling transcript capture are separate choices. See [Agent hosts](docs/spec/hosts.md) for setup and exclusions.

### Claude Code compatibility

- Claude remains the default. Existing transcript keys, note names and raw files are retained. The host adapter also filters recognizable credentials and checks file containment.
- Private Claude sessions still receive the router, standing rules and triggers. They do not receive transcript recall or transcript-based Stop summaries. Unreadable privacy settings block transcript access without disabling Claude guidance.
- Use `session_knowledge.skip` for directories and `session_knowledge.private` or a [local private list](docs/spec/hosts.md#private-sessions) for IDs. Existing IDs in `skip` continue to exclude those sessions.
- Explicit `learn <id>` retains the Claude override for settling, `since` and automatic learning exclusion. Private IDs and repository restrictions still apply. Codex capture remains opt-in even for manual selection.
- Recall now respects explicit repository, skip, date and exclusion settings for both hosts. This reduces what a prompt in another project or host can retrieve.
- Already extracted notes remain eligible for integration when capture stops. Private IDs still block them. Only user-attributed items tagged as instructions enter the lesson queue.

### Reliability

- Learning skips completed, unchanged Claude files before opening them. Changed or resumed sessions with a saved digest must pass prefix verification.
- Codex note integration checks durable provenance and no longer requires a live rollout. Invalid provenance produces a diagnostic.
- Model errors identify common causes without copying arbitrary backend output into logs.
- Locks support filesystems without hard links. CI adds Windows on Node 22.
