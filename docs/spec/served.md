# Served

**Does:** after a turn in which a trigger fired or the agent ran `the-vault search`, read a vault page or stored a note, shows you one line saying so: the rule a trigger delivered, searches run, pages read, notes stored. Standing rules, tool routes, recall and the router are not counted.

**Prevents:** a memory you can't see working. When a trigger's rule reaches the agent, or the agent runs `the-vault search`, reads a vault page or stores a note, you know in real time.

```
the-vault · rule from wiki/runbook.md · searched 1× · read 2 pages · stored 1
```

## How

A Stop hook (`the-vault hook stop`) reads the tail of the session transcript (last 4 MB, so a huge session costs milliseconds). A turn starts at the last prompt you typed. It counts:

| Part | Counted when |
|---|---|
| `rule from <page>` | a trigger (file or command) fired this turn (the trigger state file records each fire with a time) |
| `searched N×` | a Bash command that runs `the-vault search` (text inside a heredoc or an `echo` does not count) |
| `read N pages` | a Read of a `.md` file inside the vault (not `vault.yaml` or `log.md`) |
| `stored N` | `the-vault stage`, or a Write/Edit under `inbox/`, `raw/` or `wiki/` |

Nothing served: no output. Output goes in the hook's `systemMessage`, which Claude Code shows to you. Whether the model also sees it is not checked ([hooks-contract.md](hooks-contract.md)).

## Off, and where it stays quiet

`VAULT_SERVED=off`, `VAULT_OFF=1`, headless runs (`CLAUDE_CODE_ENTRYPOINT=sdk-*`, which includes the loop's own `claude -p` calls), a folder with no vault. Fails open: a missing or unreadable transcript prints nothing.

## Not measured

It says what was served, not whether it helped. Whether a rule changed the outcome needs a with/without comparison like [the demo](../demo/README.md).
