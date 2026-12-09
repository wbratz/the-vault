# Init

**Does:** `the-vault init [dir]` creates a working vault in one command.

**Prevents:** a blank folder and a README as the first experience.

## Behaviour

- In a terminal it asks three questions: vault name, page types (default `concept, decision, runbook, reference`), and whether to install the Claude Code hooks for every project (skip if you use the plugin). With `--yes`, or when stdin is not a terminal, it uses defaults and asks nothing.
- Flags: `--name "X"`, `--types a,b,c`, `--hooks` (install the hooks for every project, in `~/.claude/settings.json`; opt-in when not asking), `--local-hooks` (only sessions started inside the vault), `--no-git`, `--yes`.
- Creates: `vault.yaml`, `index.md`, `hot.md`, `log.md`, `CLAUDE.md` (the rules for any agent), `.gitignore`, `raw/`, and `wiki/how-this-vault-works.md`, a starter page that explains the loop and shows how to add a page and a trigger.
- Never overwrites. An existing `vault.yaml` is an error (exit 2); any other file that already exists is skipped and reported.
- Runs `git init` unless the folder is already inside a git repository or `--no-git` is set. It never commits.
- A fresh vault passes `the-vault lint` with no findings.
- Hooks are skipped, with a message, when the CLI is running from the npx cache, because that path disappears. Install globally first (`npm i -g the-vault`) or use the plugin.

## Not in v0.1

Domain templates (engineering, product, research, personal), a guided first-source walkthrough, and the agent-driven interview. The separate [vault-scaffold](https://github.com/wbratz/vault-scaffold) project covers those.

## Open questions

- Whether `init` should offer to add a first trigger.
