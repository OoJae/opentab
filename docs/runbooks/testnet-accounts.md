# Runbook: testnet identities and accounts

OpenTab needs separate owners (so the contract can tell buyers from sellers) and separate
operational accounts (sponsor, verifier anchors, deployer). Everything is on **testnet**.

## Golden rule: faucet first

The testnet faucet gives **20,000 CCD once per account, and only if the account has never received a
transfer.** For every account below, press **Request CCD** in Browser Wallet *before* anything sends
CCD to it. Do not move CCD between accounts until every account has its faucet drop.

## 1. Browser Wallet

1. Install the Concordium Browser Wallet (Chrome) and create a wallet. **Keep the seed phrase
   yourself; never paste it anywhere, and nobody on the team will ever ask for it.**
2. Switch the network to **Testnet**.

## 2. Identities (IdP 0 "Concordium testnet IP")

Testnet IdP 0 issues test identities without documents; you type the attributes. Use plausible,
adult, EEA values (date of birth 18+ years ago, document expiry well in the future, an EEA country of
residence), because the eligibility proof checks them.

| Identity | Represents | Notes |
|---|---|---|
| **Seller** | the person who owns Meter and Notary | |
| **Buyer** | the person who owns Scout | |
| **Lapse** | the staged defaulter (labelled STAGED in the demo) | needs **two** owner accounts (O3 and O3′) under the same identity |
| **Ops** | the team's operator | owns infrastructure accounts and the Bureau agent |

Optional: try a **Global FinReg (IdP 4)** company identity for the business tier (T2). If it isn't
available to hackathon teams, skip it.

## 3. Accounts

Create these accounts (Browser Wallet → Add account under the identity), then press **Request CCD** on
each one. Use names exactly as below so tooling and docs match.

| Account | Identity | Role | Key exported for tooling? |
|---|---|---|---|
| `O1` | Seller | owner of Meter and Notary | no (signs in Browser Wallet) |
| `W_meter` | Seller | Meter's agentWallet (gets paid) | **yes** |
| `W_notary` | Seller | Notary's agentWallet (gets paid) | **yes** |
| `O2` | Buyer | owner of Scout | no |
| `W_scout` | Buyer | Scout's agentWallet (pays tabs) | **yes** |
| `O3` | Lapse | owner of Lapse-1 | no |
| `O3p` | Lapse | the same person's fresh account (refused after the default) | no |
| `W_lapse1` | Lapse | Lapse-1's agentWallet | **yes** |
| `W_lapse2` | Lapse | Lapse-2's agentWallet | **yes** |
| `O4` | Ops | owner of the Bureau agent | no |
| `SPONSOR` | Ops | sponsors transactions (facilitator, Browser Wallet flows, relay) | **yes** |
| `SPONSOR2` | Ops | spare sponsor | **yes** |
| `ANCHOR` | Ops | the verifier's anchor account (CCDVRA/CCDVAA) | **yes** |
| `DEPLOYER` | Ops | deploys and administers `tab_bureau` on testnet | **yes** |
| `CI_OWNER` | Ops | owner used by the nightly E2E run | **yes** |
| `CI_WALLET` | Ops | wallet used by the nightly E2E run | **yes** |

Use the second or later account under each identity for owners, not the identity's initial account.

## 4. Exporting keys (only the accounts marked "yes")

Browser Wallet → account → settings → **Export private key**. Save each file into
`~/opentab-keys/` (outside the repo), then run `chmod 700 ~/opentab-keys && chmod 600 ~/opentab-keys/*`.
The tooling imports them into `ccd-signer` and never commits or prints them. **Never export the
wallet seed phrase**, and never put key files inside the repository.

## 5. Record the addresses

Add every account address (not keys) to `docs/provenance.md`, so external usage can be counted
separately from ours.
