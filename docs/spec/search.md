# Search

**Does:** `the-vault search "<terms>"` finds pages in the Markdown, with no database or index server.

**Prevents:** an agent grepping blindly across files, or reading a miss as "this isn't documented".

## Behaviour

- Reads `wiki/` by default, plus staged and routed sources that no wiki page mentions yet (the source lane, see [inbox](inbox.md)). `--raw` adds `raw/`. `--limit N` (default 8).
- Builds an in-memory index on each call (title, headings, frontmatter `about` and `applies-when`, body). Fast enough for thousands of pages; a cache is a later optimization, not a v0.1 feature.
- Ranking: a simple BM25-style score, boosted for title, heading and `about` matches.
- **All terms first, then any terms.** Pages matching every term rank first. If fewer than `--limit`, fill the rest with pages matching any term, marked as partial matches. One page holding all the words must not hide a better answer.
- Each result: path, type, title, a few matching lines, and `verified` date if present. A page older than `stale_days` (default 90) from its `verified` date or file mtime carries "re-check".
- On zero results, print: `no matches: retry with the concept, the artifact name and the system name`.

## Not yet

Vector search, a persistent index, per-repo lanes. Synonym labels (`labels.yaml`) were on this list in v0.1 and came in v0.5 ([below](#synonyms-and-hierarchy)).

## Output

Plain text for a person or agent, `--json` for tools:

```
wiki/decisions/retry-policy.md [decision] Retry policy for payments
  (verified 2026-12-01)
  ... retries use exponential backoff, capped at 5 ...
```

## Open questions

- Tokenization for code identifiers (`retry_policy` vs `retry policy`): split on separators and case changes, and index both forms.

## Synonyms and hierarchy

With a vocabulary ([ontology](ontology.md)), a query that names a term also runs each of its alternate names and returns a page's best score, and includes pages tagged with the term or anything below it. A result found through another name says `found via "<name>"`. `--no-expand` searches the words as typed.
