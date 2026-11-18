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
keyd's `TabDirectory`. `FakeNode` verifies every sender and sponsor signature and nonce of each
submitted transaction. All protocol clocks read one fake clock so the test can cross cycle, grace
and report-window boundaries.

## Scenario (`test/loop.test.ts`)

1. Buyer A discovers seller 1's 402 offer, handshakes and opens a tab: one sponsored `openTab` sent
   by its wallet.
2. 400 calls on 16 lanes: zero chain transactions, the wallet nonce unchanged; every voucher,
   receipt, commitment, request hash, response hash and lane chain is checked from the wire.
3. One `settleTab`: the seller wallet receives exactly the amount due, the bureau balance stays 0,
   the close and the ack verify, `TabSettled` is OnTime and acked.
4. Buyer B opens tabs at both sellers, makes calls, and never pays.
5. After the grace period seller 1 answers `403 past_due`; once the report window opens its
   reporter relays `reportDefault` automatically, from B's own vouchers with a seller `ReportV1`.
6. The finalized `DefaultReported` reaches seller 2's check_spend cache: B gets `403
   owner_defaulted` on its open tab and on a new handshake. Buyer A is unaffected.
7. Both keyd audit logs verify as intact hash chains.

The 400-call burst takes a few seconds here because every service shares one event loop and the
seller's SQLite store fsyncs synchronously; in production each service is its own process.

## Run

```sh
rtk proxy pnpm --dir e2e/local exec vitest run
pnpm --dir e2e/local typecheck
```

Everything is local and TEST ONLY (keys derive from public labels). Nothing talks to a chain; the
testnet run of the same loop needs funded accounts and the deployed contract.
