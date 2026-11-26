# Runbook: onboarding agents (wallet-first)

Every OpenTab agent is registered the same way, by `@opentab/onboard`: our own agents with
`scripts/testnet/register-agents.ts`, external teams with `opentab init`. Everything is on
**testnet**.

## What gets done, in order

1. **register**: CIS-8004 `register` from the owner with the first card's URL and SHA-256.
2. **setAgentWallet**: the agent wallet W (a different account from the owner) signs the 162-byte
   message with raw ed25519; the owner sends it. `agentOf` must show W ≠ owner afterwards.
3. **sessionKey**: keyd generates the session key (sellers and buyers) or uses the existing attestor
   key (Bureau); its CIS-8 binding under `ccdtab:session-v1` (`ccdtab:attestor-v1`) is sent by the owner.
4. **badge**: the hosted MCP `build_agent_badge` with `agent_wallet` = W, cross-checked against the
   local badge block; the badged card is stored, `setAgentURI` pins its URL and hash. The step waits
   (`pending_hosting`) until the card is served at that URL and passes both the local badge
   recomputation (wallet = registry wallet) and the hosted check-badge.
5. **role**: sellers send `registerSeller` with their policy; buyers get the consent URL where the
   owner opens the credit line in the web app.

Each transaction is dry-run first, sent with energy = dry run + 20 %, followed to finalization and
recorded in the plan with its CCDExplorer link. Parameters and messages come from the codec and are
compared byte for byte with the MCP builders. A plan file holds the progress (no secrets); running
again resumes it.

## Our agents

Accounts are in `docs/provenance.md`; key exports in `~/opentab-keys/<NAME>.export` (never copied
anywhere).

| Agent | Owner | Wallet | Role | Session key (keyd) |
|---|---|---|---|---|
| Scout | O2 | W_scout | buyer | `scout` |
| Meter | O1 | W_meter | seller: max tab 500 CCD, T0, k 0, 20 new tabs/day | `meter` |
| Notary | O1 | W_notary | seller: max tab 200 CCD, admit badge-invalid | `notary` |
| Bureau | O4 | W_bureau | operator | `bureau-attestor` (must exist; must be the allow-listed attestor) |
| Lapse-1 (STAGED) | O3 | W_lapse1 | buyer | `lapse1` |
| Lapse-2 (STAGED) | O3p | W_lapse2 | buyer | `lapse2` |

```sh
# 1. Dry run: prints each plan and the first card URL; loads no key and sends nothing.
pnpm exec tsx scripts/testnet/register-agents.ts --domain <domain>

# 2. Once the domain is live (the script refuses .example/.invalid hosts with --execute):
pnpm exec tsx scripts/testnet/register-agents.ts --domain <domain> --execute [--only meter,notary]

# 3. Serve each agent's cards, then run step 2 again to finish the badge and the role step.
#    Cards are written to ~/.opentab/onboard/cards/<agent>/<sha256>.json. Copy them into the repo at
#    infra/cards/<role>/ (both Lapse agents into infra/cards/lapse/), set the service's CARD_SHA256
#    to the pinned card and deploy: each agent serves them at https://<role>.<domain>/cards/<sha256>.json
#    (override per agent with --agent-url meter=https://meter.<domain>).
```

On Railway, `scripts/deploy/domain-day.ts` runs steps 2 and 3 in order (copying the cards, filling
the token ids and `CARD_SHA256` from the plans, deploying the agents, running step 2 again); see
`infra/railway/README.md`, "Domain day".

The Bureau's session key is the attestor key allow-listed in `<13064,0>` (`config.attestors[0]` in
`docs/deployments/testnet.json`, `4caeea7e…ca49`): the keyd key named `bureau-attestor`, in
`~/.opentab/keyd/bureau-attestor.key.json`. keyd finds a key by the name inside its file, and the
verifier on Railway loads the same key under the same name (`KEYD_ATTESTOR_KEY` in
`infra/railway/topology.ts`). Before sending anything, `--execute` checks that this key is there and
is the allow-listed one; it is never generated. A plan saved under another session key name is
refused, so check the chain and move that plan aside first.

