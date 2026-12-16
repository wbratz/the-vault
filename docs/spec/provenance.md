# Provenance

**Does:** keeps sources immutable and makes every curated claim traceable.

**Prevents:** confident pages nobody can check, and a past source quietly rewritten to match a conclusion.

## Rules

1. **`raw/` is append-only.** New files are added; existing files are never edited or deleted. `the-vault lint` checks this against git history.
2. **Every curated page has frontmatter:**

   ```yaml
   ---
   type: decision          # closed list in vault.yaml
   about: [billing-api]    # one to three subjects the page is MAINLY about
   applies-when: editing the retry policy   # optional: the moment it matters
   verified: 2026-12-08    # optional: only a date the page itself states
   ---
   ```

3. **A claim a reader would act on ends with a source tag:**
   - `[code: <repo>:<path>]`: read in code
   - `[measured: <how>]`: observed, with the method
   - `[doc: <url or path>]`: stated in a document
   - `[said: <who>, <date>]`: a person said it
   - `[inferred]`: reasoning, not evidence

   Do not phrase `[said]` or `[inferred]` as settled. Not every sentence needs a tag, only facts someone would act on.
4. **Authority.** The agent may add new pages and append to existing ones. Replacing or reversing a stated opinion needs a person: the agent writes the proposal to `proposed.md` instead.
5. **Log.** Every automated or agent-made change appends `## [YYYY-MM-DD] <what>` to `log.md`.

## What v0.1 enforces

Frontmatter validity, `raw/` immutability, links that resolve. Source tags are a convention checked by review; a lint warning for a page with no tags at all is planned.

## Open questions

- Is the tag set right? Keep it small until real pages push back.

## Codex provenance

New Codex raw files record the host, native session ID, `codex://<native-id>` local reference, physical JSONL line, speaker, verified quote, and the timestamp when available. The lesson reader resolves the reference through the same approved source catalog. A verified assistant quote is not authority for a user decision. Existing Claude raw files stay append-only.
