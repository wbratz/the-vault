# Lint

**Does:** `the-vault lint` checks that the vault is still well-formed, connected and current.

**Prevents:** knowledge that rots quietly, or sits where nothing links to it.

## Checks (v0.1)

| Check | Level | Rule |
|---|---|---|
| Frontmatter | error | Every page under `wiki/` has `type` from the closed list and a non-empty `about` |
| Links | error | Every relative Markdown link and every `[doc: path]` tag resolves to a file |
| Raw immutability | error | No file under `raw/` is modified or deleted relative to git history (new files are fine) |
| Orphans | warning | A wiki page that no other file links to or names by path |
| Staleness | warning | `verified` (or mtime) older than `stale_days` |
| Router size | warning | The rendered router block exceeds `router.max_bytes` |
| Triggers | error | A `vault:trigger` comment with a bad regex, or whose `section` heading does not exist |

## Behaviour

- Exit code 1 if any error, else 0. Warnings never fail the run.
- Output: a Markdown report to stdout, grouped by check, one line per finding with the path.
- Orphan scan counts a link from `index.md` as reachable; it does not count a page linking to itself.
- A generated link whose path has spaces uses `<...>` form; lint accepts both.
- `--fix` is not in v0.1. Lint reports; it never edits pages.

## Not yet

Drift: does a page still match the sources it cites. It needs a model and belongs to a scheduled job. Two other items on the v0.1 list came later: vocabulary checks are in lint ([below](#vocabulary-routes-and-rules)), and contradictions between pages are found by the tick's cohesion step ([cohesion](cohesion.md)), not by lint.

## Open questions

- Should staleness use `verified` only, or fall back to mtime? mtime changes on any edit, so a typo fix looks like re-verification. Start with `verified`, fall back to mtime with a note.

## Vocabulary, routes and rules

`vocabulary`: problems in `vocabulary/*.yaml` and in `about` tags (see [ontology](ontology.md)). `routes`: a route with a bad regex or a missing section ([routes](routes.md)). `rules`: a `rules/rules.json` that is not valid, a rule with a bad `when`, or a duplicate id ([rules](rules.md)).
