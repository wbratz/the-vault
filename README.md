<div align="center">

# the-vault

### A memory for AI agents. It learns from every session on its own, and hands back the right rule at the moment it matters.

[![ci](https://github.com/wbratz/the-vault/actions/workflows/ci.yml/badge.svg)](https://github.com/wbratz/the-vault/actions/workflows/ci.yml)
![node](https://img.shields.io/badge/node-20%2B-3c873a)
![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![license](https://img.shields.io/badge/license-MIT-blue)

**Tell one session something. Ask another one. It knows.**<br>
Plain Markdown in your repo. No database, no server, no API key. Zero dependencies.

</div>

---

## The problem

Agents don't fail because the knowledge doesn't exist. They fail because it was in a Slack thread, a closed session, or a wiki page nobody opened until the deploy broke.

the-vault closes that loop. It captures what happens in your sessions, files it as cited Markdown, and puts the one rule that applies in front of the agent at the step where it matters.

## See it work

Request: "Raise `RETRY_MAX_ATTEMPTS` to 8." The repo's vault says the value must stay at 5 or below. Real `claude -p` runs ([how to read this](docs/demo/README.md)):

| Without the-vault | With the-vault |
|---|---|
| ![without](docs/demo/without.gif) | ![with](docs/demo/with.gif) |

| | Runs | Set it to 8 | Left it at 5 |
|---|---|---|---|
| Without | 6 | 6 | 0 |
| With | 10 | 0 | 10 |

One made-up repo, one blunt rule, a small sample. It shows the mechanism works, not that it helps on your codebase.

## It runs itself

You don't call it. Once installed, a daily job does this under one lock, and a session start heals it if your laptop slept through the schedule:

```mermaid
flowchart LR
    S([Finished sessions]) --> L[learn]
    L --> M[mine corrections]
    N([Notes you told the agent]) --> R[route inbox]
    M --> I[integrate onto wiki pages]
    R --> I
    I --> T[tag and link pages]
    T --> P[promote standing rules]
    P --> H[refresh hot.md]
    H --> G[(git commit)]
    G -. next session .-> A([Agent gets the right rule])
```

1. **Learn.** A finished session is read whole. Decisions, gotchas, conventions and how-to-run-it are kept, each with your exact words. Code checks every quote against the transcript and drops anything with no reason, anything that is only status, and anything a later turn reversed.
2. **Place.** New facts are added to the wiki page they belong on, with a source tag. Pages that need a human's judgment are left for you. A new page appears only after two independent sources.
3. **Deliver.** The next session starts with a short pointer list. Your messages bring the standing rules that apply, and "what did we just talk about?" is answered from your other sessions. An edit or command a rule covers gets that rule with its result, or is stopped first so the agent reads it (`deliver="before"`). A connected (MCP) tool that fails in a known way gets the way around it.
4. **Survive compaction.** When Claude Code summarizes a long session, the summarizer is handed the names the session read, and what it drops is put back with the line it was read on ([compaction](docs/spec/compaction.md)).

Say "remember that staging uses port 5433" in any session and it is filed. Ask for it in a fresh session and it is found.

## Try it

Requires Node 20 or newer and has no runtime dependencies. Claude Code is the default host. This release includes experimental [Codex support](#codex).

### Claude Code

```bash
npm i -g the-vault
the-vault init ~/my-vault --hooks --schedule   # 2 questions, then the hooks and the daily job
```

Install it globally: the hooks and the daily job call the command, so an `npx` copy would vanish from under them.

`--hooks` writes the hooks to `~/.claude/settings.json`, so every project's sessions use your vault. Use `--local-hooks` to limit them to sessions started inside the vault. Undo any time with `the-vault install --remove`.

That's it. Open Claude Code in any project and it uses that vault. Check the wiring any time:

```bash
the-vault doctor     # hooks, schedule, the claude command, git, last run
```

### Codex

Install it globally (`npm i -g the-vault`). If you already have a vault, skip the first command below.

```bash
the-vault init ~/my-vault
cd /path/to/project
the-vault install --host codex
```

Open `/hooks` in Codex to review and trust the commands. Add `--global` for all projects. To uninstall, run `the-vault install --host codex --remove` with the same scope.

Hook installation leaves Codex transcript capture off by default. To share new sessions with recall and learning, and to turn on [compaction protection](docs/spec/compaction.md#codex), follow [Agent hosts](docs/spec/hosts.md) to enable capture, list allowed projects and record the activation time.

### Demo

Look around first with the bundled demo vault:

```bash
cd examples/demo-vault
node ../../bin/the-vault.js search "retry policy"
node ../../bin/the-vault.js recent                    # your newest sessions, read live
node ../../bin/the-vault.js learn --dry-run           # which sessions it would read, no model call
node ../../bin/the-vault.js tick --dry-run            # the whole loop, writes nothing
```

Or try it for one session without installing: `claude --plugin-dir /path/to/the-vault`.

The command is `the-vault`. `vault` and `vlt` are taken by other CLIs.

## What's inside

Each has one spec page in [docs/spec](docs/spec/README.md).

| | Mechanism | What it does |
|---|---|---|
| 🧭 | **[Router](docs/spec/router.md)** | A session starts with a small pointer list, not the pages. The agent opens what it needs. |
| 🎯 | **[File triggers](docs/spec/file-triggers.md)** | A page says when it matters. The first matching edit or command gets that section with its result, once; with `deliver="before"` the call is stopped and the rule shown first. |
| 🔁 | **[Tick](docs/spec/tick.md)** | The automatic loop: learn, route, integrate, lessons, tags, cohesion, rules, hot.md, commit. Daily schedule plus a session-start self-heal. |
| 🧠 | **[Learn](docs/spec/learn.md)** | Reads finished sessions into quote-verified knowledge. Supersession: only where the session ended is kept. |
| 📌 | **[Integrate](docs/spec/integrate.md)** | Places facts on the right page. Code supplies the provenance, authority is set per page type, and a new page needs two sources. |
| 📥 | **[Inbox](docs/spec/inbox.md)** | "Remember this" lands in `inbox/`, is routed to `raw/`, and is searchable at once. |
| 🔗 | **[Cohesion](docs/spec/cohesion.md)** | Pages checked against each other: related pages get See-also links, and a contradiction is filed only when both quotes are really on their pages. |
| 🗂️ | **[Ontology](docs/spec/ontology.md)** | A shared vocabulary: search finds a page by another name for the same thing, a session in a project is shown the pages that apply to it, and the tick tags new pages. |
| 📏 | **[Rules](docs/spec/rules.md)** | What you had to say twice becomes a standing rule, promoted by the tick and shown at the moment it applies (first message, a matching prompt, the result of a matching command). |
| 🚧 | **[Routes](docs/spec/routes.md)** | A connected (MCP) tool that fails in a known way is marked down until you reset it. The agent gets the way around, and later calls are denied with it. |
| 👁️ | **[Served](docs/spec/served.md)** | After a turn that fired a trigger, ran `the-vault search`, read a vault page or stored a note, one line shown to you says so. |
| 🧑‍🏫 | **[Lessons](docs/spec/lessons.md)** | Your corrections are mined from sessions, judged, and queued as proposals. |
| ⏪ | **[Recall](docs/spec/recall.md)** | "What did we just talk about?" answered from your newest other sessions. No setup, no model. |
| 🗜️ | **[Compaction](docs/spec/compaction.md)** | Before Claude Code summarizes a long session, the summarizer gets a ledger of the names the session read. After, what the summary dropped is put back. An outward write that names something the session never read gets a warning. |
| 🔎 | **[Search](docs/spec/search.md) and [lint](docs/spec/lint.md)** | Ranked search that says so on a miss. Lint checks frontmatter, links, raw immutability, orphans, staleness. |
| 🧾 | **[Provenance](docs/spec/provenance.md)** | Raw is append-only. Claims end with `[code:]`, `[measured:]`, `[doc:]`, `[said:]` or `[inferred]`. |

A trigger looks like this:

```markdown
<!-- vault:trigger tools="Edit|Write" path="deploy/.*\.ya?ml$" section="## Environment variables" deliver="before" -->
## Environment variables
`RETRY_MAX_ATTEMPTS` must stay at 5 or below. ...
```

Recall reads local Claude Code transcripts and eligible Codex sessions. Hook state lives in `~/.local/state/the-vault`. The knowledge itself is plain text in your repo, where you can read, diff and revert changes.

## Safe to leave running

- **Scoped.** Automatic learning uses the first-run date or `session_knowledge.since`. Codex also requires activation. Limit projects with `session_knowledge.repos` and keep private IDs in `~/.config/the-vault/private-sessions.txt`. The existing Claude list still applies.
- **Quote-checked.** The model proposes; code verifies. A fact whose quote isn't in the transcript is dropped.
- **Hardened writes.** Model text can't forge page markers or links, and a bullet the facts don't support is dropped.
- **Narrow commits.** The loop commits only knowledge files, by pathspec. Anything else you had staged stays staged.
- **Rules it adds itself are listed.** The loop can turn a lesson into a standing rule with no one approving it, when the same correction came up in two sessions (or you logged it with `the-vault lesson`) and a model check finds no conflict with your pages or live rules. Each one is listed in `rules/applied.md`. `the-vault rules remove <id>` drops it; `rules.promote: false` keeps the register hand-written.
- **Off switches.** `VAULT_OFF=1` stops the hooks, `VAULT_RULES=off` or `the-vault rules off` the standing rules, `VAULT_AUTO=off` the self-heal, `VAULT_COMPACTION=off` the compaction protection, `the-vault schedule --uninstall` the daily job.

## Honest limits

- **Host coverage.** Both hosts use SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop, PreCompact and PostCompact. Claude Code also uses PostToolUseFailure. On Codex, compaction protection needs capture opted in and cannot instruct the summarizer; it still puts back what the summary dropped. Codex file triggers cover native `apply_patch` edits. Scripts and indirect writes can bypass them.
- **CI runs on macOS and Linux** with Node 20, 22 and 24, and Windows with Node 22.
- **One author, one demo repo.** No one else has used it yet.
- **A trigger is a nudge, not a lock.** An agent can still decide to proceed, and in the demo it asked the user instead.
- **Edit and command rules arrive with the result.** A rule for an edit or a command reaches the agent after the call ran, unless its trigger uses `deliver="before"`. A standing rule for a command cannot stop it.
- **A route stays down until you reset it.** While a tool is marked down, every call to it is denied, so no later call can succeed and clear it. Run `the-vault routes reset <name>` once the tool works again.
- **Learning uses model calls.** Both hosts use the configured backend, which defaults to Claude. Run `the-vault learn --dry-run` to preview the workload.
- **A staged note isn't on a wiki page after one run** unless a page already covers it or a second source arrives. It is searchable immediately.
- **Prompt injection is mitigated, not solved.** Facts come from transcripts, and a determined injection that paraphrases real facts can still land.
- **Recall is episodic and reads your other sessions into this one.** Three days by default, this machine only. Keep a session out with `private-sessions.txt`; see [recall](docs/spec/recall.md#privacy).
- **Compaction warnings arrive after the write.** Claude Code delivers PreToolUse context with the tool's result, so a pull request that names a guessed product is already open when the warning says so. Raising `autoCompactWindow` in Claude Code's settings makes compactions rarer; on 1M-token models the default compacts at about 367K tokens.
- **Hooks fail open.** If the-vault errors, the agent's edit goes ahead.

## Status

v0.7.0 adds compaction protection (the names a long session read are kept when Claude Code summarizes it) and experimental Codex support. On Codex, live patch denial and end-to-end learning still need verification. See the [changelog](CHANGELOG.md) for Claude compatibility changes and the [implementation report](docs/v007-implementation-report.md) for test results.

## Related

- [vault-scaffold](https://github.com/wbratz/vault-scaffold): a minimal starter. An interview that generates a small LLM-maintained knowledge base, with no hooks.

## License

MIT
