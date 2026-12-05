-- The decision transaction of a review request, set by the operator who closes it with the
-- request's status (docs/runbooks/review.md): GET /v1/review/:id answers the status and this hash,
-- nothing else. Null while the request is open, and for a decision that changes nothing on chain.
ALTER TABLE reviews ADD COLUMN IF NOT EXISTS tx_hash TEXT;
