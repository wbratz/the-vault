# Cohesion

**Does:** checks pages against each other. It links related pages that don't point at each other, and finds pages that contradict each other.

**Prevents:** two pages where one is quietly wrong and neither says so, and knowledge that exists but can't be reached from the page you're on. Lint checks one page at a time and sees neither.

## One substrate, two uses

Relatedness is computed once, by code, with no model: shared terms between page bodies (backticked identifiers count double, stop words and the See-also blocks are ignored), as overlap over the smaller page so a short card about the same subject still scores. Pages in the same `wiki/` folder are paired. Pages in different folders are paired only when they share an `about` term. Stubs (under about 40 term-weight) are skipped.

### 1. See also (applied, not proposed)

Related pages with no link between them, scoring at least `cohesion.link_min_score` (0.30), get a block at the end of each page:

```markdown
<!-- vault:see-also:begin -->
## See also
- [Queue](queue.md)
<!-- vault:see-also:end -->
```

A link is navigation, not an opinion, so nothing waits for a person. Safety: the block is **rewritten whole** each run (links can't pile up), nothing outside the markers is touched, the file's modified time is kept, a page gets at most `cohesion.max_links` (5) and a link is never one-way, pages of an `authority.never` type are left alone, and one `git revert` removes everything. Links the author wrote count as links; the block itself does not, so it never erases itself.

### 2. Contradictions (proposed, never edited)

The top-ranked pairs, at most `cohesion.max_calls` (12) a run, go to a decide-model that is told to default to "no": different values for one setting, opposite instructions, one page saying required and the other forbidden, or stale against current. The model answers; **code keeps a finding only if each quoted claim is on its page, word for word**, one on each. Confidence under `cohesion.min_confidence` (6) is dropped. A kept finding is appended to `proposed.md` with both quotes; you settle which page is right. A pair already filed is not filed again.

Where the calls go: a pair whose two pages are unchanged since it was checked is skipped, so the same pairs aren't re-asked every day. Then pairs on one subject (shared `about`), then pairs of different page types, then pairs with a recently changed page, then by overlap. Pairs not reached are reported as `deferred`. Decisions (`authority.silent`) are never paired for a contradiction: two decisions made on different days don't conflict. A failed call is not remembered, so it is asked again next run.

## Running it

The tick's `cohesion` step runs it after `tags`. By hand: `the-vault cohesion [--dry-run] [--links-only]`. `--links-only` needs no model. Off: `cohesion.exclude: true`.

## Not built

A pair that stops being related keeps its old See-also block (it is rewritten only when the page is in the plan). In a vault with `notes:`, a page left with no related page loses its block, so a link to a note that was kept out, renamed or removed goes too. The relatedness is word overlap: two pages about one subject in different words can be missed, and the vocabulary only helps pairing across folders.
