---
name: stage
description: "Lift pasted source material (runbooks, configs, transcripts, doc dumps) from this conversation into discrete files in the vault's inbox."
argument-hint: "<optional name prefix, e.g. tools>"
---

Stage material from this conversation into the vault inbox so the scheduled routing step can move it to a permanent `raw/` home and a later step can fold it into wiki pages. `{cmd}` below is the command the session-start router printed (usually `the-vault`).

Staged notes are searchable immediately, before they are routed.

## 1. Find candidates

Scan the recent conversation (user input and pasted material, not your own prose or tool output):

1. Blocks the user marked explicitly: `--- BEGIN STAGE: <slug> ---` ... `--- END STAGE ---`. These win over everything else. Ignore markers inside a fenced code block; an unterminated marker is skipped and mentioned.
2. Fenced code blocks of 30 lines or more that look like a captured document (YAML frontmatter, JSON, a shebang script, HTML/XML), not a snippet you wrote.
3. Pasted external prose of 30 lines or more: runbook text, a transcript, a document excerpt.

No candidates: say so in one line, suggest the `BEGIN STAGE` markers, and stop.

## 2. Name each one

Slug: the marker slug, else the content's first heading, else `pasted-content-<n>`. Lowercase, dashes, no path separators or `..`, at most 60 characters. If `$ARGUMENTS` is non-empty, prepend `<args>-` to heuristic candidates (not to marked ones). A prefix that matches a route in `vault.yaml` (`inbox.routes`) routes without a model call.

## 3. Confirm, unless the user marked the blocks

If every candidate came from explicit markers, stage them. Otherwise list the proposals tersely (name, how found, line count, first line) and stop for a reply: `yes`, `no`, `yes but skip 2`, or `rename 1 to <slug>`. Never write on an ambiguous reply; ask once more with concrete options, then give up.

## 4. Stage

One item, one command, text on stdin:

```
{cmd} stage --name <slug> --stdin <<'STAGE_EOF'
<the block, verbatim, without the BEGIN/END marker lines>
STAGE_EOF
```

It writes `inbox/<slug>.md`, never overwrites (a taken name gets a date suffix), and logs the staging. Never write anywhere else yourself; never touch `raw/` or `wiki/`. Do not merge candidates into one file, and do not add your own commentary to the staged text.

## 5. Confirm

One line: how many were staged and their paths. No file contents, no play-by-play.
