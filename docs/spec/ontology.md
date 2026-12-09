# Ontology

**Does:** gives the vault a shared vocabulary, so a fact filed under one name is found by another, and a session in a project is shown the pages that apply to it without searching.

**Prevents:** the miss where the rule exists but is filed under the thing it was learned in, not the thing it is about, so the session that needs it never reaches it.

Everything is optional Markdown and YAML. A vault with none of these files behaves as before.

## The files (`vocabulary/`)

| File | Holds |
|---|---|
| `terms.yaml` | one id and one definition per term: `queue:` then `def:`, `kind:` (`named` for a tool, service or package; `concept` for an idea) and `ref:` (a page) indented under it |
| `labels.yaml` | the thesaurus: `alt:` other names, `hidden:` names to match but not show, `not:` terms it must not be confused with |
| `hierarchy.yaml` | the taxonomy: `queue: payments` means payments is broader than queue (a list for several parents) |
| `candidates.yaml` | concepts waiting for a second page (the tick manages it) |

`about:` on a page names terms by id: what the page is *mainly about*, not what it mentions. A root `vocabulary.yaml` (`id: definition`) is still read.

## What it changes

- **Search** runs each alternate name of a term your query names as its own query and keeps a page's best score, so "worker pool" finds the page tagged `queue` that never says it. The result says `found via "queue"`. A broad term reaches pages tagged with it or anything below it in the hierarchy, and only those. A name that means two things (`not:`) prints a one-line note. `--no-expand` turns it off.
- **Integrate** resolves a fact's tag through alternate names, and a fact about a term no page covers lands on a page about a broader term.
- **Router.** `vault.yaml` maps a folder to terms:

  ```yaml
  projects:
    api:
      match: [api-service]     # a folder name in the session's path; defaults to the project name
      about: [payments]
  ```

  A session started there is shown up to `router.project_cap` (8) pages tagged with those terms or anything below them, **rules first** (pages with `applies-when:`), then direct, then below. "Apply everywhere" lists up to 3 pages with `applies-when:` that are about no project's terms. `the-vault elsewhere <project>` prints them all.
- **Write time.** Writing or editing a wiki page whose frontmatter would not lint (no type, no `about`, an alternate name used as an id) adds a note with the known terms. Once per page per session; it never blocks. `the-vault tag --check <file>` runs the same check.
- **Tick, `tags` step.** Pages with no `about` (or no type) get one model call each (cap `tags.max_calls`, 25 a run). The model answers; code resolves the ids, writes the frontmatter, keeps the body byte for byte and the file's modified time, and records it in `applied.md`. A subject no term covers: a `named` thing joins `terms.yaml` at once; a `concept` waits in `candidates.yaml` until a second page is about it. Pages of an `authority.never` type (plans) are skipped. `the-vault tag [--dry-run]` runs it by hand.
- **Lint** (`vocabulary` check): a parent that is not a term, a cycle, a label that names two terms with no `not:` between them, `not:` said by one side only, a term with no definition, a concept with fewer than two pages, a named thing with none, an `about` that is not in the vocabulary, an alternate name used as an id.

`the-vault terms` prints the vocabulary.

## Not built

No formal ontology or graph; the reader is a model reading prose. Terms are not versioned (a renamed term needs its old name added to `hidden:`). The per-project index is as good as the `about` tags are.
