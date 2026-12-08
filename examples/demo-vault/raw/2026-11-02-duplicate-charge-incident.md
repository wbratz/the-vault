# Duplicate charge incident, 2 Nov

A timeout on the card processor made the billing worker retry immediately and without a key.
Forty customers were charged twice. The fix shipped the same day: retries now back off, and every
charge request carries an idempotency key.
