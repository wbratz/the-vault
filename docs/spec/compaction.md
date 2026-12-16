# Compaction

**Does:** keeps the names a long session read alive across a compaction. Before the summary is written it hands the summarizer a ledger of what the session read; after, it puts back what the summary dropped; and when the agent writes something outward (a pull request, an issue, an API call, a vault page) it points out names that were never read and shows what the session read about the subjects it names.

**Prevents:** an agent writing a guess where a fact used to be. Claude Code compacts a long session by replacing it with a summary the model writes. A fact the agent read in a tool result survives only if that summary keeps it. In the case this was built for, an agent read a service's vector store name six times. The summary described the service only by its cloud provider. Two minutes later the agent wrote the provider's search product, which it had never read anywhere, into production alerts. The summary listed the pages it had read and the transcript path, but nothing made the agent reopen them.

Every layer is mechanical: no model call, under a second on a 100 MB transcript, and fail-open.

## The layers

### 1. Instructions in CLAUDE.md

`the-vault init` writes a `## Compact Instructions` section into the vault's `CLAUDE.md`. Claude Code passes that section to the summarizer. It asks for a "Facts ledger": each named system, dependency, ID and decision, word for word, with what it is and where it was read; the user's decisions in their own words; the files and pages read. Names are kept as written, never replaced by a category.

The vault's `CLAUDE.md` reaches only sessions started inside the vault. To cover every project, copy the section into `~/.claude/CLAUDE.md` (a user-level file reaches the summarizer too). The PreCompact hook below covers every project that has the hooks, so this is a second line, not the only one.

### 2. PreCompact: build the ledger

The hook reads the transcript from the last compaction boundary to the end and collects:

- **Vault terms.** Each vocabulary term ([ontology](ontology.md)), by its id and labels, found in a tool result or in something the user typed. A label that is a common word ("gateway", "worker") matches only with its exact case.
- **IDs.** Issue keys (`ABC-123`), pull request references (`#42` after "PR" or "pull request", `owner/repo#42`, `/pull/42` URLs), commit SHAs from git output or the user's text (keyed by their first 7 characters), and URLs.
- **Files read.** Every path the Read tool opened.

What does not count as evidence: the agent's own text, earlier summaries, and listings. Listings are reads of the router's pages (`hot.md`, `index.md`, any `_index.md`), output of `ls`, `find`, `grep`, `rg`, `tree`, `git ls-files`, the Glob and Grep tools, hook-injected context, and dense name lists (a line naming four or more terms, or a result that names many terms in little text). A name in a listing was seen, not read.

Ranking, best first: specific names before platforms (a term other terms sit under in the hierarchy is a platform), then whether a later tool call used the name, then how many distinct places it was read.

The hook prints instructions for the summarizer (plain stdout, which Claude Code adds to the summary instructions): the top 30 with a quoted line and where it came from, the rest as bare names, and the transcript path. Output stays far under the 10,000-character cap. The ledger is saved to `<state>/<session>.ledger.json`.

### 3. After compaction or resume: put back what was dropped

The summary is compared with the ledger. A ledger entry whose name, or any label of its term, is not in the summary was dropped. The top 25 dropped entries, at most about 4,000 characters, are put back with the quote and its transcript line number.

When it runs depends on when the summary can be read:

- **Right after a compaction.** Claude Code runs SessionStart (source `compact`) before it writes the new boundary and summary to the transcript; it writes them once the hook returns, so waiting inside the hook does not help. PostCompact runs next and carries the summary in `compact_summary`. It makes the comparison and queues the result in `<state>/<session>.restore.json`. The next prompt (UserPromptSubmit) or tool call (PreToolUse) delivers it once. After an automatic compaction in the middle of a task, that is the first Bash, edit or MCP call, and the context arrives with that call's result.
- **On resume** (`claude --resume`, source `resume`). The summary is on disk, so SessionStart reads it (the record marked `isCompactSummary` after the last `compact_boundary`) and adds the dropped entries after the router.

If no saved ledger matches the compaction (the hooks were installed later, or the state was cleaned), the resume path builds one from the transcript segment before the boundary.

### 4. PreToolUse on outward writes

Runs only on outward writes, and only in a session whose transcript has a compaction. Outward writes are:

- Bash commands that create or change something others see: `gh pr|issue create|edit|comment|review`, `gh release|gist create|edit`, `gh api` with a write method or fields, `glab mr|issue create|update|note`, `curl` or `http` with a write method or a body. Judged per command segment (split on `&&`, `||`, `;`, `|`, new lines) with quoted text and heredoc bodies ignored, so `echo "gh pr create"` is not a write.
- MCP tools whose name says send, post, create, update, edit, reply, comment, publish, upsert or add.
- Write and Edit of curated vault pages (under `wiki/`).

The message body is the command or tool input with its targets (`--repo`, URLs) taken out, plus the files the write sends: `--body-file`, `--file`, `-F`, `--input`, `-d @file`, including loop variables (`for v in a b; do gh api ... --input $v.json; done`), each read up to 64 KB. JSON payloads are reduced to their string values first.

Two checks, warnings only:

