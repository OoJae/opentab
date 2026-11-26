# Changelog

All notable changes to `@useopentab/cli` (command `opentab`). Versions follow semver; the CLI
reads Concordium testnet only.

## 0.1.1 (unreleased)

### Added

- `opentab mcp --seller <origin> …`: a local MCP server over stdio for an MCP host. It lists the
  seller's paid MCP tools and pays each call from the buyer's tab (`@opentab/mcp`, spec §4.1): the
  voucher, signed through keyd at the tool's listed price, rides in `_meta["x402/payment"]`, and the
  seller's receipt is verified before the answer reaches the host. It attaches `--tab <id>` or the
  tab it recorded for the seller, or opens one on the first paid call with `--open-limit`, and
  settles finished cycles while it runs. Loaded only for this command; `verify` still loads no MCP
  code.
- Bundles can expect a paid badge repair: `expect.payeeAgent` (an exact payment pays that agent's
  registry agentWallet as at the block before), `expect.agentToken`, `agentUri` and `metadataHash`
  (the `URIUpdated` a setAgentURI logged) and `expect.badgeValid` (the badge it pinned recomputes
  valid from the card its host serves now). A bundle that uses them is refused by 0.1.0, whose
  schema is strict.

- `verify demo` takes no argument: without `--bundle` it reads `OPENTAB_EVIDENCE_URL`, else
  `<PUBLIC_BASE_URL>/evidence/latest.json`, else the evidence of OpenTab's latest recorded run,
  `https://app.useopentab.com/evidence/latest.json`. The bundle only says what to look at; every
  claim in it is re-checked on chain.
- `verify agents`: OpenTab's seven agents, as listed in `docs/deployments/testnet.json` (built into
  the package). For each one: registered in the CIS-8004 registry `<12802,0>` (both registries'
  module refs checked against the pinned ones) and Active; its agentWallet set and neither its owner
  nor an alias of the owner; the card at its on-chain `agent_uri` hashing to the on-chain
  `metadata_hash`; and the hosted check-badge answering `badge_valid: true`. 3 agents at a time,
  within `--timeout` from the command's start.
- `verify agents` checks the card's signature (spec §2.12): a card that carries `signatures` must
  have one that verifies over the card's A2A members with an ed25519 key CIS-8 `<12801,0>` binds,
  Active, to the agent's owner, the key bytes the kid names. Each failure has its own code (for
  example `bad_signature`, `key_revoked`, `key_other_owner`). An unsigned card is reported as
  `unsigned`, and a card signed only by keys outside CIS-8 as `unverifiable` (not checked); both
  pass unless the agent's entry in `docs/deployments/testnet.json` says `cardSigned: true`.
- The verify kit checks four more calls of `tab_bureau`, and bundles accept them as transaction
  kinds: `raiseLimit` (the grant signed by the pinned seller key, the tab and line moved by exactly
  the raise), `pruneExpired` (every key left as the rule says), `clearFlag` and `resolveDefault`
  (from the admin, logging `FlagCleared` with the decision record's hash, after `DefaultCured` for
  `resolveDefault`).
- `closeLine`, already a bundle kind in 0.1.0 (checked there only as a call of
  `tab_bureau.closeLine` on this bureau whose events decode), is re-derived like those four: sent
  by the line's owner, the line Closed after, the owner's standing released by exactly the line's
  unused limit.
- `verify agents` asks again for a card after a transient failure: a timeout, a refused, dropped or
  unresolved connection, HTTP 429 or 5xx. Up to 4 attempts of up to 15 s each (0.1.0's card fetch
  made one attempt of 5 s, which failed cards on a slow network or a loaded machine), with waits of
  0.5–1 s, 1–2 s and 2–4 s, or the server's `Retry-After` up to 10 s. A 404, a card over 64 KiB or a
  refused address is still an answer and fails at once; the SSRF protections are unchanged.
- The hosted check-badge is asked again on the same failures, and when its verdict only says the
  service could not read the chain itself ("on-chain lookup failed"): up to 4 requests of up to
  15 s each.
- `CHANGELOG.md` is in the package.

### Changed

- "checked in under N s" (`verify demo` and `verify agents`) is strict: it passes only when the run
  took less than N s. Every read shares the deadline, so a run that reached it had a read cut there.
- One deadline, `--timeout` seconds from the command's start, bounds every network request of
  `verify demo` and `verify agents` and every wait between retries: the bundle download (20 s at
  most), the node reads, the card fetches and the check-badge requests. Each attempt gets at most the
  time left, and a wait that would reach the deadline is not started.
- `init` checks the agent's hosted card with the same fetch, so it too asks again after a transient
  failure. It has no `--timeout`: a card host that cannot be reached now halts at `pending_hosting`
  after up to 60 s, where 0.1.0 gave up after one attempt of 5 s. A 404 still halts at once.
- A bundle URL follows the rule of every other URL: https, or http to this machine (`localhost`,
  `127.0.0.1`). 0.1.0 accepted `OPENTAB_EVIDENCE_URL=http://localhost:…` in its configuration and
  then refused to download it.

### Fixed

- A bundle download that fails in transit (offline, a name that does not resolve, a refused
  connection, no answer in time) fails with `bundle_unavailable`, the cause and what to do, for
  example `cannot download https://app.useopentab.com/evidence/latest.json: fetch failed (getaddrinfo
  ENOTFOUND app.useopentab.com); check the network connection, or pass --bundle <path-or-url>`.
  0.1.0 printed `opentab: error: fetch failed`.

## 0.1.0 (25 Nov 2026)

First release on npm, as `@useopentab/cli` with the command `opentab`.

- The verify kit: `verify tx`, `verify settlement`, `verify line`, `verify tab`, `verify receipts`
  and `verify demo --bundle <path-or-url>`. Each check is re-derived from public chain data and
  signed bytes; the indexer, when configured, only locates transaction hashes.
- Node reads retried after a rate limit or a slow spell (up to 12 attempts and 60 s per read),
  within `verify demo`'s `--timeout`; `node_unavailable` when the retries run out.
- `init` (wallet-first onboarding), `line open|status|close`, `tab status|settle`,
  `notary repair` and `gate up`.
- `--json` for every report; exit codes 0 (passed), 1 (a check failed or an error), 2 (usage),
  3 (run again).
- Bundled JavaScript (`dist/bin.js` and the chunks each command loads when it runs), with the
  OpenTab workspace packages inside and the third-party ones pinned to the versions the
  repository's tests ran with. Node.js 22.19 or later.
