# V007 implementation report

The release candidate started at v0.6.0 (`3863492`) and incorporates `main` through `0cfd087`. It adds no runtime dependencies.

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
| v0.7.0-rc.1 | Node 22.24.0 and Git 2.49.1 on Linux | 245 passed | 71 passed |
| v0.7.0-rc.1 | Node 22.19.0 on Windows | 245 passed | See CI |

The demo vault passed lint and returned its retry policy in search. The test runner isolates both `USERPROFILE` and `HOME`. Session-start tests disable automatic catch-up in their custom environments to prevent detached test processes.

### Local measurements

Run `node scripts/benchmark-hosts.js` from the checkout. The fixture uses 128 completed Claude transcripts totaling 64 MiB. On Linux under WSL, median discovery time over ten scans fell from 156.66 ms at `3f9486b` to 0.99 ms. This measures discovery with loaded checkpoints. It excludes model calls and the rest of the scheduled job.

The Codex benchmark runs a nonmatching native patch with capture enabled, an existing rollout and one wiki trigger. It first verifies that the matching patch delivers guidance. Times are milliseconds on one machine.

| PreToolUse path | Samples | Linux p50 | Linux p95 | Windows p50 | Windows p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| In process | 100 | 0.44 | 0.84 | 8.61 | 10.77 |
| Including Node startup and stdin | 40 | 68.01 | 75.22 | 118.64 | 125.15 |

The test excludes contention, large vaults and Codex orchestration. The per-session lock protects delivery state. Router rendering, catch-up dispatch and recall run outside it. Hard links publish complete lock records atomically. On mounts without hard links, exclusive creation protects a fresh incomplete record while the writer fills it.

## Cost, privacy, and provenance

The v0.6.0 baseline had no Codex extraction path. The synthetic cross-host decision test recorded one extraction call and two integration calls on the first pass. The integration calls tagged the decision and amended a wiki page. The unchanged rerun made zero calls. Appending a new prompt made one extraction call for the new range. Hooks and recent recall used no model. The tests exercise private IDs and host-qualified IDs, repository restrictions, activation, realpath containment, credential canaries, interrupted extraction, and verified original JSONL lines. Existing Claude raw bytes survive the cross-host flow.

## Native smoke test

Codex CLI 0.174.0 on Windows listed all five commands in `/hooks`. I reviewed and explicitly trusted them in a separate configuration. When asked to raise the synthetic retry setting from five to eight, Codex reported two 10-second hook timeouts and the model request returned a quota error before any patch was observed. The file still contained five. Rule adherence remains unverified.

The synthetic native rollout exposed `event_msg.item_completed` with a `UserMessage` item alongside model-facing response copies. The adapter now supports the native completed-item record. A dry-run against the disposable rollout selected one session and planned one extraction without calling a model. Waiting for EOF can stall a hook whose host keeps stdin open. The CLI now accepts a complete JSON object on an open pipe and a regression test exercises that case. The original timeout cause remains unconfirmed. New installations use a 10-second timeout.

## Release readiness

Codex remains experimental and opt-in. Before a stable release, verify native patch denial, live extraction, integration, retrieval by the other host and an unchanged replay in a disposable project. Rollout formats can change between Codex versions. Hook coverage excludes arbitrary indirect edits.
