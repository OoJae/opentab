# @useopentab/cli

The OpenTab command line, for Concordium **testnet**.

- **The verify kit** (`opentab verify …`) re-checks OpenTab transactions, credit lines, tabs,
  settlements, receipt logs and whole evidence bundles from public chain data and signed bytes,
  decoded with `@opentab/codec`, and OpenTab's own agents in the Concordium Agent Registry. Nothing
  is taken on trust: the indexer, when configured, only locates transaction hashes. See
  [docs/verify-kit.md](https://github.com/OoJae/opentab/blob/main/docs/verify-kit.md).
- `opentab init` onboards an agent wallet-first through `@opentab/onboard`.
- `opentab line`, `opentab tab`, `opentab notary repair` and `opentab gate up`.
- `opentab watch --owner <account>` follows the owner's lines and tabs on the indexer's event
  stream, one line per event with its CCDExplorer link, and can push each to an ntfy topic or a
  webhook (from 0.1.5).

Every command prints a report: `PASS` or `FAIL` for each subject, `ok` or `FAIL` for each of its
checks, then facts; `--json` prints it as JSON. `init` marks a step that waits for someone `WAIT`
(in JSON `ok: false` and `waiting: true`). Text that comes from a bundle, the chain or a remote
answer is printed with every control and bidirectional character escaped (ESC as `\u001b`), so it
cannot move the cursor or rewrite a line.
Exit codes: `0` passed, `1` a check failed or an error, `2` usage, `3` run again (`init` is waiting
for a signature or for the card to be hosted).

## Install

Published on npm as `@useopentab/cli`. Run it with `npx`, or install it globally
(`npm i -g @useopentab/cli`) and use the command `opentab`. No checkout, account or configuration
is needed to check OpenTab's public record:

```sh
npx @useopentab/cli verify demo      # the latest recorded run, https://app.useopentab.com/evidence/latest.json
npx @useopentab/cli verify agents    # OpenTab's seven agents in the testnet Agent Registry
npx @useopentab/cli verify demo --bundle <path-or-url of an opentab-evidence/v1 bundle>
npx @useopentab/cli verify tx <hash>
npx @useopentab/cli --help
```

`verify agents` and `verify demo` without `--bundle` are new in 0.1.1
([CHANGELOG.md](https://github.com/OoJae/opentab/blob/main/packages/cli/CHANGELOG.md)); 0.1.0 has
neither, so with it pass `verify demo --bundle https://app.useopentab.com/evidence/latest.json`.

To onboard an agent of your own (`init`), open its line and put an API on tabs, see "Build with
OpenTab" (`https://app.useopentab.com/build`) and the agentWallet guide
(`https://app.useopentab.com/guides/agent-wallet`).

`verify demo` with no argument downloads the evidence bundle of OpenTab's latest recorded run from
its web app and re-checks every transaction, line, tab, settlement and receipt log in it on chain.
The bundle says what to look at and what each item must show (its `expect`), and a bundle whose
items claim something the chain does not show fails. Its free text is not checked: the run's label
and time and each transaction's label are printed as `(claimed: …)`, and a transaction of kind
`other` (for example a Scout report anchor) is only checked to be finalized and successful, so the
counts, timings or nonces its label states are claims too. `OPENTAB_EVIDENCE_URL` (or `--bundle`)
points it at another bundle.

`verify agents` checks each of OpenTab's seven agents, four production agents (Scout 1492, Meter
1494, Notary 1495 and Bureau 1496) and three STAGED demo agents (Lapse-1 1497, Lapse-2 1498 and
Lapse-3 1513; the list is
`agents` in [docs/deployments/testnet.json](https://github.com/OoJae/opentab/blob/main/docs/deployments/testnet.json),
built into the package): registered in the CIS-8004 registry `<12802,0>` and Active, its
agentWallet set and not its owner, the card served at its `agent_uri` hashing to the on-chain
`metadata_hash`, and the hosted check-badge
(`https://agent-registry-mcp.concordium.com/v1/check-badge/<badge>?network=testnet`) answering
`badge_valid: true`, and the card's signature, when it carries one (an A2A JWS by an ed25519 key,
spec §2.12), verifying with a key CIS-8 `<12801,0>` binds Active to the agent's owner (the kid names
the exact key id). An unsigned card is reported as `unsigned` and passes, and so does a card
signed only by keys outside CIS-8 (a stock A2A SDK's, reported as `unverifiable`, not checked),
unless the agent's entry says `cardSigned: true`. The hosted check-badge is a third party's service:
when it never answers (failures in transit, HTTP 429 or 5xx until its retries end), an agent's report
says `hosted check-badge: not checked: …`, the summary counts those agents, and each passes or fails
on its other checks. A verdict it does give, `badge_valid: false` included, still decides the check.
Exit code 0 means every check that ran, of every agent, passed.

It needs Node.js 22.19 or later (the floor of its dependency `undici` 8). The package is bundled
JavaScript, `dist/bin.js` and the chunks each command loads when it runs: the OpenTab workspace
packages it uses are bundled into them, and npm installs the third-party packages (`@concordium/web-sdk` and ten others) at the exact versions the
repository's tests ran with. Most of the install is `@concordium/web-sdk` and its Rust bindings
(about 375 MB of `node_modules` in total, LOCAL, 20 Nov 2026). It is a command line only: the
published package exports no library entry points.

## Try to break it: `verify attacks`

New in 0.1.5:

```sh
npx @useopentab/cli verify attacks           # add --json for the report as JSON
```

It sends the live bureau `<13064,0>` 35 requests, with no wallet, key or checkout: 33 it must refuse,
each with the error code `contracts/tab_bureau/src/errors.rs` assigns (`@opentab/codec`'s
`BUREAU_ERRORS`), and 2 controls it must accept, so that the refusals around them are not a call
that fails anyway. Every request is a dry run (`InvokeInstance`): the node runs the contract against
the state of one block, as a named account and with CCD attached, and commits nothing. Nothing is
signed with an account key and nothing is sent. Where a request needs a signature it carries one by
a key made for the run (on no allow-list, never stored or printed), all zeros, or one already public
on chain.

| Block, and why there | What it attempts → what the bureau must answer |
|---|---|
| The last finalized block: the bureau today | openLine sent by the agent wallet, not the owner → `-7308 NotAgentOwner`; registerSeller of seller 1311 by an account that does not own it → `-7308 NotAgentOwner`; an attestation signed by a key on no allow-list → `-7312 UnknownAttestor`; line terms past their expiry → `-7303 Expired`; terms for another bureau → `-7302 WrongDomain`; terms whose session key hash is not the pinned key's → `-7310 KeyNotBound`; an agent token that does not exist → `-7307 AgentNotActive`; a seller policy with `min_cycle_ms = 0` from the seller's owner → `-7318 SellerPolicy`; openTab on line 0 with signatures that do not verify → `-7311 BadSignature`, or what the line's state at that block answers first (`LineNotActive`, `Expired` once it runs out on 19 Dec 2026, `Flagged`); openTab on a line, or closeTab of a tab, that does not exist → `-7333 NotFound`; closeTab of a Closed tab → `-7328 TabNotActive`; 1 µCCD attached to closeTab → `-7330 NonZeroAmount`; a parameter with a trailing byte → `-7300 ParseParams`; clearFlag by an account that is not the admin → `-7301 Unauthorized`; line 0's public openLine parameter sent again → `-7303 Expired` (its expiry is checked before its nonce) |
| The end of tab 10's openTab block (run `2026-11-20-golden-path-003024Z`): the tab Active, its agreement unexpired | the same signed agreement again → `-7304 Replay`; openTab with signatures that do not verify → `-7311 BadSignature`; check_spend 1 µCCD over the limit → `NoGo(9 OverLimit)`, and at the limit (control) → `Go`; reportDefault before the report window opens → `-7326 TooEarly` |
| The block before tab 10's settleTab: the close due | the real signed close with the amount due + 1 µCCD, and − 1 µCCD → `-7325 AmountMismatch`; with exactly the amount due (control) → success |
| The end of that settleTab block | the same close and amount again, nothing due → `-7325 AmountMismatch` |
| The end of tab 11's reportDefault block: the owner flagged | openTab on the owner's line → `-7316 Flagged`; check_spend of the owner's other tab → `NoGo(4 OwnerDefaulted)`, of the Defaulted tab → `NoGo(1 TabNotActive)`; a default report with no vouchers → `-7327 NoDebt`; with a voucher issued after the reported cycle → `-7321 CycleOutOfRange`, on a lane the tab does not have → `-7322 LaneOutOfRange`, of another tab → `-7302 WrongDomain`, whose signature does not verify → `-7311 BadSignature`; a report by an account that is not the seller, without the seller's signature → `-7301 Unauthorized` |
| The block before the openLine of run `2026-11-20-golden-path-extended-082242Z` that the bureau rejected on chain | that real openLine (valid terms, a CI attestation) while its owner is flagged → `-7316 Flagged` |

The cases are those of `e2e/testnet/test/rejections.live.test.ts`, plus the flagged openLine. They
start from five public transactions of those two CI run records, built into the package, and read
everything else from the chain: the line terms, the session key, the agreement, the close, the
accounts that sent them, and the bureau's views at each block. What each block's cases depend on is
read and checked first, and printed (tab 10 Active and its agreement unexpired; the owner flagged;
the bureau's on-chain rejection of that openLine; the state of line 0 today): a block where it does
not hold fails with its cases. At a past block the node runs the module the bureau ran then
(`0e9c4127…1229` on 20 Nov 2026, the same verifiable build before its source link); the report
names the module of each block, as `docs/deployments/testnet.json` lists it. 6 dry runs at a time, within `--timeout` (default 60 s) from the
command's start, retries included (below); a run takes a few seconds. Exit code 0 means every
answer was the expected one. It refuses `OPENTAB_BUREAU` naming another bureau: the cases replay
`<13064,0>`'s own transactions. What it does not show: that no other request gets through; the
contract's tests and [docs/threat-model.md](https://github.com/OoJae/opentab/blob/main/docs/threat-model.md)
cover more.

A run on 6 Dec 2026, abridged (`--json` prints the report: per block, each case with its
`entrypoint`, `expected` and `got`):

```text
PASS tab_bureau <13064,0>: requests it must refuse, dry-run on testnet
  ok   every request answered as expected: 35 of 35 (33 refusals, 2 controls)
  ok   checked in under 60 s: 6.6 s
  ·    how: dry runs (InvokeInstance) against the state of each block named; nothing signed with an account key, nothing sent
  ·    cases from: the public transactions of the CI runs 2026-11-20-golden-path-003024Z and 2026-11-20-golden-path-extended-082242Z, and the chain

PASS at the last finalized block, height 51742370
  ·    why: what the bureau answers today; the facts read at this block decide what an openTab on line 0 answers
  ·    block: 724b12e7edf026c04605ecd59a367287ebeee71783311f96b8768113f99a6d6a
  ·    facts read: line 0 Active, 13 days left; owner not flagged (open defaults 0); tab 10 Closed
  ·    bureau module at this block: ab406c91…d96d (the verifiable build that accepts EVM buyer keys (ccd-tab 0.8), with its source link, run since 6 Dec 2026)
  ok   tab 10 is Closed at this block: Closed
  RESULT  ENTRYPOINT      EXPECTED                GOT                     ATTEMPT
  PASS    openLine        -7308 NotAgentOwner     -7308 NotAgentOwner     wrong owner: openLine sent by the agent wallet, not the agent owner
  PASS    registerSeller  -7308 NotAgentOwner     -7308 NotAgentOwner     wrong owner: registerSeller of seller 1311 sent by an account that does not own it
  PASS    openLine        -7312 UnknownAttestor   -7312 UnknownAttestor   unknown attestor: openLine by the owner, attestation signed by a key on no allow-list
  …
PASS just before tab 10 settled: the block before its settleTab, height 51038047
  ·    why: the real close of tab 10, signed by the buyer's session key, was due for exactly the CCD its settleTab attached
  ·    block: a33f52d7a93bb2bde12feb18b22d9e7102e2d4e2b3a00dffbf4f4a110c56aa21
  ·    amount due: 400000 µCCD
  ·    bureau module at this block: 0e9c4127…1229 (the same verifiable build before its source link, run from 20 to 26 Nov 2026)
  ok   the settleTab attached CCD (the amount due): 400000 µCCD
  RESULT  ENTRYPOINT      EXPECTED                GOT                     ATTEMPT
  PASS    settleTab       -7325 AmountMismatch    -7325 AmountMismatch    wrong amount: the real signed close with the amount due + 1 µCCD attached
  PASS    settleTab       -7325 AmountMismatch    -7325 AmountMismatch    wrong amount: the real signed close with the amount due - 1 µCCD attached
  PASS    settleTab       success                 success                 control: the same close with exactly the amount due
  …
```

## Commands

| Command | What it does |
|---|---|
| `verify tx <hash>` | Decodes any transaction (calls, events, transfers, anchors) and runs the checks of its kind (inferred from the entrypoint; a DRP-1 anchor, `"OTDRP1" ‖ root` from the anchor account, is `anchorDRP`). A reportDefault is re-derived with the contract's rules: each voucher names this network, bureau and tab, is signed by the line key (in its scheme: ed25519, or EIP-191 secp256k1 for an EVM key) and was issued between the tab's opening and the end of the reported cycle (both included, so a later cycle's report may carry an earlier cycle's voucher); proven = Σ over the tab's lanes of max(recorded, acked), capped at settled total + limit, more than the settled total and earlier reports before the block; the tab Defaulted with that reported total after it; the block no earlier than the cycle's report window (its end, plus grace and settle window); sent by the seller's owner or wallet, or carrying the seller's signed report. A setAgentWallet fails when the wallet is the owner or an alias of it. Each bureau transaction's block must run, at its start and at its end, the module docs/deployments/testnet.json lists for that block (below) |
| `verify settlement <txHash>` | settleTab on this bureau; close signed by the line key, in its scheme; `TabSettled`; attached = total − settled before; exactly one transfer of that amount to the tab's snapshot seller wallet; bureau balance 0 after the block; `acked` matches the CloseAck signature. Who sent it is reported (`sent by`), not checked: the contract accepts a settleTab from any account |
| `verify line <id> [--tx <openLine>]` | `LineOpened` commitment = H(terms_hash ‖ H(attestation)); terms name this network and bureau and pin the session key, a buyer session key of either form (`ccdtab:session-v1` ed25519, or `eip155:<chain id>` compressed secp256k1, reported with its EIP-55 address); attestation for the same owner, network, bureau and terms, signed by an allow-listed attestor (CI attestor flagged); CCDVRA/CCDVAA anchors are RegisterData from the anchor account, decode, and precede the line (a line attested by the flagged CI attestor that names no anchors, both hashes zero, is reported as "no anchored identity proof" instead); lineOf matches. The report names both anchors and says that their binding to the line is attested, not re-derived: the anchors hold hashes only, so the kit cannot recompute that the proof is about these terms |
| `verify tab <id> [--tx <openTab>] [--settlement <hash>]…` | `TabOpened`; agreement hash = tab's; buyer signature (the line key's scheme) and seller signature (ed25519); tabOf matches the agreement; then each settlement |
| `verify receipts <file> [--offline]` | Every voucher (buyer key, in its scheme: an EVM key's log carries `buyerKeyId`) and receipt (seller key) signature; receipt answers its voucher; charged ≤ max_price; cumulative arithmetic; per-lane seq 1, 2, 3…, ack and `prev_receipt_hash` chain; request/response hashes; on chain: the keys are the line's and the tab's, settled lanes are covered |
| `verify demo [--bundle <path-or-url>] [--timeout <s>]` | All of the above for every item of an evidence bundle (default `OPENTAB_EVIDENCE_URL`, else `<OPENTAB_PUBLIC_BASE_URL>/evidence/latest.json`, else `https://app.useopentab.com/evidence/latest.json`), 8 at a time, within `--timeout` (default 60 s) from the command's start, node retries included (below). Two lines of one bundle (its `lines` entries and the lines its openLine transactions open) may not name the same identity-proof anchor; a check across bundles would need an index of every line, which the kit does not keep. A bundle can also expect an on-chain rejection (`expect.rejectCode`: failed, rejected by that entrypoint with that code; for a `Flagged` openLine, the owner flagged at the block before), a ladder step or none (`expect.capStepped`), a DRP-1 anchor's root (`expect.drpRoot`), an exact payment to an agent's registry agentWallet (`expect.payeeAgent`), and a setAgentURI's agent, URI, card hash and pinned badge (`agentToken`, `agentUri`, `metadataHash`, `badgeValid`); see [docs/verify-kit.md](https://github.com/OoJae/opentab/blob/main/docs/verify-kit.md) |
| `verify agents [--token <id>] [--timeout <s>]` | For each agent listed in `docs/deployments/testnet.json` (built in), or for the one agent `--token` names (any team's; not in 0.1.0): `agentOf` on the CIS-8004 registry `<12802,0>` (both registries' module refs checked against the pinned ones) finds it, Active; agentWallet set, not the owner and not an alias of it; the card at the on-chain `agent_uri` (SSRF-safe fetch, https only) hashes to the on-chain `metadata_hash`; the hosted check-badge answers `badge_valid: true`; a card signature, when present, verifies with a CIS-8 key the owner bound (`unsigned`, and `unverifiable` for signatures by keys outside CIS-8, pass unless the agent is listed with `cardSigned: true`). 3 agents at a time within `--timeout` (default 60 s) from the command's start; node reads, card fetches and check-badge requests are retried as below |
| `verify attacks [--timeout <s>]` | 35 dry runs on the bureau `<13064,0>` (InvokeInstance at a block, as an account, with CCD attached; nothing signed or sent): 33 requests it must refuse, each compared with the contract's error code, and 2 controls it must accept; the cases, their blocks and why: [Try to break it](#try-to-break-it-verify-attacks) above. 6 at a time within `--timeout` (default 60 s) from the command's start; not in 0.1.4 |
| `init --role buyer\|seller …` | Register, setAgentWallet (raw proof), CIS-8 session key, badge, then registerSeller or the consent URL. `--base-url` is where the cards will be served (a seller's: an origin with no path, the one tab-gate answers on). Checks the owner's balance (in CCD) and prompts for the faucet before any transaction; with `--owner-key` it then asks for confirmation (`--yes` skips the prompts and fails when unfunded). Key-file mode with `--owner-key`/`--wallet-key`. Without `--owner-key` it sends nothing: each owner call is printed as a link to the web app's onboarding companion (`<web>/init#p=…`), with the payload and the `--step <s> --tx <hash>` to resume with; without `--wallet-key`, the 162 bytes the agent wallet signs (then `--wallet-signature <hex>`). The session key is ed25519 (`ccdtab:session-v1`); a buyer may ask for an EVM one with `--key-type secp256k1 [--namespace eip155:<chain id>]` (default `eip155:84532`, spec §1.2): keyd creates or reuses the secp256k1 key and signs its `ethereum-personal-sign` CIS-8 proof, the secret never leaving keyd, and the consent link carries the namespace; a key file of the other type, or an EVM key under another namespace, is refused by name. The plan file wins over the options: options naming another agent or key form (`--key-type`, `--namespace`) are refused (`plan_mismatch`). A finished seller is shown its `gate up` command, with `OPENTAB_FACILITATOR_URL` and its price table |
| `line open --token --owner --session-key [--namespace]` | `--session-key` is 32 bytes of hex (ed25519) or 33 (an EVM key, with `--namespace eip155:<chain id>`, the namespace it is bound under). Prints the web consent URL (`<web>/line/<token>#p=<LineProposalV1>`, where `<web>` is `OPENTAB_PUBLIC_BASE_URL`, else `https://app.useopentab.com`; default terms 100 CCD line, 25 CCD per seller, 1-day cycle, valid 30 days); the owner signs openLine in Browser Wallet there |
| `line status <id>` | lineOf and the standing of its key |
| `line close <id> --owner <acct> [--owner-key <export>]` | closeLine from the owner (key file), or the unsigned payload |
| `tab status <id>` | tabOf: status, totals, cycle, lanes |
| `tab settle <id> --url <seller> --wallet-key <export> --key <keyd buyer key>` | Resyncs lanes from the seller (`GET /tab/:id`), signs the close through keyd (waiting up to 60 s for keyd, past its 45 s worst case), collects the CloseAck and sends one sponsored settleTab through the facilitator (`@opentab/client`) |
| `notary repair <badge> [--host-at <url>] [--out <file>]` | A probe of Notary's `POST /v1/repair {token, hostAt?}`. The repair is an x402 exact payment and this command cannot pay, so a paid Notary's 402 is reported with its price, for a paying agent to make the call. An answer it does get is re-checked: bytes hash to the stated SHA-256, A2A v1.0, badge valid for the on-chain owner and agent wallet, the hosting URI is `--host-at` when given, and the setAgentURI parameter, decoded, pins this agent, that URI and the card's hash. Only then are the parameter (for the owner to sign) and, with `--out`, the card written; the field diff, what could not be fixed and the hosting steps are printed either way |
| `gate up --seller-token --upstream [--public-url] [--key] [--prices] [--mode]` | Prints the tab-gate env file and `docker run` line (no secrets). `--key` is the seller key's name in keyd (default `seller`; `init` names it after the agent). `--prices` defaults to `{"GET /*":"1000000"}`, as `init` does; give both the same table. The line mounts keyd's socket: tab-gate runs as uid 1000 in the image, so the socket (and a passthrough secret file) must belong to uid 1000 on a Linux host. 0.1.0 wrote `PRICES` in single quotes, which `--env-file` keeps: delete them |
| `mcp --seller <origin> …` | A local MCP server over stdio for an MCP host (`claude mcp add`): lists the seller's paid tools (its `POST /mcp`) and pays each call from your tab, the voucher signed through keyd in `_meta["x402/payment"]` and the receipt verified before the answer is returned; records every tab it opens or attaches per seller, agent and line (or opens one with `--open-limit`), settles the finished cycles of every recorded tab no other running proxy holds (at start, on a timer and at exit), and warns at exit with the command that settles a tab by hand; `opentab mcp tab list` prints the records. Its options and setup: [packages/mcp/README.md](https://github.com/OoJae/opentab/blob/main/packages/mcp/README.md) (`opentab mcp --help`). Prints no report: stdout is the MCP stream |
| `watch --owner <account> [--notify <url>] [--json]` | From 0.1.5. Reads the owner's lines from the indexer (every page of `GET /v1/bureau/events?kind=LineOpened`, then `GET /v1/bureau/lines/:id` and `GET /v1/bureau/tabs/:id` for each open tab), prints them with the close page of each Active line (`<web>/close/<line id>`), then follows `GET /v1/events` and prints each event of the owner's lines as one line with its CCDExplorer link (`https://ccdexplorer.io/testnet/transaction/<hash>`): `LineOpened`, `LineClosed`, `TabOpened`, `TabSettled` (on time or LATE, the CCD forwarded and the calls), `TabClosed`, `DefaultReported`, `DefaultCured`, `FlagCleared` (on a standing key of the owner's lines; with a `DefaultCured` in the same transaction, a default resolved after a review) and `CapStepped`. A line or tab opened later is followed from its event. The stream opens before the lines are read, so nothing falls between them; a dropped stream is opened again with backoff (1 s doubling to 30 s), resuming after the last event seen, and when the indexer cannot replay that far (`resync`) the lines are read again. `--notify <url>` also pushes each event, in the format keyd's spend alerts use: to an ntfy server (`ntfy.sh`, or a host whose name starts with `ntfy.`) a titled notification whose click opens the transaction and, while the line is open, a "Freeze this agent" button for its close page; to any other https URL a JSON POST (`source: "opentab-watch"`, `kind`, `at`, `owner`, `lineId`, `tabId`, `txHash`, `explorerUrl`, `title`, `message`, `closeUrl`). Each push has 10 s and never holds up the watch; a failure is reported on stderr with the URL's host only, since the URL is the credential. `--json` prints one JSON object per line (`watching`, then `event`). Ctrl-C ends it with exit code 0; it exits 1 when the lines cannot be read at the start. Prints no report. Nothing it reads is trusted beyond the links: each event names its transaction |

## Configuration (environment)

| Variable | Default | Used by |
|---|---|---|
| `OPENTAB_GRPC_HOST` / `OPENTAB_GRPC_PORT` | `grpc.testnet.concordium.com` / `20000` (TLS) | all chain reads |
| `OPENTAB_BUREAU` | `13064,0` | everything |
| `OPENTAB_ANCHOR_ACCOUNT` | ANCHOR from docs/provenance.md | `verify line`, CCDVRA/CCDVAA anchors |
| `OPENTAB_DRP_ANCHOR_ACCOUNTS` | ANCHOR_DRP,ANCHOR (comma-separated) | DRP-1 anchors (`anchorDRP`) |
| `OPENTAB_EVIDENCE_URL` | `<OPENTAB_PUBLIC_BASE_URL>/evidence/latest.json` when `OPENTAB_PUBLIC_BASE_URL` is set, else `https://app.useopentab.com/evidence/latest.json` | `verify demo` without `--bundle` |
| `OPENTAB_INDEXER_URL` | none (`watch`: `https://index.useopentab.com`) | `verify line`/`tab` without `--tx` (locator only, read with @opentab/indexer-client); `watch` (the owner's lines and the event stream) |
| `OPENTAB_PUBLIC_BASE_URL` | none (links: `https://app.useopentab.com`) | `verify demo` default bundle (when `OPENTAB_EVIDENCE_URL` is unset); the web app the links of `line open`, `init` and `watch` point at (consent page, onboarding companion, guides, close page) |
| `OPENTAB_NOTARY_URL` | none | `notary repair` |
| `OPENTAB_FACILITATOR_URL` | none | `tab settle`, `gate up` |
| `OPENTAB_KEYD_SOCKET` | `~/.opentab/run/keyd.sock` | `tab settle`, `gate up` |
| `OPENTAB_KEYD_KEY_DIR` | `~/.opentab/keyd` | `init` (session keys) |

Only these `OPENTAB_` variables configure the CLI (and `HOME`, for the default paths): a
`PUBLIC_BASE_URL`, `INDEXER_URL` or `FACILITATOR_URL` another project set in the shell changes
nothing. 0.1.3 and earlier read six of them without the prefix; from 0.1.4 set the `OPENTAB_`
names. A command that needs one and finds only the old name set says so (`set
OPENTAB_FACILITATOR_URL (FACILITATOR_URL is set, but from 0.1.4 the CLI reads only
OPENTAB_FACILITATOR_URL)`). keyd itself reads `KEYD_SOCKET` and `KEYD_KEY_DIR`, so while one of them
names another path than the CLI would use, and its `OPENTAB_` name is unset, `tab settle` and `gate
up` (the socket) and `init` (the key directory) refuse to run: they never use another keyd than the
shell names. Each variable is read and checked when a command first uses it, so a malformed
`OPENTAB_NOTARY_URL` stops `notary repair` and not `verify demo`. `opentab mcp` takes its own
options and variables ([packages/mcp/README.md](https://github.com/OoJae/opentab/blob/main/packages/mcp/README.md)).

Every URL, from the environment or `--bundle`, must be https; http only to this machine (`localhost`,
`127.0.0.1`), for a service run locally. A URL with a space or a control character in it is refused
(`new URL()` would drop a line break silently). A bundle download follows at most five redirects by
hand, and an https URL may redirect only to https, and not to this machine (`localhost`,
`127.0.0.0/8`, `[::1]`, `0.0.0.0`) unless it is on this machine itself. Its body is read as it
streams and refused once it passes 16 MiB, whatever size it declared. Built in:
the public testnet node, the default evidence bundle above, the modules the bureau has run (below),
and for `verify agents` the hosted Agent Registry's check-badge and the agent list. Every other
address comes from the environment.

## The bureau module

The verify kit trusts tab_bureau's own views (tabOf, lineOf, standingOf, config), which answer with
whatever code the instance runs. So for each bureau transaction it reads, from the node, the module
`<13064,0>` held at the end of the block before and at the end of the transaction's block (the kit
reads views at both), and fails the transaction unless each is the module
docs/deployments/testnet.json lists for that block. The record names the module the instance was
created with (`upgrades[0].from`) and each upgrade's module and transaction (`upgrades[].to`,
`upgradeTx`); `moduleRef` is the last of them and `previousModuleRefs` the ones before it. The kit
finds each `upgradeTx` on the chain, which must be a finalized, successful `tab_bureau.upgrade` of
`<13064,0>` to that module, and the upgrades must come in block order; otherwise every bureau
transaction fails with the reason. A module counts from the end of its upgrade's block until the end
of the block before the next upgrade's:

- `cca64e76…a93d`, a host build with no build info, so not checkable as a verifiable build, 18 to 20
  Nov 2026 (until block 51037876);
- `0e9c4127…1229`, the same verifiable build before the link was added, 20 to 26 Nov 2026 (blocks
  51037877 to 51333230, from upgrade `e2ddc385…`);
- `1d75944d…0ab0`, the verifiable build with its source link, 26 Nov to 6 Dec 2026 (blocks 51333231
  to 51735731, upgrade `0bb87cb3…`);
- `ab406c91…d96d`, the verifiable build that accepts EVM buyer keys (ccd-tab 0.8), with its source
  link, since 6 Dec 2026 (from block 51735732, upgrade `e6da637e…`).

So a record of any day checks against the module of its day. A block that ran another module fails
with, for example, `at the end of block 51400000 <13064,0> ran cca64e76…a93d, but
docs/deployments/testnet.json lists 1d75944d…0ab0 (the verifiable build with its source link, run
since 26 Nov 2026) from block 51333231 on`; a module the record does not list is named in full. A
later upgrade needs only the record: its entry appended to `upgrades` and `moduleRef` set to the new
module, with the old one added to `previousModuleRefs` (scripts/testnet/upgrade-bureau.ts writes all three). The report names the module each item ran.
With `OPENTAB_BUREAU` set to another instance, no module is pinned and the check is left out. The
browser kit (`src/verify/browser.ts`, `@useopentab/cli/browser` in the workspace) offers both forms: `bureauHistory` (`TESTNET_BUREAU_HISTORY`,
or `bureauModuleHistory(record, name)`) for this check, and `bureauModules` (`TESTNET_BUREAU_MODULES`)
for a verifier that accepts any of the modules at any block.

## When the node is busy (`verify …`)

The public testnet node rate-limits (HTTP 429) and has slow spells (deadline exceeded, "Waiting for
LB pick"). Every chain read of the verify kit (`src/verify/grpc.ts`, with `retryRead` from
`@opentab/registry`) asks again after such an error, and only then:

- retried: `UNAVAILABLE` (HTTP 429, 502, 503, 504), `DEADLINE_EXCEEDED`, `RESOURCE_EXHAUSTED`, a
  dropped or refused connection; never an answer (`NOT_FOUND` is an absent transaction, a failed
  view or check fails at once);
- waits of 0.25–0.5 s doubling up to 4–8 s, random within each range; at most 12 attempts and 60 s
  per read;
- every verify command has one deadline, `--timeout` seconds from the command's start (default
  60 s; from 0.1.4 for `verify tx`, `settlement`, `line`, `tab` and `receipts` too, which 0.1.3 left
  unbounded): no retry or wait starts past it, and a read still waiting then is abandoned and its
  gRPC call cancelled. The report of `verify demo`, `verify agents` and `verify attacks` shows
  `node reads retried: N` when there were retries;
- when retries run out: `opentab: node_unavailable: <read>: gave up after 12 attempts in 50.1 s; last
  error: Received HTTP status code 429 (UNAVAILABLE)` (exit 1). The kit only reads; run it again.

The same deadline bounds every HTTP request of these commands, and the time `verify agents` waits
between them:

- `verify line` and `verify tab` without `--tx` ask the indexer within 15 s or the time left,
  whichever is shorter;
- `verify demo` downloads its bundle once, within 20 s or the time left, whichever is shorter. When
  the download fails in transit, it says why and what to do, for example `opentab: bundle_unavailable:
  cannot download https://app.useopentab.com/evidence/latest.json: fetch failed (getaddrinfo ENOTFOUND
  app.useopentab.com); check the network connection, or pass --bundle <path-or-url>` (exit 1);
- `verify agents` asks again for a card after a timeout, a refused, dropped or unresolved connection,
  or HTTP 429 or 5xx: up to 4 attempts of up to 15 s each, with waits of 0.5–1 s doubling to 2–4 s
  (or the server's `Retry-After`, up to 10 s). A 404, a card over 64 KiB or a refused address is an
  answer and is never retried. The hosted check-badge is asked again on the same failures, and when
  its verdict only says that the service could not read the chain itself ("on-chain lookup failed"):
  up to 4 requests of up to 15 s each. Each attempt gets at most the time left, and a wait that would
  reach the deadline is not started. A card or verdict the deadline cut that way was not answered,
  so the agent is "not checked" with the last error, for example `not checked: card at https://…:
  TIMEOUT: no complete response within 9500 ms; out of time after 2 attempts in 25.0 s`. A card
  request whose 4 attempts, or whose own 60 s, ran out before the deadline fails its check; a
  check-badge request that ran out that way leaves the check "not checked" (above). A request that
  has not ended a quarter of a second after its own time limit is aborted and counted as a timeout.

So the deadline is hard (from 0.1.2; 0.1.1 gives up each read at the deadline
but can leave its gRPC call open for up to 30 s more): whatever the node or a host does (accepts the connection and never answers,
stops halfway through an answer, resets every connection, answers after the deadline), the command
reports and exits by `--timeout` plus one second. Anything still pending a second after the deadline
is abandoned: before the items (or in a one-subject command such as `verify tx`), the command fails
with `opentab: timeout: no result within the 60 s limit while <step>`; an item still running is reported `not checked: still running at the 60 s limit,
abandoned`. Items not started are "not checked" too, and so is an item one of whose node reads ran
out of time, or one of whose card fetches or check-badge requests the deadline cut (in `verify
agents`, the agent's CIS-8 signer read included; in `verify demo`, a pinned badge's card). A read
or request that got no answer in time proves nothing, so such an item is never a failed check. It
says which read or request it was, the report counts them (`not checked in time: 3 of 26`), and its
`checked in under 60 s` line fails with what to do, for example `61.0 s; 3 items not checked in
time: the node or a host was slow; run it again, or allow more time with --timeout 120` (twice the
limit it had). An answer still fails its item, even one that came after the deadline.

If the machine sleeps during a run (a laptop's lid closed), nothing runs until it wakes, and the reads
in flight then fail as out of time minutes later. The report says so, with `process paused: this
process did not run for 1054 s during the check (the machine slept, or the process was suspended)
…`, adding that what was in flight then ran out of time when something did, and so does an error
that ends the command before its items.

`init` checks the agent's hosted card with the same fetch and the same retries. It has no
`--timeout`, so a card host that cannot be reached halts it at `pending_hosting` after up to 60 s;
a 404 halts it at once.

LOCAL, 20 Nov 2026 (laptop, public node, read-only): 8 consecutive `verify demo --bundle
e2e/runs/<id>.json` runs over the four recorded bundles all passed in 3.8–26.6 s (as the report
measures it); three of them retried 36–68 reads. LOCAL, 26 Nov 2026 (a loaded laptop, public node,
read-only, default bundle and agent list): `verify demo` (26 items) and `verify agents` (7 agents),
four runs each (one alone, three with both started together), all passed: demo in 9.5–28.0 s,
agents in 5.4–21.9 s, with 0–12 node reads retried. So 60 s stays the default. Details: [docs/verify-kit.md](https://github.com/OoJae/opentab/blob/main/docs/verify-kit.md#when-the-node-is-busy).

## Run

```sh
pnpm --dir packages/cli opentab verify tx <hash>          # tsx src/bin.ts
pnpm --dir packages/cli exec vitest run
LIVE=1 pnpm --dir packages/cli exec vitest run test/live.test.ts   # read-only testnet
pnpm --dir packages/cli typecheck
```

## Build and publish

```sh
pnpm --dir packages/cli build      # dist/bin.js (tsx build/run.ts); `prepack` runs it too
pnpm --dir packages/cli publish    # prepublishOnly: build, then every test of this package
```

Publishing needs the npm account that owns `@useopentab/cli` and its two-factor code (`--otp`).
`prepublishOnly` also refuses a CHANGELOG.md whose entry for this version has no release date:
change the `## <version> (unreleased)` heading to the day's date, in the form `## 0.1.0 (25 Nov 2026)`, first.
`pnpm pack` does not check it, so date the entry before packing a tarball for `npm publish`.

`build/build.ts` bundles `src/bin.ts` with esbuild (already in the lockfile through tsx and Vite)
into `dist/bin.js`, with a `#!/usr/bin/env node` line, no source map and no minification. Each
`@opentab/*` package is bundled. Every other package stays an import. The build fails unless:

- `dependencies` lists exactly the packages the bundle imports;
- each of them is pinned to the version the workspace resolves;
- the output holds no absolute path of the machine that built it.

`build/build.test.ts` builds the bundle and runs it with plain `node`, so it resolves its imports
only from this package's own dependencies.

A tarball pins more than the direct dependencies. `prepack` (`tsx build/run.ts --pack`) writes
`npm-shrinkwrap.json` from the repository's `pnpm-lock.yaml` (`build/shrinkwrap.ts`): every
package npm installs for the CLI, transitive ones included (184 on 29 Nov 2026), at the version,
registry tarball and integrity the lockfile resolved, laid out as npm resolves modules. Installed
from the registry, which marks a version whose tarball holds a shrinkwrap (`_hasShrinkwrap`), npm
installs exactly that tree under the package, so `npx @useopentab/cli` runs the versions the tests
ran rather than a fresh resolve. A tarball installed from a file (`npm install ./x.tgz`) is not
marked, and npm then resolves afresh. On 29 Nov 2026 a 0.1.3 tarball with the shrinkwrap, served by
a local registry that marked it, installed all 184 packages at the locked versions
(`@concordium/rust-bindings` 4.0.1); from the file, npm resolved 11 of them to other versions. The
build fails when package.json and the lockfile disagree, and `build/build.test.ts` checks the tree
with `npm ls --package-lock-only` (offline).
`prepack` also puts a packed package.json in place, without the devDependencies (the `@opentab/*`
workspace packages bundled into `dist`, which pnpm would otherwise publish as `0.0.0` ranges) and
the scripts, and `postpack` puts the development one back (any later build does too, should a pack
stop half-way). `pnpm pack --dry-run` runs `prepack` but not `postpack`, so it leaves the packed
package.json in place: run `pnpm --dir packages/cli build` after it to put the development one back.

In this repository the package's `exports` point at the TypeScript source, for the workspace
(`e2e/*`, `apps/web`). `publishConfig.exports` replaces them with `./package.json` only. Only
`pnpm publish` or `pnpm pack` applies it and reads package.json again after `prepack`, so
`prepublishOnly` refuses `npm publish` in this directory. To publish with npm, pack with pnpm
first: `pnpm pack`, then `npm publish useopentab-cli-<version>.tgz`. `npm pack` also yields a
working CLI, but its manifest keeps the development `exports`.

**The MCP Registry.** `mcpName` in package.json (`io.github.OoJae/opentab`) and
[`server.json`](server.json) list the MCP proxy (`opentab mcp`) in the official MCP Registry
(registry.modelcontextprotocol.io). The registry only checks that the npm version server.json names
carries the same `mcpName`, so publish to npm first. Then start
[`mcp-registry.yml`](../../.github/workflows/mcp-registry.yml) by hand (`gh workflow run
mcp-registry.yml`): it checks npm, then publishes with GitHub OIDC, with no secret. A registry
version cannot change once published. `infra/test/workflows.test.ts` checks that server.json names
this package's version and `mcpName`, so a version bump changes both files.

A fresh checkout prints `Failed to create bin … packages/cli/dist/bin.js` warnings during
`pnpm install` for the workspace packages that depend on `opentab`, because `dist/` is built and
not committed. They are harmless. In development, run the source with
`pnpm --dir packages/cli opentab …`.

## Mocked vs live

Unit tests build a fully signed history (seller, line with attestation and anchors, tab, settlement,
receipts on two lanes, a default report the contract would accept) with the codec and real ed25519
signatures (EIP-191 secp256k1 ones for a buyer with an EVM key), served by a fake chain that also says which module the bureau ran, and tamper with it
to hit every failing check: signatures by other keys and terms, attestations and agreements for
another network or bureau included. `test/reportDefault.test.ts` replays the contract's own report
cases (a later cycle's report after a cure, evidence added to a Defaulted tab), the voucher window,
lane and cap rules, the report window and the seller's signed report; `test/moduleRef.test.ts` the module of each block against the deployment record; `test/evm.test.ts` lines that pin an EVM session key; `test/bundle.test.ts` and
`test/report.test.ts` the refusal and escaping of control and bidirectional characters. `test/expectations.test.ts` adds an openLine
refused with `Flagged`, settlements with and without `CapStepped`, and a DRP-1 anchor, each with the
ways it can fail. An injected flaky node client (HTTP 429,
deadline exceeded, NOT_FOUND, a failed view) tests the retries, the final `node_unavailable` error
and the `verify demo` deadline. `init` runs end to end against the onboarding
fake node with real key files. `test/agents.test.ts` runs `verify agents` over a fake registry, card
host and check-badge (a revoked agent, a wallet equal to or an alias of the owner, a swapped or
missing card, an invalid badge, a hosted check-badge that never answers (not checked), the time
limit, a card host that never answers in time on a fake clock), its registry reads over recorded testnet answers, and the check-badge client
over a fake fetch. `test/httpRetry.test.ts` proves the HTTP retries on a fake clock: what is retried,
the waits, and that no attempt or wait passes the deadline. `test/deadline.test.ts` holds both
commands to `--timeout` plus a second over real transports: the verify kit's reads through a web-sdk
gRPC client against a local HTTP/2 node that never answers, stops mid-answer, answers late or resets
every connection (every item "not checked", every stream reset at the deadline, no attempt after
it), the live environment against a node whose TLS handshake never completes, and the process entry,
which exits as soon as its output is out. `verify demo`'s default bundle is tested with a fake fetch,
offline included. `test/watch.test.ts` runs `watch` against a fake indexer on this machine (HTTP and
server-sent events): every page of the owner's lines, only the owner's events, a dropped stream
resumed after its last event, `--notify` pushes, `--json`, and the exit codes. `test/attacks.test.ts` runs `verify attacks` over the run's transactions (the
parameters and senders the real ones carry) and a fake bureau that answers each dry run in the order
contract.rs checks, from the state of the block named: every case at its block, the controls with
exactly the amount due, an answer that differs, the facts of today's block deciding the openTab
code, a transaction the node does not know, a fact that does not hold, the time limit, the table and
its escaping, and that its pinned transactions are the ones the committed run records list. The `LIVE=1` test (read-only) checks that the live `<13064,0>` config
view equals `docs/deployments/testnet.json`, that `verify tx` passes the S1/S2 spike transactions,
that `verify agents` passes against the testnet node, the hosted cards and the hosted
check-badge, and that `verify attacks` gets every expected answer.

## Needs testnet accounts, services or the domain

- `verify demo` with no `--bundle` reads `https://app.useopentab.com/evidence/latest.json` (the web
  app serves there the newest hosted record of `e2e/runs`, else the newest golden-path record), or
  the bundle at `OPENTAB_EVIDENCE_URL`.
- `verify agents` reads the testnet node, the agents' cards on `*.useopentab.com` and the hosted
  Agent Registry. The bundle schema is also exported as
  `opentab/bundle` (codec and zod only) inside this repository, which the web app's `/verify` page uses.
  Inside this repository too, `opentab/browser` exports `verifyAgent` (the six checks, over ports
  the caller gives) and `listedAgents`, which the web app's `/agents` and `/verify` pages run in the
  browser, and `@useopentab/cli/agents` exports the live reads of `verify agents` (registry reader,
  SSRF-safe card fetch, hosted check-badge), which the web server makes for them (`/agents.json`).
- `verify line`/`tab` without `--tx` need the indexer (`OPENTAB_INDEXER_URL`).
- `watch` reads the indexer (`OPENTAB_INDEXER_URL`, else `https://index.useopentab.com`) and its
  event stream.
- `tab settle` needs a live tab, keyd serving the line key, the buyer wallet's key export and the
  facilitator; `line close` and `init` need funded owners; `notary repair` needs the Notary API.

## Changes

See [CHANGELOG.md](https://github.com/OoJae/opentab/blob/main/packages/cli/CHANGELOG.md) (also in
the package).
