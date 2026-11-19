-- OpenTab indexer schema. 64-bit chain values are NUMERIC(20,0) or BIGINT, times are BIGINT
-- milliseconds since the epoch, bytes are lowercase hex, accounts are base58check.

-- Cursors and one-off job state (follower height, bootstrap cut-over height, ...).
CREATE TABLE kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Finalized account transactions the indexer recorded: every transaction that touches a watched
-- contract, every transaction sponsored by a team sponsor, and team RegisterData anchors.
CREATE TABLE txs (
  hash TEXT PRIMARY KEY,
  block_height BIGINT NOT NULL,
  block_hash TEXT NOT NULL,
  tx_index INTEGER NOT NULL,
  at_ms BIGINT NOT NULL,
  kind TEXT NOT NULL,
  sender TEXT NOT NULL,
  sponsor TEXT,
  cost_micro_ccd NUMERIC(20,0) NOT NULL,
  sponsor_cost_micro_ccd NUMERIC(20,0) NOT NULL,
  cost_eur_micro NUMERIC(30,0),
  entrypoint TEXT,
  transfer_to TEXT,
  detail JSONB NOT NULL
);
CREATE INDEX txs_block ON txs (block_height, tx_index);
CREATE INDEX txs_sponsor ON txs (sponsor) WHERE sponsor IS NOT NULL;

-- Decoded contract events, idempotent per (block, tx, contract, event index). event_index is the
-- ordinal of the event among the events that contract logged in the transaction.
CREATE TABLE events (
  id BIGSERIAL PRIMARY KEY,
  source TEXT NOT NULL CHECK (source IN ('bureau', 'cis8', 'cis8004')),
  block_height BIGINT NOT NULL,
  block_hash TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  tx_index INTEGER,
  event_index INTEGER NOT NULL,
  at_ms BIGINT NOT NULL,
  tag SMALLINT NOT NULL,
  kind TEXT NOT NULL,
  data JSONB NOT NULL,
  raw_hex TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('chain', 'hosted', 'backfill')),
  token NUMERIC(20,0),
  line_id NUMERIC(20,0),
  tab_id NUMERIC(20,0),
  standing_keys TEXT[] NOT NULL DEFAULT '{}',
  key_ns TEXT,
  key_type TEXT,
  key_hex TEXT,
  UNIQUE (block_height, tx_hash, source, event_index)
);
CREATE INDEX events_order ON events (source, block_height, tx_index, event_index);
CREATE INDEX events_token ON events (source, token) WHERE token IS NOT NULL;
CREATE INDEX events_line ON events (line_id) WHERE line_id IS NOT NULL;
CREATE INDEX events_tab ON events (tab_id) WHERE tab_id IS NOT NULL;
CREATE INDEX events_cis8_key ON events (key_ns, key_type, key_hex) WHERE key_hex IS NOT NULL;
CREATE INDEX events_standing ON events USING GIN (standing_keys);

-- CIS-8004 agents, recomputed from their events.
CREATE TABLE agents (
  token NUMERIC(20,0) PRIMARY KEY,
  owner TEXT NOT NULL,
  agent_wallet TEXT,
  uri TEXT,
  metadata_hash TEXT,
  status TEXT NOT NULL CHECK (status IN ('Active', 'Revoked')),
  registered_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);
CREATE INDEX agents_owner ON agents (owner, token);
CREATE INDEX agents_status ON agents (status, token);

-- Badge results, one per agent and source, refreshed in the background.
CREATE TABLE badges (
  token NUMERIC(20,0) NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('local', 'hosted')),
  valid BOOLEAN NOT NULL,
  reasons JSONB NOT NULL,
  checked_at_ms BIGINT NOT NULL,
  PRIMARY KEY (token, source)
);

-- CIS-8 registrations, recomputed from their events.
CREATE TABLE cis8_keys (
  namespace TEXT NOT NULL,
  key_type TEXT NOT NULL,
  key_hex TEXT NOT NULL,
  owner TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('Active', 'Revoked')),
  registered_at_ms BIGINT NOT NULL,
  tx_hash TEXT NOT NULL,
  revoked_at_ms BIGINT,
  PRIMARY KEY (namespace, key_type, key_hex)
);
CREATE INDEX cis8_keys_owner ON cis8_keys (owner);

