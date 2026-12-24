<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img alt="the-vault: a memory for AI agents" src="docs/assets/banner-light.svg" width="100%">
</picture>

[![npm](https://img.shields.io/npm/v/the-vault?color=7c3aed&label=npm)](https://www.npmjs.com/package/the-vault)
[![ci](https://github.com/wbratz/the-vault/actions/workflows/ci.yml/badge.svg)](https://github.com/wbratz/the-vault/actions/workflows/ci.yml)
![Claude Code](https://img.shields.io/badge/Claude_Code-hooks-7c3aed)
![Codex](https://img.shields.io/badge/Codex-experimental-06b6d4)
![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![license](https://img.shields.io/badge/license-MIT-blue)

## Tell one session something. Ask another one. It knows.

Plain Markdown in your repo · no database, no server, no API key · zero dependencies

[Quick start](#quick-start) · [Obsidian](#already-use-obsidian) · [See it work](#see-it-work) · [Long sessions](#long-sessions-dont-forget) · [How it works](#how-it-works) · [Spec](docs/spec/README.md)

</div>

---

<table>
<tr>
<td width="33%" valign="top">

### 🧠 It learns by itself

Finished sessions are read whole. Decisions, gotchas and how-to-run-it become cited Markdown, and code checks every quote against the transcript.

</td>
<td width="33%" valign="top">

### 🎯 It speaks up on time

A rule arrives with the edit or command it covers, or stops the call so the agent reads it first. Standing rules come with the message they apply to.

</td>
<td width="33%" valign="top">

### 🗜️ It survives compaction

When Claude Code summarizes a long session, the summarizer gets the names the session read, and what it drops is put back.

</td>
</tr>
</table>

Agents don't fail because the knowledge doesn't exist. They fail because it was in a Slack thread, a closed session, or a wiki page nobody opened until the deploy broke. the-vault captures what happens in your sessions, files it as cited Markdown, and puts the one rule that applies in front of the agent at the step where it matters.

## Quick start

```bash
npm i -g the-vault
the-vault init ~/my-vault --hooks --schedule   # 2 questions, then the hooks and the daily job
```

Open Claude Code in any project. It now uses that vault. Check the wiring any time with `the-vault doctor`.

<details>
<summary><b>More on installing</b>: why global, local hooks, undo</summary>

<br>

- Requires Node 20 or newer. No runtime dependencies.
- Install it globally: the hooks and the daily job call the command, so an `npx` copy would vanish from under them.
- `--hooks` writes the hooks to `~/.claude/settings.json`, so every project's sessions use your vault. `--local-hooks` limits them to sessions started inside the vault.
- Undo any time with `the-vault install --remove`.
- Try it for one session without installing: `claude --plugin-dir /path/to/the-vault`.
- The command is `the-vault`. `vault` and `vlt` are taken by other CLIs.

</details>

<details>
<summary><b>Codex</b> (experimental)</summary>

<br>

```bash
npm i -g the-vault
the-vault init ~/my-vault          # skip if you already have a vault
cd /path/to/project
the-vault install --host codex     # add --global for every project
```

Open `/hooks` in Codex to review and trust the commands. To uninstall, run `the-vault install --host codex --remove` with the same scope.

Installing the hooks leaves Codex transcript capture off. To share new sessions with recall and learning, and to turn on [compaction protection](docs/spec/compaction.md#codex), follow [Agent hosts](docs/spec/hosts.md) to enable capture, list allowed projects and record the activation time.

</details>

<details>
<summary><b>Look around first</b> with the bundled demo vault</summary>

<br>

```bash
cd examples/demo-vault
node ../../bin/the-vault.js search "retry policy"
node ../../bin/the-vault.js recent                    # your newest sessions, read live
node ../../bin/the-vault.js learn --dry-run           # which sessions it would read, no model call
node ../../bin/the-vault.js tick --dry-run            # the whole loop, writes nothing
```

</details>

### Already use Obsidian?

Keep your vault and add this to it:

```bash
npm i -g the-vault
the-vault init --obsidian ~/MyVault --hooks --schedule
```

- **It adds one folder**, `the-vault/`, and changes nothing else in your vault.
- **Your notes become searchable** for the agent, by name, alias, tag or text. Setup lists your folders and asks which to keep private; to skip the question, add `--exclude "Folder name"`.
- **What it learns goes in that folder**, with `[[links]]` to your notes, so it shows up in your graph.
- **The nightly loop never writes to your notes.** If one looks out of date, the suggestion goes to `the-vault/proposed.md` and you decide.
- **Rules that fire on a file edit go on pages in `the-vault/`.** Your own notes are found by search.

Then just work as usual:

1. Open Claude Code in any project and ask: *"What do my notes say about the retry policy?"*
2. To save something, say: *"Remember that staging uses port 5433."*
3. Each morning, look at `the-vault/proposed.md` in Obsidian. It lists notes that look out of date and rules learned from your corrections. You decide what to change.
4. To check that it's running: `the-vault doctor`

Needs 0.9.0 or newer (`the-vault --version`). More: [Obsidian](docs/spec/obsidian.md).

## See it work

> **"Raise `RETRY_MAX_ATTEMPTS` to 8."** The repo's vault says the value must stay at 5 or below.

<table>
<tr>
<th width="50%">Without the-vault</th>
<th width="50%">With the-vault</th>
</tr>
<tr>
<td align="center"><h3>❌ 6 of 6</h3>runs set it to 8</td>
<td align="center"><h3>✅ 10 of 10</h3>runs left it at 5</td>
</tr>
<tr>
<td><img src="docs/demo/without.gif" alt="without the-vault"></td>
<td><img src="docs/demo/with.gif" alt="with the-vault"></td>
</tr>
</table>

Real `claude -p` runs ([how to read this](docs/demo/README.md)). One made-up repo, one blunt rule, a small sample: it shows the mechanism works, not that it helps on your codebase.

## Long sessions don't forget

Claude Code compacts a long session by replacing it with a summary the model writes. A fact the agent read survives only if that summary keeps it. In the case this was built for, an agent read a service's database name six times. The summary described the service only by its cloud provider, and two minutes later the agent wrote that provider's search product, which it had never read anywhere, into production alerts.

The summary also loses what the agent was in the middle of, so it redoes work and acts on decisions that had changed. the-vault keeps the names and the thread alive, mechanically, with no model call:

| When | What happens |
|---|---|
| **Before** the summary | The summarizer is handed a **facts ledger**: every vault term, ID, URL and file the session read, with a quote and the transcript line |
| **Before** the summary | The whole session is saved as **readable text**, outside the vault, kept 14 days |
| **After** the summary | The agent gets that file's path with a rule to **search it before guessing**, plus **the last few minutes** of the session |
| **After** the summary | Whatever it dropped is **put back** before the agent's next step |
| **On an outward write** | A PR, issue, API call or vault page that names something the session **never read** gets a warning |
| **Any time** | `the-vault recall --session <id> "<terms>"` searches the session's own reads across compactions |

From a live run (Claude Code 2.1.348, made-up names). A `/compact` told to keep no names kept 0 of 7, and the next prompt got them back:

```text
the-vault: the compaction summary left out these names, which this session read before it (transcript …).
Use them as written. Before relying on one, reopen the transcript at its line or run `the-vault recall --session …`.
- orders-api: "service: orders-api" (Read services/orders.yaml, line 241)
- quiverdb: "vector_store: quiverdb # hosted on Nimbus Cloud, index "orders-v3"" (Read services/orders.yaml, line 241)
- kestrel-queue: "step 73b: retries drain through kestrel-queue (partition 7) before billing sees them" (Read services/runbook.txt, line 243)
- SHOP-412: "owner_ticket: SHOP-412" (Read services/orders.yaml, line 241)
```

> **Asked, without reading any file:** which vector store does orders-api use, and which queue do retries drain through?<br>
> **Agent:** orders-api uses **quiverdb**, hosted on Nimbus Cloud … retries drain through **kestrel-queue**, partition 7, before billing sees them.

And a write naming a product the agent made up:

```text
- Named here but never read in this session: Vantage Lens Search
```

On the author's own sessions (12 real compactions, judged blind), the summary alone led to 0.50 stale actions per reply: work redone, or old decisions acted on. With the searchable file and the last few minutes handed back, 0.04 to 0.07, on a stronger and a weaker model.

How it works and how to turn it off: [compaction](docs/spec/compaction.md). On Codex it works with capture turned on, but Codex gives hooks no way to instruct its summarizer.

## How it works

You don't call it. Once installed, a daily job runs this under one lock, and a session start heals it if your laptop slept through the schedule:

```mermaid
flowchart LR
    S([Finished sessions]):::src --> L[learn]
    N([Notes you told the agent]):::src --> R[route inbox]
    L --> M[mine corrections]
    M --> I[integrate onto wiki pages]
    R --> I
    I --> T[tag and link pages]
    T --> P[promote standing rules]
    P --> H[refresh hot.md]
    H --> G[(git commit)]:::store
    G -. next session .-> A([Agent gets the right rule]):::out
    classDef src fill:#7c3aed,stroke:#7c3aed,color:#fff
    classDef store fill:#0e7490,stroke:#0e7490,color:#fff
    classDef out fill:#06b6d4,stroke:#06b6d4,color:#fff
```

1. **Learn.** A finished session is read whole. Decisions, gotchas, conventions and how-to-run-it are kept, each with your exact words. Code checks every quote against the transcript and drops anything with no reason, anything that is only status, and anything a later turn reversed.
2. **Place.** New facts are added to the wiki page they belong on, with a source tag. Pages that need a human's judgment are left for you. A new page appears only after two independent sources.
3. **Deliver.** The next session starts with a short pointer list. Your messages bring the standing rules that apply, and "what did we just talk about?" is answered from your other sessions. An edit or command a rule covers gets that rule with its result, or is stopped first so the agent reads it (`deliver="before"`). A connected (MCP) tool that fails in a known way gets the way around it.
4. **Survive compaction.** The names a session read are kept when its context is summarized (see [above](#long-sessions-dont-forget)).

Say "remember that staging uses port 5433" in any session and it is filed. Ask for it in a fresh session and it is found.

A rule that fires on an edit is a comment above a section of a page:

```markdown
<!-- vault:trigger tools="Edit|Write" path="deploy/.*\.ya?ml$" section="## Environment variables" deliver="before" -->
## Environment variables
`RETRY_MAX_ATTEMPTS` must stay at 5 or below. ...
```

## What's inside

Every mechanism has one spec page in [docs/spec](docs/spec/README.md).

**Capture**

| | | |
|---|---|---|
| 🧠 | **[Learn](docs/spec/learn.md)** | Reads finished sessions into quote-verified knowledge. If the session changed its mind, only the final decision is kept. |
| 📥 | **[Inbox](docs/spec/inbox.md)** | "Remember this" is saved as a note, filed with your other sources, and is searchable at once. |
| 🧑‍🏫 | **[Lessons](docs/spec/lessons.md)** | Your corrections are mined from sessions, judged, and queued as proposals. |
| ⏪ | **[Recall](docs/spec/recall.md)** | "What did we just talk about?" answered from your newest other sessions. No setup, no model. |

**Organize**

| | | |
|---|---|---|
| 📌 | **[Integrate](docs/spec/integrate.md)** | Adds each new fact to the page it belongs on, with where it came from. You choose which kinds of page it may change on its own. A new page needs two separate sources. |
| 🔗 | **[Cohesion](docs/spec/cohesion.md)** | Related pages get See-also links. A contradiction is filed only when both quotes are really on their pages. |
| 🗂️ | **[Ontology](docs/spec/ontology.md)** | A shared vocabulary: a page is found by another name for the same thing, and a project is shown the pages that apply to it. |
| 🧾 | **[Provenance](docs/spec/provenance.md)** | Saved sources are never edited. Every claim ends with where it came from: `[code:]`, `[measured:]`, `[doc:]`, `[said:]` or `[inferred]`. |
| 🔎 | **[Search](docs/spec/search.md) · [Lint](docs/spec/lint.md)** | Ranked search that tells you when it found nothing. Lint checks each page's header fields, broken links, edited sources, pages nothing links to, and pages gone stale. |
| 🔁 | **[Tick](docs/spec/tick.md)** | Runs the whole loop once a day: learn, file notes, place facts, lessons, tags, links, rules, refresh the "what's active" page, commit. If a day was missed (laptop asleep), the next session start runs it. |

**Deliver**

| | | |
|---|---|---|
| 🧭 | **[Router](docs/spec/router.md)** | A session starts with a short list of where to look, not the pages themselves. The agent opens what it needs. |
| 🎯 | **[File triggers](docs/spec/file-triggers.md)** | A page says when it matters. The first matching edit or command gets that section, once; `deliver="before"` stops the call and shows it first. |
| 📏 | **[Rules](docs/spec/rules.md)** | What you had to say twice becomes a standing rule, shown at the moment it applies. |
| 🗜️ | **[Compaction](docs/spec/compaction.md)** | A facts ledger for the summarizer, the session's own record and its last minutes handed back, dropped names put back, and warnings on writes that name something never read. |
| 🚧 | **[Routes](docs/spec/routes.md)** | A connected (MCP) tool that fails in a known way is marked down. The agent gets the way around, and later calls are denied with it. |
| 👁️ | **[Served](docs/spec/served.md)** | After a turn that used the vault, one line shown to you says what it was given. |

The knowledge is plain text in your repo, where you can read, diff and revert it. Hook state lives in `~/.local/state/the-vault`.

## Safe to leave running

- **Scoped.** Automatic learning reads only sessions from the day you set it up (or from `session_knowledge.since`). Codex sessions also need capture turned on. Limit it to some projects with `session_knowledge.repos`. Keep a session out by listing its ID in `~/.config/the-vault/private-sessions.txt` (`~/.claude/private-sessions.txt` is read too).
- **Quote-checked.** The model proposes; code verifies. A fact whose quote isn't in the transcript is dropped.
- **Model text can't take over a page.** It can't fake the vault's own page markers or links, and a line the facts don't support is dropped.
- **Narrow commits.** The loop commits only the vault's knowledge files, named one by one. Anything else you had staged is left alone.
- **Rules it adds itself are listed.** The loop can turn a lesson into a standing rule with no one approving it, when the same correction came up in two sessions (or you logged it with `the-vault lesson`) and a model check finds no conflict with your pages or live rules. Each is listed in `rules/applied.md`. `the-vault rules remove <id>` drops it; `rules.promote: false` keeps the register hand-written.
- **Off switches.** `VAULT_OFF=1` stops the hooks, `VAULT_RULES=off` or `the-vault rules off` the standing rules, `VAULT_AUTO=off` the catch-up run at session start, `VAULT_COMPACTION=off` the compaction protection, `VAULT_LOOKUP=off` only the readable copy and the last minutes, `the-vault schedule --uninstall` the daily job.

## Honest limits

- **One author, one demo repo.** No one else has used it yet.
- **A rule is advice, not a lock.** An agent that has read a rule can still go against it. In the demo, it asked the user instead of making the change.
- **Most rules arrive after the action.** A rule about an edit or a command reaches the agent once the edit or command has already run. Only a page rule marked `deliver="before"` stops the call first. Standing rules can't stop a command.
- **Compaction warnings arrive after the write too.** If the agent opens a pull request naming a product it never read, the warning comes once the PR exists, so it has to be fixed afterwards. Compacting less often helps: on 1M-token models Claude Code compacts at about 367K tokens by default, and `autoCompactWindow` in its settings raises that.
- **Compaction protection is new.** Handing back the session's record was checked live on Claude Code 2.1.352 and Codex CLI 0.166.0 in test sessions, and measured on one author's sessions only.
- **Codex support is experimental.** Rules fire on Codex's shell commands, patch edits and MCP tools. On Codex, compaction protection needs transcript capture turned on, and it can't give the summarizer instructions, only put back what the summary dropped.
- **Indirect changes slip past rules.** On both hosts, a script or another tool that edits files changes them without a page rule firing.
- **A tool marked down stays down until you reset it.** While it's down, every call to it is refused, so no call can succeed and clear it. Run `the-vault routes reset <name>` once the tool works again.
- **Learning costs model calls.** By default it runs on your Claude account. `the-vault learn --dry-run` shows how many calls it would make.
- **A note you ask it to keep is searchable at once, but reaches a wiki page later.** It goes onto a page only when a page already covers the subject or a second source says the same thing.
- **Prompt injection is reduced, not solved.** Facts come from transcripts, and an injected instruction disguised as a real fact can still get through.
- **Recall copies your other sessions into this one.** It looks back three days, on this machine only. Keep a session out by listing it in `private-sessions.txt` ([recall](docs/spec/recall.md#privacy)).
- **`notes.exclude` is not a lock.** It keeps a folder of your Obsidian notes out of search and the nightly loop. An agent with file access can still open a file by its path.
- **Tested on** macOS and Linux with Node 20, 22 and 24, and Windows with Node 22.
- **If the-vault breaks, the agent carries on.** A hook that errors lets the edit or command go ahead.

## Status

**v0.9.0** adds a vault to an Obsidian vault you already use. **v0.8.0** hands the session's own record and its last few minutes back after a compaction. **v0.7.0** added compaction protection and experimental Codex support. On Codex, live patch denial, end-to-end learning and the compaction layers other than the handed-back record still need a live run. See the [changelog](CHANGELOG.md) and the [implementation report](docs/v007-implementation-report.md).

## Related

- [vault-scaffold](https://github.com/wbratz/vault-scaffold): a minimal starter. An interview that generates a small LLM-maintained knowledge base, with no hooks.

## License

MIT
