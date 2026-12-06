# e2e/local

The OpenTab loop in one process, with real code everywhere except the chain:

- two keyd daemons (buyer keys, seller keys) on real Unix sockets in a 0700 temp directory, with
  durable lane state and a hash-chained audit log;
- the facilitator (sponsor, redemption, relay) over HTTP, with a PGlite ledger;
- two tab-gates in full mode over HTTP, each with its own SQLite receipt store, in front of a fake
  upstream API;
- the buyer client (`@opentab/client`) for two lines.

The chain is `FakeBureau` (the subset of `tab_bureau` the loop needs, with the contract's checks,
reject codes, effects and event order: `openTab` with the seller's daily budget of new tabs,
`settleTab` passing the attached CCD straight to the snapshot seller wallet and applying the
contract's standing effects (on-time cycles, the ladder step and `CapStepped`, the cure), then
`reportDefault`, `closeTab` from the seller side or in two steps from the buyer side, and the views
including `check_spend`; `test/fakeBureau.test.ts` pins each against `contract.rs`) behind
`FakeNode`, which implements the facilitator's `ChainPort`, the client's
`ClientChain`, the seller's `BureauPort` and event source, the handshake's `HandshakeChain` and
keyd's `TabDirectory` (with the tab's on-chain bound `settled_total + limit`, which keyd clamps
every voucher policy to). `FakeNode` verifies every sender and sponsor signature and nonce of each
submitted transaction. All protocol clocks read one fake clock so the test can cross cycle, grace
and report-window boundaries.

## Scenario (`test/loop.test.ts`)

1. Buyer A discovers seller 1's 402 offer, handshakes and opens a tab: one sponsored `openTab` sent
   by its wallet.
2. 400 calls on 16 lanes: zero chain transactions, the wallet nonce unchanged; every voucher,
   receipt, commitment, request hash, response hash and lane chain is checked from the wire.
3. Cycle 1, inside its grace period: the buyer calls on every lane, then settles cycle 0 with one
   `settleTab` while it keeps calling. The close names cycle 0 and states each lane at its last
   cycle-0 receipt. The seller wallet receives exactly the amount due, the bureau balance stays 0,
   the close and the ack verify, and `TabSettled` is OnTime and acked. Calls go on in cycle 1 after
   the settlement, and cycle 1 is settled the same way inside cycle 2's grace period.
