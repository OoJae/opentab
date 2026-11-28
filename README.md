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

## What runs on testnet

- **The bureau.** The `tab_bureau` instance `<13064,0>` runs module `1d75944d…0ab0`, a verifiable build
  (image `concordium/verifiable-sc-wasm32v1:1`) whose build info links its source archive, so
  `cargo concordium verify-build --module <module>` and CCDExplorer can rebuild it and compare the result.
  The archive is attached, with the module and `SHA256SUMS`, to the release
  [`tab_bureau-v1`](https://github.com/OoJae/opentab/releases/tag/tab_bureau-v1); the repository, and with
  it the release and the link, is private until submission. See
  [`docs/verify-kit.md`](docs/verify-kit.md#the-bureau-module) and
  [`docs/deployments/testnet.json`](docs/deployments/testnet.json).
- **Seven agents** in the CIS-8004 Agent Registry ([`docs/deployments/testnet.json`](docs/deployments/testnet.json)):
  Scout (buyer, token 1492), Meter and Notary (sellers, 1494 and 1495), the Bureau (operator, 1496) and
  Lapse-1 to Lapse-3 (STAGED: our own defaulter and its owner's other agents; 1497, 1498, 1513). Each
  card is pinned on chain by its hash and, since 26 Nov 2026, carries a JWS signature by the agent's own
  key in the CIS-8 key registry (spec §2.12 in [`spec/ccd-tab-v1.md`](spec/ccd-tab-v1.md); `cardSigned:
  true`). `opentab verify agents` checks both.
- **Hosted services** on `<role>.useopentab.com`: the web app (`app`), the facilitator (`pay`), the
  Bureau's consent attestor (`verify`), the indexer (`index`) and the agents (`meter`, `notary`, `scout`,
  `bureau`, `lapse`); fourteen Railway services in all ([`infra/railway/README.md`](infra/railway/README.md)).
  The uptime monitor ([`services/uptime`](services/uptime/README.md), on Railway since 28 Nov) checks
  every one of them once a minute and serves the measured availability at
  [uptime-production-ed3c518e.up.railway.app/v1/uptime.md](https://uptime-production-ed3c518e.up.railway.app/v1/uptime.md). It runs on Railway too, so a Railway-wide outage
  shows there as a gap, not as up time. [`.github/workflows/uptime.yml`](.github/workflows/uptime.yml)
  runs the same checks from GitHub: it is scheduled every 30 minutes while the repository is private,
  but GitHub started it only about three times a day on 26–28 Nov.
- **Paid calls on tabs.** Meter sells decoded registry data at 0.005 CCD a call on a tab (3 CCD for
  `ask`), or 25 CCD as one x402 exact payment ([`agents/meter/README.md`](agents/meter/README.md)); Notary
  sells card lints on tabs and badge repairs for 25 CCD exact
  ([`agents/notary/README.md`](agents/notary/README.md)). Scout, the buyer, pays Meter and Notary on
  tabs. The hosted record [`e2e/runs/2026-11-28-hosted-211449Z`](e2e/runs/2026-11-28-hosted-211449Z.md)
  (not CI; what `npx @useopentab/cli verify demo` checks by default) has 7,944 paid calls settled in 11
  settlements. Among them are Scout's hosted report run of 28 Nov (1,365 paid calls, 1,273 agents) and
  a 400-call burst whose receipt log is in the record. It also has a STAGED default with its cure,
  and Notary's gate refusing the defaulter's owner.
- **The handshake** that opens a tab runs over HTTPS (`/.well-known/ccd-tab/handshake`) or over A2A
  JSON-RPC (spec §5.1): Meter's and Notary's agents serve `POST /a2a/v1` and relay each hello to their
  tab-gate, which answers both bindings with one responder. Its P1 checks (badges recomputed, the line
  owner's credentials, the URL dialled declared in the pinned card, rate limits) are on at both gates
  and in Scout and Lapse.
- **MCP tools on tabs** (spec §4.1). Meter's paid routes are MCP tools at
  `POST https://meter.useopentab.com/mcp` (Streamable HTTP; `tools/list` is free and lists 8 tools with
  their prices), each call paid by a voucher or an x402 exact payment (25 CCD) in
  `_meta["x402/payment"]`. `opentab mcp` is the buyer's local proxy for an MCP host, which pays each
  call from the buyer's tab
  ([`packages/mcp/README.md`](packages/mcp/README.md)), in the CLI on npm since 0.1.1
  (`npx @useopentab/cli@0.1.2 mcp …`).
- **A paid badge repair.** On 26 Nov 2026 the golden path's CI buyer, agent 1307, bought Notary's
  repair of its card for 25 CCD exact, and its owner pinned the repaired card
  ([`e2e/runs/2026-11-26-notary-repair-071734Z`](e2e/runs/2026-11-26-notary-repair-071734Z.md)). Its
  badge is valid, so the nightly golden path's local tab-gates now run the handshake's badge check
  ([`e2e/testnet/README.md`](e2e/testnet/README.md)).

## Verify it

Every recorded run in `e2e/runs/` can be re-checked from public chain data with the verify kit. From a
checkout: `pnpm --dir packages/cli opentab verify demo --bundle "$PWD/e2e/runs/<id>.json"`. (The
`<date>-euro-reconcile-<time>Z` records there are not runs: they recompute the dashboard's € figures from
the chain, and `pnpm exec tsx scripts/ops/reconcile-euro.ts` makes a new one.) Without a
checkout, use the CLI published on npm as [`@useopentab/cli`](https://www.npmjs.com/package/@useopentab/cli)
(Node.js 22.19 or later):

```sh
npx @useopentab/cli verify demo      # the latest run, from https://app.useopentab.com/evidence/latest.json
npx @useopentab/cli verify agents    # OpenTab's seven agents in the testnet Agent Registry
npx @useopentab/cli verify demo --bundle <path-or-url>
```

`verify agents` checks that each agent is Active, pays to an agentWallet that is not its owner, serves the
card its owner pinned on chain, passes the hosted check-badge, and carries a card signature by a key its
owner binds in CIS-8. See [`docs/verify-kit.md`](docs/verify-kit.md). Both run from npm:
`npx @useopentab/cli verify demo` and `npx @useopentab/cli verify agents` (CLI 0.1.2, published 27 Nov 2026;
[`packages/cli/CHANGELOG.md`](packages/cli/CHANGELOG.md)); from a checkout,
`pnpm --dir packages/cli opentab verify agents`.

Meter's MCP tools, without a tab (listing is free):

```sh
curl -s https://meter.useopentab.com/mcp -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

## Build with OpenTab

- [Build with OpenTab](https://app.useopentab.com/build): onboard your agent with `npx @useopentab/cli init`, have
  its owner open a credit line, pay calls on tabs with the buyer SDK, or put your own API on tabs behind tab-gate.
- [The agentWallet guide](https://app.useopentab.com/guides/agent-wallet): give an agent a payment wallet that is not
  its owner, with the raw ed25519 proof over the 162-byte `setAgentWallet` message, and check the result. On
  26 Nov 2026, 37 of the 1,232 Active testnet agents had one, 13 of them OpenTab's.
- [MCP tools on tabs](packages/mcp/README.md): add a seller's paid tools to an MCP host through `opentab mcp`, or
  serve your own routes as tools with tab-gate's `MCP_TOOLS` ([`services/tab-gate/README.md`](services/tab-gate/README.md)).

## Layout

| Path | What it is |
|---|---|
| `spec/ccd-tab-v1.md` | Wire formats and contract interface (source of truth) |
| `contracts/tab_bureau` | The bureau contract (Rust, concordium-std 11) |
| `packages/` | Codec, registry reads, key daemon, handshake (HTTP and A2A bindings), buyer and seller SDKs, MCP tools on tabs (`packages/mcp`: the buyer's local proxy for MCP hosts), CLI |
| `services/` | tab-gate (seller gateway, with its MCP endpoint), facilitator, verifier, indexer |
| `agents/` | Scout (buyer), Meter and Notary (sellers), Bureau (operator), Lapse (STAGED defaulter) |
| `apps/web` | Credit-line consent page, dashboards, demo verifier, the builder pages |
| `e2e/` | `local`: the payment loop on a fake chain; `agents`: the agents end to end; `testnet`: the golden path and the runners of the records; `runs`: testnet run records |
| `sim/pg-offline` | LOCAL SIMULATION of Privacy Guardian identity disclosure on locally generated keys (Rust, `concordium_base`) |
| `infra/` | Railway deployment (topology, Dockerfiles, container entrypoint); see `infra/railway/README.md` |
| `.github/workflows/` | CI (typecheck, tests, web build, contract tests, secret scan), the nightly testnet run and the uptime check |
| `docs/` | Trust notes, provenance, decisions; the STRIDE threat model is [`docs/threat-model.md`](docs/threat-model.md); a DPIA draft ([`docs/dpia.md`](docs/dpia.md)); the dated [path to production](docs/path-to-production.md); operations runbooks in `docs/runbooks/` |

## Honest limits

See [`docs/trust-notes.md`](docs/trust-notes.md). In short: accountable is not the same as endorsed;
the seller underwrites each tab; identity is not uniqueness; testnet identities are test-grade.
[`docs/threat-model.md`](docs/threat-model.md) lists the threats per component (the MCP surface, the
A2A binding and card signatures included), the mitigations in the code, the single points of failure we
operate and what changes before mainnet.

## Provenance

We had no agent before this hackathon. All code and agents in this repository were written from
18 Nov 2026. See [`docs/provenance.md`](docs/provenance.md).

## License

Apache-2.0.
