# Changelog

All notable changes to `@useopentab/cli` (command `opentab`). Versions follow semver; the CLI
reads Concordium testnet only.

## 0.1.6 (6 Dec 2026)

### Added

- The MCP Registry: `package.json` names the server (`"mcpName": "io.github.OoJae/opentab"`), the
  name `packages/cli/server.json` publishes `opentab mcp` under in the official MCP Registry
  (registry.modelcontextprotocol.io), with its arguments and environment. Nothing in the CLI's
  behaviour changes.
- `opentab mcp --aauth-provider <url>` (or `OPENTAB_AAUTH_PROVIDER`), off by default: every request
  the proxy sends to the seller presents an AAuth agent token (AAuth Protocol draft -11) for the
  line's session key, from that provider (`https://aauth-testnet.agentcards.site`), each request
  signed by keyd. The local keyd must allow it (`KEYD_AAUTH_AUTHORITIES`, the provider's and the
  seller's hosts); without a token the requests go out as before. Nothing else changes: tools,
  payments and receipts are the same. See packages/mcp/README.md, "AAuth".

## 0.1.5 (6 Dec 2026)

### Added

- `opentab watch --owner <account> [--notify <url>] [--json]`: the owner's lines and tabs as they
  change. It reads the owner's lines from the indexer (`LineOpened` events, then each line and its
  open tabs), prints them with the web app's close page of each Active line
  (`<web>/close/<line id>`), and follows the indexer's event stream (`GET /v1/events`), printing
  each event of the owner's lines (lines opened and closed, tabs opened, settled on time or late,
  and closed, defaults reported and cured, flags cleared, ladder steps) as one line with its
  CCDExplorer link. A dropped stream is opened again with backoff and resumes after the last event
  seen. `--notify` also pushes each event: to an ntfy topic a titled notification with a "Freeze
  this agent" button for an open line, to any other https URL a JSON POST; a failed push is
  reported with the URL's host only. Ctrl-C ends it (exit code 0). The indexer is
  `OPENTAB_INDEXER_URL`, else `https://index.useopentab.com`.
- `opentab verify attacks [--timeout <s>]`: try to break the live bureau `<13064,0>` without a
  wallet, a key or a checkout. It dry-runs 35 requests on the testnet node (InvokeInstance against
  the state of one block, as an account and with CCD attached; nothing is signed with an account key
  and nothing is sent) and compares each answer with the error code the contract assigns: 33 it must
  refuse (a wrong owner, attestor, expiry, domain, session key, agent, parameter or amount; replayed
  line terms, agreement and settlement; a spend over the limit; an early, empty or forged default
  report; openTab and openLine while the owner is flagged) and 2 controls it must accept (the real
  close with exactly the amount due, a spend at the limit). The cases are those of
  `e2e/testnet/test/rejections.live.test.ts` plus the openLine the bureau rejected on chain with
  `Flagged` in run `2026-11-20-golden-path-extended-082242Z`; each runs at the block where it
  matters: the last finalized block, or a block of the CI runs of 20 Nov 2026 (tab 10 Active, its
  settlement due and after it, the owner flagged). They start from five public transactions of those
  runs, built in, and read the rest from the chain; what each block's cases depend on is read,
  checked and printed first, and the state of line 0 today decides what an openTab on it must answer.
  The report names the module the bureau ran at each block. Prints a table per block (`--json`: the
  report, each case with `entrypoint`, `expected` and `got`); exit code 1 when any answer differs.
  6 dry runs at a time within `--timeout` (default 60 s), node reads retried as for the other verify
  commands; a run takes a few seconds (35 of 35 in 3.0–7.6 s as the report measures it, four runs,
  LOCAL, 6 Dec 2026, public node).

## 0.1.4 (6 Dec 2026)

### Changed