4. Only buyer A can read its tab status: `GET /tab/:id` without the line-key-signed `CCD-TAB-AUTH`
   gets `401`, while `tab.resync()` (signed through keyd's socket) reads it.
5. Buyer B opens tabs at both sellers. Its first voucher is refused with `503 chain_unavailable`
   (the gate cannot read the chain). The lane is not stuck: keyd signs seq 1 again for the next
   call, and every served call is charged once. Then B makes calls and never pays.
6. After the grace period seller 1 answers `403 past_due`; once the report window opens its
   reporter relays `reportDefault` automatically, from B's own vouchers with a seller `ReportV1`.
7. The finalized `DefaultReported` reaches seller 2's check_spend cache: B gets `403
   owner_defaulted` on its open tab and on a new handshake. Buyer A is unaffected.
8. Both keyd audit logs verify as intact hash chains.

The 400-call burst takes a few seconds here because every service shares one event loop and the
seller's SQLite store fsyncs synchronously; in production each service is its own process.

## MCP (`test/mcp.test.ts`)

Both gates also serve the fake upstream's `GET /v1/quote` as the MCP tool `quote` (`startLoop({
mcpTools })`). An MCP host calls it through `@opentab/mcp`'s buyer proxy over an in-memory MCP
transport; the proxy reaches seller 1's `POST /mcp` over real HTTP:

1. The first call opens a tab: the offer comes from the tool's unpaid answer (an x402
   PaymentRequired), then the handshake and one sponsored `openTab` sent by buyer A's wallet.
2. 25 calls in all, each paid by a voucher signed through keyd's socket in `_meta["x402/payment"]`,
   with zero chain transactions; every receipt in `_meta["x402/payment-response"]` is checked again
   here: its commitment, its response hash over the tool result's text, the seller key's signature.
3. Inside cycle 1's grace period the proxy's `TabKeeper` settles cycle 0 with one sponsored
   `settleTab`: the seller wallet receives exactly the amount due, the bureau holds 0, and calls go on.

## Load (`test/load.test.ts`, LOCAL SIMULATION)

One tab, 2,000 calls on 16 lanes, through the same real services:

- no chain transaction during the burst, and the buyer wallet's nonce does not move;
- every voucher, receipt and lane chain is checked from the wire (`test/helpers.ts`): signatures,
  request and response hashes, commitment ids, `seq` = 1, 2, ... per lane with each voucher
  continuing the previous receipt. Signatures are verified with Node's OpenSSL Ed25519, not with
  the `@noble/ed25519` code the services use;
- then one sponsored `settleTab` pays exactly 2,000 × the price, and the facilitator ledger records
  one redemption for 2,000 paid calls.

The test prints its measurements as one `[load] LOCAL SIMULATION {...}` line (calls per second,
settle time, RSS and heap before and at peak, max RSS) and writes the same JSON, whose `label`
starts `LOCAL SIMULATION`, to the file named by `LOAD_REPORT` when it is set. CI runs it with the
rest of the suite (`pnpm -r test`) and keeps that file as the `e2e-local-load` artifact. Every service shares one event loop here, so the figures say little
about a deployment, where each service is its own process; they vary with the machine's load.

Measured on a macOS laptop shared with other jobs, Node 26, 20 Nov 2026 (LOCAL SIMULATION; the
settlement is one sponsored `settleTab` through the local facilitator):

| Run | Machine load (1-min average) | 2,000-call burst | Calls/s | Settle | Peak heap | Max RSS |
|---|---|---|---|---|---|---|
| `test:load` alone | 15 | 20.2 s | 99 | 49 ms | 201 MiB | 919 MiB |
| `test:load` alone | 21 | 24.0 s | 83 | 45 ms | 200 MiB | 884 MiB |
| whole suite, files in parallel | 12 | 27.3 s | 73 | 59 ms | 105 MiB | 606 MiB |
| whole suite, files in parallel | 82 | 92.4 s | 22 | 701 ms | 119 MiB | 635 MiB |

Most of the resident memory is the worker itself with PGlite loaded before the burst starts (RSS
grew by under 5 MiB during each burst); the heap peak includes the 2,000 wire records the test keeps
to check. The load test file took 22 to 26 s of wall time (13.5 s of CPU) on the quieter runs, and
the whole package 43 s, so the burst runs in CI rather than behind a flag.

## Chaos (`test/chaos.test.ts`, LOCAL SIMULATION)

Processes stop at the worst moments and faults arrive during bursts. A stopped process is simulated
in-process: a hook (a `FakeNode` chain hook, or the fake upstream) holds it forever, its open
connections are cut (`SwitchableServer.dropConnections`) and nothing routes to it again, so it
never runs another line. The new process starts over the same state: the facilitator over the same
PGlite database, the tab-gate over the same SQLite file (`Loop.restartFacilitator`,
`Loop.restartGate1`). Each runs its recovery at start as its `main.ts` does: the facilitator's
`recover()`, the tab-gate's `engine.recover()` (returned for the test to check). The buyer's
resend to a restarted facilitator is held until that recovery is done (`Loop.holdFacilitator`);
a resend that races it waits in the sender's queue (`services/facilitator/test/restart.test.ts`).

| Fault | What the test shows |
|---|---|
| The facilitator stops after the node took the sponsored `settleTab`, before it recorded anything | The new process's `recover()` finds the transaction on chain and records it as finalized with its paid calls. One `settleTab` on chain, one nonce, the seller paid the amount due once. The buyer's interrupted `settle()` sends the same transaction again (its first request got no answer) and returns the settlement with the transaction's hash on chain; the tab reads settled and a new `settle()` finds nothing due. |
| The facilitator stops before submission | Nothing reached the chain. `recover()` releases the reservation (the node does not know its recorded hash). The buyer's resent request is prepared afresh and one `settleTab` pays the amount due; the interrupted `settle()` returns it. |
| The facilitator stops while waiting for finalization | `recover()` records the outcome; nothing is submitted again, and the buyer's resend gets the recorded settlement. |
| Seller 1's tab-gate restarts mid-burst, drained | Calls in flight finish on the old process, new ones wait and reach the new process, which continues every lane from the persisted receipts (its recovery finds no call in flight). 480 calls, all `200`, no voucher refused, one receipt per lane position, the settlement pays exactly the total. |
| The tab-gate is killed with a call in flight on every lane and comes back after the seller's pending timeout | The new process releases the 16 dead calls at start. The buyer resends each unanswered voucher; the new process serves each once. Every lane resumes and nothing is charged twice. |
| The tab-gate is killed with a call in flight on every lane and comes back at once | The dead calls are fresh but belong to an earlier process epoch, so the new process releases all 16 at start. Every resent voucher is served at once (`200`, no `409`, no resync), every lane goes on and nothing is charged twice. |
| The upstream answers `429` to one call in seven, and one node read in three fails with gRPC `UNAVAILABLE` (how the public node's HTTP 429 reaches a client) while the gate's check_spend cache is dropped every ten calls | A `429` carries a zero-charge receipt and the lane moves on; a `503 chain_unavailable` carries none and keyd's lane is rewound. Only `200`, `429` and `503` occur, the API served exactly the `200`s, no lane is stuck (64 more calls all `200`), the buyer's and the seller's books agree, and the settlement pays exactly the served calls. |

The chaos suite took 23 s on a macOS laptop (20 Nov 2026, LOCAL SIMULATION).

### Restarts: how the two issues of the first chaos run were fixed

- **A tab-gate crash no longer blocks its lanes for `pendingTimeoutMs`.** Every claim in the
  seller's store carries the epoch of the process that made it (`@opentab/seller`, `SellerEngine`).
  A new process opens a later epoch at start (`engine.recover()`, which tab-gate's `main.ts` runs
  before it serves), and the claims of earlier epochs are released at once: a resent voucher is
  served by the new process (taking a claim over is a compare-and-set, so it is served once), and
  a dead call reserves nothing against the limit. Before, the new process answered every resent
  voucher `409 voucher_in_flight` until the claim was 120 s old on the seller's clock.
- **The buyer client reconciles a redemption cut off by a facilitator restart.** On
  `facilitator_unreachable` (or a 502/503/504 that did not come from the facilitator)
  `SponsoredSender` reads the wallet's next nonce on chain and sends the same signed transaction
  again; the restarted facilitator answers it from its ledger with the transaction on chain. Before,
  `settle()` failed although the settlement was on chain, and a later `settle()` returned null.
  The client cannot look the transaction up by hash itself: the hash on chain covers the sponsor's
  signature, which only the facilitator makes. When the facilitator stays away the client reports
  what the chain shows (`not_submitted`, `submitted_unconfirmed` or `facilitator_unreachable`), and
  the next `settle()` sends the open redemption again first (`packages/client/README.md`).

x402 `exact` payments get the same restart handling in the facilitator (the transfer's hash is
written ahead of its submission and `recover()` resolves exact rows); those cases are tested in
`services/facilitator/test/restart.test.ts`, not here, because this loop's gates offer no `exact`.

## x402 exact (`test/exact.test.ts`, LOCAL SIMULATION)

The facilitator over HTTP with a PGlite ledger and the real `@x402/concordium` scheme, seller
tab-gates in full mode over HTTP that keep their exact delivery state in a table of the SQLite
store file (as `main.ts` runs them), and the buyer client's `ExactPayer`. The chain is a node in
the test that checks each transfer's sender and sponsor signatures and nonce and moves the CCD.
Stopped processes are simulated as in the chaos suite.

| Fault | What the test shows |
|---|---|
| The facilitator stops after the node took the transfer, before it recorded the outcome | The gate answers `402 settlement_unavailable`. The new facilitator's `recover()` records the settlement. The buyer sends the same signed payment again: the gate asks `/settle` again, gets the recorded settlement and serves the call once. A further replay gets `402 payment_already_used` with the settlement and no upstream call. One transfer on chain; the seller is paid the price once. |
| The tab-gate stops while it waits for `/settle` | The buyer's connection is cut; the facilitator settles. A new gate over the same SQLite file finds the payment pending, asks `/settle` again and serves the resent payment once; a gate started after that refuses the replay from its records alone. One transfer on chain. |
| Three distinct transfers signed with one nonce, sent at once | Each is verified; one reaches the upstream and `/settle`; the other two get `409 nonce_in_use` without either. One transfer on chain. (Built in the same second, the transfers would be one signed transfer, which the gate treats as one payment: `409 payment_in_flight`.) |

## The handshake over A2A (`test/a2a.test.ts`, LOCAL SIMULATION)

`startLoop({ a2aFront: true })` puts seller 1 behind its agent, as Meter and Notary run: agent-kit's
app serves A2A at `/a2a/v1`, relays the handshake's A2A binding (spec §5.1) to gate 1's handshake
route and forwards the tab routes and priced routes to it, and gate 1's public URL is the agent's
origin with `handshakeA2aUrl` set to the agent's A2A endpoint.

- Buyer A, told to use A2A (`handshakeBinding: 'a2a'`), handshakes with a `SendMessage` to the
  agent (`aud.url` = the A2A endpoint), sends `openTab` and pays three calls through the agent's
  edge.
- A hello sent over HTTP and then again over A2A is answered `replayed_nonce`: one responder, one
  nonce store for both bindings.
- With every check on, `auto` dials A2A at a seller whose pinned card names `handshakeBindings:
  ["a2a"]` (gate 1 running the badge, credential and card checks on the relayed hello), and HTTP at
  seller 2, whose card names none.
- Latency, the HTTP binding through the agent's edge against the A2A binding through its A2A
  endpoint, interleaved, 15 cold (gate restarted) and 15 warm handshakes each, printed as one
  `[a2a-handshake]` line (and written to the file named by `A2A_HANDSHAKE_REPORT` when set). On
  26 Nov 2026 (laptop, load average about 3.5), p50 / p95 in ms: HTTP cold 34.0 / 38.3, warm
  31.9 / 36.1; A2A cold 33.3 / 39.0, warm 32.4 / 34.1. The binding costs no measurable time here;
  `services/tab-gate/scripts/bench-handshake.ts` measures it with network-like delays.

## The agents

[e2e/agents](../agents/README.md) runs Scout, Meter, Notary and Lapse on this package's fakes: Scout
buys from Meter behind tab-gate and settles, Lapse defaults and is refused at Notary's gate, and the
run's evidence bundle passes the CLI's receipt checks. This package exports its fakes for it
(`@opentab/e2e-local`: `FakeBureau`, `FakeNode`, `startLoop`, `testAccount`, `listen`, ...).
`FakeNode` also carries the chaos hooks (`beforeSend`, `afterSend`, `beforeFinalization`,
`sellerReadFault`) and answers `transactionStatus` like `GetBlockItemStatus`.

## Run

```sh
pnpm --dir e2e/local exec vitest run         # the loop, load, chaos, exact and A2A suites
pnpm --dir e2e/local test:load               # the 2,000-call burst only
pnpm --dir e2e/local test:chaos              # the chaos suite only
pnpm --dir e2e/local typecheck
```

Everything is local and TEST ONLY (keys derive from public labels). Nothing talks to a chain. The
same loop runs on testnet, against the deployed contract with funded CI accounts, as the golden path
([`e2e/testnet`](../testnet/README.md)); its records are in `e2e/runs/`.
