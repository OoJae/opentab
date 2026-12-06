# e2e/agents

The OpenTab agents end to end in one process, with real code everywhere except the chain and the
model. It builds on [e2e/local](../local/README.md)'s `FakeBureau` and `FakeNode`, which check every
sender and sponsor signature and nonce and record every transaction, and on agent-kit's scripted
Claude client (the real SDK tool runner runs against it). Nothing talks to a chain or to the API.

## The world (`src/world.ts`)

- **Meter**: its paid API (the real `MeterService` over the standing API) behind a real tab-gate
  whose `PRICES` is `meterPricesJson()`, behind Meter's public app and edge, each on real HTTP.
- **Notary**: its bulk-lint API behind its own tab-gate (`notaryPricesJson()`), behind Notary's
  public app, which also serves the free lint Scout calls.
- **The facilitator** on HTTP with a PGlite ledger: sponsored `openTab`, `settleTab` redemption,
  and the relay that sends tab-gate's `reportDefault`.
- **Scout** and **Lapse-1 (STAGED)**: the real buyer client with keyd's in-process signers. Every
  request and answer they exchange is recorded for the evidence bundle.
- **The standing API**: an in-process app over the report subjects and the fake bureau, answering in
  the indexer's contract shapes; the real `IndexerClient` validates every answer (`src/indexer.ts`).

## The run (`test/agents.test.ts`)

1. Scout runs a Counterparty Readiness Report: its planner reads Meter's 402, opens one tab (one
   agent-sent `openTab`), buys every subject's history and wallet history, and each owner's keys
   once, from Meter with vouchers (22 calls for nine agents under four owners; zero chain
   transactions, Meter's API answers every call), asks Notary's free lint about
   one agent, then settles with exactly one `settleTab` that forwards the charged CCD to Meter's
   wallet.
2. Lapse-1 opens its own tab with Meter (`runLapse`), makes 12 calls and stops paying. After the
   grace period Meter's gate answers `403 past_due`; once the report window opens it relays
   `reportDefault` from Lapse's own vouchers.
3. Lapse is refused at Notary's gate (`probeLapse`: handshake `403 owner_defaulted`), a seller it
   never dealt with; Scout's tab is unaffected.
4. The run's evidence bundle (`opentab-evidence/v1`, built in `src/evidence.ts` from the wire)
   parses with the CLI's `parseEvidenceBundle`, every receipt log in it passes the CLI's
   `verifyReceipts` (offline), and a tampered receipt fails it.

```sh
pnpm --dir e2e/agents exec vitest run
pnpm --dir e2e/agents typecheck
```

Everything is TEST ONLY (keys derive from public labels, hosts are example.com). The bundle's run
label says `LOCAL SIMULATION`; it is not written to `e2e/runs/`, which holds testnet runs only.
This package is separate from e2e/local because Scout's own tests use e2e/local, so a single package
would make a workspace dependency cycle.