- Only `OPENTAB_` variables configure the CLI (and `HOME`, for the default paths). 0.1.3 also read
  `PUBLIC_BASE_URL`, `INDEXER_URL`, `NOTARY_URL`, `FACILITATOR_URL`, `KEYD_SOCKET` and `KEYD_KEY_DIR`,
  so one of them set by another project in the same shell redirected the CLI, or stopped every
  command with `bad_config` (for example `PUBLIC_BASE_URL=http://192.168.1.5:3000`). Set
  `OPENTAB_PUBLIC_BASE_URL`, `OPENTAB_INDEXER_URL`, `OPENTAB_NOTARY_URL`, `OPENTAB_FACILITATOR_URL`,
  `OPENTAB_KEYD_SOCKET` and `OPENTAB_KEYD_KEY_DIR` instead. A command that needs one and finds only
  the old name set says so. keyd itself reads `KEYD_SOCKET` and `KEYD_KEY_DIR`, so while one of them
  names another path than the CLI would use, and its `OPENTAB_` name is unset, `tab settle`, `gate
  up` and `init` refuse to run instead of using another keyd than the shell names. Each variable is
  read and checked when a command first uses it, so a malformed `OPENTAB_NOTARY_URL` stops `notary
  repair` and no longer `verify demo`. `opentab mcp` keeps its own options and variables
  (`packages/mcp/README.md`).
- `--timeout` (default 60 s) bounds `verify tx`, `verify settlement`, `verify line`, `verify tab` and
  `verify receipts` too, as it did `verify demo` and `verify agents`: every node read, the indexer
  lookup (within 15 s or the time left, whichever is shorter) and a download end by the deadline,
  and the command ends by `--timeout` plus one second with `opentab: timeout: no result within the
  60 s limit while checking the transaction`. 0.1.3 accepted the option there and ignored it.
- `verify settlement` reports who sent a settleTab (`sent by: the buyer wallet`, `the line owner` or
  `another account`) instead of failing any other sender. The contract accepts a settleTab from any
  account: the buyer's signed close and the exact amount are what bind it.
- `verify agents` reports the hosted check-badge as `not checked` when that third-party service never
  answers (failures in transit, or HTTP 429 or 5xx until its retries end). The agent then passes or
  fails on its other checks, and the summary counts those agents. 0.1.3 failed every agent while
  the service was down. A verdict the service does give, `badge_valid: false` included, still
  decides the check.
- A bundle's free text is shown as a claim: the run's label as `evidence bundle <id> (claimed: …)`,
  its time as `generated (claimed)`, and each transaction's label as `tx <hash> (claimed: …)`.
  Nothing checks them, nor the counts, timings or nonces they state. A transaction of kind `other`
  (for example a report anchor) says so in a `kind checks` fact: it is only checked to be finalized
  and successful.
- `notary repair` is a probe. The repair is a paid x402 `exact` call and the command cannot pay, so
  against a paid Notary it stops at the 402 and says so. When it does get a repair, it decodes the
  setAgentURI parameter and requires it to pin exactly this agent, the hosting URI (the one
  `--host-at` asked for, when given) and the hash of the card it checked. Only then does it print
  the parameter for the owner to sign, and write the card with `--out`. 0.1.3 printed whatever
  parameter the Notary sent.
- The package depends on `@noble/curves` 1.9.7 (secp256k1, for EVM session keys), which
  `@opentab/codec` uses and the bundle imports.
- The bundled `@opentab/client` caps one x402 `exact` payment at 30 CCD by default
  (`DEFAULT_MAX_EXACT_AMOUNT`; 0.1.3 bundled 25 CCD), so a default buyer can pay Meter's and
  Notary's exact prices, now 30 CCD. No `opentab` command makes an exact payment itself.

### Added

- The verify kit checks which module the bureau ran, block by block. For each bureau transaction it
  reads, from the node, the module `<13064,0>` held at the end of the block before and at the end of
  the transaction's block, and fails the transaction unless each is the module
  `docs/deployments/testnet.json` lists for that block: `cca64e76…a93d` (a host build with no build
  info) from 18 Nov 2026 until block 51037876, `0e9c4127…1229` for blocks 51037877 to 51333230,
  `1d75944d…0ab0` for blocks 51333231 to 51735731, and `ab406c91…d96d` (the verifiable build that
  accepts EVM buyer keys, ccd-tab 0.8) from block 51735732 on. The kit places each upgrade by
  finding the record's `upgradeTx` on the chain, which must be a finalized, successful
  `tab_bureau.upgrade` of
  `<13064,0>` to that module, the upgrades in block order; otherwise every bureau transaction fails
  with the reason. A record of any day checks against the module of its day. A block that ran
  another module fails with, for example, `at the end of block 51800000 <13064,0> ran
  cca64e76…a93d, but docs/deployments/testnet.json lists ab406c91…d96d (the verifiable build that
  accepts EVM buyer keys (ccd-tab 0.8), with its source link, run since 6 Dec 2026) from block
  51735732 on`. A later upgrade needs only the record (`upgrades`, `moduleRef` and `previousModuleRefs`, as scripts/testnet/upgrade-bureau.ts
  writes them); a record whose fields disagree stops the command with `bad_config`. The report
  names the module. With `OPENTAB_BUREAU` set to another instance the check is left out. Two more
  node reads per block, and one per upgrade per command. The browser kit keeps the check that
  accepts any of the modules at any block (`bureauModules`, `TESTNET_BUREAU_MODULES`) and adds this
  one (`bureauHistory`, `TESTNET_BUREAU_HISTORY`, `bureauModuleHistory`).
