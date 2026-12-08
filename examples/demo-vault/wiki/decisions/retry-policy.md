---
type: decision
about: [billing-worker, retries]
applies-when: changing how the billing worker retries a failed payment call
verified: 2026-12-01
---
# Retry policy for payment calls

Retries use exponential backoff starting at 1 second, capped at 5 attempts. [doc: raw/2026-11-02-duplicate-charge-incident.md]

Every retry reuses the original idempotency key, so the processor can drop a duplicate. See [idempotency keys](../concepts/idempotency-keys.md).

Why not retry immediately: that is what produced the duplicate charges. [doc: raw/2026-11-02-duplicate-charge-incident.md]
