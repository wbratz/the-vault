# Install

**Does:** puts the Claude Code hooks where Claude Code will run them.

```
the-vault install                 # <vault>/.claude/settings.json: only sessions started inside the vault
the-vault install --global        # ~/.claude/settings.json: every project's sessions
the-vault install --remove        # take the hooks out of ~/.claude/settings.json
```

- **Merge, not overwrite.** Only the-vault's own entries are replaced; other hooks, and every other setting, stay. A settings file that is not valid JSON is left untouched and the command fails.
- **Idempotent.** Run it again after an update; each event keeps exactly one the-vault entry.
- **No double runs.** `--global` also takes the-vault's entries out of the vault's own settings, and `doctor` warns if both exist.
- **Finds the vault.** A global hook runs in any folder, so `--global` records the vault as the default (the pointer file `init` writes). Inside a vault folder, that vault wins.
- **Global install only.** The command is written as `the-vault` or the absolute script path; an `npx` copy is refused because its folder disappears.
- **Plugin users** need none of this: the plugin's own hooks are already global. `doctor` reads only the settings files, so it reports the plugin's hooks as missing; do not run `install` because of that warning, or the hooks run twice.

## Codex

Run `the-vault install --host codex` from the selected project for `.codex/hooks.json`. Add `--global` for `$CODEX_HOME/hooks.json`. Use `/hooks` to review and trust the commands in Codex. Use `--remove` with the same scope to remove only the-vault's Codex entries. The default agent remains Claude. [Agent hosts](hosts.md)
