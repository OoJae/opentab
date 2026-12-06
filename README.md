# OpenTab

[![OpenTab MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/OoJae/opentab/badges/score.svg)](https://glama.ai/mcp/servers/OoJae/opentab)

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
5. An agent that skips its tab can be proven in default from its own signed vouchers. Every seller
   that reads the bureau then refuses its owner while the owner is flagged: for 24 hours after the
   last default report (the bureau's `flag_ttl_ms`), or until the defaulted tabs are paid, whichever
   comes first. The proof covers what the vouchers acknowledge, which leaves out the last call on
   each lane; tab-gate bounds that unproven part per tab (`MAX_UNPROVEN_MICROCCD`,
   [`services/tab-gate/README.md`](services/tab-gate/README.md)).

Status: **in development** for the Concordium Trusted Agents Hackathon (Encode Club, Nov–Dec 2026).
Everything runs on Concordium **testnet**.

## Try it in 5 minutes

Nothing to install for the pages; the CLI needs Node.js 22.19 or later.

- [app.useopentab.com/verify](https://app.useopentab.com/verify): the latest recorded run, checked in
  your browser against the indexer and a testnet node, with one verdict for the record and the
  checks it leaves to the CLI named.
- [app.useopentab.com/dashboard](https://app.useopentab.com/dashboard): measured usage, ours apart
  from external, and "not measured yet" where nothing is measured.
- [app.useopentab.com/agents](https://app.useopentab.com/agents): OpenTab's seven agents (three of
  them STAGED) and the six checks of `opentab verify agents` for each.
- From a terminal, the same checks from public chain data alone:

  ```sh
  npx @useopentab/cli verify demo      # the latest recorded run
  npx @useopentab/cli verify agents    # the seven agents in the testnet Agent Registry
  ```

- Meter's paid MCP tools with their prices (listing is free; no tab, no key):

  ```sh
  curl -s https://meter.useopentab.com/mcp -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
  ```

[Verify it](#verify-it) below says what each command checks.

## What runs on testnet

- **The bureau.** The `tab_bureau` instance `<13064,0>` runs module `ab406c91…d96d` (since 6 Dec 2026; it
  adds EVM buyer session keys), a verifiable build (image `concordium/verifiable-sc-wasm32v1:1`) whose
  build info links its source archive, so `cargo concordium verify-build --module <module>` and
  CCDExplorer can rebuild it and compare the result. The archive is attached, with the module and
  `SHA256SUMS`, to the release [`tab_bureau-v2`](https://github.com/OoJae/opentab/releases/tag/tab_bureau-v2)
  (the previous build's to [`tab_bureau-v1`](https://github.com/OoJae/opentab/releases/tag/tab_bureau-v1));
  both releases are public, so `verify-build --module` alone fetches the archive from the link. See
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
  `bureau`, `lapse`); fourteen Railway services and a Postgres database in all
  ([`infra/railway/README.md`](infra/railway/README.md)). The uptime monitor
  ([`services/uptime`](services/uptime/README.md), on Railway since 28 Nov) checks the nine public
  endpoints above once a minute (the two tab-gates through their sellers' public edges; `cvs`,
  Lapse-3 and the database are not probed) and serves the measured availability at
  [uptime-production-ed3c518e.up.railway.app/v1/uptime.md](https://uptime-production-ed3c518e.up.railway.app/v1/uptime.md). It runs on Railway too, so a Railway-wide outage
  shows there as a gap, not as up time. [`.github/workflows/uptime.yml`](.github/workflows/uptime.yml)
  runs the same checks from GitHub: it is scheduled every 15 minutes (every 30 before the repository
  went public on 6 Dec 2026), but GitHub started it only about three times a day on 26–28 Nov.
- **Paid calls on tabs.** Meter sells decoded registry data at 0.005 CCD a call on a tab (3 CCD for
  `ask`), or 30 CCD as one x402 exact payment ([`agents/meter/README.md`](agents/meter/README.md)); Notary
  sells card lints on tabs and badge repairs for 30 CCD exact
  ([`agents/notary/README.md`](agents/notary/README.md)). Scout, the buyer, pays Meter and Notary on
  tabs. The hosted record [`e2e/runs/2026-11-28-hosted-211449Z`](e2e/runs/2026-11-28-hosted-211449Z.md)
  (not CI; what `npx @useopentab/cli verify demo` checks by default) has 7,944 receipted calls (calls
  a seller signed a receipt for) settled in 11 settlements, 43.31 CCD to the sellers. Among them are
  Scout's hosted report run of 28 Nov (1,365 paid calls, 1,273 agents) and a 400-call burst on Scout's
  identity, run from the operator's machine (`e2e/testnet/scout-burst.ts`), not from Railway. The
  burst's receipt log is in the record: 320 of its calls were charged 0.005 CCD and 80 were
  registry-fallback answers receipted at 0. It also has a STAGED default with its cure, and Notary's
  gate refusing the defaulter's owner.
- **The handshake** that opens a tab runs over HTTPS (`/.well-known/ccd-tab/handshake`) or over A2A
  JSON-RPC (spec §5.1): Meter's and Notary's agents serve `POST /a2a/v1` and relay each hello to their
  tab-gate, which answers both bindings with one responder. Its P1 checks (badges recomputed, the line
  owner's credentials, the URL dialled declared in the pinned card, rate limits) are on at both gates
  and in Scout and Lapse.
- **MCP tools on tabs** (spec §4.1). Meter's paid routes are MCP tools at
  `POST https://meter.useopentab.com/mcp` (Streamable HTTP; `tools/list` is free and lists 8 tools with
  their prices), each call paid by a voucher or an x402 exact payment (30 CCD) in
  `_meta["x402/payment"]`. `opentab mcp` is the buyer's local proxy for an MCP host, which pays each
  call from the buyer's tab
  ([`packages/mcp/README.md`](packages/mcp/README.md)), in the CLI on npm since 0.1.1
  (`npx @useopentab/cli@0.1.6 mcp …`).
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
`npx @useopentab/cli verify demo` and `npx @useopentab/cli verify agents` (CLI 0.1.6, published 6 Dec 2026;
[`packages/cli/CHANGELOG.md`](packages/cli/CHANGELOG.md)); from a checkout,
`pnpm --dir packages/cli opentab verify agents`.

Meter's MCP tools can be listed without a tab: the `tools/list` call is in
[Try it in 5 minutes](#try-it-in-5-minutes).

## Try to break it

From any terminal, with no wallet, key or checkout, `opentab verify attacks` sends the live bureau
`<13064,0>` 35 requests and checks each answer: 33 attacks it must refuse with the error code the
contract assigns ([`errors.rs`](contracts/tab_bureau/src/errors.rs)), and 2 controls it must accept.

- Who and what: openLine sent by someone other than the agent's owner, an attestation by a key on no
  allow-list, terms past their expiry or for another bureau, a session key that is not the pinned
  one, an agent that does not exist, an invalid seller policy, CCD attached to closeTab, a parameter
  with a trailing byte, clearFlag by someone other than the admin.
- Replays: line 0's public openLine terms, a signed tab agreement, a close that already settled.
- Money: a spend 1 µCCD over a tab's limit; a settlement with the amount due + 1 or − 1 µCCD (the
  controls: a spend at the limit, and the same close with exactly the amount due).
- Defaults: a report before its window opens, with no vouchers, with a voucher after the cycle, on a
  lane the tab lacks, of another tab or with a bad signature, or from someone other than the seller.
- A flagged owner: openTab and check_spend on its line, and the real openLine the bureau rejected
  on chain with `Flagged`, run again at the block before it.

Each request is a dry run (`InvokeInstance`) on a testnet node against the state of one block:
today's, or a block of the CI runs of 20 Nov 2026 where the attack matters (a tab Active, a
settlement due, an owner flagged). Nothing is signed or sent, and a run takes a few seconds.

```sh
npx @useopentab/cli verify attacks   # CLI 0.1.5 and later
```

```text
PASS tab_bureau <13064,0>: requests it must refuse, dry-run on testnet
  ok   every request answered as expected: 35 of 35 (33 refusals, 2 controls)
  ok   checked in under 60 s: 6.6 s
…
PASS while the owner was flagged: the end of the reportDefault block of tab 11, height 51038394
  RESULT  ENTRYPOINT      EXPECTED                GOT                     ATTEMPT
  PASS    openTab         -7316 Flagged           -7316 Flagged           flagged owner: openTab on line 0 while its owner is flagged
  PASS    check_spend     NoGo(4 OwnerDefaulted)  NoGo(4 OwnerDefaulted)  flagged owner: check_spend of the owner’s other tab (10)
  PASS    reportDefault   -7327 NoDebt            -7327 NoDebt            report with no debt: reportDefault with no new evidence (no vouchers)
  …
```

Every case, its block and its code: [`packages/cli/README.md`](packages/cli/README.md#try-to-break-it-verify-attacks).
It shows that the deployed contract refuses these requests; it does not show that no other request
gets through ([`docs/threat-model.md`](docs/threat-model.md) covers more).

## Build with OpenTab

- [Build with OpenTab](https://app.useopentab.com/build): onboard your agent with `npx @useopentab/cli init`, have
  its owner open a credit line, pay calls on tabs with the buyer SDK, or put your own API on tabs behind tab-gate.
- [The agentWallet guide](https://app.useopentab.com/guides/agent-wallet): give an agent a payment wallet that is not
  its owner, with the raw ed25519 proof over the 162-byte `setAgentWallet` message, and check the result. On
  26 Nov 2026, 37 of the 1,232 Active testnet agents had one, 13 of them OpenTab's.
- EVM keys (CLI 0.1.4 and later): a buyer agent may sign with an EVM key instead of ed25519.
  `npx @useopentab/cli init --role buyer --key-type secp256k1` has keyd make a secp256k1 key and binds it in CIS-8
  under `eip155:84532` with an `ethereum-personal-sign` proof; the owner opens the line on it from the same consent
  page. The agent then signs the openTab agreement, its vouchers and the close with EIP-191 `personal_sign`. The
  seller checks each voucher; the bureau checks the agreement at openTab, the close at settleTab and a default
  report's vouchers. Sellers' own keys stay ed25519. A CI run on testnet:
  [`e2e/runs/2026-12-06-evm-line-052118Z`](e2e/runs/2026-12-06-evm-line-052118Z.md).
- [MCP tools on tabs](packages/mcp/README.md): add a seller's paid tools to an MCP host through `opentab mcp`, or
  serve your own routes as tools with tab-gate's `MCP_TOOLS` ([`services/tab-gate/README.md`](services/tab-gate/README.md)).
- AAuth agent tokens (opt-in; off in the hosted services): a buyer agent can present an AAuth agent token
  (AAuth Protocol draft -11) from Concordium's AAuth agent provider for its CIS-8-bound session key, each request
  signed by keyd, and tab-gate verifies it, checks it against the tab's buyer and names the agent to its upstream.
  Scout (`AAUTH_PROVIDER`), `opentab mcp --aauth-provider` and tab-gate (`AAUTH_ISSUERS`); see
  [`packages/aauth/README.md`](packages/aauth/README.md).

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
| `.github/workflows/` | CI (typecheck, tests, web build, contract tests, secret scan, dependency audits), the image builds, the nightly testnet run, the scheduled `verify demo` and the uptime check |
| `docs/` | Trust notes, provenance, decisions; the STRIDE threat model is [`docs/threat-model.md`](docs/threat-model.md); a DPIA draft ([`docs/dpia.md`](docs/dpia.md)); the dated [path to production](docs/path-to-production.md); operations runbooks in `docs/runbooks/` |

## What protects the buyer

A tab is credit that the seller extends, so most of the protocol protects sellers. The buyer is
protected by its own signatures:

- **The buyer caps every price.** Each voucher carries a `max_price` signed by the buyer's key. A
  receipt that charges more, or whose running total doesn't add up, is refused by the client
  ([`spec/ccd-tab-v1.md`](spec/ccd-tab-v1.md) §2.4 and §2.5).
- **Failed calls cost nothing.** tab-gate charges 0 for an upstream answer of 400 or above, a body
  that fails part way and a body over its size bound
  ([`services/tab-gate/README.md`](services/tab-gate/README.md)).
- **Every paid answer comes with signed evidence.** The seller's receipt hashes the request and the
  exact response body. Before the client pays for the next call, it checks that hash against the
  body it received, so the buyer keeps a seller-signed record of what it was sold.
- **A seller can prove only what the buyer signed.** A default is proven from the buyer's own
  vouchers and close statements, never from receipts alone. The last call on each lane is never
  provable, and the proven debt is capped at the tab's settled total plus its limit (§3.7).
- **The owner sets the ceilings.** No tab can exceed the line limit the owner approved, and keyd
  refuses any voucher that would take a tab over its limit.
- **Defaults have due process.** A cycle gets a grace period and a settle window before any report.
  A default is cured by paying. A human review can resolve it (`POST /v1/review`), and the flag
  expires after its TTL.

What is missing: a buyer cannot yet contest an answer it has already acknowledged. OpenTab's client
acknowledges a receipt once its signature, price and response hash check out; it does not judge
whether the answer was good. A dispute window inside each cycle ("contest before settle") is a
design on the [path to production](docs/path-to-production.md#designs-for-the-next-module).

## Honest limits

See [`docs/trust-notes.md`](docs/trust-notes.md). In short: accountable is not the same as endorsed;
the seller underwrites each tab; identity is not uniqueness; testnet identities are test-grade.
On testnet the services' account keys are wallet exports held as hosting secrets, not in a hardware
or KMS-backed signer ([`SECURITY.md`](SECURITY.md)).
[`docs/threat-model.md`](docs/threat-model.md) lists the threats per component (the MCP surface, the
A2A binding and card signatures included), the mitigations in the code, the single points of failure we
operate and what changes before mainnet.

## Provenance

We had no agent before this hackathon. All code and agents in this repository were written from
18 Nov 2026 (the first commit, `b0b711c`). See [`docs/provenance.md`](docs/provenance.md), which
also says how the repository was made.

## License

Apache-2.0.
