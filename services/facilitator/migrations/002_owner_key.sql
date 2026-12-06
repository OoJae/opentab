-- Budgets count per account, not per address string: every alias of an account (the same first
-- 29 bytes) shares one budget. owner_key is the owner's address with the 3 alias bytes zeroed
-- (src/account.ts `canonicalAccount`).
--
-- The column stays nullable and is not backfilled: rows written before this migration, and rows an
-- older process still writes during a deploy (the previous process keeps serving until the new one
-- is healthy), have no owner_key and count under their raw owner string.

ALTER TABLE sponsored_tx ADD COLUMN IF NOT EXISTS owner_key TEXT;

CREATE INDEX IF NOT EXISTS sponsored_tx_owner_key_day ON sponsored_tx (owner_key, day);
