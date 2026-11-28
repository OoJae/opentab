# Changelog

All notable changes to `@useopentab/cli` (command `opentab`). Versions follow semver; the CLI
reads Concordium testnet only.

## 0.1.3 (28 Nov 2026)

### Changed

- `verify demo` checks a bundle about twice as fast when its items read the same transactions,
  as a hosted record's do. A run now reads each finalized transaction, and each view, balance
  or registry agent at a named block, once, and items that need the same read share it. Reads of
  the last finalized block, of a transaction not finalized yet, and reads that failed are made
  again. A tab's settlements are verified four at a time instead of one after another. The items
  with the most settlements start first, and the report keeps the bundle's order. On the
  28 Nov hosted record (36 items, a tab with 9 settlements), `verify demo` took 19.7 to 20.9 s
  where 0.1.2 took 37.9 to 45.1 s against the same public node minutes apart. No check changed.

## 0.1.2 (27 Nov 2026)

### Fixed

- `verify demo` and `verify agents` end by `--timeout` plus one second, whatever the node or a host
  does: accept the connection and never answer, stop halfway through an answer, reset every
  connection, or answer after the deadline. In 0.1.0 and 0.1.1 each read already gave up at the deadline, but
  its gRPC call stayed open until the client's own 30 s deadline, and a step that ignored its own
  time limit could hold the command. Now a read given up at the deadline cancels its call, an HTTP
  request still running a quarter of a second after its time limit is aborted, and anything still
  pending a second after the deadline is abandoned: before the items the command fails with
  `timeout` and the step it was in, and an item still running is reported `not checked: still running
  at the 60 s limit, abandoned`. The node's channel is closed when the command ends. The card of a
  pinned badge (`expect.badgeValid`, new in 0.1.1) is fetched within the deadline too.
- An item one of whose node reads ran out of time is reported "not checked", like an item not
  started in time, instead of failing with the read's error. So is an item whose card
  fetch or check-badge request the deadline cut: `verify agents` reports an agent whose card, hosted
  verdict or CIS-8 signer read was cut "not checked" rather than failing its card, check-badge or
  signature check with `out of time`, and `verify demo` a pinned badge whose card was cut rather
  than an invalid badge. The item names the read or request. The report counts them (`not checked
  in time: 3 of 26`) and its `checked in under 60 s` line says to run it again, or to allow twice
  the time (`--timeout 120`). An answer still fails its item, even one that came after the deadline.
- When the machine sleeps during a run (a laptop's lid closed), the reads in flight fail as out of
  time once it wakes, minutes later. The report, or the error, now says that the process did not
  run for that long (`process paused: …`), and that what was in flight then ran out of time when
  something did.

### Changed

- `verify demo` and `verify line` say which metrics leave a CI run or a CI line out: a CI run is
  `CI run (flagged CI attestor; its lines are left out of the usage metrics)`, and a CI line's attestor
  `CI attestor (flagged; the line is left out of the usage metrics)`, where 0.1.1 said `excluded from
  metrics`. The indexer leaves CI lines out of its line, tab and settlement figures but counts CI's
  sponsored transactions. Only the wording of these facts changed; no check did.

## 0.1.1 (26 Nov 2026)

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
- `verify agents --token <id>`: the same five checks for any team's agent, not only OpenTab's.
- `init` without `--owner-key` prints, for each call the owner signs, a link to the web app's
  onboarding companion (`<web>/init#p=<InitRequestV1>`; `<web>` is `PUBLIC_BASE_URL`, else
  `https://app.useopentab.com`), where Browser Wallet sends it, and the exact `--step <step> --tx
  <transaction hash>` to run again with. 0.1.0 printed the bare payload, which no page took.
- `init` waiting for the agent wallet's proof says how to make it (raw ed25519 with the wallet's own
  key; a wallet's message signing does not fit) and links the agentWallet guide. A finished seller
  is shown the `gate up` command for its token and its keyd key, with `FACILITATOR_URL` and the
  price table it registered (or a placeholder for it when this run was not given the same
  `--prices`), so the line runs as printed; `gate up`'s usage lists `--key`.
- `gate up` says what the host must provide: the image runs tab-gate as uid 1000, so keyd's socket
  (0600) and, in passthrough mode, the secret file must belong to uid 1000 on a Linux host. Docker
  Desktop on macOS generally cannot pass a host Unix socket into a container.

### Changed

- `init` and `line open` link to `https://app.useopentab.com` when `PUBLIC_BASE_URL` is unset. Without
  it, 0.1.0's `init` put the owner's consent link on the agent's card host (the origin of
  `--base-url`), which serves no consent page, and 0.1.0's `line open` refused to run.
