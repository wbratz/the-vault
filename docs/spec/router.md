# Router

**Does:** at session start, prints a short block: a few rules for how to use the vault, an ordered list of files to open, the pages for the project you are in (when `vault.yaml` maps it), and any tool route that is down. It does not print page contents.

**Prevents:** loading the whole knowledge base into every session, and an agent claiming something is undocumented without searching.

## Behaviour

- Hook: `SessionStart`. Output goes to the agent as added context.
- Size target: 2 KB or less. The host caps hook context at 10,000 characters (see [hooks-contract.md](hooks-contract.md)); the target is much tighter on purpose.
- Content, in order:
  1. The vault root path.
  2. Rules (default six): never assert a negative without searching; zero search results mean wrong words, retry with the concept, the artifact and the system name; cite what you retrieved; raw sources are append-only; stage what the user asks you to keep; log changes.
  3. "Open these": each file in `router.open` (default `hot.md`, `index.md`) that exists.
  4. For a session in a project named in `vault.yaml`, that project's pages ([ontology](ontology.md)).
  5. Each tool route that is down, and what to use instead ([routes](routes.md)).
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

- Run from outside any vault: use the default vault that `init`, `install --global` or `schedule --install` recorded; print nothing if there is none.
- Nested directories: walk up from `cwd` to find `vault.yaml`.
- `VAULT_OFF=1`: print nothing.
