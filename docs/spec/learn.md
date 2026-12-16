# Learn

**Does:** reads each finished session and keeps its lasting knowledge as a source file under `raw/session-knowledge/`, every item with the exact words behind it. It runs by itself as the first step of [the tick](tick.md); `the-vault learn` runs it by hand.

**Prevents:** a decision, a gotcha or a "run it like this" known only to a session that is gone. Recall shows what was said recently; learn keeps what should still be true next month, and [integrate](integrate.md) puts it on a page.

## Behaviour

```
the-vault learn                  every settled session not yet read (what the tick runs)
the-vault learn <session-id>     one session (a prefix is enough), settled or not
the-vault learn --dry-run        what would be read; no model call, nothing written
the-vault learn --max-calls N    budget for this run
```

1. **Which sessions.** Automatic Claude learning selects interactive sessions older than `session_knowledge.settle_hours` (6) and touched since the first run (`.the-vault/first-run`) or `session_knowledge.since`. Explicit `learn <id>` overrides settling, the date and automatic exclusion for Claude. Both modes skip headless Claude runs, teammates and private IDs. Use `repos` to allow folders, `skip` to exclude folders and `private` to exclude IDs. Legacy IDs in `skip` remain excluded.
2. **Read.** The whole transcript, numbered by line (`L<n>`), cut into chunks of `chunk_chars` (120,000). A turn is what you typed or the agent wrote; tool output is not a turn. The prompt also carries what the session wrote down itself (files it created, commit messages: `W<n>`) and the code files it edited (`E<n>`), so a fact the session already recorded is marked, not repeated.
3. **Extract.** One `claude -p` call per chunk on the work model (`VAULT_WORK_MODEL`), no tools, no hooks, no settings. It returns typed items: `decision`, `convention`, `gotcha`, `environment`, `procedure`, `fact`, each with a statement, a reason, the speaker, a turn and a quote.
4. **Verify, in code.** The model proposes; code decides. An item is dropped when it has no reason; carries something shaped like a secret; is status (a commit hash, "PR is open", "is paused"); is already written down by the session; has a quote under 8 characters or not found, ignoring case and punctuation, in a turn by the named speaker (a wrong turn number is corrected when the quote is real); or is a `decision` not quoted from you. Pasted text counts as your words and is labelled so.
5. **Reconcile.** If the session changed its mind, only the final decision is kept. A later turn, write or edit can supersede an item: the model flags it and quotes the later line, and code keeps the flag only if that line is later and holds the quote. One call on the decide model (`VAULT_DECIDE_MODEL`) per session settles flags and chunks together. Items it drops stay listed in the state file.
6. **Write.** `raw/session-knowledge/session-<id>-knowledge.md`, one section per kind. Never rewritten: a session that goes on gets `-knowledge-2.md`. A line goes to `log.md`.

State is `.the-vault/session-knowledge.json`: resumable, three failures per chunk then skipped, `max_calls` (20) model calls a run, the rest next run.

## What it does not do

- **A quote proves the words were said, not that they are right.**
- **Parts of one long session are not reconciled with each other.** A decision reversed in a later file can survive in an earlier one.
- **It costs model calls on your Claude account.** `--dry-run` shows the count first; `session_knowledge.exclude: true` turns it off.

## Privacy

Transcript text goes to the model through your own `claude` login, as in any session. The output is a plain file in the vault, so a vault pushed to a shared remote shares it. List a session in `private-sessions.txt` first and it is refused.

## Configuration

| Setting | Effect |
|---|---|
| `session_knowledge:` in `vault.yaml` | `exclude`, `settle_hours`, `max_calls`, `chunk_chars`, `max_items`, `since`, `repos`, `skip`, `private` |
| `VAULT_WORK_MODEL` / `VAULT_DECIDE_MODEL` | model for extraction / for verdicts |
| `VAULT_LLM_CMD` | replace `claude -p` with an executable that reads the prompt on stdin and prints JSON |
| `VAULT_PROJECTS_DIR` | read transcripts from here instead of `~/.claude/projects` |

## Codex source sessions

Capture requires an explicit allowlist and a local activation cutoff. Manual selection accepts `codex:<native-id>` and still enforces source policy. The extraction backend stays independent of the source host. See [Agent hosts](hosts.md).

Completed Claude sessions are skipped before opening the file when size, identity and modification time match the saved metadata. Codex reads its metadata to identify the session. Changed and interrupted sessions verify the checkpoint digest before extraction. Older Claude records use the fields available to them. A same-size edit that preserves identity and modification time can go undetected until the next append.
