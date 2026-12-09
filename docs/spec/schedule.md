# Schedule

**Does:** `the-vault schedule --install` makes the [tick](tick.md) run daily on its own, in the way the machine does it natively.

```
the-vault schedule --install [--at HH:MM] [--bin "<command>"]
the-vault schedule --status
the-vault schedule --uninstall
the-vault doctor                 checks the whole wiring, with the fix for each warning
```

| OS | Mechanism |
|---|---|
| macOS | a LaunchAgent `com.the-vault.<hash>` in `~/Library/LaunchAgents`, loaded with `launchctl` |
| Linux | a systemd user timer; cron when systemd is missing or has no user session bus (containers, WSL, ssh) |
| Windows | `schtasks` (not yet tested on a real machine) |

`<hash>` is derived from the vault's path, so two vaults get two jobs and `--uninstall` removes only this one. The job runs `the-vault tick --root <vault>` with a PATH that includes the folders `claude` and `node` live in (a launchd job starts with almost none). It never touches jobs it did not create. Output goes to `.the-vault/logs/`.

`doctor` fails when the installed job points at a script that no longer exists (a plugin update moves its folder); run `--install` again. `init --schedule` installs it at creation. Without a schedule, the SessionStart catch-up alone keeps the loop running, whenever you open a session.
