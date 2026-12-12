# Rules

**Does:** keeps what you had to tell the agent more than once as a small register of standing rules, and shows each at the moment it applies. It builds the register itself from your corrections.

**Prevents:** repeating yourself. A lesson that sits in a queue helps no one until a session sees it.

## A rule

`rules/rules.json`:

```json
{"rules": [{"id": "run-the-tests-before-pushing", "text": "Run the tests before pushing.",
  "when": {"prompt": "push|pull request|ship it"}, "evidence": ["session 1a2b3c4d, turn 12: \"run them first\""],
  "source": "lessons (2 sessions)", "added": "2026-12-09"}]}
```

`when` is exactly one of:

| | Shown |
|---|---|
| `{"session": true}` | with the first message of a session, and again after a compaction |
| `{"prompt": "<regex>"}` | when your message matches (pasted blocks are ignored) |
| `{"command": "<regex>"}` | with the result of a Bash command that matches, after it ran (quoted text and heredocs ignored) |

A command rule cannot stop the command. A rule that must be read before a command belongs in a `session` or `prompt` rule, or in a `deliver="before"` command trigger on a page ([file triggers](file-triggers.md)).

Each rule shows once per session, and once more after each compaction, at most `rules.max_per_event` (6) per event. A prompt or command rule past the cap waits for its next match. Session rules match only the first message and the first after a compaction, so a session rule past the cap does not show on the next message: it can show only after a compaction, if it then falls within the cap. A long prompt (40 characters or more) the session already had word for word matches nothing (a `/loop` tick re-sends its prompt). Every showing is appended to `<state>/rule-fires.jsonl`.

## Where rules come from: promotion, no one calling it

The tick's `rules` step reads the lesson proposals the lessons drain wrote into `proposed.md`. A proposal becomes a live rule when:

1. its evidence is your own `the-vault lesson` call, or comes from at least `rules.min_sessions` (2) different sessions; and
2. one decide-model call finds **no contradiction** with the vault's pages or the rules already live, and picks the moment (`session`, `prompt` or `command`) with a pattern.

The model only answers. Code then checks the pattern compiles and **does not match ordinary messages or commands** ("fix the bug in the parser", "npm test"): a rule that fires everywhere is refused. A contradiction stays a proposal for you to settle. A promoted rule is recorded in `rules/applied.md`, and the proposal is stamped `Promoted to rule`. Nothing edits a wiki page.

Run it by hand with `the-vault rules promote [--dry-run]`.

## Commands

`the-vault rules` lists. `rules add "<text>" (--session | --prompt <re> | --command <re>)`, `rules remove <id>`, `rules report` (how often each was shown), `rules off` / `rules on`.

## Off

`VAULT_RULES=off`, `the-vault rules off`, `rules.exclude: true` in `vault.yaml`, or `rules.promote: false` to keep the register hand-written.

## Not measured

`rules report` counts showings. Whether the correction stopped coming back needs the sessions after the rule was added; that comparison is not built.
