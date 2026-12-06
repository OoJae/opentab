# The verify kit

`opentab verify` re-checks what OpenTab claims from public chain data and signed bytes alone. It
decodes every parameter, event and message with `@opentab/codec`, recomputes hashes, verifies
ed25519 signatures, and reads `tab_bureau` views at the exact blocks involved. An indexer, when
configured, is only used to find transaction hashes; everything it points to is checked on chain.

```sh
opentab verify tx <hash>
opentab verify settlement <txHash>
opentab verify line <id> [--tx <openLine tx>]
opentab verify tab <id> [--tx <openTab tx>] [--settlement <hash>]...
opentab verify receipts <file> [--offline]
opentab verify demo [--bundle <path-or-url>]
opentab verify agents [--token <id>]
opentab verify attacks                # from CLI 0.1.5: requests the bureau must refuse, dry-run (below)
```

Add `--json` for machine-readable output. The exit code is 0 only when every check passed.

From a checkout, run it as `pnpm --dir packages/cli opentab verify …`. The CLI is also published on
npm as [`@useopentab/cli`](https://www.npmjs.com/package/@useopentab/cli) (command `opentab`), which
needs no checkout, only Node.js 22.19 or later:

```sh
npx @useopentab/cli verify demo --bundle https://app.useopentab.com/evidence/latest.json   # the latest run
npx @useopentab/cli verify demo --bundle <path-or-url of an opentab-evidence/v1 bundle>
npx @useopentab/cli verify tx <hash>
```

npm has 0.1.6 (published 6 Dec 2026: the MCP Registry name and `opentab mcp --aauth-provider`; its checks are 0.1.5's). 0.1.5 (6 Dec 2026) added `verify attacks` and `watch`; what 0.1.4 added is below. 0.1.3 (28 Nov 2026) checks the same things as 0.1.2, faster. 0.1.0 needs `--bundle` and has no `verify agents`. From 0.1.1,
`verify demo` alone reads the latest run, and:

```sh
opentab verify agents                # OpenTab's seven agents in the testnet Agent Registry
opentab verify agents --token <id>   # any agent: the same six checks
```

From 0.1.1, without `--bundle`, `verify demo` reads `OPENTAB_EVIDENCE_URL`, else
`<OPENTAB_PUBLIC_BASE_URL>/evidence/latest.json`, else `https://app.useopentab.com/evidence/latest.json`,
the bundle of OpenTab's latest recorded run that the web app serves. (0.1.1 to 0.1.3 read
`PUBLIC_BASE_URL`; from 0.1.4 the CLI reads only `OPENTAB_` variables.)

**This page describes 0.1.6**, on npm since 6 Dec 2026
([`packages/cli/CHANGELOG.md`](../packages/cli/CHANGELOG.md)): 0.1.4's checks, plus (from 0.1.5) `verify attacks`
([below](#from-any-terminal-opentab-verify-attacks)) and `watch`. What 0.1.4 adds to 0.1.3's checks:
the bureau module check of every bureau transaction ([below](#the-bureau-module)), the contract's
own rules for `reportDefault`, the settlement sender as a fact rather than a check, `verify demo`
refusing two lines that share an identity-proof anchor, `--timeout` on every verify command, and
a harder bundle download and bundle text ([Evidence bundle](#evidence-bundle-opentab-evidencev1),
[Trust](#trust)). Where 0.1.3 differs, this page says so.

## What each command checks

**settlement** (a `tab_bureau.settleTab`):

1. finalized, successful, a call to `settleTab` on this bureau;
2. the `CloseVoucherV1` names this network and bureau, and is signed by the line's pinned session key;
3. it logged `TabSettled` for the close's tab and cycle;
4. the attached amount equals `total − settled_total`, read from `tabOf` at the block before, and is positive;
5. exactly one transfer left the bureau in the transaction: that amount, to the tab's snapshot seller wallet;
6. after the block, the tab's settled total equals the close's total and the bureau holds 0 CCD;
7. `TabSettled.acked` equals whether the CloseAck signature verifies with the seller's key.

Who sent it is a fact, not a check (`sent by: the buyer wallet`, `the line owner` or `another
account`): the contract accepts a settleTab from any account, and the buyer's signed close and the
exact amount are what bind it. 0.1.3 failed any sender other than the buyer wallet or the line owner.

**line** (an `openLine`): `LineOpened(line_id, commitment)` with
`commitment = H(terms_hash ‖ H(ConsentAttestationV1))`; the terms name this network and bureau, are
sent by their owner, and pin the session key the line stores; the attestation is for the same owner
and terms and is signed by a key in the bureau's `attestors` (or `ciAttestors`, reported as a CI line)
at the block before; its CCDVRA and CCDVAA anchors are finalized `RegisterData` transactions from
the verifier's anchor account that decode as those anchor types and come before the line; `lineOf`
matches the terms and the tier. A CI line (attested by a `ciAttestors` key) whose `vra_tx` and
`vaa_tx` are both zero names no anchors: it is reported as "identity proof: none anchored" instead of
failing. Any other line, or a CI line that names anchors, still needs both.

The report names both anchors and says that their binding to the line is **attested, not
re-derived** (`identity proof binding`): the anchors hold only hashes, so the kit cannot recompute
that the identity proof is about this line's terms; it relies on the attestor's signature over the
attestation that names them. `verify demo` fails a bundle in which two lines name the same CCDVRA or
CCDVAA anchor, counting the bundle's `lines` entries and the lines its openLine transactions open
(a line checked both ways counts once). It cannot see reuse across bundles: that would need an
index of every line's anchors.

**tab** (an `openTab`): `TabOpened` for the tab, line and seller; `H(agreement)` is the tab's
`agreement_hash`; the buyer signed with the line's session key and the seller with the key the tab
snapshotted; `tabOf` has the agreed wallet, limit, cycle, grace and lanes; then each settlement.

**tx**: the transaction's calls, events (decoded for tab_bureau, CIS-8004 and CIS-8), transfers and
fee, plus the checks of its kind: registry calls must log their registry event (`setAgentWallet`
must set a wallet that is neither the owner nor an alias of the owner's account), `settleTab`,
`openLine` and `openTab` run the checks above, anchors must come from the anchor account, an exact
payment must be a CCD transfer. A transaction of kind `other` (a report anchor, for example) is
only checked to be finalized and successful, and the report says so (`kind checks: none`).

`reportDefault` is re-derived with the contract's own rules (`report_default` and `seller_key_for`
in `contracts/tab_bureau/src/contract.rs`; `proven_total` and `report_opens_at` in `rules.rs`):

- the evidence hash is H(the reported vouchers), and the tab was not Closed before the block;
- every voucher names this network, bureau and tab, is signed by the line's session key, and was
  issued between the tab's opening and the end of the reported cycle, both ends included (a voucher
  counts for every cycle from the opening on, so a later cycle's report may carry an earlier
  cycle's voucher);
- the vouchers are on strictly increasing lanes below the tab's lane count;
- proven = the sum, over the tab's lanes, of the larger of the recorded total and the voucher's
  acked total, capped at the settled total plus the limit; it must exceed both the settled total and
  what earlier reports proved, before the block;
- after the block the tab is Defaulted, with that reported total;
- the block came no earlier than the cycle's report window opened (cycle end + grace + settle
  window);
- a report sent by anyone but the seller's owner or wallet carries a `ReportV1` signed with the key
  the contract uses: the seller's current session key while the seller record still belongs to the
  tab's seller owner, else the key the tab snapshotted at openTab.

0.1.3 summed the vouchers alone, accepted only vouchers issued in the reported cycle (end
excluded), and only said whether a signed report was attached.

A DRP-1 anchor (`anchorDRP`, inferred from its payload) must be a `RegisterData` of exactly `"OTDRP1" ‖ <32-byte root>` from the anchor
account; the kit reports the root. Recomputing that root from the pack needs the pack and its key,
which only the claimant holds: that is `drp verify` (`services/drp`), not the verify kit.

The bureau's housekeeping and review calls are re-derived from their parameter and the views at
the block before and at the transaction's block (`src/verify/ops.ts`):

- `closeLine`: sent by the line's owner; `LineClosed` for the line; the line Closed after; the
  owner's standing key released exactly `line_limit - open_total` of the line after its due tabs
  closed. The kit reports the tabs it closed and those left open with a close request.
- `raiseLimit`: the LimitV1 names this network, bureau and the parameter's tab and had not expired
  at the block; the seller record of the tab's token is still the tab's seller owner's, and its
  pinned session key signed the LimitV1; the tab's limit went from below `new_limit` to exactly
  `new_limit` and the line's `open_total` rose by the same amount; the bureau logged no event
  (raiseLimit emits none).
- `pruneExpired`: for every key in the parameter, the record after the block is what the rule makes
  of the record before at the block's time (deleted, `flag_until` and `defaults_total` zeroed for a
  key with ladder steps or on-time cycles, or unchanged); no event.
- `clearFlag`: sent by the bureau's admin (the `config` view at the block before); `FlagCleared`
  with the parameter's evidence hash; the key not flagged after the block. `resolveDefault`: sent by
  the admin; `DefaultCured` for the tab, then `FlagCleared` with the evidence hash; the tab Defaulted
  before and Active after, cured at the block. The evidence hash is the SHA-256 of the operator's
  decision record (`docs/runbooks/review.md`); the record itself is not public.

The views at a block include the block's other transactions, so a same-block transaction that
touched the same records would make these checks fail; the bureau's history has none.

**Every bureau transaction** these commands check (settlement, line, tab, tx, and each item of
`verify demo`) is also checked to have run a module the kit pins: see
[The bureau module](#the-bureau-module).

**Expectations a bundle can add** (`transactions[].expect`, checked by `verify demo`):

- `rejectCode`: the transaction must have failed on chain. The kit checks that it is finalized and
  failed, that the call the node names as rejecting it is this kind's entrypoint on this bureau (or
  registry), and that the reject code is exactly this one (spec §3.11). For an `openLine` refused
  with `Flagged` (-7316) it also decodes the parameter (buyer token, owner, limit, tier) and checks
  that the line owner's standing key (for T1/T2 also the subject key) was flagged at the block before
  the transaction's block. Without `rejectCode`, a failed transaction fails `transaction succeeded`
  as before.
- `capStepped`: for a `settleTab`, `true` requires a `CapStepped` event for the settled tab's line,
  whose `k` equals the standing key's `k` after the block; `false` requires that the settlement
  logged no `CapStepped`.
- `drpRoot`: for an `anchorDRP`, the root the anchor must carry.
- `payeeAgent` (a token id): for an `exactPayment`, the CCD transfer must pay the registry
  agentWallet of that CIS-8004 agent as it was at the block before the payment (`agentOf` read at
  that block). A paid Notary repair names Notary's token, so the record shows the money went to the
  agent's registered wallet, which is what the facilitator required of `payTo`.
- `agentToken`, `agentUri`, `metadataHash`: for a `setAgentURI`, the `URIUpdated` event must name
  exactly this agent, URI and card hash.
- `badgeValid`: for a `setAgentURI`, whether the badge it pinned is valid. The kit reads the agent at
  the end of the transaction's block (`agentOf`: owner, agentWallet, the pinned URI and hash), fetches
  the card at that URI now (https only, SSRF-safe, retried) and recomputes the badge with the rules
  that mirror the hosted check-badge; valid also needs the card's agentWallet to be the registry's.
  The card is fetched at verify time: a pin stays checkable only while its host serves the bytes it
  pinned. The web app's `/verify` page takes its indexer's badge verdict instead, and only when that
  verdict is about this very pin (the agent's latest URI change is this transaction and the verdict
  is newer than its block), is the local recomputation's and names no agentWallet issue; otherwise
  it leaves the badge alone unchecked and still checks the pin. The indexer's verdict is as of its
  last check, so the page can show valid a badge whose card host has since stopped serving it, which
  `verify demo` fails.

The kit has no command-line flag for these expectations: they come from a bundle. `verify tx` on a
failed transaction without a bundle reports the failure.

**What the web app's `/verify` checks of a bundle.** Less than `verify demo`, and it says which part
for each record (`apps/web/README.md`). In the browser, with the kit's own code: each transaction
against the indexer's decoded events and values; the expectations above that only a node can
answer, against the node; each line of `lines` with `verifyLine` against the node, so each
attestation's signature and attestor and its anchors; and, when the bundle carries receipt logs,
every voucher and receipt under the receipt rules with its signature verified (at most 2,000 signed
messages a record, a chunk at a time; the rest are counted and left to `verify demo`). The CI
golden-path records and the hosted records from 28 Nov 2026 on carry receipt logs (the 28 Nov
records hold the 400-call burst's); the hosted records of 25 and 26 Nov 2026, the repair records
and the CI contract-operation records carry none, so the page checks no voucher or receipt of
theirs. The page also checks, on the node, that the registries run the module refs the kit pins
(again once a passed check is 60 s old; a changed registry fails the agent and line checks rather
than leaving them unchecked), and, for each bureau transaction and line, that the bureau ran the
module `docs/deployments/testnet.json` lists for that block. It sums the transaction rows and gives one verdict for the whole
record: the worst of the rows, the signatures, the receipt logs, the lines, the node checks and
whether the record names the deployed bureau. Left to `verify demo`: each tab's agreement, each
settlement's close voucher, transfer and the bureau's balance after it, each default report's
vouchers, the registry events and the views around the bureau's housekeeping and review calls.

**receipts**: see the receipt log below.

**demo**: everything in an evidence bundle, 8 checks at a time, within 60 seconds by default
(`--timeout`, counted from the command's start); items not checked in time are reported "not
checked", and the command ends by the deadline plus a second at the latest. Node reads that hit a
rate limit or a slow spell are retried within that time (below).

**agents**: OpenTab's own agents, as listed in
[`docs/deployments/testnet.json`](deployments/testnet.json) (`agents`: Scout 1492, Meter 1494,
Notary 1495, Bureau 1496, and the STAGED demo agents Lapse-1 1497, Lapse-2 1498 and Lapse-3 1513;
the published CLI carries the list). For each one:

1. `agentOf(token)` on the testnet CIS-8004 registry `<12802,0>` finds it. The kit first checks that
   both registries (`<12802,0>` and CIS-8 `<12801,0>`) run the module refs it pins;
2. its status is Active;
3. its agentWallet is set, and is neither its owner nor an alias of the owner's account;
4. the card served at its on-chain `agent_uri` (fetched over https with the SSRF-safe fetch of
   `@opentab/registry`) hashes, with SHA-256, to its on-chain `metadata_hash`;
5. the hosted check-badge,
   `https://agent-registry-mcp.concordium.com/v1/check-badge/<badge>?network=testnet`, answers
   `badge_valid: true` for that badge (an answer about another network or agent is refused);
6. the pinned card's signature, when it carries one (spec §2.12), verifies: a JWS by an ed25519
   key that CIS-8 `<12801,0>` binds, Active, to the agent's owner. An agent listed with
   `cardSigned: true` fails an unsigned card.

With `--token <id>`, the same six checks run on that one agent instead, any agent in the registry
(an external team's, after `opentab init`; its card need not be signed, but a signature it carries
is checked); its card is fetched from whatever `agent_uri` the chain names, through the same
SSRF-safe fetch.

Checks 1 to 4 and 6 come from the chain and the card alone; check 5 is the Concordium Agent Registry's own
verdict, reported next to them. When that service never answers (failures in transit, or HTTP 429
or 5xx until its retries end), 0.1.4 reports check 5 as `not checked` and decides the agent on its
other checks, and the summary counts those agents; 0.1.3 failed every agent then. A verdict the
service does give, `badge_valid: false` included, still decides the check. Every agent is checked
even when another fails, 3 at a time, within `--timeout` (default 60 s) from the command's start,
with node reads, card fetches and check-badge requests retried as below.

The web app runs the same six checks for OpenTab's agents on `/verify` and `/agents`, with the
CLI's own `verifyAgent` in the browser: the registry is read from the node there, the card is hashed
and its signature verified there. Three reads are made by the web app's server, and the page takes
them on its word: the card bytes, because an `agent_uri` may name any origin while the page's
Content-Security-Policy lets it connect only to its own services and the node, so the server fetches
cards with the CLI's SSRF-safe fetch; and the CIS-8 registrations and the hosted check-badge's
verdict, because the CLI's code for those reads runs only in Node. Each check says where it was read
(`apps/web/README.md`).

## When the node is busy

By default the kit reads the public testnet node, which rate-limits (HTTP 429, which gRPC reports as
`UNAVAILABLE: Received HTTP status code 429`) and has slow spells (`DEADLINE_EXCEEDED`, often
"Waiting for LB pick"). Every chain read the kit makes retries those errors, and only those:

- **Retried**: `UNAVAILABLE` (HTTP 429, 502, 503, 504 included), `DEADLINE_EXCEEDED`,
  `RESOURCE_EXHAUSTED`, a reset, refused or dropped connection.
- **Never retried**: an answer. A transaction the node does not know (`NOT_FOUND`) is reported as
  absent; a failed view, a failed check and every other error fail at once.
- **Waits**: 0.25–0.5 s before the second attempt, doubling up to 4–8 s (random within each range,
  so the 8 checks of `verify demo` do not retry in step); at most 12 attempts and 60 s per read. Each
  attempt also has the client's 30 s gRPC deadline.
- **Every verify command** (from 0.1.4; in 0.1.3 only `verify demo` and `verify agents`): one
  deadline for the whole command, `--timeout` seconds (default 60) from its start. For `verify tx`,
  `settlement`, `line`, `tab` and `receipts` it bounds every node read, the indexer lookup (within
  15 s or the time left, whichever is shorter) and any download, and the command ends by the
  deadline plus one second. For `verify demo` and `verify agents` it covers the node reads, the
  bundle download, the genesis check, the card fetches (a pinned badge's card in `verify demo`
  included) and the check-badge requests. No retry or wait
  starts past it; a read still waiting at the deadline is abandoned and its gRPC call cancelled
  (the node sees the stream reset, rather than held open until the client's own 30 s deadline).
  When reads were retried, the report says how many (`node reads retried: N`).
- **A hard deadline** (from CLI 0.1.2, published 27 Nov 2026): anything still pending a second after the deadline (a request that ignored
  its own time limit, a step stuck on something else) is abandoned, so the command reports and exits
  by `--timeout` plus one second, whatever the node or a host does: accept the connection and never
  answer, stop halfway through an answer, reset every connection, or answer after the deadline (each
  is tested against a local server, `packages/cli/test/deadline.test.ts`). Before the items, the
  command fails with `opentab: timeout: no result within the 60 s limit while <step>`. Reported
  "not checked", never as a failed check: items not started; items one of whose node reads ran out
  of time, or one of whose card fetches or check-badge requests the deadline cut (in `verify
  agents`, the CIS-8 read of the card's signer included; in `verify demo`, a pinned badge's card);
  and items abandoned. Each says which read or request it was; the report counts them (`not checked
  in time: 3 of 26`) and its `checked in under 60 s` line says to run it again, or to allow twice
  the time (`--timeout 120`). An answer still fails its item, even one that came after the
  deadline.
- **A machine that sleeps mid-run** (a laptop's lid closed) runs nothing until it wakes, and the
  reads in flight then fail as out of time minutes later. The report says so (`process paused: this
  process did not run for 1054 s during the check (the machine slept, or the process was
  suspended) …`, adding that what was in flight then ran out of time when something did), as does
  an error that ends the command before its items.
- **HTTP**: `verify demo` downloads its bundle once, within 20 s or the time left; offline, it says
  so (`bundle_unavailable`, with the cause, such as `getaddrinfo ENOTFOUND`). From 0.1.4 it follows
  at most five redirects, by hand: an https URL may redirect only to https, and never to this machine
  (`localhost`, `127.0.0.0/8`, `[::1]`, `0.0.0.0`) unless the URL it started from is on this machine
  too. The body is read as it streams and refused once it passes 16 MiB, whatever size it declared. `verify agents` asks
  again for a card after a timeout, a refused, dropped or unresolved connection, or HTTP 429 or 5xx
  (up to 4 attempts of up to 15 s, waits of 0.5–1 s, 1–2 s and 2–4 s, or the server's `Retry-After`
  up to 10 s); a 404, a card over 64 KiB or a refused address is an answer and fails at once. The
  hosted check-badge is asked again on the same failures, and when its verdict only says the service
  could not read the chain itself ("on-chain lookup failed"), up to 4 requests. Each attempt gets at
  most the time left before the deadline, and no wait reaches it; one that has not ended a quarter
  of a second after its time limit is aborted and counted as a timeout. A card or verdict that the
  deadline cut leaves its agent "not checked" (above); one whose 4 attempts, or whose own 60 s, ran
  out before the deadline fails its check.
- **Final error**: when the retries run out, the read fails with `node_unavailable`, naming the read,
  the attempts, the time and the last error, for example
  `opentab: node_unavailable: getConsensusStatus: gave up after 12 attempts in 50.1 s; last error: Received HTTP status code 429 (UNAVAILABLE)`
  (exit code 1). Inside `verify demo` the item that needed the read fails with that text (or is
  "not checked" with it, when the read ran out of time). The kit only reads, so running it again
  later is safe.

How long it takes (LOCAL, 20 Nov 2026: a laptop, the public testnet node, read-only): eight
consecutive runs of `opentab verify demo --bundle e2e/runs/<id>.json`, cycling through the four
recorded bundles (23–26 items each), all passed, in 3.8–26.6 s as the report measures it (starting
the process adds a few seconds). Three of them retried 36–68 reads. With at most 6 attempts per read,
3 of 8 consecutive runs had still failed with `node_unavailable` after about 15 s of HTTP 429s, so
the limit is 12 attempts within the 60 s budget.

LOCAL, 26 Nov 2026 (a loaded laptop, the public testnet node, read-only, the default bundle of 26
items and the 7 listed agents): four runs of each command, one alone and three with both commands
started together, all passed. As the report measures it, `verify demo` took 12.2 s alone and 28.0,
9.5 and 25.1 s together (0–12 reads retried), and `verify agents` 10.8 s alone and 5.4, 5.4 and
21.9 s together (0–9 retried); starting the process from source added about a second. With `--timeout 3`, `verify agents` reported
all 7 agents "not checked" at 3.0 s, and its process exited 3.7 s after it was started; with
`--timeout 4`, `verify demo` spent 3.6 s downloading its bundle and loading the node client, failed
its genesis read with `node_unavailable` at the deadline, and its process exited 5.0 s after it was
started. The default stays 60 s; `--timeout 120` is for a node in a slow spell.

## Evidence bundle (`opentab-evidence/v1`)

An end-to-end run writes this JSON to `e2e/runs/<id>.json`, and the web app publishes it. Two kinds
of record are committed there:

- the CI golden path's (`<date>-golden-path-[extended-]<HHMMSS>Z`, `run.ci = true`), written by
  `e2e/testnet/golden-path.ts`, with receipt logs;
- the hosted agents' activity (`<date>-hosted-<HHMMSS>Z`, `run.ci = false`, a label that starts
  "HOSTED (not CI)"), built after the fact from transaction hashes by
  `pnpm exec tsx scripts/evidence/hosted-bundle.ts <spec.json>` (for example
  `scripts/evidence/hosted-2026-11-25.json`). It reads testnet only: each listed transaction, the
  CCDVRA/CCDVAA anchors its openLine names, and `tabOf`/`lineOf`; it refuses a line opened with the
  CI attestor, and states the calls each settlement proved only while a tab's settlements chain from
  zero. It holds receipt logs only when its spec names them (the 28 Nov records hold the 400-call
  burst's), and `verify demo` re-checks them.

`<OPENTAB_PUBLIC_BASE_URL>/evidence/latest.json` serves the newest hosted record, else the newest
golden-path default record. The schema is `evidenceBundleSchema` in `packages/cli/src/bundle.ts`; it
is parsed strictly (unknown fields are refused), at most 16 MiB. From 0.1.4 it also refuses control
characters (C0, DEL, C1), line and paragraph separators and bidirectional controls in every
free-text field, and every report and error prints such characters escaped (ESC as `\u001b`), so a
crafted label cannot move the cursor or reorder what the report shows.

```json
{
  "format": "opentab-evidence/v1",
  "network": "testnet",
  "genesis": "4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796",
  "bureau": "<13064,0>",
  "generatedAt": "2026-11-28T10:00:00.000Z",
  "run": { "id": "golden-path-2026-11-28", "label": "golden path", "ci": false },
  "transactions": [
    { "hash": "<64 hex>", "kind": "registerAgent", "label": "Meter registered", "expect": { "sender": "<owner>" } },
    { "hash": "<64 hex>", "kind": "settleTab", "expect": { "tabId": "7", "amountMicroCcd": "8000000" } }
  ],
  "lines": [{ "lineId": "3", "openTx": "<64 hex>" }],
  "tabs": [{ "tabId": "7", "openTx": "<64 hex>", "settlements": ["<64 hex>"] }],
  "receipts": [ { "format": "opentab-receipts/v1", "...": "see below" } ]
}
```

| Field | Rules |
|---|---|
| `genesis` | must be the testnet genesis |
| `bureau` | `<index,subindex>`; must be the bureau the CLI is configured for |
| `run.ci` | true for runs that use the flagged CI attestor (their lines, tabs and settlements are left out of the indexer's usage metrics; their sponsored transactions are counted, as CI's part of ours); false for hosted records |
| `run.partial` | optional `{ stoppedIn, reason }` (at most 64 and 256 characters): the record of a run that stopped before it finished, listing every transaction that went out until then (`e2e/testnet/contract-ops.ts` writes `<id>-partial.json`). `verify demo` checks each item, then fails the record with `run finished (not a partial record)`; the web app's /verify labels it PARTIAL and fails it as a whole the same way |
| `transactions[].hash` | 64 lowercase hex digits; at most 5000 entries |
| `transactions[].kind` | `deployModule`, `initContract`, `registerAgent`, `setAgentWallet`, `setAgentURI`, `registerExternalKey`, `registerSeller`, `openLine`, `openTab`, `settleTab`, `reportDefault`, `closeTab`, `closeLine`, `raiseLimit`, `pruneExpired`, `clearFlag`, `resolveDefault`, `anchorVRA`, `anchorVAA`, `anchorDRP`, `exactPayment`, `other` |
| `transactions[].expect` | optional: `sender` (base58), `tabId`, `lineId`, `amountMicroCcd` (decimal strings); `rejectCode` (an integer in i32 range), `capStepped` (boolean), `drpRoot` (64 lowercase hex digits), `payeeAgent` and `agentToken` (decimal token ids), `agentUri` (at most 2048 characters), `metadataHash` (64 lowercase hex digits), `badgeValid` (boolean), as described above. `amountMicroCcd` is compared with the CCD attached to the call of `kind` itself (the bureau or registry entrypoint, not a nested registry read listed before it) or, for `exactPayment`, the transfer |
| `lines[]`, `tabs[]` | the opening transaction of each line and tab; a tab lists its settlement transactions |
| `receipts[]` | receipt logs (below), at most 256 |

Amounts and ids are decimal strings; hashes and bytes lowercase hex.

## Receipt log (`opentab-receipts/v1`)

One tab's metered calls, as a buyer or seller kept them (`receiptLogSchema`):

```json
{
  "format": "opentab-receipts/v1",
  "genesis": "4221332d…f796",
  "bureau": "<13064,0>",
  "tabId": "7",
  "buyerKey": "<the line's session public key, hex: 32 bytes (ed25519) or 33 (compressed secp256k1)>",
  "buyerKeyId": "<serialize(ExternalKeyId) of the line's session key, hex: required for an EVM key>",
  "sellerKey": "<32-byte seller session public key, hex>",
  "calls": [
    {
      "voucher": "<VoucherV1 signed bytes (tag ‖ body), hex>",
      "voucherSig": "<64 bytes hex>",
      "receipt": "<ReceiptV1 signed bytes (tag ‖ body), hex>",
      "receiptSig": "<64 bytes hex>",
      "request": { "method": "POST", "pathAndQuery": "/v1/agents", "bodyHex": "<request body hex>" },
      "responseSha256": "<SHA-256 of the response body, hex>"
    }
  ]
}
```

`request` and `responseSha256` are optional; when present, `request_hash` and `response_hash` are
recomputed. `buyerKeyId` is optional for an ed25519 line and required for an EVM line (spec §1.2:
namespace `eip155:<chain id>`, key type `secp256k1-compressed`); it must be a buyer session key
whose public key is `buyerKey`. Its scheme is how the vouchers verify (spec §2.0): ed25519, or
EIP-191 `personal_sign` over the voucher's bytes for an EVM key. Checks per call: both messages
decode and name the log's network, bureau and tab; the voucher signature verifies with `buyerKey`
in that scheme and the receipt's with `sellerKey` (ed25519 always); the receipt answers
the voucher (`voucher_hash` = its commitment id, same lane and seq); `charged ≤ max_price`;
`charged_cumulative = acked_cumulative + charged`. Per lane: seqs run 1, 2, 3… without gaps or
repeats; each voucher's `acked_cumulative` is the previous receipt's cumulative (0 first) and its
`prev_receipt_hash` is the previous receipt's hash (32 zero bytes first). Unless `--offline`:
`buyerKey` (and `buyerKeyId`, when the log names it) is the line's pinned session key, `sellerKey`
is the tab's seller key, and every lane's
settled record on chain is covered by the receipts.

A call paid over MCP (spec §4.1) is logged as the request its voucher binds: `POST
/mcp/tools/<name>` with the JCS of the tool's arguments as `bodyHex`, so the same `request_hash`
check shows it was a tool call (no HTTP route serves that path). The CI golden path's tab B has
such calls next to HTTP ones in one log (e2e/testnet/README.md, "A2A and MCP on the default path").

## The bureau module

Since 6 Dec 2026 the `tab_bureau` instance `<13064,0>` runs module
`ab406c91f7f46490222bea01101c9d0cc7185f01052bf08499300f263907d96d`, a verifiable build whose build info
names its source archive's URL. It adds EVM (secp256k1) buyer session keys (spec draft 0.8) and changes
no stored layout. Deployment
[`799c2627…48bc`](https://ccdexplorer.io/testnet/transaction/799c2627fff742c6d04aab6d4090779c42102d053365a99b292de8464afc48bc)
put it on chain and upgrade
[`e6da637e…46df`](https://ccdexplorer.io/testnet/transaction/e6da637e4bfa63af83b72df05e49c77fffcdf76bd3aa074273cfa3b0537a46df)
(block 51735732) installed it, keeping the address and the state: all 134 views returned the same bytes
after the upgrade as before it. [`docs/deployments/verifiable-build.json`](deployments/verifiable-build.json)
has the build details, and [`docs/deployments/testnet.json`](deployments/testnet.json) every module ref and
upgrade transaction.

Before it, from 26 Nov 2026, the instance ran
`1d75944dfd9882a0b8f3b6106f1718529b6ad5164ad5c53c5d883f7fe2730ab0`, installed by upgrade
[`0bb87cb3…aa85`](https://ccdexplorer.io/testnet/transaction/0bb87cb34bc5b068ad46a05d187b23ec33e23b1ebdf0a9a20583c23e11deaa85).
That is the module of 20 Nov, `0e9c412788dad6453cf8b0a366e07c977608da2b6b3b780d229b38a6c6671229`, with
`cargo concordium edit-build-info --source-link` applied: every Wasm section except the build info is
byte-identical, and all 110 views returned the same bytes after that upgrade as before it. Upgrade
[`e2ddc385…f1c9`](https://ccdexplorer.io/testnet/transaction/e2ddc3854bb3fe2f8385f375a74de1afbe21ff188215e760b8bced65cf9bf1c9)
had installed the 20 Nov module. Before that the instance ran
`cca64e76e757abc08a8b24c8f481a5a43253f4478ae04942457ea13fc421a93d`, a host build with no build info, so it
cannot be checked as a verifiable build.
The transactions of the 19 Nov run records ran on that module. The first golden path on a verifiable
build is [`2026-11-20-golden-path-003024Z`](../e2e/runs/2026-11-20-golden-path-003024Z.json) (CI). Every
bureau transaction that run sent finalized after the upgrade block; it also reuses the CI sellers'
registrations and line 0, which were sent on 19 Nov on the previous module.
[`docs/deployments/verifiable-build-v1.json`](deployments/verifiable-build-v1.json) has the details of the
26 Nov build (and of the 20 Nov one, the same build without its source link).

The module embeds its build image (`concordium/verifiable-sc-wasm32v1:1@sha256:c839542a…5e78`), its build
command and the SHA-256 of its source archive (`62205ae9…8d81`; `ace1ed25…9723` for the 26 Nov build).
Given the module bytes and that archive, cargo-concordium rebuilds the module in the image and compares
the result.

The module also embeds a source link,
`https://github.com/OoJae/opentab/releases/download/tab_bureau-v2/tab_bureau.wasm.v1.tar`. The source
archive (`tab_bureau.wasm.v1.tar`), the module the bureau runs (`tab_bureau-sourcelink.wasm.v1`), the
same build without the link (`tab_bureau.wasm.v1`, never deployed) and their `SHA256SUMS` are attached to
the GitHub release [`tab_bureau-v2`](https://github.com/OoJae/opentab/releases/tag/tab_bureau-v2); the
26 Nov build's files are in [`tab_bureau-v1`](https://github.com/OoJae/opentab/releases/tag/tab_bureau-v1).
The repository and its releases are public (since 6 Dec 2026), so anyone can download them. With the
files in one directory:

```sh
shasum -a 256 -c SHA256SUMS
cargo concordium verify-build --module tab_bureau-sourcelink.wasm.v1 --source tab_bureau.wasm.v1.tar
```

`verify-build` prints "Source and module match." The module alone is also enough:
`cargo concordium verify-build --module tab_bureau-sourcelink.wasm.v1` downloads the archive from the
link in its build info (checked on 6 Dec 2026, for this module and the 26 Nov one). CCDExplorer
checked both modules while the repository was still private, got a 404 for the link and shows them
as "Unverifiable"; that status is CCDExplorer's to refresh. Then check that the module is the
one the instance runs: the module reference is the SHA-256 of `tab_bureau-sourcelink.wasm.v1`, and
`getInstanceInfo` for `<13064,0>` returns `ab406c91…d96d`.

The verify kit (from 0.1.4) runs this check for every bureau transaction it verifies. It reads, from
the node, the module `<13064,0>` held at the end of the block before the transaction and at the end
of the transaction's block, and fails the transaction (`the bureau ran a pinned module in this
block`) unless each is the module `docs/deployments/testnet.json` lists for that block
(`TESTNET_BUREAU_HISTORY` in `packages/cli/src/verify/moduleHistory.ts`). The record lists the
module the instance was created with and each upgrade (`upgrades`: from, to, `upgradeTx`); the kit
reads each upgrade transaction from the node to place it at its block, and a recorded upgrade that
is missing, failed or names another module fails the check. Today that is `cca64e76…a93d` from 18
to 20 Nov 2026, `0e9c4127…1229` from 20 to 26 Nov 2026, `1d75944d…0ab0` from 26 Nov to 6 Dec 2026 and
`ab406c91…d96d` since 6 Dec 2026. So a
module the instance ran at some other time is not taken for a block it did not run in. Both blocks
matter because the kit reads the bureau's views at both, and a view answers with whatever code the
instance holds. After an upgrade, the kit checks the new module's transactions only once the record
lists the upgrade (commit `docs/deployments/testnet.json` at once, runbook
[`bureau-upgrade.md`](runbooks/bureau-upgrade.md) step 7). With `OPENTAB_BUREAU` set to another
instance the check is left out. The web app's `/verify` runs the same check per transaction and
line. 0.1.3 does not run it.

## Rejection dry-runs

`e2e/testnet/test/rejections.live.test.ts` checks that `<13064,0>` refuses what it must, with the
exact reject codes of `contracts/tab_bureau/src/errors.rs` (the test reads them from that file). Each
check is a gRPC `invokeContract` (InvokeInstance): the node runs the call against the state of one
block and keeps nothing. No account key signs and nothing is sent. The parameters are built with
`@opentab/codec` from public data: line 0, sellers 1311 and 1312 and agent 1307
([`testnet-ci.json`](deployments/testnet-ci.json)), and the public transactions of the CI run
[`2026-11-20-golden-path-003024Z`](../e2e/runs/2026-11-20-golden-path-003024Z.json). Where a
signature is needed, the test uses a throwaway key that is on no allow-list, an all-zero signature,
or a signature already public on chain. It is skipped unless `LIVE=1`:

```sh
pnpm --dir e2e/testnet test:live
```

The checks that need an Active tab or a flagged owner run at blocks of that run, whose tabs are
Closed now. All of them come after the upgrade to the verifiable build (height 51037877), so they
run the current module. The state of the CI line and its owner at the last finalized block changes
(line 0 runs out on 19 Dec 2026, and a nightly that stops after its default leaves a Defaulted tab
and `CI_OWNER` flagged for the next 24 hours, as tab 50 did on 29 Nov 2026). So the test reads that state first and derives the code
an `openTab` with bad signatures must get, in the contract's order: NotFound, LineNotActive,
Expired, Flagged, then BadSignature (`e2e/testnet/src/liveFacts.ts`). The table below is the run of
20 Nov 2026, when the answer was BadSignature.

Results (LOCAL, 20 Nov 2026: a developer machine, the public testnet node, read-only): 33 dry-runs,
all answered as expected.

| Answer | Dry-run | Block |
|---|---|---|
| -7300 ParseParams | `closeTab` parameter with a trailing byte | L |
| -7301 Unauthorized | `clearFlag` by an account that is not the admin; `reportDefault` by a non-seller without a `ReportV1` signature | L; R |
| -7302 WrongDomain | `openLine` terms for `<13064,1>`; a voucher of another tab in `reportDefault` | L; R |
| -7303 Expired | fresh `openLine` terms past their expiry; line 0's own `openLine` parameter sent again | L |
| -7304 Replay | tab 10's signed `TabAgreementV1` sent again before its expiry | A |
| -7307 AgentNotActive | `openLine` for an agent token that does not exist | L |
| -7308 NotAgentOwner | `openLine` for agent 1307 sent by its wallet, not its owner; `registerSeller` of 1311 sent by an account that does not own it | L |
| -7310 KeyNotBound | `openLine` whose `session_key_hash` is not the hash of the pinned key | L |
| -7311 BadSignature | `openTab` on line 0 with signatures that do not verify; a voucher whose signature does not verify | L; R |
| -7312 UnknownAttestor | `openLine` by the owner, attestation signed by a throwaway key | L |
| -7316 Flagged | `openTab` on line 0 while its owner was flagged | R |
| -7318 SellerPolicy | `registerSeller` of 1311 by its owner with `min_cycle_ms = 0` | L |
| -7321 CycleOutOfRange | a voucher issued after the reported cycle | R |
| -7322 LaneOutOfRange | a voucher on a lane the tab does not have | R |
| -7325 AmountMismatch | tab 10's real signed close with the amount due ± 1 µCCD (the same close with exactly the amount due succeeds); the same close again after it settled | S−1; S |
| -7326 TooEarly | `reportDefault` of tab 10, cycle 0, right after it opened | A |
| -7327 NoDebt | `reportDefault` of tab 11 with no vouchers | R |
| -7328 TabNotActive | `closeTab` of Closed tab 10 by its seller wallet | L |
| -7330 NonZeroAmount | `closeTab` with 1 µCCD attached | L |
| -7333 NotFound | `openTab` on a line, and `closeTab` of a tab, that do not exist | L |
| check_spend NoGo(9) OverLimit | tab 10 at `settled_total + limit + 1` (Go at `settled_total + limit`) | A |
| check_spend NoGo(4) OwnerDefaulted | tab 10 while its owner was flagged | R |
| check_spend NoGo(1) TabNotActive | Defaulted tab 11 | R |

Blocks: **L** the last finalized block when the test started (height 51041604, `a2df8a95…e2a8`);
**A** the end of the block of `openTab` 10
([`6730e815…ad06`](https://ccdexplorer.io/testnet/transaction/6730e815aa2517c53e4004d76bedb866af3f1f9317f630fb957e95c7a5a3ad06),
height 51038040); **S−1** and **S** the blocks before and of `settleTab` 10
([`346aba03…a286`](https://ccdexplorer.io/testnet/transaction/346aba03b76d859c60379e2e6bc055b47cd8c64861031a50949519b53d67a286),
heights 51038047 and 51038048); **R** the end of the block of `reportDefault` 11
([`b686a1bb…5d91`](https://ccdexplorer.io/testnet/transaction/b686a1bb0bfab6725f5dba989c0e49d3fa92ca685d5cf970d74d489158465d91),
height 51038394), when the owner `CI_OWNER` was flagged.

Not covered by a dry-run without keys:

- **-7320 OverLimit.** Every path to it comes after a signature check: by an allow-listed attestor
  (`openLine`), by the line's buyer key and the seller key (`openTab`), or by the seller key
  (`raiseLimit`). The read-only side of the limit is the check_spend NoGo(9) above.
- **-7304 Replay of line terms.** Line 0's terms expired 15 minutes after the setup made them, and
  `openLine` checks expiry before replay, so the replayed terms answer Expired. Line 0 was opened
  on the previous module, so its own block is not used. Replay itself is shown with an agreement,
  at the block where it was used.
- **Checks that come after a signature by a key we do not hold:** -7317 UnknownSeller, -7319
  DailyBudget, -7332 SameOwner and -7335 WalletChanged (`openTab`), and -7323 LaneRegressed and
  -7324 TotalMismatch (`settleTab`).
- **States that do not exist on chain:** -7309 NoAgentWallet, and -7313 to -7315 (no available
  account fails the identity policy). -7329 LineNotActive had no Closed line to run against on
  20 Nov. Lines 2 and 7 are Closed now; the kill-switch run shows a seller's gate refusing a new tab
  on line 7 (`line_not_active`) and open tab 64 refused `tab_not_active`
  (`e2e/runs/2026-12-06-kill-switch-165316Z.md`).
- **Outcomes that cannot occur on chain:** -7305 RegistryChanged and -7306 RegistryParse (the pinned
  registries have not changed), -7331 TransferFailed and -7334 Overflow. The CI tests in
  `contracts/tab_bureau` and `contracts/tab_bureau_props` cover them.

### From any terminal: `opentab verify attacks`

The CLI runs the same dry runs, and one more, without a checkout (from 0.1.5):

```sh
npx @useopentab/cli verify attacks
```

It needs no repository file at runtime. It starts from five public transactions built into the
package (line 0's openLine, tab 10's openTab and settleTab and tab 11's reportDefault of
`2026-11-20-golden-path-003024Z`, and the rejected openLine below) and reads the rest from the
chain: the owner, agent, session key and agent wallet from line 0's openLine and tab 10's openTab,
the seller's owner and key from `sellerOf` at the last finalized block, and the views each block's
cases depend on. Those facts are checked and printed before the cases (tab 10 Active at A; the owner
flagged at R; the state of line 0 at L, which decides the openTab answer as above). The 35th case
replays the rejected openLine below at the block before it, which must answer -7316 Flagged as the
transaction did. At a past block the node runs the module the bureau ran then; the report names it
per block (`0e9c4127…1229` at A, S−1, S and R). The cases, their codes and a sample run:
[`packages/cli/README.md`](../packages/cli/README.md#try-to-break-it-verify-attacks).

### A rejection sent on chain

The golden path's `rejected-open-line` leg (`e2e/testnet/README.md`) sends one rejection instead of
dry-running it: on 20 Nov 2026, while CI_OWNER was flagged, `openLine` for its second agent (token
1318) finalized rejected with -7316 `Flagged`
([`fe4a699d…929d`](https://ccdexplorer.io/testnet/transaction/fe4a699d9ccde74a08088ee3bf2ca791932595a947b57ab381ca45869d8d929d),
run [`2026-11-20-golden-path-extended-082242Z`](../e2e/runs/2026-11-20-golden-path-extended-082242Z.json)).
The bundle lists it as `openLine` with `expect.rejectCode = -7316`, and `verify demo` checks the
rejection as described above. A rejected transaction still pays for the energy it used: 3,180 NRG,
23.450249 CCD, paid by CI_OWNER.

## Trust

The kit trusts the Concordium node it reads (`OPENTAB_GRPC_HOST`, the public testnet node by
default) and the `@opentab/codec` decoders. It does not trust the bundle, the indexer or any
service: a bundle only says which transactions to look at and what they should be. The default
bundle URL is a convenience for the same reason: a bundle that claims something the chain does not
show fails. `verify agents` reports the hosted check-badge's verdict as one check among the chain's
own. The agent list says which tokens are OpenTab's, with their names, roles, `staged` labels and
`cardSigned` flags (`cardSigned` makes check 6 strict); everything else about each agent is read on
chain or from the card the chain pins.

A bundle's own words are claims, and 0.1.4 prints them as such: the run's label as `evidence bundle
<id> (claimed: …)`, its time as `generated (claimed)` and each transaction's label as `tx <hash>
(claimed: …)`. Nothing checks them, nor the counts, timings or nonces they state; only what the
checks re-derive from the chain is evidence. The kit also trusts its pinned list of bureau modules
([The bureau module](#the-bureau-module)) and of registry module refs.
