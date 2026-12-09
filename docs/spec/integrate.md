# Integrate

**Does:** takes each new source in `raw/` and appends its facts to the one wiki page each bears on, with provenance. Runs as a step of [the tick](tick.md); `the-vault integrate` runs it by hand.

**Prevents:** knowledge that sits in `raw/` where only a search with `--raw` finds it, and wiki pages that never learn what the sessions learned.

## Behaviour

```
the-vault integrate [--dry-run] [--only <rel>] [--max-calls N]
the-vault integrate --mark-done <glob>      settle sources without reading them
```

1. **Discover.** Files in `raw/` not yet in `.the-vault/integrate.json`, newest and oldest alternating so a backlog cannot starve fresh material. `integrate.skip` globs and private sessions are left out.
2. **Facts.** A session-knowledge file is parsed **in code** (each item keeps its reason and date); the model only tags which subject each fact is about. Any other source goes through one model call that returns dated facts, treating the text as untrusted data.
3. **Place.** No model. Subjects are the `about:` terms of curated pages (and an optional `vocabulary.yaml`, `id: definition`). A fact goes to ONE page: the best search match among pages tagged with its terms; a tie goes to the page mainly about the term.
4. **Authority.** By page `type`, from `authority:` in `vault.yaml`: `auto` types get appended to, `silent` types (default `decision`) are never touched, `never` types (default `plan`) likewise. A fact with no page it may go on stays unplaced.
5. **Amend.** One decide-model call per page. The result is **appended** as a marker block (`<!-- vault:amend:begin -->` … `end`) with a provenance line the code writes: date, source paths. Nothing already on the page is edited. A bullet is dropped and listed when its numbers, ticket keys or `` `code` `` names are not in the facts, or when fewer than half its content words appear in them (free text the facts do not support). HTML comments and a bare `---` line are stripped from model text, so a model cannot forge the block markers; headings and titles lose link syntax. A fact older than the page claim it disagrees with is left out (`stale`); a clash of the same or unknown date is added neutrally and logged as a contradiction.
6. **Lessons.** An item that is a rule for how the assistant should work goes to the lessons queue, never to a page.
7. **New pages.** A subject no page covers becomes a candidate. When facts from `integrate.new_page_min_sources` (2) independent sources agree on it, a new page is written (`type`, `about`, citations) and added to `index.md`.
8. **Record.** `applied.md` lists each change, `log.md` the run. A failed call leaves the source pending; a missing `claude` stops the run.

Budget: `integrate.max_calls` (30) per run, `max_facts`, `page_facts`, `chunk_chars`. `integrate.exclude: true` turns it off.

## What it does not do

- It never edits an existing sentence, and it does not touch `decision` or `plan` pages.
- It does not check that a fact is true, only that it came from the cited source.
