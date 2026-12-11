# V007 implementation report

The local release-candidate branch is `feature/v007-native-codex`, based on the December 9, 2026 v0.6.0 release at `3863492`. Node's runtime dependency list remains empty.

## Architecture and files

| Area | Changed files and decisions |
| --- | --- |
| Hosts and capture | `src/hosts/{index,claude,codex}.js`, `src/transcripts.js`, `src/recent.js`, `src/recall.js` and `src/config.js` implement a shared source catalog and preserve Claude transcript keys. Codex opts in with a repository allowlist and a local activation timestamp. |
| Hooks | `bin/the-vault.js`, `src/hook.js`, `src/delivery.js`, `src/triggers.js`, `src/rules.js` and `src/routes.js` reuse rule and trigger evaluation. A denied multi-file patch only spends delivery state for its before-triggers. Codex Stop uses turn IDs and reports observed context. |
| Learning | `src/learn.js`, `src/lessons.js`, `src/integrate.js`, `src/llm.js`, `src/privacy.js`, `src/schedule.js`, `src/lock.js` and `src/tick.js` share the existing extraction backend and cadence. Fresh checkpoints tie processed lines to the append-only prefix. |
| Installation and verification | `src/install-codex.js` and `src/doctor.js` handle Codex command wiring and diagnostics. Command setup, privacy and coverage are described in the README and `docs/spec/`. `test/codex.test.js` and `test/fixtures/codex/` exercise deterministic behavior and synthetic rollout shapes. |

## Verification

| Build | Runtime | Test results | Syntax checks |
| --- | --- | --- | --- |
| v0.6.0 | Node 22.23.5 on Linux | 219 passed | 62 passed |
| v0.7.0-rc.1 | Node 22.23.5 on Linux | 231 passed | 69 passed |

The Windows checks also passed the focused hook concurrency and 0.174.0 rollout tests. The original Windows baseline test wrote hook entries to the real Claude settings because it only overrode `HOME`. The six test-created entries were removed. The test now isolates `USERPROFILE` and `HOME`.

## Cost, privacy, and provenance

The v0.6.0 baseline had no Codex extraction path. The synthetic cross-host decision test recorded one extraction call and two integration calls on the first pass. The integration calls tagged the decision and amended a wiki page. The unchanged rerun made zero calls. Appending a new prompt made one extraction call for the new range. Hooks and recent recall used no model. The tests exercise private IDs and host-qualified IDs, repository restrictions, activation, realpath containment, credential canaries, interrupted extraction, and verified original JSONL lines. Existing Claude raw bytes survive the cross-host flow.

## Native smoke test

Codex CLI 0.174.0 on Windows listed all five commands in `/hooks`. I reviewed and explicitly trusted them in a separate configuration. When asked to raise the synthetic retry setting from five to eight, Codex reported two 10-second hook timeouts and the model request returned a quota error before any patch was observed. The file still contained five. Rule adherence remains unverified.

The synthetic native rollout exposed `event_msg.item_completed` with a `UserMessage` item alongside model-facing response copies. The adapter now supports the native completed-item record. A dry-run against the disposable rollout selected one session and planned one extraction without calling a model. The hook CLI now accepts a complete JSON object from an open pipe, and new installations give Codex hooks a 30-second timeout. Tests exercise the open-pipe case. Live extraction, integration, cross-host retrieval, and an unchanged live replay remain unverified.

## Release readiness

Live verification is blocked on model quota. Reopen once the disposable configuration has a usable model backend, then exercise both native patch denial and a separate learned decision through the shared pipeline. Rollout formats can change between Codex versions. Hook coverage excludes arbitrary indirect edits. The current evidence supports local development and deterministic verification.