- `init` needs `--base-url` for a new plan. 0.1.0 fell back to `<PUBLIC_BASE_URL>/agents/<name>`,
  which the web app does not serve. A seller's `--base-url` must be an origin with no path: tab-gate
  answers the handshake at its origin plus `/.well-known/ccd-tab/handshake`, which the card names.
- `init` without `--owner-key` sends nothing, so it no longer asks to confirm sending.
- `init` names every missing option at once (0.1.0, run with no options, said "the agent name needs
  letters or digits"), shows balances in CCD instead of microCCD, and refuses options that name
  another agent than its saved plan (`plan_mismatch`); 0.1.0 used the plan and ignored them.
- `init` reports a step that waits for the owner's signature, the agent wallet's proof or the
  card's hosting as `WAIT`, not `FAIL` (exit code 3 as before; in JSON the check keeps `ok: false`
  and adds `waiting: true`). While the badge waits for hosting it shows what the last check saw
  (the card host's answer, or the hosted check-badge's verdict). A finished buyer is shown what
  comes after the line opens.
- `init` checks first that the owner and the agent wallet are accounts on testnet, and names the
  one that is not (`no_account`, for a mistyped address or an account Browser Wallet has not
  finished creating). 0.1.0 printed `opentab: error: account or block not found.`
- `init --step <s> --tx <hash>` checks the pasted transaction for every step: sent by the owner,
  finalized, with the events the step must log, and the plan keeps its hash. 0.1.0 checked it only
  for `register`; for the later steps it found the change on chain and ignored the hash, so a wrong
  hash passed unnoticed and the summary showed no transaction.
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
- `verify demo` and `verify line` report a CI run or a CI line as left out of the usage metrics,
  not "excluded from metrics": the indexer leaves CI lines out of its line, tab and settlement
  figures but counts their sponsored transactions.

### Fixed

- `gate up` writes `PRICES` in `tab-gate.env` without quotes. 0.1.0 wrote `PRICES='<json>'`, and
  `docker run --env-file` keeps the quotes as part of the value, so tab-gate stopped at start with
  `PRICES is not JSON`. With 0.1.0, delete the two single quotes on that line before `docker run`.
- A bundle download that fails in transit (offline, a name that does not resolve, a refused
  connection, no answer in time) fails with `bundle_unavailable`, the cause and what to do, for
  example `cannot download https://app.useopentab.com/evidence/latest.json: fetch failed (getaddrinfo
  ENOTFOUND app.useopentab.com); check the network connection, or pass --bundle <path-or-url>`.
  0.1.0 printed `opentab: error: fetch failed`.
- On Node 26.0.0, the commands whose code loads the SSRF-safe card fetch (`init`, `line`, `notary`,
  `tab settle`, `mcp`) left undici's Agent as the process-wide fetch dispatcher, and Node's fetch
  then answers https requests with no headers (x402's `PAYMENT-REQUIRED` and `PAYMENT-RESPONSE`, an
  MCP server's `content-type`). The entry now loads Node's fetch before any command; the guard in
  the bundled registry code ran too late, after its chunk's `undici` import. Found in the 0.1.1
  build before release: after `init` and `mcp` loaded their code undici held the dispatcher, and
  with that chunk loaded Node's fetch returned 0 headers instead of 16 from
  `https://app.useopentab.com/healthz`. 0.1.0 has neither guard and was not measured.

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
