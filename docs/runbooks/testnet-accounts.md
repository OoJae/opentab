# Runbook: testnet identities and accounts

OpenTab needs separate owners (so the contract can tell buyers from sellers) and separate
operational accounts (sponsor, verifier anchors, deployer). Everything is on **testnet**.

## Scripted bootstrap (what we use)

`scripts/testnet/accounts.ts` creates our own identities and accounts with `@concordium/web-sdk`,
the same way a wallet does, without clicking through a browser wallet:

```bash
pnpm exec tsx scripts/testnet/accounts.ts seed                         # once: the project wallet
pnpm exec tsx scripts/testnet/accounts.ts identity <idx> <profile>     # seller | buyer | lapse | ops
pnpm exec tsx scripts/testnet/accounts.ts account <idx> <cred> <name>  # deploy, write key file, faucet
pnpm exec tsx scripts/testnet/accounts.ts status                       # addresses and balances
```

- **Identities** come from IdP 0, "Concordium testnet IP", which issues test identities from typed
  attributes. The script posts the test profile to the provider's form. The profiles are adult, EEA
  residents with documents valid until 2034, and identity expiry 2030-12, so the eligibility proof
  and `ctx.policies()` checks pass. These are V1 (seed-based) identities, so there is no "initial
  account": every account is an ordinary credential.
- **Accounts** are deployed with a credential deployment transaction and then receive their one
  faucet drop (20,000 CCD) before anything else. The faucet pays only once per account, and only
  to an account that has never received a transfer.
- **Secrets** live only in `~/opentab-keys/` (directory 0700, files 0600) and are never printed:
  - `project-wallet.json`: the 24-word recovery phrase of the project wallet;
  - `identities/<idx>.json`: the issued identity objects;
  - `<NAME>.export`: each account's signing key in the Browser Wallet export format, which
    `@concordium/web-sdk`'s `parseWallet` / `buildAccountSigner` and our tooling read directly. No
    manual key export is needed.
  - `accounts.json`: the address book (name, address, identity index, credential number, transaction hashes).

Never copy anything from `~/opentab-keys/` into the repository, a chat, or an issue.

## Layout

| Identity (index, profile) | Credential: account | Role |
|---|---|---|
| 0 seller | 0 `O1`, 1 `W_meter`, 2 `W_notary` | owner of Meter and Notary; their agentWallets |
| 1 buyer | 0 `O2`, 1 `W_scout` | owner of Scout; Scout's agentWallet |
| 2 lapse | 0 `O3`, 1 `O3p`, 2 `W_lapse1`, 3 `W_lapse2`, 4 `W_lapse3` | the staged defaulter and its owner's other agents (labelled STAGED); `O3p` is the same person's fresh account; `W_lapse3` is Lapse-3's agentWallet (created 25 Nov 2026) |
| 3 ops | 0 `O4`, 1 `SPONSOR`, 2 `SPONSOR2`, 3 `ANCHOR`, 4 `DEPLOYER`, 5 `CI_OWNER`, 6 `CI_WALLET`, 7 `W_bureau`, 8 `CI_SELLER_OWNER`, 9 `CI_SELLER1_WALLET`, 10 `CI_SELLER2_WALLET`, 11 `CI_OWNER2`, 12 `CI_PROBE2_WALLET`, 13 `CI_PROBE3_WALLET`, 14 `CI_SELLER3_WALLET`, 15 `ANCHOR_INDEX`, 16 `ANCHOR_DRP` | Bureau owner; sponsor and spare; verifier anchor account; contract deployer and admin; nightly E2E owner and wallet; Bureau's agentWallet; the golden path's CI sellers and, for its optional legs, a second CI owner, two CI buyer wallets and a third CI seller wallet; the indexer's standing-root anchor account (opt in) and the Bureau's DRP-1 anchor account (both created 20 Nov 2026) |

Addresses are recorded in `docs/provenance.md` (every account above, with its address) so external
usage can be counted separately. Which service sends from which account is in `SECURITY.md`.

## Seeing the accounts in Concordium Wallet

The owner steps that need a person (the eligibility proof and signing `openLine` or
`registerSeller`) run in **Concordium Wallet** for Chrome or Edge (Chrome Web Store id
`mnnkpffndmickbiakofclnpoiajlegmg`). To get the project identities and accounts into it:

1. Switch the wallet to **Testnet**.
2. Choose restore from a recovery phrase and enter the 24 words from
   `~/opentab-keys/project-wallet.json`. Open that file yourself; never paste the phrase anywhere
   except the wallet.
3. The wallet recovers the four identities from IdP 0 and finds their accounts.

Restoring replaces the wallet's current recovery phrase, so back up anything already in it first.

## Optional: business identity (T2)

"Global FinReg Testnet" (IdP 4) issues company identities on testnet. If it is available to
hackathon teams, create a company identity in Concordium Wallet for the business tier. The hosted
attestor offers T0 only (`OFFERED_TIERS=0`, `services/verifier/README.md`): it refuses T1 and T2,
which have never run on testnet, until that setting changes.
