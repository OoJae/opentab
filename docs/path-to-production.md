# Path to production

The dated plan from testnet v1 to a capped mainnet beta. Dates are targets, not commitments. Rows
that depend on Concordium shipping something say so, and they move if that work moves. What is
built and proven so far is in [`docs/decisions.md`](decisions.md); what has to change before real
funds are at risk is in [`docs/threat-model.md`](threat-model.md) (§8) and
[`docs/dpia.md`](dpia.md).

## Where testnet v1 stands (6 Dec 2026)

- `tab_bureau` `<13064,0>` runs a verifiable build, with its source archive attached to the release
  `tab_bureau-v2` (since the upgrade of 6 Dec 2026 that added EVM buyer keys; the earlier build's is
  `tab_bureau-v1`; both public with the repository since 6 Dec 2026).
- Fourteen services run on Railway with Postgres (the uptime monitor of 28 Nov included), nine of
  them on `useopentab.com`, and seven agents are registered wallet-first with valid badges. Three
  credit lines (3, 4 and 5) were opened from owner consent in Browser Wallet with a V1 proof (T0).
- On those lines: hosted paid runs, on-time and late settlements, a 400-call burst on 16 lanes, a
  STAGED default, its refusal (on 28 Nov also by a second seller) and its cure, all on testnet.
  `@useopentab/cli` 0.1.6 is on npm (since 6 Dec 2026; `verify attacks` and `watch` since 0.1.5), and in the official MCP Registry as `io.github.OoJae/opentab`.
- An adversarial review of 28 Nov 2026 and the hardening round of 29 Nov: the fixes are in the
  repository and run on every hosted service since the redeploy of 6 Dec 2026; what stays open is
  in the threat model's §6 (findings 19 to 36) and the decisions log (29 Nov).
- T1/T2 standing (`RevealAttribute`) is not proven, and the refusal scene uses T0 standing. The
  hosted attestor offers T0 only.

## Roadmap

| When | Milestone | Depends on |
|---|---|---|
| 8 Dec 2026, 00:00 UTC | Deploy freeze: hotfixes only, every service pinned to a recorded commit ([`docs/runbooks/freeze.md`](runbooks/freeze.md)) | |
| 9–11 Dec 2026 | **Testnet v1.** Submitted on 9 Dec (the repository and the `tab_bureau-v1` and `tab_bureau-v2` releases are public since 6 Dec 2026); hosted services kept up with at least 99% uptime from 9 to 11 Dec, as measured once a minute by the uptime monitor on Railway (`services/uptime`; `.github/workflows/uptime.yml` runs the same checks from GitHub a few times a day: `docs/runbooks/freeze.md`); the x402 binding's pull request open upstream | Opened as a draft on 26 Nov 2026 ([x402-foundation/x402#4456](https://github.com/x402-foundation/x402/pull/4456)); ready for review since 28 Nov, after its author reviewed it |
| Mid-Dec 2026 | A labelled preview of capital-backed tabs as a PLL Simple lock, on testnet | Protocol 11 reaching public testnet |
| Dec 2026 | Register a company. Apply to Concordium's grants programme with on-chain evidence. Finish the DPIA ([`docs/dpia.md`](dpia.md) is a draft) and brief counsel on the Consumer Credit Directive (CCD2), PSD2 and MiCA, and the reveal tiers (T1/T2) | Counsel |
| By 31 Jan 2027 | Prove the business tier (T2) on testnet: `RevealAttribute` (spike S4b) from a company identity of IdP 4, one T2 line opened through the consent page and checked with `opentab verify line`, then T2 offered by the hosted attestor (`OFFERED_TIERS`). Until then the consent page offers T0 only, and the mainnet beta, business tier only, cannot start | Browser Wallet and IdP 4 supporting the reveal on testnet |
| Dec 2026 – Feb 2027 | Swap in Concordium pieces as they ship: Human Consent Request for line consent, A2A Agent Verification for the handshake, the Concordium Signer for key handling (expected Feb 2027), and EURQ | Each piece shipping |
| 27 Jan 2027 | PLL Simple on mainnet: capital-backed tabs for large limits, beside identity-backed small ones | PLL Simple on mainnet on that date |
| 31 Jan 2027 | Independent security review of the contract and the services, covering a second `tab_bureau` module that closes the known limits of the deployed one (spec §3.12) and adds a contract mechanism for which sellers' settlements can step the cap ladder (the trust notes' "mainnet restricts ladder-eligible sellers" has none yet). The `tab_bureau` admin becomes a 2-of-3 multisig with a timelock | A reviewer engaged; the module built, upgraded on testnet with `docs/runbooks/bureau-upgrade.md` |
| 28 Feb 2027 | Capped mainnet beta against the mainnet registries `<10082,0>` and `<10081,0>`: business tier only, at most €5 per tab and €500 of total exposure | T2 proven on testnet; the review findings closed; the items of the threat model's §8 that the beta needs |
| Mar 2027 | PLL Enhanced: `tab_bureau` authenticates the lock's "send", which allows EURQ settlement without a witness | PLL Enhanced shipping |
| 31 Mar 2027 | Targets: at least 3 paying sellers (at least 1 from outside the team), at least 30 buyer agents under at least 10 business owners, and at least €2k settled | Adoption |
| Q2 2027 | A full audit, as a grant milestone. A second facilitator adopts the binding. Consumer lines only if counsel confirms they can be offered | The grant; counsel |

