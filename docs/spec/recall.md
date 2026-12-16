# Recall

**Does:** answers "what did we just talk about?" from the session transcripts themselves, the moment you ask. `the-vault recent` prints it; a UserPromptSubmit hook injects it when a prompt asks.

**Prevents:** work done in one session being invisible to the next. A decision made in one repo is gone from a second instance opened half an hour later, because every curated view of past sessions is built later, if at all.

## Behaviour

- Reads `~/.claude/projects/*/*.jsonl` (or `$CLAUDE_CONFIG_DIR/projects`). The transcript exists the moment it is written, so there is nothing to compile and no delay.
- **Interactive sessions only.** Headless runs and agent-team teammates are skipped, found from the first 64 KB of each file so a folder of automated transcripts costs one small read each.
- **Ordered by the time you last typed**, not file mtime: background agents and loops touch a transcript long after you left it.
- **Bounded.** Each transcript is read as a head (first prompt) and a tail (latest prompts, last reply, title), never whole; they reach tens of MB. If a long agentic turn buried the only prompt, it steps back a window at a time up to 16 MB. The walk stops once a file is older than the k-th newest prompt found.
- **What counts as a prompt.** A message you typed. Tool results, meta messages, task notifications and shell output do not. Harness tags are dropped, pasted blocks are shown as `[pasted text]`, a bare `/command` is ignored, and a long prompt repeated word for word (a `/loop` tick) counts once.
- Each session shows: when, repo, branch, session id, title, your first prompt if the tail starts later, your last three prompts, and the last reply.
- On no results it says the list can be incomplete (other machines, cleaned-up transcripts), so an empty answer is not proof nothing was discussed.

```
the-vault recent [-k 5] [--days 3] [--scope repo] [--json]
```

## The hook

`the-vault hook user-prompt-submit` runs on every prompt; the same hook shows standing rules ([rules](rules.md)). Recall costs nothing unless the prompt matches one of six narrow patterns ("what did we just talk about", "where did we leave off", "remind me what we were working on", "recap our last session", ...). It matches the prompt without its pasted blocks, first 600 characters, and never a message that starts with a tag. On a match it adds the session list, with an instruction to lead with the newest and to search the vault rather than answer from an unrelated session if you named a topic. Output is far under the 10,000-character cap.

Narrow on purpose: a broad pattern would put the list in front of the model on ordinary prompts.

## Privacy

This reads your other sessions' prompts and last replies into the current one, and the current transcript keeps them. Three controls:

- **Private sessions.** Put one ID per line in `~/.config/the-vault/private-sessions.txt`. The existing Claude list is also read. See [Agent hosts](hosts.md) for overrides. List a session before asking from another session because earlier summaries may already be in the other transcript.
- **`VAULT_RECALL_SCOPE=repo`** limits the hook to sessions from the current directory.
- **`VAULT_RECALL=off`** turns recall off. The same hook still shows standing rules (`VAULT_RULES=off` stops those). `VAULT_OFF=1` turns every hook off.

## Within one session

`the-vault recall --session <id> "<terms>"` searches one session's own tool results and typed messages, across its compactions, with transcript line numbers. It is how an agent reopens what it read before a summary replaced it. See [compaction](compaction.md).

## Not in this page

Storing what a session learned: see [learn.md](learn.md). Recall is episodic and read live; learn keeps what lasts.

## Open questions

- Sessions from the current repo older than the newest five are not offered. A "more from this repo" line would help when one repo dominates.
- A fire log to count how often a recall ask is repeated would show whether recall answered it.

## Mixed-host recall

Eligible Claude and opted-in Codex sessions share one newest-user-prompt ordering. Results identify their host. The current session is excluded by its host and native ID. The same private-session settings apply to CLI recall and automatic recall. [Agent hosts](hosts.md)

Both hosts respect explicit `session_knowledge.repos`, `skip`, `since` and `exclude` settings during recall. This prevents a cross-host prompt from surfacing sessions outside the configured scope. The automatic learning first-run date does not restrict Claude recall.
