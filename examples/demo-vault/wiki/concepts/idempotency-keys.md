---
type: concept
about: [idempotency, billing-worker]
verified: 2026-12-01
---
# Idempotency keys

Each charge request carries a key generated once per order. If the processor sees the same key
twice it returns the first result and does not charge again. [doc: raw/2026-11-02-duplicate-charge-incident.md]
