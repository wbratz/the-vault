---
type: runbook
about: [billing-worker, deploy]
applies-when: editing the billing worker's deploy config
verified: 2026-12-01
---
# Deploy config

<!-- vault:trigger tools="Write|Edit|MultiEdit" path="deploy/.*\.ya?ml$" section="## Environment variables" deliver="before" -->
## Environment variables

- `RETRY_MAX_ATTEMPTS` must stay at 5 or below. Higher values reintroduce the duplicate-charge risk described in [retry policy](../decisions/retry-policy.md).
- `PROCESSOR_TIMEOUT_MS` is 4000. Lowering it causes retries on slow but successful calls.
- Never put the processor key in this file. It comes from the secret store.

## Rollout

Deploy to one worker first and watch the charge-error rate for ten minutes before the rest.