- The verify kit checks lines that pin an EVM session key (spec §1.2: `eip155:<chain id>`, a
  compressed secp256k1 key). The buyer's signatures on the openTab agreement (`verify tab`), the
  close (`verify settlement`), a default report's vouchers (`verify tx`) and a receipt log's
  vouchers (`verify receipts`) are checked in the scheme the line's key id names: EIP-191
  personal_sign over the exact message bytes, 64 bytes `r ‖ s` with low S, for an EVM key, and
  ed25519 as before for a `ccdtab:session-v1` key. A signature in the other scheme, or by another
  key, fails. The seller's signatures (CloseAck, ReportV1, receipts) stay ed25519. `verify line`
  checks that the pinned key is a buyer session key of either form and reports `session key`,
  `session key hash` and, for an EVM key, `session key address (EIP-55)`; `line status` reports the
  address too.
- A receipt log may carry `buyerKeyId`: the lowercase hex of the line's whole serialized
  `ExternalKeyId`, the form of the handshake's `iss.sessionKeyId`. An EVM key's log needs it, with
  `buyerKey` the 33-byte compressed public key; an ed25519 log may leave it out, as before. The log
  is refused when `buyerKeyId` does not decode, is not a buyer session key, or names another public
  key than `buyerKey`. Against the chain, a log with `buyerKeyId` must name exactly the line's key
  id, its namespace included.
- `verify demo` fails a bundle in which two lines name the same CCDVRA or CCDVAA anchor, counting the
  bundle's `lines` entries and the lines its openLine transactions open. `verify line` names both
  anchors and says that their binding to the line is attested, not re-derived: the anchors hold
  only hashes, so the kit cannot recompute that the identity proof is about the line's terms.
- `opentab mcp` (the MCP proxy): it records every tab it opens or attaches per seller, agent and
  line, settles the finished cycles of every recorded tab that no other running proxy holds (at
  start in the background, on a timer and at exit), shares idle tabs between hosts, and warns with
  the command that settles a tab by hand, giving both the `OPENTAB_` and the bare variable names
  (COR-4, COR-17, DOC-7). The host is served at once and told to list the tools again once the
  seller answers (OPS-24); priced tools are marked neither read-only nor idempotent (SEC-14); keyd
  gets 60 s per request (COR-11). `opentab mcp tab list [--state <file>] [--seller <origin>]
  [--buyer-token <id>] [--line <id>] [--json]` prints the records. The proxy announces this CLI's
  version over MCP (0.1.3 announced 0.0.0).
- `tab settle` reads the seller's current key, so receipts and acks verify after a seller key
  rotation, and reports a settlement the facilitator did not sponsor (`fee: paid by the agent
  wallet`) and why a seller ack is missing.
- `init` prints each step's `parameter SHA-256` beside its companion link: the `/init` page shows
  the same value as "Parameter SHA-256", so the owner can check the page signs what `init` built.
