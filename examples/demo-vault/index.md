# Acme Billing vault: index

Decisions
- [Retry policy for payment calls](wiki/decisions/retry-policy.md): exponential backoff, capped at 5 attempts.

Runbooks
- [Deploy config](wiki/runbooks/deploy-config.md): environment variables and what each one does.

Concepts
- [Idempotency keys](wiki/concepts/idempotency-keys.md): why every charge request carries one.
