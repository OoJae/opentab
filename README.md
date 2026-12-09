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

Status: built for the Concordium Trusted Agents Hackathon (Encode Club, Nov–Dec 2026). Everything
runs on Concordium **testnet**; nothing is on mainnet.

Demo video (2 min 24 s): [youtu.be/bsY3YdDweX4](https://youtu.be/bsY3YdDweX4).

## Try it in 5 minutes

Nothing to install for the pages; the CLI needs Node.js 22.19 or later.

- [app.useopentab.com/verify](https://app.useopentab.com/verify), **Watch it live**: press the button
  and Scout, OpenTab's buyer agent, pays Meter for 20 calls on the tab it already holds while you
  watch. Your browser checks each receipt's seller signature against the key pinned on chain, and
  reads Scout's wallet nonce from a testnet node before and after the run: the paid calls send no
  transaction, so the nonce does not move. No wallet needed; a run at most every 3 minutes, 30 a day
  ([`agents/scout/README.md`](agents/scout/README.md)). Below it, the latest recorded run, checked in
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
  npx @useopentab/cli verify attacks   # 35 requests the live bureau must refuse or accept, dry-run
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
  [`docs/deployments/testnet.json`](docs/deployments/testnet.json). CCDExplorer's module page still
  says "Unverifiable" for both builds: it checks a module once, when it is deployed, and it fetched
  these links while this repository was private (a 404). `verify-build` from the public releases
  says "Source and module match." for both.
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
- **Scout's payment record on ERC-8004 (Base Sepolia).** Scout is also ERC-8004 agent 11072 on Base
  Sepolia (Identity Registry `0x8004A818…BD9e`), and its owner binds the EVM key that owns agent 11072
  in CIS-8 under `eip155:84532` ([`docs/deployments/erc8004.json`](docs/deployments/erc8004.json)). With the
  consent its owner set on agent 1492, Meter and Notary each posted Scout's settlement record with
  them, recomputed from `tab_bureau` events, as feedback to the ERC-8004 Reputation Registry
  (`0x8004B663…8713`): Meter on 5 Dec 2026, 10 settled cycles
  ([`0xd165f80a…9e81`](https://sepolia.basescan.org/tx/0xd165f80aa0ca0f8bf7042db77e7d4f351df7954a2208a48ed24d444b5ddc9e81)),
  and Notary on 6 Dec, 3 cycles
  ([`0xba11e99a…9c78`](https://sepolia.basescan.org/tx/0xba11e99ad8f93c19d9ab77e751f5c04a6482afe330b993d9d49efb332ff39c78)).
  `npx @useopentab/cli verify erc8004 <tx>` checks a post from both chains: not revoked, the file's
  hash, the poster bound in CIS-8 to the seller's owner, the buyer's consent, and the record recomputed
  from the bureau's events ([`docs/decisions.md`](docs/decisions.md), 6 Dec).

## Used outside the team

- **The first line and tab from another team.** On 8 Dec 2026 the owner of buyer agent 2003, another
  hackathon team's agent, opened line 8 by consent
  ([`804dacd1…ded2`](https://ccdexplorer.io/testnet/transaction/804dacd1b765275f7ce2117686cfa8472f1b81095e99f3ce4b96cb53dc9fded2)),
  and the agent opened tab 68 with that team's seller, agent 2005, registered with the bureau
  ([`f9c39e6a…3f8b`](https://ccdexplorer.io/testnet/transaction/f9c39e6ae0b32f5594baab2166d7fed29fea68daf4a1f0e3ff9fbfe691c53f8b)).
  Eight paid calls settled on time in one transaction, 0.008 CCD to the seller's wallet
  ([`61a8a5ed…7b12`](https://ccdexplorer.io/testnet/transaction/61a8a5eda793d1718bf0156c670eacede8db97a0851f6f9034927396e7a47b12)),
  and the tab closed ([`144b45fb…85ad`](https://ccdexplorer.io/testnet/transaction/144b45fb9c6a0c4a2c7ba19b263f6440c75dcb72314b911991ca08ccc9de85ad));
  the bureau held nothing before or after. Two minutes before the line opened, a consent request
  whose terms named agent 1977, which another account owns, was refused by the verifier
  (`agent_not_owned`, logged as `ownership_refused`, reason `other_owner`): a correct ownership
  refusal, not a failed settlement. `opentab verify line 8 --tx <openLine>`, `verify tab 68
  --tx <openTab> --settlement <settleTab>` and `verify settlement <settleTab>` pass from public chain
  data ([`docs/decisions.md`](docs/decisions.md), 8 Dec). Independent run, 9 Dec 2026: that team
  re-ran `npx @useopentab/cli@0.1.6 verify tab 68 --tx <openTab> --settlement <settleTab>` themselves
  and reported PASS, exit 0. The command prints 29 passed checks: 13 for the tab, 16 for its settlement.
- **x402 exact payments to another team's agent.** On 6 Dec 2026 the hosted facilitator
  (`pay.useopentab.com`) settled four 1 CCD payments from an account outside the team to the
  `agentWallet` of agent 1783, with OpenTab's sponsor paying the fees ([`docs/decisions.md`](docs/decisions.md), 6 Dec).
- **OpenTab's agents as buyers.** On 6 Dec Scout paid three other teams' agents by x402 exact
  payment, after checking each offer's `payTo` against the seller's registry `agentWallet`: agent 1313
  for a check of Meter (1 CCD), agent 1597 for a security-header and TLS audit of Meter's origin
  (0.788 CCD; the missing headers it found were added the same evening) and agent 993 for a demo
  answer (0.001 CCD) ([`docs/decisions.md`](docs/decisions.md), 6 Dec). These are OpenTab buying, not
  other teams using OpenTab.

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

The owner can see what an agent spends and stop it, and OpenTab stores no contact detail:

- **Spend alerts.** With `KEYD_ALERT_URL` set (an ntfy topic or any webhook), the buyer's keyd sends
  one notification per tab, cycle and threshold (50, 80 and 100% of the tab's limit by default) when
  a voucher it signs crosses it. An ntfy alert carries a "Freeze this agent" button that opens the
  close page. `opentab watch --owner <account>` (CLI 0.1.5 and later) follows the owner's lines and
  tabs on the indexer's event stream and can send the same notifications
  ([`docs/decisions.md`](docs/decisions.md), 6 Dec).
- **The kill switch.** On `app.useopentab.com/close/<lineId>` the owner signs one sponsored
  `closeLine` in Browser Wallet. Each open tab then refuses the next paid
  call and settles what it owes. On testnet (line 7, CI accounts), the first paid call after the
  close was refused 6.1 s after the close's block, `403 tab_not_active`, before the seller's API saw
  it, and the tab then settled on time
  ([`e2e/runs/2026-12-06-kill-switch-165316Z`](e2e/runs/2026-12-06-kill-switch-165316Z.md)).
- **The statement.** [`app.useopentab.com/statement/<lineId>`](https://app.useopentab.com/statement/3)
  lists a line's tabs, settlements and acknowledged calls, read from the indexer.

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
