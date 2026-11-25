-- Logged events the codec could not decode that came from history before the module the indexer
-- pins for their contract (src/ingest/undecodable.ts): stored raw, counted in /healthz, and skipped.
-- An undecodable event that may come from a pinned module is never stored here: it stops the job.
CREATE TABLE undecodable_events (
  source TEXT NOT NULL CHECK (source IN ('bureau', 'cis8', 'cis8004')),
  block_height BIGINT NOT NULL,
  block_hash TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  tx_index INTEGER NOT NULL,
  event_index INTEGER NOT NULL,
  module_ref TEXT NOT NULL,
  raw_hex TEXT NOT NULL,
  error TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('chain', 'backfill')),
  PRIMARY KEY (block_height, tx_hash, source, event_index)
);
