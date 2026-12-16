# File triggers

**Does:** when the agent edits a file or runs a command that matches a pattern, injects a named section of a wiki page, once per session.

**Prevents:** a rule that exists in the vault but is never read, or read only at the start of the task. The rule reaches the agent at the edit, while it can still fix the change.

## Declaring a trigger

A wiki page carries an HTML comment next to the section it controls:

```markdown
<!-- vault:trigger tools="Write|Edit" path="deploy/.*\.ya?ml$" section="## Environment variables" -->
## Environment variables
...the text to inject...
```

- `tools`: tool names to match (regex, anchored). Default `Write|Edit|MultiEdit`.
- `path`: regex tested against the file path relative to the project root.
- `deliver`: `after` (default) or `before`. See "When the text arrives".
- `section`: the heading whose body is injected, up to the next heading of the same or higher level.
- `id`: optional. The once-per-session state keys on it; without it, the page path plus the heading.

## Behaviour

- Hook: `PreToolUse`, matcher `Write|Edit|MultiEdit|Bash|mcp__.*` (`Bash` for command triggers, `mcp__.*` for [routes](routes.md)).
- Reads `tool_input.file_path` (or `path`), and `tool_input.command` for Bash, from stdin JSON ([hooks-contract.md](hooks-contract.md)).
- Finds every trigger whose `tools` and `path` (or `command`) match; injects each section once per session. State lives in a per-session file under the state dir, keyed by `session_id` and trigger id.
- `deliver="after"` triggers never deny: they add context only. `deliver="before"` triggers deny the first matching edit or command, once per trigger per session (below).
- At most 3 sections per event; the rest wait for their next match.
- The injected text starts with its source, `From <page path>:`, then the section from its heading down.

## When the text arrives (checked 2026-12-08)

`additionalContext` from a PreToolUse hook is delivered **alongside the tool result**, so after the edit has run, not before (host docs: "String added to Claude's context alongside the tool result"; confirmed in two live Claude Code runs where the agent said it saw the rule after the edit). The agent can still correct the change on its next step, but the first violating edit has already happened.

Two delivery modes, chosen per trigger with `deliver=`:

| Mode | How | Cost |
|---|---|---|
| `after` (default) | Add context; never block | The first matching edit can break the rule before the agent reads it |
| `before` | Deny the first matching edit with the rule as the reason (the host shows a deny reason to the model), then let the retry through | One extra turn per trigger per session; a denied edit can surprise a user |

If a `before` trigger and an `after` trigger match the same edit, the `before` rule is delivered first and the `after` rule arrives with the retry.

## Output

```json
{"hookSpecificOutput": {"hookEventName": "PreToolUse", "additionalContext": "<section text>"}}
```

For `before`:

```json
{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "<rule text>"}}
```

## Command triggers

A trigger can match a shell command instead of a file path:

```markdown
<!-- vault:trigger command="git push|gh pr create" section="## Before pushing" deliver="before" -->
## Before pushing
Run the tests first.
```

`tools` defaults to `Bash` when `command=` is given. The command is matched after heredoc bodies and quoted text that holds a space (commit messages, PR bodies, `echo` text) are removed, so a command that only mentions `git push` does not fire. It fires once per session like a path trigger. Without `deliver="before"` the section arrives with the command's result, after it ran, which is why the example stops the push first. A trigger may carry both `path` and `command`. The hook matcher includes `Bash` (`the-vault install` sets it).

## Fail open

Bad regex, missing page, unreadable state: log to stderr, exit 0, no output. A trigger problem is reported by `the-vault lint`, never by blocking an edit.

## Deferred

- Writes made through shell commands (redirects, `sed -i`, scripts). Needs reliable parsing of what a command writes; a command trigger matches the command text, not what it writes.

## Codex patch targets

One `apply_patch` can match multiple targets against the same event budget. Adds are Write-compatible. Updates, deletions, and both sides of moves are Edit-compatible. Matchers may also use `apply_patch` explicitly. A denial applies to the whole patch and leaves unrelated nonblocking triggers available for the retry. `deliver="after"` remains nonblocking guidance emitted from the pre-hook. Shell scripts, arbitrary MCP file writers and indirect edits can fall outside hook coverage.