- **(a) Named here but never read in this session.** A phrase of two to four capitalized words that looks like a product name ("Nimbus Search"), which no tool result, user message or attached file contained before the agent first wrote it. A leading common word is skipped ("The", "Fix"); a possessive counts as the name ("Nimbus Cloud's" is a read of "Nimbus Cloud"); a phrase made only of known vocabulary terms is skipped, and so are headings, `Label:` lead-ins, link text and commit trailers (`Co-Authored-By`, `Generated with`). This runs on every outward write and repeats until the name is read. Once the agent has written a name, a later tool result does not clear it, because that result may only echo the agent's own write back (`gh pr view`); the user naming it does.
- **(b) What this session read about the subjects the write names.** For each vault term in the body: up to three lines the session itself read before the compaction that name it, with transcript line numbers, and pointers to the curated pages about it, pages the session opened before the compaction first. Once per subject per compaction (keyed by the boundary's transcript line), and again whenever (a) fires on the same write.

Together with any other PreToolUse context, the output is cut to stay under the host's 10,000-character cap, file-trigger rules first, then these warnings, then a queued restore.

Claude Code delivers PreToolUse context alongside the tool's result ([hooks contract](hooks-contract.md)), so the warning arrives after the write ran. It is a prompt to correct the write, not a gate.

### 5. Recall within one session

```
the-vault recall --session <id> "<terms>"
```

Searches that session's own tool results and typed messages across every compaction, and prints matching lines with their transcript line numbers and which segment (before the first compaction, between the first and second, ...) they came from. A session id prefix of 8 or more characters is enough. A session in the private list is refused unless it is the current one.

## Which sessions

Only a Claude Code main session: a subagent's tool calls are skipped (its reads are in its own transcript), and so is a session listed in `private-sessions.txt` ([Agent hosts](hosts.md#private-sessions)), like recall. Transcripts are read only from Claude Code's projects folder.

## Recommended: compact later

On models with a 1M-token window, Claude Code's default compacts at about 367K tokens. Raising `autoCompactWindow` in Claude Code's settings makes compactions rarer, so fewer facts go through a summary at all. This is advice only; the-vault does not change Claude Code's settings.

## Log

Every layer appends a row to `<state>/compaction.jsonl`: ledger size at PreCompact, how many entries each summary kept and dropped (and their names), when a restore was queued or shown, and each outward-write warning.

## Codex

Layers 3, 4 and 5 work on Codex. Layer 2 can only save the ledger, not hand it to the summarizer. All of it needs Codex capture opted in (`codex.capture` with a repository allowlist, [Agent hosts](hosts.md#enable-transcript-capture)), because it reads the session's rollout. Hook installation alone grants no transcript reads.

- **PreCompact** builds and saves the ledger and prints nothing. Codex's PreCompact output takes only `continue`, `stopReason`, `suppressOutput` and `systemMessage`; nothing in it adds instructions to the summary.
- **PostCompact** input carries no summary. By then Codex has written the compaction to the rollout as one `compacted` record, so PostCompact reads it there, compares and queues what was dropped. The record holds the summary in `payload.message`, or, for a remote compaction (what Codex 0.145 wrote in every case seen), an empty `message` and the summary encrypted in `payload.replacement_history`. Then the ledger can only be compared with the plain messages Codex kept (the user's), and the restore says so: those names may or may not be in the encrypted summary, and the session read them before the compaction.
- **SessionStart** with source `compact` runs before the next model request and delivers the queued restore. If PostCompact found no summary, it compares with the one on disk itself.
- **PreToolUse** checks outward Bash commands, MCP tools and `apply_patch` edits of curated pages against the rollout's tool outputs and user messages.
- **`recall --session`** also finds a rollout by its session id.

A rollout's tool outputs (`function_call_output`, `custom_tool_call_output`) and the user's messages are evidence; a prompt recorded twice counts once. The agent's messages, developer context (where hook context lands) and reasoning are not. Shell calls (`exec_command`, `shell` and similar, with `["bash", "-lc", "<script>"]` read as its script) count as Bash for the listing rules; code-mode `exec` does not. An MCP call's server comes from its `namespace`.

Checked against Codex's generated hook schemas and its history and compaction source on 2026-12-16, and the record shapes against a real Codex 0.145 rollout (read only). Not run live: the account available had no credits.

`recall --session` finds a Codex rollout through the same catalog as learning and recall, so the allowlist, activation cutoff, private ids and the headless, subagent and fork exclusions apply.

## Off

`VAULT_COMPACTION=off`, or `compaction: {exclude: true}` in `vault.yaml`, turns off layers 2-4 and the log. `VAULT_OFF=1` turns off every hook. Delete the section from `CLAUDE.md` to drop layer 1.

## Config (`vault.yaml`)

```yaml
compaction:
  exclude: false
  ledger_max: 30        # names printed with a quote at PreCompact; the rest are listed bare
  restore_max: 25       # dropped entries put back at session start
  restore_chars: 4000
```

## Not measured

Whether the summaries keep more names with the ledger than without it needs paired compactions of the same session; that comparison is not built. `compaction.jsonl` records how many entries each summary dropped.
