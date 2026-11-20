-- The modules tab_bureau has run: the one it was created from ('init') and every upgrade the node
-- reported for the instance ('upgrade', from the `Upgraded` trace element). The follower records a
-- row in the same database transaction as its block. Blocks applied before this table existed are
-- read again once at start (src/bureau/module.ts). `ordinal` orders several upgrades in one
-- transaction.
CREATE TABLE bureau_modules (
  tx_hash TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('init', 'upgrade')),
  module_ref TEXT NOT NULL,
  from_module TEXT,
  block_height BIGINT NOT NULL,
  tx_index INTEGER NOT NULL,
  at_ms BIGINT NOT NULL,
  PRIMARY KEY (tx_hash, ordinal)
);
CREATE INDEX bureau_modules_order ON bureau_modules (block_height, tx_index, ordinal);
