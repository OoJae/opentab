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

## The agents

[e2e/agents](../agents/README.md) runs Scout, Meter, Notary and Lapse on this package's fakes: Scout
buys from Meter behind tab-gate and settles, Lapse defaults and is refused at Notary's gate, and the
run's evidence bundle passes the CLI's receipt checks. This package exports its fakes for it
(`@opentab/e2e-local`: `FakeBureau`, `FakeNode`, `startLoop`, `testAccount`, `listen`, ...).

## Run

```sh
rtk proxy pnpm --dir e2e/local exec vitest run
pnpm --dir e2e/local typecheck
```

Everything is local and TEST ONLY (keys derive from public labels). Nothing talks to a chain; the
testnet run of the same loop needs funded accounts and the deployed contract.
