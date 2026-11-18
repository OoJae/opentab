-- OpenTab facilitator ledger: every sponsored or relayed transaction, its cost in NRG, microCCD
-- and microEUR, the budget owner it counts against, and the paid calls it settled.

CREATE TABLE IF NOT EXISTS sponsored_tx (
  id               BIGSERIAL PRIMARY KEY,
  -- exact | redeem | sponsor_submit | sponsor_build | relay
  kind             TEXT NOT NULL CHECK (kind IN ('exact', 'redeem', 'sponsor_submit', 'sponsor_build', 'relay')),
  -- idempotency key: payment id, client transaction hash, (sender, nonce) of a build, relay parameter hash
  request_key      TEXT NOT NULL UNIQUE,
  -- sha256 of the canonical request: the same key with a different request is a conflict
  request_hash     TEXT NOT NULL,
  -- budget owner (an account address)
  owner            TEXT NOT NULL,
  sender           TEXT NOT NULL,
  -- account that pays the fee: the sponsor, or the relay account
  fee_payer        TEXT NOT NULL,
  entrypoint       TEXT,
  tx_hash          TEXT UNIQUE,
  block_hash       TEXT,
  -- reserved: counted, not yet submitted; submitted: sent, awaiting finalization;
  -- finalized / rejected: on chain, actual cost recorded; built: signed for a wallet to submit;
  -- released: never submitted, not counted
  status           TEXT NOT NULL CHECK (status IN ('reserved', 'submitted', 'finalized', 'rejected', 'built', 'released')),
  energy_limit     BIGINT NOT NULL,
  energy_used      BIGINT,
  -- estimate until finalized or rejected, then the fee the chain charged
  cost_micro_ccd   NUMERIC(20, 0) NOT NULL,
  cost_micro_eur   NUMERIC(20, 0) NOT NULL,
  -- value the transaction moved (settleTab amount, exact transfer amount)
  amount_micro_ccd NUMERIC(20, 0) NOT NULL DEFAULT 0,
  -- paid calls settled by this transaction (1 per exact payment, receipted calls per settleTab)
  paid_calls       BIGINT NOT NULL DEFAULT 0,
  error_code       TEXT,
  -- response body replayed to an idempotent retry
  response         TEXT,
  -- UTC day the cost counts against
  day              DATE NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sponsored_tx_owner_day ON sponsored_tx (owner, day);
CREATE INDEX IF NOT EXISTS sponsored_tx_payer_day ON sponsored_tx (fee_payer, day);
