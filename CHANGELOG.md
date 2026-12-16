# Changelog

## 0.7.0-rc.1

Codex support is experimental. Installing command hooks and enabling transcript capture are separate choices. See [Agent hosts](docs/spec/hosts.md) for setup and exclusions.

### Claude Code compatibility

- Claude remains the default. Existing transcript keys, note names and raw files are retained. The host adapter also filters recognizable credentials and checks file containment.
- Private Claude sessions still receive the router, standing rules and triggers. They do not receive transcript recall or transcript-based Stop summaries. Unreadable privacy settings block transcript access without disabling Claude guidance.
- Use `session_knowledge.skip` for directories and `session_knowledge.private` or a [local private list](docs/spec/hosts.md#private-sessions) for IDs. Existing IDs in `skip` continue to exclude those sessions.
- Explicit `learn <id>` retains the Claude override for settling, `since` and automatic learning exclusion. Private IDs and repository restrictions still apply. Codex capture remains opt-in even for manual selection.
- Recall now respects explicit repository, skip, date and exclusion settings for both hosts. This reduces what a prompt in another project or host can retrieve.
- Already extracted notes remain eligible for integration when capture stops. Private IDs still block them. Only user-attributed items tagged as instructions enter the lesson queue.

### Reliability

- Learning skips completed, unchanged Claude files before opening them. Changed or resumed sessions with a saved digest must pass prefix verification.
- Codex note integration checks durable provenance and no longer requires a live rollout. Invalid provenance produces a diagnostic.
- Model errors identify common causes without copying arbitrary backend output into logs.
- Locks support filesystems without hard links. CI adds Windows on Node 22.
