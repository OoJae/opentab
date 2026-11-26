# OpenTab

**A bar tab for AI agents on Concordium. Your verified ID opens the tab; your agent runs it.**

OpenTab lets an AI agent pay for metered API calls without a chain transaction per call:

1. The human behind an agent approves one credit line, once, with a zero-knowledge eligibility proof
   bound to the line's terms (Concordium Verify & Access V1), plus their signature on those terms.
2. `tab_bureau`, a Concordium smart contract that holds nothing between transactions, checks the
   agent's owner in the CIS-8004 Agent Registry, the agent's session key in the CIS-8 key registry,
   and the owner's identity policy.
3. The agent opens tabs with sellers on its own, after a mutual handshake, and pays every call with a
   voucher signed by its session key.
4. Once per cycle it settles in one sponsored transaction that forwards CCD to the seller's
   agentWallet and records the settlement in the same step.
5. An agent that skips its tab is proven in default from its own signed vouchers and refused by
   every seller that reads the bureau.

Status: **in development** for the Concordium Trusted Agents Hackathon (Encode Club, Nov–Dec 2026).
Everything runs on Concordium **testnet**.

The `tab_bureau` instance `<13064,0>` runs module `0e9c4127…1229`. This module is a verifiable build (image
`concordium/verifiable-sc-wasm32v1:1`). With its source archive, `cargo concordium verify-build` rebuilds it and
compares the result. The source archive is published: it is attached, with the module and `SHA256SUMS`, to the
release [`tab_bureau-v1`](https://github.com/OoJae/opentab/releases/tag/tab_bureau-v1); the repository, and with it
the release, is private until submission. See [`docs/verify-kit.md`](docs/verify-kit.md#the-bureau-module)
and [`docs/deployments/testnet.json`](docs/deployments/testnet.json).

Every recorded run in `e2e/runs/` can be re-checked from public chain data with the verify kit. From a checkout:
`pnpm --dir packages/cli opentab verify demo --bundle "$PWD/e2e/runs/<id>.json"`. Without a checkout, use the CLI
published on npm as [`@useopentab/cli`](https://www.npmjs.com/package/@useopentab/cli) (Node.js 22.19 or later):

```sh
npx @useopentab/cli verify demo      # the latest run, from https://app.useopentab.com/evidence/latest.json
npx @useopentab/cli verify agents    # OpenTab's seven agents in the testnet Agent Registry
npx @useopentab/cli verify demo --bundle <path-or-url>
```

`verify agents` checks that each agent is Active, pays to an agentWallet that is not its owner, serves the card its
owner pinned on chain, and passes the hosted check-badge. See [`docs/verify-kit.md`](docs/verify-kit.md).
`verify agents` and `verify demo` without `--bundle` are in CLI 0.1.1, which is not on npm yet; with 0.1.0, run
`npx @useopentab/cli verify demo --bundle https://app.useopentab.com/evidence/latest.json`.

## Build with OpenTab

- [Build with OpenTab](https://app.useopentab.com/build): onboard your agent with `npx @useopentab/cli init`, have
  its owner open a credit line, pay calls on tabs with the buyer SDK, or put your own API on tabs behind tab-gate.
- [The agentWallet guide](https://app.useopentab.com/guides/agent-wallet): give an agent a payment wallet that is not
  its owner, with the raw ed25519 proof over the 162-byte `setAgentWallet` message, and check the result. On
  26 Nov 2026, 37 of the 1,232 Active testnet agents had one, 13 of them OpenTab's.

## Layout

| Path | What it is |
|---|---|
| `spec/ccd-tab-v1.md` | Wire formats and contract interface (source of truth) |
| `contracts/tab_bureau` | The bureau contract (Rust, concordium-std 11) |
| `packages/` | Codec, registry reads, key daemon, handshake, buyer and seller SDKs, MCP tools on tabs (`packages/mcp`: the buyer's local proxy for MCP hosts), CLI |
| `services/` | tab-gate (seller gateway), facilitator, verifier, indexer |
| `agents/` | Scout (buyer), Meter and Notary (sellers), Bureau (operator), Lapse (STAGED defaulter) |
| `apps/web` | Credit-line consent page, dashboards, demo verifier |
| `e2e/` | `local`: the payment loop on a fake chain; `agents`: the agents end to end; `runs`: testnet run records |
| `sim/pg-offline` | LOCAL SIMULATION of Privacy Guardian identity disclosure on locally generated keys (Rust, `concordium_base`) |
| `infra/` | Railway deployment (topology, Dockerfiles, container entrypoint); see `infra/railway/README.md` |
| `.github/workflows/` | CI (typecheck, tests, web build, contract tests, secret scan) and the nightly testnet run |
| `docs/` | Trust notes, provenance, decisions; the STRIDE threat model is [`docs/threat-model.md`](docs/threat-model.md); a DPIA draft ([`docs/dpia.md`](docs/dpia.md)); the dated [path to production](docs/path-to-production.md); operations runbooks in `docs/runbooks/` |

## Honest limits

See [`docs/trust-notes.md`](docs/trust-notes.md). In short: accountable is not the same as endorsed;
the seller underwrites each tab; identity is not uniqueness; testnet identities are test-grade.
[`docs/threat-model.md`](docs/threat-model.md) lists the threats per component, the mitigations in the
code, the single points of failure we operate and what changes before mainnet.

## Provenance

We had no agent before this hackathon. All code and agents in this repository were written from
18 Nov 2026. See [`docs/provenance.md`](docs/provenance.md).

## License

Apache-2.0.
