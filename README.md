# the-vault

**Give a coding agent the right information at the moment it makes a decision.**

Work in progress. The v0.1 core runs and is tested (34 tests, plus a live check in Claude Code 2.1.337), but it is not packaged yet: no `npx` install, and `vault` is only on your PATH if you put it there. Try it from a clone:

```bash
git clone https://github.com/wbratz/the-vault.git && cd the-vault
node bin/vault.js search "retry policy"   # from inside examples/demo-vault
node bin/vault.js lint
npm test
```

The goal: an agent session starts with a small router instead of a wall of context, and gets the rule, standard or past decision that applies when it edits a file or runs a command. Knowledge is kept as cited, human-readable Markdown that an agent maintains and a person can audit.

## Planned for v0.1

- A small session-start router
- Rules injected when a matching file is edited
- Provenance: every claim cites a source, raw sources are never edited
- `vault search` and `vault lint`
- Node, no native dependencies, one-line `npx` install

## Spec

The design, one page per mechanism: [docs/spec](docs/spec/README.md). Draft, written before the code.

## Related

- [vault-scaffold](https://github.com/wbratz/vault-scaffold): the minimal starter. An interview that generates a small LLM-maintained knowledge base.

## License

MIT
