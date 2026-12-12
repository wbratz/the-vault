# Tick

**Does:** the automatic loop. One run does everything that turns what happened in sessions into what the next session knows, with nobody calling it.

**Prevents:** a memory that works only when someone remembers to run commands.

## Steps, in order, under one lock

| Step | What |
|---|---|
| `learn` | settled sessions → `raw/session-knowledge/` ([learn](learn.md)) |
| `lessons-mine` | your corrections in recent sessions → `lessons/pending.md`, no model ([lessons](lessons.md)) |
| `route` | `inbox/` → `raw/<category>/` ([inbox](inbox.md)) |
| `integrate` | new raw sources → facts on pages ([integrate](integrate.md)) |
| `lessons-drain` | queued corrections → proposals in `proposed.md` |
| `tags` | untagged pages → `about` and `type` in the frontmatter ([ontology](ontology.md)) |
| `cohesion` | See-also links between related pages; contradictions to `proposed.md` ([cohesion](cohesion.md)) |
| `rules` | well-evidenced lesson proposals → live standing rules ([rules](rules.md)) |
| `hot` | rewrite the managed "Recent" block in `hot.md`: what was just learned, staged and queued |
| `git` | commit the knowledge files; push if `git.push` |

`git` commits exactly the knowledge files (`raw`, `wiki`, `inbox`, `lessons`, `rules`, `vocabulary`, the control files, `.gitignore`) by pathspec; anything else you had staged stays staged.

A step that fails is recorded and the run goes on. The result is stamped in `.the-vault/state.json` and appended to `log.md`. A second run while one is going exits quietly (`lock`). `--dry-run` reads and reports, writes nothing; `--no-git` skips the commit.

## What starts it

1. **A daily schedule** ([schedule](schedule.md)): launchd, a systemd user timer or cron.
2. **A self-heal at session start.** The SessionStart hook starts a detached `tick --catch-up` when the last run is older than `schedule.stale_hours` (25) or never happened, at most once per `schedule.catch_up_hours` (6). A laptop that was asleep at 03:00 catches up when you next open a session. The session never waits for it.

If the last run failed, the next session start says so in one line. `VAULT_AUTO=off` stops the spawn (not the warning).

## Finding the vault

`VAULT_ROOT`, else the nearest `vault.yaml` above the working folder, else the pointer `~/.config/the-vault/root` (`THE_VAULT_HOME` moves it). `init` writes it when none exists. `install --global` and `schedule --install` set it, and so does `init` when it installs the hooks for every project or the daily run. That is how a session in any project reaches the vault.

## Configuration

`schedule:` (`at`, `catch_up_hours`, `stale_hours`), `git:` (`commit`, `push`), plus each step's own block. Everything has an off switch: `VAULT_OFF=1` disables the hooks, `VAULT_AUTO=off` the catch-up, `<step>.exclude: true` a step.
