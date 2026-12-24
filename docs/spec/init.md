# Init

**Does:** `the-vault init [dir]` creates a working vault in one command.

**Prevents:** a blank folder and a README as the first experience.

## Behaviour

- In a terminal it asks up to four questions: vault name, page types (default `concept, decision, runbook, reference`), whether to install the Claude Code hooks for every project (skip if you use the plugin), and whether to run the automatic loop every night. The flag for a question (`--name`, `--types`, `--hooks` or `--local-hooks`, `--schedule`) skips it. With `--yes`, or when stdin is not a terminal, it uses defaults and asks nothing.
- Flags: `--name "X"`, `--types a,b,c`, `--hooks` (install the hooks for every project, in `~/.claude/settings.json`; opt-in when not asking), `--local-hooks` (only sessions started inside the vault), `--schedule` (install the daily run, [schedule](schedule.md); opt-in when not asking), `--no-git`, `--yes`.
- `--obsidian [dir]` puts the vault in a `the-vault/` folder inside an existing Obsidian vault, and `--exclude "A,B"` keeps folders out of search. See [obsidian.md](obsidian.md).
- Creates: `vault.yaml`, `index.md`, `hot.md`, `log.md`, `proposed.md`, `applied.md`, `CLAUDE.md` (the rules for any agent, and a `## Compact Instructions` section that Claude Code's summarizer reads, see [compaction](compaction.md)), `.gitignore`, `raw/`, `inbox/`, `lessons/`, and `wiki/how-this-vault-works.md`, a starter page that explains the loop and shows how to add a page and a trigger.
- Never overwrites. An existing `vault.yaml` is an error (exit 2); any other file that already exists is skipped and reported.
- Runs `git init` unless the folder is already inside a git repository or `--no-git` is set. It never commits.
- A fresh vault passes `the-vault lint` with no findings.
- Hooks are skipped, with a message, when the CLI is running from the npx cache, because that path disappears. Install globally first (`npm i -g the-vault`) or use the plugin.

## Not in v0.1

Domain templates (engineering, product, research, personal), a guided first-source walkthrough, and the agent-driven interview. The separate [vault-scaffold](https://github.com/wbratz/vault-scaffold) project covers those.

## Open questions

- Whether `init` should offer to add a first trigger.
