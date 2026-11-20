# e2e/local

The OpenTab loop in one process, with real code everywhere except the chain:

- two keyd daemons (buyer keys, seller keys) on real Unix sockets in a 0700 temp directory, with
  durable lane state and a hash-chained audit log;
- the facilitator (sponsor, redemption, relay) over HTTP, with a PGlite ledger;
- two tab-gates in full mode over HTTP, each with its own SQLite receipt store, in front of a fake
  upstream API;
- the buyer client (`@opentab/client`) for two lines.

The chain is `FakeBureau` (the subset of `tab_bureau` the loop needs: `openTab`, `settleTab` passing
the attached CCD straight to the snapshot seller wallet, `reportDefault`, and the views including
`check_spend`) behind `FakeNode`, which implements the facilitator's `ChainPort`, the client's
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

## Load (`test/load.test.ts`, LOCAL SIMULATION)

One tab, 2,000 calls on 16 lanes, through the same real services:

- no chain transaction during the burst, and the buyer wallet's nonce does not move;
- every voucher, receipt and lane chain is checked from the wire (`test/helpers.ts`): signatures,
  request and response hashes, commitment ids, `seq` = 1, 2, ... per lane with each voucher
  continuing the previous receipt. Signatures are verified with Node's OpenSSL Ed25519, not with
  the `@noble/ed25519` code the services use;
- then one sponsored `settleTab` pays exactly 2,000 × the price, and the facilitator ledger records
  one redemption for 2,000 paid calls.

The test prints its measurements as one `[load] {...}` line (calls per second, settle time, RSS
and heap before and at peak, max RSS) and writes the same JSON to the file named by `LOAD_REPORT`
when it is set. CI runs it with the rest of the suite (`pnpm -r test`) and keeps that file as the
`e2e-local-load` artifact. Every service shares one event loop here, so the figures say little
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
`Loop.restartGate1`).

| Fault | What the test shows |
|---|---|
| The facilitator stops after the node took the sponsored `settleTab`, before it recorded anything | The new process's `recover()` (run at start, as `main.ts` does) finds the transaction on chain and records it as finalized with its paid calls. One `settleTab` on chain, one nonce, the seller paid the amount due once. Resending the request the buyer never got an answer to returns that transaction; the tab reads settled and a new `settle()` finds nothing due. The buyer's interrupted `settle()` itself fails with `facilitator_unreachable` (open issue below). |
| The facilitator stops before submission | Nothing reached the chain. `recover()` releases the reservation (the node does not know its recorded hash); the buyer settles again and one `settleTab` pays the amount due. |
| The facilitator stops while waiting for finalization | `recover()` records the outcome; nothing is submitted again. |
| Seller 1's tab-gate restarts mid-burst, drained | Calls in flight finish on the old process, new ones wait and reach the new process, which continues every lane from the persisted receipts. 480 calls, all `200`, no voucher refused, one receipt per lane position, the settlement pays exactly the total. |
| The tab-gate is killed with a call in flight on every lane and comes back after the seller's pending timeout | The buyer resends each unanswered voucher; the new process serves each once. Every lane resumes and nothing is charged twice. |
| The tab-gate is killed with a call in flight on every lane and comes back at once | Nothing is charged twice, and every lane serves again once the dead calls are older than the pending timeout. Until then the new process refuses the buyer's honest vouchers with `409` (open issue below). |
| The upstream answers `429` to one call in seven, and one node read in three fails with gRPC `UNAVAILABLE` (how the public node's HTTP 429 reaches a client) while the gate's check_spend cache is dropped every ten calls | A `429` carries a zero-charge receipt and the lane moves on; a `503 chain_unavailable` carries none and keyd's lane is rewound. Only `200`, `429` and `503` occur, the API served exactly the `200`s, no lane is stuck (64 more calls all `200`), the buyer's and the seller's books agree, and the settlement pays exactly the served calls. |

The chaos suite takes about 30 s; about 8 s of it is the client's own backoff while it resends a
voucher the restarted gate still counts as in flight.

### Open issue: a tab-gate crash blocks the lanes it was serving for `pendingTimeoutMs`

Calls the killed process had claimed but not receipted stay in the SQLite store as live claims. The
new process treats them as live until they are `pendingTimeoutMs` old (120 s by default, seller
clock): the buyer's resent voucher gets `409 voucher_in_flight` (the client retries for about
8 s, then blocks the lane), and after a resync each re-signed voucher gets `409 lane_busy`. Nothing
is charged twice, and the lane resumes once the claim is stale (a zero-charge receipt closes it).
A restarted single-process gate could treat claims older than its own start as stale; the fix
belongs in `@opentab/seller` (`SellerEngine`).

### Open issue: the buyer client does not resend a redemption cut off by a facilitator restart

`SponsoredSender` resends the same signed transaction after `finalization_timeout`, but not after
a connection failure (`facilitator_unreachable`). When the facilitator stops after the node took a
`settleTab`, the buyer's `settle()` fails although the settlement is on chain; a later `settle()`
finds nothing due and returns null. The settlement itself is safe (the tests above resend the
recorded request by hand and get the transaction back), but the buyer does not get its
`Settlement` record. The fix belongs in `@opentab/client`.

## The agents

[e2e/agents](../agents/README.md) runs Scout, Meter, Notary and Lapse on this package's fakes: Scout
buys from Meter behind tab-gate and settles, Lapse defaults and is refused at Notary's gate, and the
run's evidence bundle passes the CLI's receipt checks. This package exports its fakes for it
(`@opentab/e2e-local`: `FakeBureau`, `FakeNode`, `startLoop`, `testAccount`, `listen`, ...).
`FakeNode` also carries the chaos hooks (`beforeSend`, `afterSend`, `beforeFinalization`,
`sellerReadFault`) and answers `transactionStatus` like `GetBlockItemStatus`.

## Run

```sh
rtk proxy pnpm --dir e2e/local exec vitest run         # the loop, load and chaos suites
rtk proxy pnpm --dir e2e/local test:load               # the 2,000-call burst only
rtk proxy pnpm --dir e2e/local test:chaos              # the chaos suite only
pnpm --dir e2e/local typecheck
```

Everything is local and TEST ONLY (keys derive from public labels). Nothing talks to a chain; the
testnet run of the same loop needs funded accounts and the deployed contract.
