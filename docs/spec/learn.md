# Learn

**Does:** reads a finished session and stores the lasting knowledge in it as a source file under `raw/session-knowledge/`, with the exact words behind each item. `the-vault learn` runs it.

**Prevents:** a decision, a gotcha or a "run it like this" known only to a session that is gone. Recall shows what was said recently; learn keeps what should still be true next month, and search finds it.

## Behaviour

```
the-vault learn <session-id>            one session (a prefix is enough)
the-vault learn --last                  the newest other session of this vault's repo
the-vault learn --settled [--max 5]     every session idle for 6 h, not yet read, with 4+ typed prompts
the-vault learn ... --dry-run           show what would be read; no model call, nothing written
```

`--settled` and `--last` look only at sessions whose working directory is the vault, inside it, or the project that holds it. `--any-repo` lifts that. `--days` (default 7) sets how far back they look.

1. **Read.** The whole transcript, not a head and tail. A turn is something you typed or text the agent wrote; tool calls and results are not turns. Turns are numbered. Pasted threads count as your words. Headless runs and agent-team teammates are skipped, and so is any id in `private-sessions.txt`.
2. **Extract.** Turns go to `claude -p` in chunks of about 120,000 characters (at most 8 chunks a run; the rest wait for the next run), with no tools, no hooks and no settings. The model returns typed items: `decision`, `convention`, `gotcha`, `environment`, `procedure`, `fact`. Each has a statement, a reason, the speaker, the turn and a quote.
3. **Verify, in code.** The model proposes; code decides. An item is dropped when:
   - it has no reason;
   - the model says the code or diff already tells a reader (`in_code`);
   - it is status: a commit hash, "is paused", "PR is open";
   - its quote is missing, shorter than 12 characters, or not found word for word in a turn by the speaker named (a wrong turn number is corrected when the quote is real);
   - it is a `decision` quoted from the agent: a decision needs your words;
   - a later turn changed it: the model flags that turn and quotes it, and code keeps the flag only if that turn is later and holds the quote.
   
   Two items making the same point keep the later one.
4. **Write.** One file, `raw/session-knowledge/<date>-<session>.md`: each item as a heading, its reason, and the quote with a `[said: you, <date>]` tag, plus how many items were dropped and why. Nothing is written if nothing survives. A line goes to `log.md`.
5. **Remember.** `.the-vault/learned.json` records how many turns were read. A session that goes on is read again from where it stopped and written to `...-2.md`; raw files are never rewritten.

`the-vault search` includes `raw/session-knowledge/` by default, ranked below curated pages. The rest of `raw/` still needs `--raw`.

## What it does not do

- **It does not write wiki pages.** Items are sources. A person (or the agent, in a session) reads them and promotes what matters into curated pages with citations. Auto-placing facts on pages is the next step and needs an opinion-page rule first.
- **A change in a later chunk is not seen.** The model reads one chunk at a time, so a decision reversed after a chunk boundary can survive. The same session read in one chunk (about 30,000 words) does not have this problem.
- **A quote proves the words were said, not that they are right.** "keep it at 5" is checked; whether 5 is correct is not.
- **No cost cap beyond `--max` and 8 chunks.** Each chunk is one model call on your Claude account. `--dry-run` shows the count first.

## Privacy

The transcript text goes to the model through your own `claude` login, as in any session. The result is a plain file in the vault, so a vault that is pushed to a shared remote shares it. List a session in `private-sessions.txt` before running `learn` and it is refused.

## Configuration

| Variable | Effect |
|---|---|
| `VAULT_LEARN_MODEL` | model passed to `claude -p --model` (default: the CLI's own) |
| `VAULT_LEARN_MAX_CHUNKS` | chunks per run (default 8) |
| `VAULT_LEARN_CMD` | replace `claude -p` with an executable that reads the prompt on stdin and prints `{"items": [...]}` |
| `VAULT_PROJECTS_DIR` | read transcripts from here instead of `~/.claude/projects` |

## Open questions

- Should `--settled` run itself, from a SessionEnd hook or a scheduler? It spends tokens, so it is manual until someone wants it.
- Is `claude -p` the right extractor for other agents' transcripts? Only Claude Code's format is read.