-- tab_bureau records: the decoded view after the latest event that touched each one.
CREATE TABLE sellers (
  token NUMERIC(20,0) PRIMARY KEY,
  owner TEXT NOT NULL,
  view JSONB NOT NULL,
  as_of_height BIGINT NOT NULL
);

CREATE TABLE lines (
  line_id NUMERIC(20,0) PRIMARY KEY,
  owner TEXT NOT NULL,
  buyer_token NUMERIC(20,0) NOT NULL,
  tier SMALLINT NOT NULL,
  standing_key TEXT NOT NULL,
  ci BOOLEAN NOT NULL,
  open_tx TEXT,
  view JSONB NOT NULL,
  as_of_height BIGINT NOT NULL
);
CREATE INDEX lines_standing_key ON lines (standing_key);
CREATE INDEX lines_owner ON lines (owner);

CREATE TABLE tabs (
  tab_id NUMERIC(20,0) PRIMARY KEY,
  line_id NUMERIC(20,0) NOT NULL,
  seller_token NUMERIC(20,0) NOT NULL,
  open_tx TEXT,
  view JSONB NOT NULL,
  as_of_height BIGINT NOT NULL
);
CREATE INDEX tabs_line ON tabs (line_id);

-- Highest settled seq per lane, from settleTab close vouchers: the calls each settlement proved.
CREATE TABLE tab_lanes (
  tab_id NUMERIC(20,0) NOT NULL,
  lane INTEGER NOT NULL,
  seq NUMERIC(20,0) NOT NULL,
  PRIMARY KEY (tab_id, lane)
);

CREATE TABLE settlements (
  tx_hash TEXT PRIMARY KEY,
  tab_id NUMERIC(20,0) NOT NULL,
  cycle BIGINT NOT NULL,
  on_time BOOLEAN NOT NULL,
  acked BOOLEAN NOT NULL,
  amount_micro_ccd NUMERIC(20,0) NOT NULL,
  calls NUMERIC(20,0) NOT NULL,
  first_for_tab BOOLEAN NOT NULL,
  block_height BIGINT NOT NULL
);
CREATE INDEX settlements_tab ON settlements (tab_id);

-- standingOf / capOf after the latest event that touched each standing key.
CREATE TABLE standing (
  key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('account', 'subject')),
  tier SMALLINT,
  k SMALLINT NOT NULL,
  open_limits NUMERIC(20,0) NOT NULL,
  open_defaults INTEGER NOT NULL,
  flag_until_ms NUMERIC(20,0) NOT NULL,
  defaults_total BIGINT NOT NULL,
  on_time_cycles BIGINT NOT NULL,
  cap NUMERIC(20,0),
  as_of_height BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);

-- Human review requests (no personal data beyond the optional contact).
CREATE TABLE reviews (
  id UUID PRIMARY KEY,
  standing_key TEXT NOT NULL,
  reason TEXT NOT NULL,
  contact TEXT,
  created_at_ms BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open'
);
CREATE INDEX reviews_key ON reviews (standing_key, created_at_ms);

-- Daily standing roots and their RegisterData anchors.
CREATE TABLE anchors (
  day DATE PRIMARY KEY,
  root TEXT NOT NULL,
  leaves INTEGER NOT NULL,
  as_of_height BIGINT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('computed', 'submitted', 'finalized')),
  tx_hash TEXT,
  expires_at_ms BIGINT,
  created_at_ms BIGINT NOT NULL
);

-- Progress of the one-off bootstraps, so a restart resumes instead of starting over.
CREATE TABLE bootstrap_agents (
  token NUMERIC(20,0) PRIMARY KEY,
  events INTEGER NOT NULL
);
CREATE TABLE backfill_cis8 (
  namespace TEXT NOT NULL,
  key_type TEXT NOT NULL,
  key_hex TEXT NOT NULL,
  outcome TEXT NOT NULL,
  PRIMARY KEY (namespace, key_type, key_hex)
);
