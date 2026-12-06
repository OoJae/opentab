# Path to production

The dated plan from testnet v1 to a capped mainnet beta. Dates are targets, not commitments. Rows
that depend on Concordium shipping something say so, and they move if that work moves. What is
built and proven so far is in [`docs/decisions.md`](decisions.md); what has to change before real
funds are at risk is in [`docs/threat-model.md`](threat-model.md) (§8) and
[`docs/dpia.md`](dpia.md).

## Where testnet v1 stands (29 Nov 2026)

- `tab_bureau` `<13064,0>` runs a verifiable build, with its source archive attached to the release
  `tab_bureau-v2` (since the upgrade of 6 Dec 2026 that added EVM buyer keys; the earlier build's is
  `tab_bureau-v1`; both private with the repository until 9 Dec).
- Fourteen services run on Railway with Postgres (the uptime monitor of 28 Nov included), nine of
  them on `useopentab.com`, and seven agents are registered wallet-first with valid badges. Three
  credit lines (3, 4 and 5) were opened from owner consent in Browser Wallet with a V1 proof (T0).
- On those lines: hosted paid runs, on-time and late settlements, a 400-call burst on 16 lanes, a
  STAGED default, its refusal (on 28 Nov also by a second seller) and its cure, all on testnet.
  `@useopentab/cli` 0.1.4 is on npm (since 6 Dec 2026).
- An adversarial review of 28 Nov 2026 and the hardening round of 29 Nov: the fixes are in the
  repository and reach the hosted services when they are redeployed; what stays open is in the
  threat model's §6 (findings 19 to 36) and the decisions log (29 Nov).
- T1/T2 standing (`RevealAttribute`) is not proven, and the refusal scene uses T0 standing. The
  hosted attestor offers T0 only.

## Roadmap

| When | Milestone | Depends on |
|---|---|---|
| 8 Dec 2026, 00:00 UTC | Deploy freeze: hotfixes only, every service pinned to a recorded commit ([`docs/runbooks/freeze.md`](runbooks/freeze.md)) | |
| 9–11 Dec 2026 | **Testnet v1.** Submitted on 9 Dec; the repository and the `tab_bureau-v1` and `tab_bureau-v2` releases made public; hosted services kept up with at least 99% uptime from 9 to 11 Dec, as measured once a minute by the uptime monitor on Railway (`services/uptime`; `.github/workflows/uptime.yml` runs the same checks from GitHub a few times a day: `docs/runbooks/freeze.md`); the x402 binding's pull request open upstream | Opened as a draft on 26 Nov 2026 ([x402-foundation/x402#4456](https://github.com/x402-foundation/x402/pull/4456)); ready for review since 28 Nov, after its author reviewed it |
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

## What the beta does not do

- No consumer lines: business identities only, until counsel confirms (Q2 2027 at the earliest).
- No large limits on identity alone: large limits are for capital-backed tabs (PLL), and
  identity-backed tabs stay small.
- No settlement in tokens other than CCD before PLL Enhanced, unless a witness signs it.
