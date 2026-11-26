# 2026-11-26-notary-repair-071734Z: CI badge repair on testnet (PARTIAL RECORD)

**Partial record.** The run stopped in `hosting`: waiting for the card to be hosted (https://app.useopentab.com/ci/cards/agent-1307-2026-11-26-071734Z.json: TIMEOUT: no complete response within 5000 ms): commit e2e/testnet/cards/agent-1307-2026-11-26-071734Z.json and docs/deployments/testnet-ci.json, deploy the web app, then run notary-repair.ts --execute again

It lists every transaction that went out before it stopped, so none is lost. `notary-repair.ts --execute` resumes the
run from where it stopped and never pays for this repair again: a settled payment goes on from Notary's answer, which
the run kept before checking it. If that answer was not kept, the run stops each time with the payment's hash: Notary
delivers one repair per payment, so only `--new` buys another (another 25 CCD).

Started 2026-11-26T07:17:34.439Z by `e2e/testnet/notary-repair.ts --execute`. **CI-labelled**: the agent (1307, the golden
path's CI probe), the payer (CI_WALLET, its agentWallet) and the owner (CI_OWNER) are team CI accounts
(docs/provenance.md); Notary is OpenTab's own seller agent. Nothing here is customer activity.

## Why

Agent 1307 was registered with a placeholder `agent_uri` (`https://ci.opentab.invalid/...`) and no metadata hash, so its
badge could not verify, and a seller that refuses invalid badges (the handshake's P1 badge check) would refuse it. Its owner
bought the repair the way any owner would and pinned the result.

## The repair

- Free lint of the registered card: fail, failed `card.fetched`.
- Free lint of the card sent inline (the owner's draft; the registered URI cannot be fetched): fail, failed `badge.present`.
- Paid 25.000000 CCD by x402 exact from CI_WALLET to Notary's registry agentWallet [`3hC6uLjL…`](https://ccdexplorer.io/testnet/account/3hC6uLjLrh2SZ95XrjykJWdxAKpnAnbEGka8vbAgPcwbuCZDo1) (agent 1495), the fee paid by the facilitator's sponsor: [`215db144…`](https://ccdexplorer.io/testnet/transaction/215db144d18e54faac525109ee5e9d0055212e543cbc2e1fd953136eb089c8ae).
- Notary's answer: before `badge.present` failed, after every rule passes (warnings `a2a.skills`); Concordium badge block set (agentWallet = the registry agentWallet); not fixable here: none.
  Prose unchanged, explanations by llm; badge block from mcp, setAgentURI parameter from mcp.
- Checked by the run, not trusted: the bytes hash to the stated SHA-256, they are hosted where the run asked, the setAgentURI
  parameter is the local encoding of (token, URI, hash) for the owner's zero-amount call, and the badge recomputes valid over the bytes.
- The card: `cb17e648dd00e05cbf648fc8c51cb0905051c49aa5f48d5bb3c00805f3d9c1b6`, 2074 bytes, committed as `e2e/testnet/cards/agent-1307-2026-11-26-071734Z.json` and hosted at https://app.useopentab.com/ci/cards/agent-1307-2026-11-26-071734Z.json.

## Transactions

| Kind | What | Transaction | Energy (NRG) | Fee (CCD) | Paid by |
|---|---|---|---|---|---|
| exactPayment | x402 exact payment for Notary's repair of agent 1307: 25.000000 CCD from CI_WALLET to Notary's registry agentWallet (agent 1495), sponsored | [215db144…](https://ccdexplorer.io/testnet/transaction/215db144d18e54faac525109ee5e9d0055212e543cbc2e1fd953136eb089c8ae) | 635 | 5.210967 | SPONSOR |

## Re-check

```sh
pnpm --dir packages/cli opentab verify demo --bundle "$PWD/e2e/runs/2026-11-26-notary-repair-071734Z-partial.json"
pnpm --dir packages/cli opentab verify tx 215db144d18e54faac525109ee5e9d0055212e543cbc2e1fd953136eb089c8ae
curl -s https://app.useopentab.com/ci/cards/agent-1307-2026-11-26-071734Z.json | shasum -a 256
```

`verify demo` checks every transaction listed and then refuses the record as a whole (`run.partial`); `verify tx` checks one.
