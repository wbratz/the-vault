# Host contract: Claude Code hooks

What the-vault relies on, checked against https://code.claude.com/docs/en/hooks on 2026-12-08. The last four rows were read from the page text on 2026-12-12 and are not checked live.

| Fact | Status |
|---|---|
| A hook adds context by returning `hookSpecificOutput.additionalContext` with `hookEventName` | verified (page text) |
| SessionStart accepts that JSON; plain stdout from a context-only hook also works | verified; JSON form verified live (the agent quoted the router back) |
| PreToolUse accepts `additionalContext`; it arrives **alongside the tool result**, i.e. after the call runs (page: "String added to Claude's context alongside the tool result") | verified live, Claude Code 2.1.337, 2026-12-08 (the agent quoted the injected section back and said it arrived after the edit) |
| UserPromptSubmit accepts `additionalContext` and its stdin carries `prompt`, `session_id`, `cwd` | verified live, Claude Code 2.1.337, 2026-12-08: a prompt asking what was discussed made the agent quote a fixture session from the injected context. `claude -p` runs this hook too |
| Context strings and plain stdout are capped at 10,000 characters; over the cap they are saved to a file and replaced by a path plus a preview of about 2,000 characters; no setting raises it | verified |
| PreToolUse stdin carries `session_id`, `transcript_path`, `cwd`, `permission_mode`, `hook_event_name`, `tool_name`, `tool_input`, `tool_use_id` | verified |
| `tool_input` for Edit and Write includes `file_path` (absolute path); Write also has `content` | verified live: logged stdin of real calls, Claude Code 2.1.337. MultiEdit does not exist in that version (the agent reported no such tool); it stays in the matcher for older versions. The code also accepts `path` |
| Deny a call: `permissionDecision: "deny"` with `permissionDecisionReason`, or exit code 2 with a stderr reason | verified |
| Exit code 2 blocks even if the JSON says allow | verified |
| Registration: `hooks` -> event -> matcher group -> `hooks[]` with `type: "command"`, `command`, optional `timeout`, `if`, `args` | verified |
| Plugin hooks live in `hooks/hooks.json`; scripts are referenced with `${CLAUDE_PLUGIN_ROOT}` | verified; `claude plugin marketplace add wbratz/the-vault` and `claude plugin install the-vault@the-vault` succeed from GitHub (tested in an isolated config dir) |
| Matcher: `*`, empty or omitted matches all; letters, digits, `_`, `-`, space, `,`, `|` are exact names; anything else is a JavaScript regex | verified |
| Default command timeout 600 s; UserPromptSubmit lowered to 30 s | verified |
| PostToolUseFailure runs when a tool that started fails, including an MCP tool that returned an error result; stdin has `tool_name`, `tool_input` and an `error` string; it accepts `additionalContext`. A call rejected before it runs (a permission denial, for example) does not fire it | page text, 2026-12-12; not checked live |
| PostToolUse runs after a tool succeeds; stdin has `tool_input` and `tool_response`. The page lists no `is_error` field, which the route code also reads | page text, 2026-12-12; not checked live |
| A Stop hook's top-level `systemMessage` is shown to the user (page: "Warning message shown to the user") | page text, 2026-12-12; not checked live |
| Whether a Stop hook's `systemMessage` also reaches the model | the page does not say; not checked live |
| PreCompact stdin carries `trigger` (`manual` or `auto`), `transcript_path`, `session_id`; exit 0 with plain stdout under 10,000 characters adds that text to the summary instructions; exit 2 blocks the compaction | verified live, Claude Code 2.1.348, 2026-12-16 |
| PostCompact stdin carries `compact_summary` | verified live, Claude Code 2.1.348, 2026-12-16 |
| SessionStart fires with `source: "compact"` after a compaction and `source: "resume"` on `--resume` | verified live, Claude Code 2.1.348, 2026-12-16 |
| Order on `/compact`: PreCompact, the summary is generated, SessionStart (`compact`), PostCompact. The transcript records it as a `system` record with `subtype: "compact_boundary"`, then a `user` record with `isCompactSummary: true` | verified live, Claude Code 2.1.348, 2026-12-16 |
| During SessionStart (`compact`) the new boundary and summary are not yet in the transcript file; a hook that waited 3 s still saw only the previous compaction. They are on disk by PostCompact and on a later `--resume` | verified live, Claude Code 2.1.348, 2026-12-16 (`claude -p --resume <id> "/compact"`) |
| A `## Compact Instructions` section in CLAUDE.md reaches the summarizer; a user-level `~/.claude/CLAUDE.md` works | verified live, Claude Code 2.1.348, 2026-12-16 |

## What this means for the design

- Keep every context block far under 10,000 characters; the router targets 2 KB. PreCompact prints plain text, not JSON, and never exits 2: a hook that blocked compaction would leave the session stuck at a full window ([compaction](compaction.md)).
- Default triggers never deny (fail open). `deliver="before"` triggers use `permissionDecision: "deny"` with the rule as `permissionDecisionReason`, which the page says is "shown to Claude". A tool route that is down denies every call to its tools the same way ([routes](routes.md)).
- Ship as a Claude Code plugin with a `hooks/hooks.json` using `${CLAUDE_PLUGIN_ROOT}`, and as an npm package whose `install` writes the same hooks into settings. An `npx` copy is refused, because its folder disappears.
- Other agents' hook formats are out of scope for v0.1.

## Codex command hooks

Pass `--host codex` to the same CLI. `SessionStart`, `UserPromptSubmit` and supported tool hooks emit native `hookSpecificOutput` context. A before-trigger uses `PreToolUse.permissionDecision: "deny"` and a cited reason. `PostToolUse` uses the documented event shape and observes only structured MCP outcomes. Stop emits a `systemMessage` from that turn's delivery metadata or `{}`. It does not request continuation. See [Agent hosts](hosts.md) and the [Codex hooks contract](https://learn.chatgpt.com/docs/hooks).

| Codex fact | Status |
|---|---|
| PreCompact and PostCompact input: `session_id`, `transcript_path`, `cwd`, `trigger` (`manual`, `auto`), `turn_id`, `model`, optional `agent_id`/`agent_type`. No summary field | schema text (`codex-rs/hooks/schema/generated`), 2026-12-16; not checked live |
| PreCompact and PostCompact output: only `continue`, `stopReason`, `suppressOutput`, `systemMessage`; no `additionalContext` | schema text, 2026-12-16; not checked live |
| SessionStart `source` is one of `startup`, `resume`, `clear`, `compact`, `fork`; its output takes `hookSpecificOutput.additionalContext` | schema text, 2026-12-16; not checked live |
| A compaction is written to the rollout as one `{"type":"compacted","payload":{"message":..., "replacement_history":[...]}}` record; PreCompact runs before the summary is built, PostCompact after the `compacted` item is created, and only when compaction succeeded | source text (`codex-rs/history`, `codex-rs/core/src/compact.rs`), 2026-12-16; not checked live |
| A remote compaction leaves `message` empty; `replacement_history` holds the kept developer and user messages and a `{"type":"compaction","encrypted_content":...}` item with the summary | a real Codex 0.145.0 (`codex-tui`) rollout, all 7 compactions, read 2026-12-16 |
