# Router

**Does:** at session start, prints a short block: a few rules for how to use the vault, and an ordered list of files to open. It does not print page contents.

**Prevents:** loading the whole knowledge base into every session, and an agent claiming something is undocumented without searching.

## Behaviour

- Hook: `SessionStart`. Output goes to the agent as added context.
- Size target: 2 KB or less. The host caps hook context at 10,000 characters (see [hooks-contract.md](hooks-contract.md)); the target is much tighter on purpose.
- Content, in order:
  1. Rules (default five): never assert a negative without searching; zero search results mean wrong words, retry with the concept, the artifact and the system name; cite what you retrieved; raw sources are append-only; log changes.
  2. The vault root path.
  3. "Open these": `hot.md`, `index.md`, then any file listed in `router.open` that exists.
- A listed file that does not exist is skipped, not an error.
- No file contents are inlined. The agent opens what it needs.

## Config (`vault.yaml`)

```yaml
router:
  rules: default          # or a list of strings
  open: [hot.md, index.md]
  max_bytes: 2048         # warn in lint if the rendered block exceeds it
```

## Output

```json
{"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": "<router block>"}}
```

## Edge cases

- Run from outside any vault: print nothing.
- Nested directories: walk up from `cwd` to find `vault.yaml`.
- `VAULT_OFF=1`: print nothing.

## Open questions

- Should the router mention the current repo's page when `cwd` maps to one? Likely a v0.2 `vault.yaml` map.