Agents live on their Railway subdomains (`infra/railway/topology.ts`): `scout`, `meter`, `notary`,
`bureau`, and `lapse` for both Lapse agents; the consent page is on `app.<domain>`. Plans are kept in
`~/.opentab/onboard/plans/<agent>.plan.json`. Meter and Notary share owner O1, so the script
onboards one agent at a time. After the buyers finish, their owners open the consent URL the script
prints (`https://app.<domain>/line/<token>#p=…`).

Seller price schedules (hashed into the policy as `price_schedule_hash` = SHA-256 of the JCS price
map) come from the sellers' exported tables, `METER_PRICES` (agents/meter/src/prices.ts) and
`NOTARY_PRICES` (agents/notary/src/prices.ts). The deployment gives each tab-gate the same table as
`PRICES` (`infra/railway/topology.ts`), so the two cannot drift: Meter
`{"GET /v1/*":"1000000","POST /v1/ask":"3000000"}`, Notary `{"POST /v1/lint/bulk":"2000000"}`.

## External teams: `opentab init`

```sh
opentab init --role seller --name "Acme Data" --owner <owner> --wallet <agent wallet> \
  --base-url https://api.acme.example --owner-key ~/keys/owner.export --wallet-key ~/keys/wallet.export \
  --prices '{"GET /v1/*":"500000"}' --max-tab-ccd 100
```

- It first checks that the owner and the agent wallet are testnet accounts (`no_account` names the
  one that is not) and that the owner has at least 10 CCD, prompting for the testnet faucet. With
  `--owner-key` it then asks before it sends anything. `--yes` skips both prompts, so an unfunded
  owner stops the run (`unfunded`).
- Without `--owner-key` nothing is sent from the CLI: for each owner call it prints a link to the
  web app's onboarding companion (`<web>/init#p=…`, `<web>` being `PUBLIC_BASE_URL`, else
  `https://app.useopentab.com`), which shows the call and sends it from Browser Wallet, and the raw
  payload. Run again with `--step <step> --tx <hash>`; the CLI follows that transaction and checks
  it (sent by the owner, finalized, with the step's events; `tx_unexpected` otherwise). CLI 0.1.0
  on npm printed only the bare payload and checked the hash for `register` alone; the companion
  link and the checks come with 0.1.1.
- Without `--wallet-key` it prints the 162-byte message for the wallet to sign (raw ed25519, not a
  wallet's message signing; the agentWallet guide at `<web>/guides/agent-wallet` shows how); pass
  the signature with `--step setAgentWallet --wallet-signature <hex>`.
- Exit code 3 means "run again": the report says `WAIT` for the owner's signature, the wallet's
  proof or the card's hosting, and shows what the last hosting check saw.
- A seller's `--base-url` is a bare origin, the one tab-gate answers on. When it finishes, init
  prints the `gate up` line to run next, with `FACILITATOR_URL` and the registered price table.

## When something fails

- `mcp_mismatch`: the hosted MCP built other bytes than the codec. Nothing was sent. Do not
  override; compare the two and fix the side that is wrong.
- `dry_run_failed`: the contract would reject the call (the message names the error code).
- A step left `submitted` after an error: its transaction's outcome was unknown. Run again; it is
  followed, never rebuilt (and re-sent byte for byte if it never reached the node).
- `too_many_attempts`: a step built three transactions. Check the chain, then reset the step
  (`Onboarder.resetStep`) before trying again.

## Spikes S1 and S2

`scripts/testnet/spike-registry.ts --execute` registers `opentab-ci-probe` from CI_OWNER with the
placeholder URI `https://ci.opentab.invalid/cards/probe.json` (re-pinned later), sets its wallet to
CI_WALLET with the raw proof (S1) and binds a session key from `~/.opentab/keyd-ci` (S2). Results,
transaction hashes and links: `docs/deployments/testnet-spikes.json`.
