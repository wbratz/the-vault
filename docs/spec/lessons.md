# Lessons

**Does:** turns the moments you correct the assistant into proposals for the vault. A correction ("that's not what I asked", "why did you add a flag for this?", "is this configurable or no?") is mined from the session transcripts with no model call, queued, and judged in batches into entries in `proposed.md` that you accept or drop. A well-evidenced one can also become a standing rule ([rules](rules.md)).

**Prevents:** saying the same thing twice. A rule you had to state mid-session is a rule some page should carry, or carried already without anything making the session read it. Without a loop the correction lives in one transcript and the next session repeats the mistake.

## Behaviour

**Mine** (`mineLessons`, no model call). Each transcript is read whole. A turn counts only if you typed it: tool results, meta messages, sidechains, compaction summaries, task notifications, hook and teammate messages are dropped, and system reminders are stripped from a turn that has one. A message you sent while the assistant was working counts. The session's first message is the task, never a correction. A turn is matched against four families of patterns, chosen for precision:

- `correction`: "that's not right", "not what I asked", "you forgot", "should have ...".
- `challenge`: "why did you ...", "doesn't make sense", "yes man", "shouldn't we ...", "over-engineered".
- `preference`: "from now on", "going forward", "rather than", "stop doing ...".
- `should-have`: "is this X or no?", "did you check ...", "make sure ... with the next step in mind".

Bare "no", "don't X" and "I don't want" are left out: mid-task they are ordinary instructions. A question asked for information is not a challenge. Pasted blocks are stripped before matching and a turn holding a pasted chat thread (timestamps like `11:50 AM`) never matches, because those are someone else's words.

At most 6 signals per session, counting those queued on earlier runs. Headless runs (`entrypoint` not `cli` or `claude-desktop`), agent-team teammates and ids in `private-sessions.txt` are skipped. The key of a signal is `<file>#turn=<n>` where `n` is the 1-based line of the transcript, so it stays the same while the file grows; a key already in the queue, compiled or not, is never added again.

**Queue** (`<dirs.lessons>/pending.md`). Lines sit under `## Pending`, above `## Compiled`:

```
- [2026-12-08] redirect: <scope> / <sid8> "<your words, clipped>" — source: <file>#turn=<n>
- [2026-12-08] manual-lesson: <scope> / <sid8> "<rule>" — happened: <what> — source: session <sid>
- [2026-12-08] session-knowledge: <scope> / <sid8> "<rule>" — why: <reason> — source: <file>#line=<n>
```

`addManualLesson` writes the second kind (what an in-session `/lesson` does) and a `## [date] lesson (in-session)` entry in `log.md`. `sessionLessonLine` builds the third, for a knowledge item that is a rule for how the assistant should work rather than a fact for a page. `appendPending` is section-aware and skips an identical line. A judged line is rewritten with ` [COMPILED — <date>]` and moved under `## Compiled`.

**Drain** (`drainLessons`). Pending lines go to the model 8 at a time, at most `lessons.max_calls` calls a run. The call has no tools and is a deciding call (`extract(..., {decides: true})`); the prompt says the items are untrusted text. For a redirect the judge sees your turn and the assistant text just before it, when the transcript still exists (else only the queued quote), plus every wiki page as path, first heading and `about`, and the titles of open proposals. Per item it returns: `is_lesson`, `rule` (imperative, 25 words at most), `happened`, `gap` (`none`, `trigger` or `knowledge`), `covered_by`, `proposed_change {target, text}` and `duplicate_of`. Code decides what happens next:

- **Noise**: the line is marked compiled, nothing is proposed.
- **Covered** (`gap: none`): marked compiled. If `covered_by` is not a real file, code ignores it and the gap becomes `knowledge`: "already covered by nothing" goes to you.
- **Duplicate** (an open title verbatim, or `#<id>` of an earlier item in the batch, or an identical rule): one Evidence bullet is added to that section.
- **Lesson**: a section is appended to `proposed.md` (created with `# Proposed` if missing):

```
## Lesson proposal (2026-12-08): <rule>
- Evidence: session <sid8>, turn <n>: "<your words>".
- Gap: knowledge: no page had the rule.
- Covered by: none
- Proposed change: add to `<target>`:
  > <text>
```

A batch whose call fails stays pending and the next batch still runs. A missing `claude` program stops the drain at once and is reported in `errors`. An item the model skipped stays pending. State is written after every batch, so a later failure keeps what was decided.

Nothing here edits a wiki page. A lesson is a change to an opinion, so only a person puts it on a page. The tick's `rules` step can make a well-evidenced lesson a standing rule ([rules](rules.md)).

## Not in this page

Reading a whole session for lasting knowledge: [learn.md](learn.md). Placing facts on pages: the integrate step. The schedule and the CLI that call these functions.

## Open questions

- The patterns are English only and were tuned on one person's phrasing. A miss costs a lesson; a false hit costs one judge slot, so recall could be raised if the judge proves cheap.
- A rejected proposal is deleted by hand, so the same lesson can be queued again from a new session. A rejected-titles list would stop that.
