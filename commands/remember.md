---
name: remember
description: "Stage one thing the user wants kept (a decision, preference, fact or reminder) into the vault inbox."
argument-hint: "<the thing to remember>"
---

Stage what the user just asked you to remember. `{cmd}` is the command the session-start router printed (usually `the-vault`).

The thing to keep: `$ARGUMENTS`. If it is empty, use the statement the user just made in the conversation; if there is none, ask what to remember and stop.

1. Write it as one self-contained note that makes sense a month from now to someone who was not here: the fact or decision in the user's own words, and the reason if they gave one. Do not add facts they did not state, and do not pad it.
2. Pick a short slug (lowercase, dashes) for the subject.
3. Stage it:

```
{cmd} stage --name <slug> --source "session" --stdin <<'STAGE_EOF'
<the note>
STAGE_EOF
```

4. Reply in one line with the path it printed, for example `Kept: inbox/deploy-freeze.md`.

One thing per call: if the user gave several, stage several. Staged notes are searchable at once and are routed into `raw/` by the scheduled step.
