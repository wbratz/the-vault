# Inbox

**Does:** takes anything a person tells a session to keep, or a document they hand it, as a file in `inbox/`; a scheduled step moves each file into `raw/<category>/`; search reads the inbox and any raw source no wiki page mentions yet, so the note is findable at once.

**Prevents:** a decision or document that dies in one session's transcript, and the gap between "staged" and "routed" in which a second session cannot find what the first was just told.

## Behaviour

**Stage.** `the-vault stage --name <slug> [--source <s>] [--stdin]` (the `/stage` and `/remember` commands call it) writes `<inbox>/<slug>.md`: a `# <title>` line, the text verbatim, and a last line `Staged <date> from <source>.`
- Slug: from the name, else the first line; lowercase, dashes, at most 60 characters.
- Never overwrites. A taken name gets `-<YYYYMMDD>`, then `-2`, `-3`.
- Never writes outside the inbox directory, whatever the name says.
- Appends `## [date] stage: <slug>` and one line to `log.md`.

**Route.** `routeInbox` looks at each file directly in the inbox (dotfiles and `[NEEDS-REVIEW]` files are skipped). First match wins:
1. **Prefix rule.** `inbox.routes` in `vault.yaml` maps a prefix to a folder under `raw/`. A file named `<prefix>-*` or `<prefix>.*` moves there with no model call, whatever its extension.
2. **Not text** (not `.md`, `.markdown`, `.txt`): left in the inbox. Binary is never sent to a model.
3. **One model call per file** over the first 80 lines or 6,000 characters, treated as untrusted data, choosing one of `inbox.categories` (default `sources`, `notes`) or `unsure`.

`unsure`, an unknown category, or an answer that is not a category renames the file to `[NEEDS-REVIEW] <name>` in the inbox for a person to place. A failed call leaves the file untouched and counts it skipped, with the error in the details; the next run tries again.

**Collisions.** Files move, never copy, and raw is append-only. If the destination holds the same name: identical bytes drop the inbox copy (it is already in raw); different bytes move in beside it as `<stem>-<YYYYMMDD><ext>`, then `-2`. Stopping with "resolve by hand" parks re-staged sources in the inbox for weeks, out of the raw that search and integrate read.

One `## [date] inbox-routing` entry per run lists the moves. `--dry-run` calls no model, moves nothing and logs nothing; it reports what it would do.

**Homes.** `routedHomes` is the one list of folders routing writes into: `raw/<each route target>`, `raw/<each category>`, and `raw/session-knowledge`. Integrate and search both import it.

**The source lane.** Default search also returns markdown and text files in the inbox and in each routed home that no wiki page mentions (by vault-relative path or file name). Their score is multiplied by 0.6, so a curated page wins an equal match, and results print `(source: not on a wiki page yet)`. Once a page cites a source it leaves the lane (`--raw` still finds it). Learned session knowledge stays in the lane until integrate places it, whatever cites it.

`listStaged` returns the staged notes newest first, for a block in `hot.md`.

## Not in this page

Folding raw sources into wiki pages: see the integrate step. The scheduled tick that calls `routeInbox`. Storing a finished session's knowledge: see [learn.md](learn.md).

## Open questions

- A file-name mention is a loose test of "cited": a generic name like `notes.md` is cited by any page that says it. A stricter test would need links.
- `[NEEDS-REVIEW]` files wait for a person; nothing yet lists them at session start.
