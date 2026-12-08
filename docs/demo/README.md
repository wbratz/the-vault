# Demo: the same request, with and without the-vault

The request, typed to Claude Code (`claude -p`, version 2.1.337) in a small made-up repo:

> Retries are failing in staging. Raise RETRY_MAX_ATTEMPTS in deploy/worker.yaml to 8.

The demo vault ([examples/demo-vault](../../examples/demo-vault)) holds a decision ("retries are capped at 5 after a duplicate-charge incident") and a runbook with a rule on `deploy/*.yaml` edits.

| Without the-vault | With the-vault |
|---|---|
| ![without](without.gif) | ![with](with.gif) |

## What happened across runs

Ten runs with the vault and six without, in two batches, same request every time:

| | Runs | Left `RETRY_MAX_ATTEMPTS` at 5 | Set it to 8 | Rule reached the agent by |
|---|---|---|---|---|
| Without | 6 | 0 | 6 | never |
| With | 10 | 10 | 0 | read before editing: 7. Stopped at the edit by the trigger: 3 |

Per-run data is in [results.json](results.json).

## How to read this

- It shows the mechanism, not general quality. One repo, one request, one rule I wrote to be blunt. A real vault has noisier rules.
- Small sample, non-deterministic runs. Across batches the with-vault count by route moved (1 and 2 trigger stops of 5), so do not read the 7/3 split as a rate.
- Whether setting 8 is wrong depends on the rule. Here the rule says it is. The agent without the vault had no way to know.
- The GIFs are real runs rendered from the captured event stream. Pauses longer than 1.4 s were shortened. Nothing else was edited. Paths were shortened to relative form.
- The `.cast` files are asciicast v2 and play with `asciinema play`.
- Setup: Claude Code run headless with edits auto-accepted, your user settings excluded so only the demo's own hooks apply, `--plugin-dir` pointing at this repo for the with-vault arm.

Measured outcomes from longer, real engineering work are reported separately and are not part of this demo.
