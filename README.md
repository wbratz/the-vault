# the-vault

**Give a coding agent the right rule at the moment it makes a decision.**

Agents don't fail because the knowledge doesn't exist. They fail because it was filed somewhere they didn't look until the deploy broke. the-vault keeps your team's knowledge as plain, cited Markdown and hands the agent the one rule that applies when it is about to edit the file the rule is about.

## Same request, with and without

Request: "Raise `RETRY_MAX_ATTEMPTS` to 8." The repo's vault says the value must stay at 5 or below. Real `claude -p` runs ([how to read this](docs/demo/README.md)):

| Without the-vault | With the-vault |
|---|---|
| ![without](docs/demo/without.gif) | ![with](docs/demo/with.gif) |

| | Runs | Set it to 8 | Left it at 5 |
|---|---|---|---|
| Without | 6 | 6 | 0 |
| With | 10 | 0 | 10 |

One made-up repo, one blunt rule, a small sample. It shows the mechanism works, not that it helps on your codebase.

## Try it

Node 20 or newer, no dependencies. Not on npm yet, so from a clone:

```bash
git clone https://github.com/wbratz/the-vault.git && cd the-vault
node bin/the-vault.js init ~/my-vault         # asks 3 questions, creates a vault that lints clean
cd examples/demo-vault
node ../../bin/the-vault.js search "retry policy"
node ../../bin/the-vault.js lint
```

Hook it into Claude Code, from inside a vault:

```bash
npm i -g github:wbratz/the-vault
the-vault install        # adds the hooks to .claude/settings.json
```

Or try it for one session without installing: `claude --plugin-dir /path/to/the-vault`.

The command is `the-vault`. `vault` and `vlt` are taken by other CLIs.

## How it works

Four mechanisms, one spec page each in [docs/spec](docs/spec/README.md).

1. **Router.** A session starts with a small pointer list (512 bytes for the demo vault), not the pages themselves. The agent opens what it needs. ([router](docs/spec/router.md))
2. **File triggers.** A page declares when it matters:

   ```markdown
   <!-- vault:trigger tools="Edit|Write" path="deploy/.*\.ya?ml$" section="## Environment variables" deliver="before" -->
   ## Environment variables
   `RETRY_MAX_ATTEMPTS` must stay at 5 or below. ...
   ```

   The first matching edit in a session gets that section, once. With `deliver="before"` the edit is stopped and the rule shown first; the retry goes through. Without it, the rule arrives with the edit's result. ([file-triggers](docs/spec/file-triggers.md))
3. **Provenance.** Raw sources are append-only. Every curated page has `type` and `about` frontmatter, and a claim someone would act on ends with a source tag: `[code:]`, `[measured:]`, `[doc:]`, `[said:]`, or `[inferred]`. ([provenance](docs/spec/provenance.md))
4. **Search and lint.** `the-vault search` ranks pages (all terms first, then any), flags stale ones, and says so on a miss. `the-vault lint` checks frontmatter, links, raw immutability against git history, orphans, staleness, router size and triggers. ([search](docs/spec/search.md), [lint](docs/spec/lint.md))

Everything is Markdown in your repo. A person can read, diff and fix any of it.

## Not a memory plugin

Tools like [claude-mem](https://github.com/thedotmack/claude-mem) capture what happened in your sessions automatically (a second agent takes notes, stored locally and recalled at the next session start) so the agent remembers past work. That solves "what did we do last time?"

the-vault solves a different problem: "what must be true before this edit?" It holds curated, cited rules and decisions that a person can audit, and delivers them at the edit. It does no automatic capture, no database and no vector search. The two can run side by side.

## Honest limits

- **Claude Code only.** The hooks use its PreToolUse and SessionStart events, checked on Claude Code 2.1.337. Other agents would need an adapter.
- **Tested on macOS and Linux** (CI, Node 20, 22, 24). Windows is untested.
- **One author, one demo repo.** No one else has used it yet.
- **A trigger is a nudge, not a lock.** A stopped edit is retried after the rule is shown. An agent can still decide to proceed, and in the demo it asked the user instead.
- **You write the vault.** There is no automatic capture. `init` gives you the structure; the rules are yours.
- **Hooks fail open.** If the-vault errors, the agent's edit goes ahead.

## Status

v0.1 core works and is tested. Not yet: npm release, Windows CI, synonym search, a lint warning for pages with no source tags.

## Related

- [vault-scaffold](https://github.com/wbratz/vault-scaffold): a minimal starter. An interview that generates a small LLM-maintained knowledge base, with no hooks.

## License

MIT
