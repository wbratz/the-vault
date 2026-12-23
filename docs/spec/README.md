# Spec (v0.9)

What the-vault does, one page per mechanism. Written before the code; where the code and a page disagree, fix one of them and say which.

## The loop

```
source -> raw/ (never edited) -> wiki page with citations -> agent gets it at the moment it applies -> lint catches broken links and stale pages
```

An agent's context is small and forgets between sessions. The-vault keeps knowledge outside the context, in Markdown on disk, and puts a piece back only when a decision needs it.

## Mechanisms

| Page | What it does | Failure it prevents |
|---|---|---|
| [router.md](router.md) | A small block at session start that points at where knowledge lives | A large always-loaded context; an agent saying "not documented" without looking |
| [file-triggers.md](file-triggers.md) | Injects a rule when a matching file is edited or a matching command runs | The rule exists but is never read, or is read only at the start of the task |
| [provenance.md](provenance.md) | Raw sources are append-only; every claim cites one | Confident wrong pages nobody can trace |
| [search.md](search.md) | `the-vault search` over the Markdown, no database | An agent grepping blindly, or giving up on a miss |
| [init.md](init.md) | `the-vault init` creates a working vault in one command | A blank folder as the first experience |
| [obsidian.md](obsidian.md) | `the-vault init --obsidian` adds a vault inside an Obsidian vault; your notes are searched, never written | A second knowledge base beside the one you keep, or an agent rewriting it |
| [install.md](install.md) | `the-vault install --global` puts the hooks in every project, `--remove` undoes it | Hooks that only fired inside the vault folder |
| [recall.md](recall.md) | `the-vault recent` and a hook that answers "what did we just talk about" from the live transcripts | Work in one session being invisible to the next |
| [learn.md](learn.md) | Stores each finished session's lasting knowledge in `raw/`, every item with a verified quote | A decision or gotcha known only to a session that is gone |
| [integrate.md](integrate.md) | Appends new facts to the one page each bears on, with provenance, and writes new pages once two sources agree | Knowledge stranded in `raw/` |
| [inbox.md](inbox.md) | `the-vault stage` takes what you tell a session; routing moves it to `raw/`; search finds it at once | A note that dies in one session |
| [lessons.md](lessons.md) | Turns your corrections into rule proposals | Being told the same thing twice |
| [tick.md](tick.md) | One run does all of the above, under one lock, with a catch-up at session start | A memory that needs someone to run commands |
| [served.md](served.md) | A one-line note, shown to you, after a turn that fired a trigger, ran `the-vault search`, read a vault page or stored a note | A memory you cannot see working |
| [cohesion.md](cohesion.md) | Pages checked against each other: auto See-also links, quote-verified contradictions | A page that is quietly wrong, or knowledge nobody can reach |
| [ontology.md](ontology.md) | Vocabulary, alternate names, hierarchy, a per-project index, tagging by the tick | A rule filed under the wrong name never reaching the session that needs it |
| [rules.md](rules.md) | Standing rules shown at the moment they apply, promoted from your corrections by the tick | Telling the agent the same thing twice |
| [routes.md](routes.md) | A connected (MCP) tool that fails in a known way is marked down until reset; the way around is shown and later calls are denied | A session blocked on a tool a CLI could replace |
| [schedule.md](schedule.md) | Installs the daily run: launchd, systemd or cron | A loop that stops when you forget |
| [compaction.md](compaction.md) | A facts ledger for the summarizer, what the summary dropped put back after it, and warnings on outward writes that name something never read | A fact read before a compaction replaced by a guess after it |
| [lint.md](lint.md) | `the-vault lint` checks structure, links, orphans, staleness | Knowledge that quietly rots or becomes unreachable |

See [Agent hosts](hosts.md) for Claude Code and Codex setup, transcript privacy and compatibility. The [hook contract](hooks-contract.md) describes the events and their limits.

## Principles

1. **Pointers over payloads.** Show where to look; load a page only when it is needed.
2. **Fail open.** A broken hook must never block the agent. Errors print to stderr and exit 0 with no output.
3. **Plain files.** Markdown, YAML, git. No native dependencies, no server, no database.
4. **Cite or cut.** A claim a reader would act on names its source.
5. **Humans keep the pen on opinions.** The agent may add; changing a stated opinion needs a person.
6. **Everything has an off switch.** `VAULT_OFF=1` disables every hook.

## Not yet

Drift detection of pages against newer sources, Bash-write triggers, other agents' hook formats.

## Layout of a vault

```
my-vault/
  vault.yaml        # config: page types, router, trigger settings
  index.md          # what exists
  hot.md            # what is active now (short)
  log.md            # append-only record of changes
  proposed.md       # changes for a person to settle
  applied.md        # additions the agent already made to pages
  inbox/            # notes staged for routing
  raw/              # sources, append-only
  wiki/             # curated pages, each with frontmatter
  lessons/          # corrections queued for judging
  rules/            # standing rules: rules.json, and applied.md listing the promoted ones
  vocabulary/       # optional: terms, alternate names, hierarchy
```
