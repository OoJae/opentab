# Security

This is testnet software. Do not use it with real funds.

## Where the keys are (testnet, as deployed on 29 Nov 2026)

**Account keys** (agent wallets, sponsors, relay, anchor accounts) are Concordium Browser Wallet
key exports, not keys in an encrypted signer:

- On Railway, each one is a sealed base64 variable of the service that sends from it
  (`SECRET_FILE__<NAME>`, listed in [`infra/railway/topology.ts`](infra/railway/topology.ts)). For
  the nightly testnet run they are secrets of the GitHub environment `testnet-nightly`, which only
  jobs on `main` can read.
- At start, [`infra/entrypoint.mjs`](infra/entrypoint.mjs) writes each one to a `0600` file on a
  tmpfs (`/dev/shm`), owned by the service's user, and removes the variable from every process's
  environment ([`infra/railway/README.md`](infra/railway/README.md), "How secrets reach a container").
  `cvs`, Concordium's credential verification service, does the same with its own entrypoint
  (`infra/cvs/entrypoint.sh`).
- Our services sign with `KeyFileAccountSigner` (`packages/keyd/src/account/keyFileSigner.ts`),
  in their own process; `cvs` reads its export itself. The key is plaintext in that file and in
  that process's memory while the service runs. Anyone who can read the Railway variables or the
  GitHub environment's secrets can sign as that account.
- Which service holds which account: the facilitator SPONSOR and SPONSOR2, `cvs` ANCHOR, Scout
  W_scout, Lapse W_lapse1 and W_lapse3, the Bureau ANCHOR_DRP, and the indexer ANCHOR_INDEX (opt in,
  not set). The nightly run's environment holds CI_WALLET, CI_SELLER1_WALLET, SPONSOR and SPONSOR2
  (`.github/workflows/nightly-testnet.yml`); SPONSOR and SPONSOR2 are shared with the hosted
  facilitator until CI has accounts of its own. The owner accounts and DEPLOYER (the bureau's
  admin) are on no server: they sign from the operator's machine, where every export is a `0600`
  file in a `0700` directory ([`docs/runbooks/testnet-accounts.md`](docs/runbooks/testnet-accounts.md)).
- Owners of other teams' agents sign in Browser Wallet. Nobody is ever asked for a seed phrase.

An earlier plan kept account keys in `@ccd-agent-kit/ccd-signer` (an encrypted file, YubiKey
optional). It was dropped on 25 Nov 2026 because that package needs a native build the workspace
does not allow ([`docs/decisions.md`](docs/decisions.md), "Signers (S5)").
`CcdSignerAccountSigner` is still in keyd, tested against fakes only, and no hosted service uses it.
**Before mainnet**, account keys move to ccd-signer or to KMS- or HSM-backed signing
([`docs/threat-model.md`](docs/threat-model.md) §5.2 and §5.9).

**Session keys and the Bureau's attestor key** live only in `keyd`
([`packages/keyd`](packages/keyd/README.md)). A key reaches a container as a sealed `KEYD_KEY__*`
variable. The entrypoint starts keyd as its own user (uid 1001), waits until keyd has loaded the
key, and deletes the key file, so the key stays in keyd's memory. The service reaches keyd only
through its Unix socket. keyd signs typed messages only after its policy checks (lane state,
spending bounds, attestation lifetimes), and has no call that signs arbitrary bytes.

**Models** hold no keys and are never given a signing tool. Scout's planner has two tools that
spend (`meter_query`, `notary_bulk_lint`), and `choose_payment` can open a tab: deterministic code
makes each payment, under fixed caps.

## Secrets policy

- **No keys in the repository, ever.** Not in code, tests, fixtures, CI logs or commit history.
  `.gitignore` blocks the common names (`*.export`, `*.key`, `*.key.json`, `*.seed`, `.env`), but the
  rule is about content, not names.
- CI scans the whole history with gitleaks on every push to `main` and every pull request
  (`.gitleaks.toml`). The ed25519 seed and
  signing-key rules cover every path, and a rule finds 12 or more BIP39 words in a row (a recovery
  phrase). Deployment records and test fixtures are allowed only for the generic API-key rule,
  because they hold public keys.
- Test vectors use fixed throwaway seeds that are clearly labelled as test values and never funded.

## Reporting a vulnerability

**Today the repository is private.** If you can read it, open a draft security advisory on this
repository (Security, then Advisories, then "New draft security advisory"), or tell the repository
owner (`OoJae` on GitHub) directly. Please do not open an issue or a pull request for it. The same
goes for the hosted services at `*.useopentab.com`.

<!-- owner: add a contact address for people without access to the repository, if wanted -->

**Once the repository is public**, private vulnerability reporting will be turned on: use "Report a
vulnerability" on the repository's Security tab ([`docs/runbooks/go-public.md`](docs/runbooks/go-public.md)).
