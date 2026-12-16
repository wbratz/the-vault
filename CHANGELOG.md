# Changelog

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
