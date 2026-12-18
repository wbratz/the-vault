# Agent hosts

Claude Code and OpenAI Codex share one Markdown vault, one extraction backend and one cadence. Both use the same router, file triggers, standing rules, search, lesson queue and wiki integration. Claude remains the default host when `--host` is omitted. Its session keys and existing raw files retain their original format.

## Install Codex hooks

From the project that should use the vault, set `VAULT_ROOT` if the vault is elsewhere, then run `the-vault install --host codex`. This adds commands to the project's `.codex/hooks.json`. Add `--global` to use `$CODEX_HOME/hooks.json` across projects. If `CODEX_HOME` is unset, it defaults to the user's `.codex` directory. Open Codex in the target project and use `/hooks` to review and trust the definitions. The installer writes the configuration only. `the-vault doctor` can report overlapping file and inline wiring and matching cached plugins. Review the active sources in `/hooks`.

Use `the-vault install --host codex --remove` in the project to remove its entries. Add `--global` to remove the global entries. The corresponding Claude commands still use `.claude/settings.json`.

## Enable transcript capture

Add an explicit project path allowlist to `vault.yaml`. Use absolute paths or paths starting with `~/`. With capture enabled, an invalid allowlist disables both Codex hooks and capture. Run `the-vault doctor` to check paths and unrecognized clients.

```yaml
codex:
  capture: true
  repos: [/absolute/path/to/project]
  include_headless: false
```

Run `the-vault learn --dry-run` after opting in, before starting the first session you want to capture. The first learning, recall, or installation operation with a valid opt-in records the machine-local cutoff in `.the-vault/codex-activated`. Only sessions created after activation are eligible, including for manual learning. Existing sessions do not backfill. Hook installation alone grants no transcript capture. With capture disabled, eligible project hooks can still deliver wiki rules and routing context.

The source root is `$CODEX_HOME/sessions`. Override it with `VAULT_CODEX_SESSIONS_DIR`. Sessions must also satisfy `session_knowledge.repos`, `session_knowledge.skip`, an explicit `since`, and the private-session settings.

## Private sessions

List one ID per line in `~/.config/the-vault/private-sessions.txt` or `$THE_VAULT_HOME/private-sessions.txt` when configured. The existing `~/.claude/private-sessions.txt` or `$CLAUDE_CONFIG_DIR/private-sessions.txt` is read alongside it. Setting `VAULT_PRIVATE_SESSIONS` replaces both file locations. Use a bare ID to exclude both hosts or `claude:<id>` and `codex:<id>` for a single host. The optional `session_knowledge.private` list adds IDs to the exclusions. Prefer a local file if the vault config is shared.

Private Claude sessions retain the router, rules and triggers. Recall and transcript-based Stop summaries stay off in those sessions. Private Codex sessions receive no hooks. An unreadable private list blocks transcript access and session note integration. Already published pages and Git history require separate removal.

Capture settings govern future transcript reads. An extracted note remains eligible for integration after its rollout disappears or a capture allowlist changes. Integration checks the current private IDs and verifies Codex note identity against the filename and provenance header. Use `integrate.exclude` to pause automatic integration.

`VAULT_OFF=1` disables hooks and transcript processing. `VAULT_RECALL=off` disables recall. `VAULT_RECALL_SCOPE=repo` limits recall to the active working directory. `VAULT_SERVED=off` disables Stop summaries. Recognized credential patterns filter source records and snippets before recall, extraction, and correction mining. The patterns cannot detect every secret.

## Compatibility

The adapter targets Codex CLI 0.174.0 and the documented command hook contracts. Rollouts are private, version-sensitive implementation formats. Supported records use `session_meta` metadata, explicit `event_msg.item_completed.UserMessage` or `event_msg.user_message` user text, and assistant completed items, `event_msg.agent_message`, or assistant `response_item.message`. User-role response copies, reasoning, tool results and compaction summaries do not become evidence. Unknown origins, subagents, and inherited fork histories are excluded. CLI `exec` sessions need the separate headless opt-in. Ephemeral sessions can receive hook guidance and have no transcript to learn from. Run `doctor` after a Codex upgrade to identify unsupported metadata.

With capture opted in, PreCompact saves the facts ledger and writes a private, readable copy of the rollout to `<state>/compact/codex-<session>-<n>.txt`, along with a recent tail of up to 4,500 characters. Codex's PreCompact output cannot add instructions for the summarizer. PostCompact reads the rollout's `compacted` record and prepares the dropped-names restore. If the summary is encrypted, the restore compares against the plain messages Codex kept and says so. [Compaction](compaction.md)

SessionStart with source `compact` adds the transcript path and lookup rule first, then the recent tail, then the dropped-names restore as developer context. The documented hook runs before the next model request, including the continuation of an automatic compaction in the same turn without another user message. On resume the lookup still points to the saved transcript, and the tail is included only if no new user prompt was recorded after the compaction. [Codex SessionStart](https://learn.chatgpt.com/docs/hooks#sessionstart)

Checked live on Codex CLI 0.166.0 (2026-12-18): after an automatic compaction, with no user message after it, SessionStart (`compact`) delivered the lookup block (410 characters) and the tail (4,432 characters); the model quoted all three sentinels planted at the start, middle and end of the tail, and grepped the readable copy for a fact planted earlier in the session.

Re-run `the-vault install --host codex` to update an existing installation. The installer sets the SessionStart context limit to approximately 9,500 tokens when the handler has no explicit limit. The vault caps the combined lookup response at 9,500 characters. Codex previews oversized hook output. [Codex hook output limits](https://learn.chatgpt.com/docs/hooks#large-hook-output)

Codex Bash and `apply_patch` cover the documented native tool paths. The-vault is a context mechanism. Shell scripts, arbitrary MCP file writers, and indirect edits can bypass these hooks. Stop reports observed delivery without asking Codex for another turn.

Source host and model backend are independent. Both hosts use the configured `VAULT_LLM_CMD`, legacy `VAULT_LEARN_CMD`, or the existing isolated Claude runner. A custom backend needs an explicit configuration and any credentials it requires. Workers start with a temporary Codex home to isolate hook and session state. The release has no native Codex extraction runner. Command hooks, search, and recent-session recall make zero synchronous model calls.

[Codex hooks](https://learn.chatgpt.com/docs/hooks) · [Non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode) · [CLI reference](https://learn.chatgpt.com/docs/cli/reference)