## Designs for the next module

None of these is built. Most need the second `tab_bureau` module from the 31 Jan 2027 row, so each
goes through the same review and testnet upgrade first.

- **Contest before settle (buyer disputes).** Today a buyer cannot contest an answer it has
  acknowledged (see the trust notes).
  - **How it would work:** within a cycle's grace period, the buyer's key signs a contest that names
    receipts by tab, lane, seq and receipt hash, with a reason. `settleTab` then pays the close
    total minus the contested charges, and `reportDefault` leaves them out of the proven debt until
    the contest is answered.
  - **How a contest is answered:** the seller withdraws the charge with a signed credit, or asks for
    review. A human review then gets the receipts (which hash the request and the response) and the
    delivered body, as defaults get one today.
  - **Limits:** the seller's policy caps the contested share of a cycle, so contesting is not a free
    way out of paying. Contests won and lost count in both the buyer's and the seller's history.
- **Owner policy in the line terms.**
  - **What the owner sets:** an allow-list of sellers, a cap per seller below `per_seller_max`, a
    daily cap inside long cycles and an expiry.
  - **Who checks it:** `openTab` and keyd. This works like the limits of an open-banking
    variable-recurring-payment consent.
- **Graded payment history.**
  - **What is recorded:** the days late of each cycle, weighted by amount and recency, in place of
    OnTime/Late alone.
  - **Stepping up the cap ladder:** it needs on-time settlements with at least two sellers.
  - **How it is decided:** by deterministic rules, still with no AI scoring.
- **Notice before a report.**
  - **The notice:** the owner hears when a cycle is past due, before the settle window ends.
  - **What sellers see:** a technical default (a signer or node outage, cured within hours) is told
    apart from a wilful one.
- **Seller protection beyond the limit.**
  - **Capital-backed tabs:** PLL, on the roadmap above.
  - **Financial products by third parties:** a guarantee pool that sellers pay into and that pays a
    share of a proven default, and the early sale of signed vouchers as receivables. Both need
    counsel.
- **Tabs in front of any x402 seller.** A tab-gate operator pays an x402 `exact` seller per call,
  bills the buyer on a tab and underwrites the buyer itself. A buyer then gets one tab across
  sellers that never integrated OpenTab.
- **Standing in place of a deposit.** Capital-backed batch-settlement bindings lock the buyer's
  funds before the first call. A seller that reads the bureau could ask a smaller deposit from a
  buyer in good standing. We would propose this for discussion on the binding's pull request.

## What the beta does not do

- No consumer lines: business identities only, until counsel confirms (Q2 2027 at the earliest).
- No large limits on identity alone: large limits are for capital-backed tabs (PLL), and
  identity-backed tabs stay small.
- No settlement in tokens other than CCD before PLL Enhanced, unless a witness signs it.