- A buyer's session key may be an EVM key (spec §1.2). `init --role buyer --key-type secp256k1
  [--namespace eip155:<chain id>]` (default `eip155:84532`) has keyd create or reuse a compressed
  secp256k1 key and sign its CIS-8 binding with an `ethereum-personal-sign` proof (65 bytes
  `r ‖ s ‖ v`) that names only that key; the owner's `registerExternalKey` binds it under the
  namespace. The hosted registry MCP builds the same canonical bytes and parameter, so its
  cross-checks run as for an ed25519 key. The consent URL names the namespace, and the report shows
  the key's EIP-55 address. A seller's session key stays ed25519, and a plan made with one key type
  refuses a resume with the other. `line open --session-key <33-byte hex> --namespace eip155:<chain
  id>` prints the consent URL for a line on an EVM key; the web consent page lists the owner's EVM
  keys beside the ed25519 ones and shows the address.

### Fixed

- `verify tx` and `verify demo` re-derive a reportDefault with the contract's rules. A voucher counts
  for every cycle from the tab's opening to the end of the reported cycle, both ends included, so a
  later cycle's report may carry an earlier cycle's voucher; 0.1.3 accepted only vouchers issued in
  the reported cycle, end excluded, and failed honest later-cycle reports. What is proven is the sum,
  over the tab's lanes, of the larger of the recorded total and the voucher's acked total, capped at
  the settled total plus the limit; 0.1.3 summed the vouchers alone. The kit now also checks that the
  tab was not Closed before the block, that the vouchers name this bureau and are on strictly
  increasing lanes below the tab's lane count, that the proof exceeds the settled total and earlier
  reports before the block, that the tab is Defaulted with that reported total after it, that the
  block came no earlier than the cycle's report window opened, and that a report sent by anyone but
  the seller's owner or wallet carries the seller's signed report, verified with the key the
  contract uses (the seller's current session key while the seller record still belongs to the
  tab's seller owner, else the key the tab snapshotted). 0.1.3 said only whether one was attached.
- `verify tx` of a setAgentWallet fails a wallet that is an alias of the owner, as `verify agents`
  does. 0.1.3 compared the exact address only.
- Control and bidirectional characters cannot change what a report shows. A bundle with one in its
  free text (a label, the run's id, time or notes, an expected agent URI, a receipt's request) is
  refused (`bad_bundle`), and every report and error prints such characters escaped (ESC as
  `\u001b`). Each check and fact prints on one line; only `gate up`'s env file and docker line keep
  their line breaks, and `gate up` refuses a URL, option or variable with a line break (or, in a
  URL, a space) that it would print there. In 0.1.3 a forged label could move the cursor and print
  PASS over a FAIL.
- A bundle download follows at most five redirects, by hand, and an https URL may redirect only to
  https, and not to this machine (`localhost`, `127.0.0.0/8`, `[::1]`, `0.0.0.0`) unless it is on
  this machine itself. The body is read as it streams and refused once it passes 16 MiB, whatever
  size it declared. 0.1.3 let fetch follow redirects and read the whole body before checking its
  size.
- `tab settle` waits up to 60 s for keyd, past keyd's worst case (the first voucher on a tab waits
  for its terms, up to about 45 s on a slow node, and about 55 s when a refusal over the on-chain
  bound is read again). 0.1.3 used the keyd client's 10 s default, so a slow request could be
  signed after the CLI gave up, and its retry refused.

### Package

- The tarball ships `npm-shrinkwrap.json`, generated from the repository's `pnpm-lock.yaml`: from
  the registry (`npx @useopentab/cli`, `npm install @useopentab/cli`), npm installs every package the
  CLI needs, transitive ones included (184 on 29 Nov 2026), at the version and integrity the tests
  ran with. 0.1.3 pinned only its eleven direct dependencies, and on
  28 Nov 2026 a fresh install resolved ten packages to other versions than the tests ran (for
  example `@concordium/rust-bindings` 4.1.0 for 4.0.1).
- The tarball's package.json no longer lists devDependencies or scripts. 0.1.3 listed the bundled
  workspace packages as `@opentab/*` `0.0.0` devDependencies, names this project does not publish.

### Documentation

- Corrected earlier entries: the 0.1.3 entry's hosted record has a tab with 8 settlements, not 9; the
  0.1.1 entry listed the "left out of the usage metrics" wording, which shipped in 0.1.2 (whose entry
  records it), and counted five checks for `verify agents --token` where there are six. The README
  names OpenTab's seven agents as four production agents and three STAGED demo agents, and says how
  a report reads: `PASS` or `FAIL` for each subject, `ok` or `FAIL` for each check.

## 0.1.3 (28 Nov 2026)

### Changed

- `verify demo` checks a bundle about twice as fast when its items read the same transactions,
  as a hosted record's do. A run now reads each finalized transaction, and each view, balance
  or registry agent at a named block, once, and items that need the same read share it. Reads of
  the last finalized block, of a transaction not finalized yet, and reads that failed are made
  again. A tab's settlements are verified four at a time instead of one after another. The items
  with the most settlements start first, and the report keeps the bundle's order. On the
  28 Nov hosted record (36 items, a tab with 8 settlements), `verify demo` took 19.7 to 20.9 s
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
- `verify agents --token <id>`: the same six checks for any team's agent, not only OpenTab's.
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
