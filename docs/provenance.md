# Provenance

- We had **no agent before this hackathon**. All code and agents in this repository were written
  from **18 Nov 2026** onwards, for the Concordium Trusted Agents Hackathon.
- Agents built here: Scout (buyer), Meter and Notary (sellers), Bureau (eligibility attestor), and
  Lapse-1/Lapse-2/Lapse-3 (a staged defaulter and its owner's other agents, always labelled STAGED).
- The agents' LLM steps use Anthropic's Claude (`claude-opus-5-5`).

## How this repository was made

- **From the git history.** The first commit is `b0b711c` ("tab_bureau contract, ccd-tab/v1 codec
  and registry reads"), dated 18 Nov 2026 at 12:54 UTC, and every commit has the same author.
  `git log --reverse --date=iso` shows when each part was written.
- **AI coding assistants.** Development used AI coding assistants (Anthropic's Claude) to write and
  review code, tests and documentation. <!-- owner: review wording -->

## Team-controlled accounts

Every account we control is listed here, so that usage metrics can separate our activity from
external activity. The usage metrics count these accounts' activity as ours, never as external.

All are testnet accounts created by `scripts/testnet/accounts.ts` (see
`docs/runbooks/testnet-accounts.md`) under four test identities from IdP 0 ("Concordium testnet IP"),
on 18 Nov 2026 unless the role says otherwise. Each account's first incoming transaction is its
20,000 CCD faucet drop.

| Account | Address | Identity / credential | Role |
|---|---|---|---|
| `O1` | `3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG` | seller / 0 | owner of Meter and Notary |
| `W_meter` | `3Wpy6RiSnkqdFnQxwNQKGa4gxwP7Yy5QsYnnChYzYN3ggHirsE` | seller / 1 | Meter's agentWallet |
| `W_notary` | `3hC6uLjLrh2SZ95XrjykJWdxAKpnAnbEGka8vbAgPcwbuCZDo1` | seller / 2 | Notary's agentWallet |
| `O2` | `4s68H3GkZLJmAGUvjpc6oN7soAMqBTmkcxFcxPQDd5yNUXiS2X` | buyer / 0 | owner of Scout |
| `W_scout` | `4Mv2yhiDpfZYvUvmUU8VPtXtXFuc1hPA8ErcLew8t34LFWTPgj` | buyer / 1 | Scout's agentWallet |
| `O3` | `3Fw584tp3KzMeNfpRwbzc9aMoURZfmCzghpXwgYb9fmptLMFbE` | lapse / 0 | owner of Lapse-1 (STAGED) |
| `O3p` | `4AEsdu1FdQ266L8M7YDjiniSg6ExizA3tFDCvViMKtkzJEhn3A` | lapse / 1 | the same person's fresh account (STAGED) |
| `W_lapse1` | `3zMY9CET3YZ2hRPsLKBCCybG84JzRAhJCBTQYMDNXWBD4Gq84E` | lapse / 2 | Lapse-1's agentWallet (STAGED) |
| `W_lapse2` | `3rPE6ZCtJV4TUaUYjwgYG2e27qnNBSdUDM2yaMqJNEMebCqZbD` | lapse / 3 | Lapse-2's agentWallet (STAGED) |
| `W_lapse3` | `4EZu1ALA9xScEXbtmbqgo6K3CBzgSED1jxpvv2pezqVxyXQrzi` | lapse / 4 | Lapse-3's agentWallet (STAGED; created 25 Nov 2026, deploy `2c509646…`, faucet `a438d87c…`) |
| `O4` | `397n9BYoUymavXEc3oVQVRAdUkcCt3MiLwfHkfBXap7XY8oo5x` | ops / 0 | owner of the Bureau agent |
| `W_bureau` | `33UQzkVBXBuG59brmjv3uA2uJCMj4QnNn97t5FPSig7GjgALj5` | ops / 7 | Bureau's agentWallet (created 19 Nov 2026) |
| `SPONSOR` | `3DG5CPMm8SX6yFymJBs8C37ijkenDa3irdVF47pcUZ87KEkXrE` | ops / 1 | transaction sponsor (facilitator, wallet flows, relay) |
| `SPONSOR2` | `3eATHFosYU76oJmETE3PKBmmzVSYJYfFG7QEEu9Rq5dfqwvRXn` | ops / 2 | spare sponsor; relay account R of the golden path's local facilitator (`reportDefault`) |
| `ANCHOR` | `4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo` | ops / 3 | verifier anchor account (CCDVRA/CCDVAA) |
| `DEPLOYER` | `3sd3fK6BbwyKVaV3HKFX4e11tJvwKtc71R7driob1jCH1pPx7y` | ops / 4 | deploys and administers `tab_bureau` |
| `CI_OWNER` | `3bo3GZpLcA5mNakdq8uBndAR2JMk2rxYVAryTa3eh1pUYryBNP` | ops / 5 | nightly E2E owner |
| `CI_WALLET` | `4jynW1xpkbChDBbbsSsJTkqzwAZtLvAQemVdLsU5wAiQaPEDF1` | ops / 6 | nightly E2E wallet |
| `CI_SELLER_OWNER` | `3y72KbTqDiWwxMBo2uu7ytBkEzRgpoyBjLRFmPbQmogM6akNVL` | ops / 8 | owner of the two CI seller agents of the golden path (created 19 Nov 2026) |
| `CI_SELLER1_WALLET` | `4REvxqE1oc48FXfHj6ZTiqHdFxHfmSHP6ry4KC9NjdAvk16gaq` | ops / 9 | CI seller 1's agentWallet (created 19 Nov 2026) |
| `CI_SELLER2_WALLET` | `3UrRJHiUmYPTpac1m1Uo7kQuR71KLwCG2NBV1hmnAE4zPa6ZEZ` | ops / 10 | CI seller 2's agentWallet (created 19 Nov 2026) |
| `CI_OWNER2` | `4dD7MvbsUqZnzZ4bCd3jiZtajkr6KZeC46YnMiVZ9vpVbMyjXu` | ops / 11 | second CI buyer owner, the golden path's `drp` leg (created 20 Nov 2026) |
| `CI_PROBE2_WALLET` | `4o348rE1sqhuFqtmu7Sbko81SZaoT5g4j8a5jDKguSbdT1tcLE` | ops / 12 | agentWallet of CI_OWNER's second agent `ci-probe-2` (`rejected-open-line`, `cap-step`; created 20 Nov 2026) |
| `CI_PROBE3_WALLET` | `417CrsgifeQtAWKPZF6r2PgxRigGBKUTfwLGrpKmAQ2ESNvwLA` | ops / 13 | agentWallet of CI_OWNER2's agent `ci-probe-3` (`drp`; created 20 Nov 2026) |
| `CI_SELLER3_WALLET` | `3NhMtEpNigfuZDrPR9KD2rmdfPVy6RQTePpnNw1zdNdic4muXt` | ops / 14 | CI seller 3's agentWallet (`cap-step`; created 20 Nov 2026) |
| `ANCHOR_INDEX` | `3jdFXKP3cRiPKVJAgXW7Vi6DaV9Hmvryb9mQ93vSe16vsZQnH1` | ops / 15 | the indexer's daily standing-root anchor account (`OTSTD1`; opt-in; created 20 Nov 2026) |
| `ANCHOR_DRP` | `3mJWFAQpYYMSQLoTwWmGwNhBGSdL5XAaJYVwv7NnMuZmRgjE49` | ops / 16 | the Bureau's DRP-1 anchor account (`OTDRP1`; created 20 Nov 2026) |

Explorer: `https://ccdexplorer.io/testnet/account/<address>`.

## Accounts created on 20 Nov 2026

The four accounts created on 20 Nov 2026 for the golden path's optional legs
(`e2e/testnet/README.md`), with their credential deployment and their faucet drop, which was each
account's first incoming transaction:

| Account | Credential deployment | Faucet drop (20,000 CCD) |
|---|---|---|
| `CI_OWNER2` | `609a3e1b34b88be1357d2e2a02f1b767ac78829fe9bab1c5023c990f9dcccf94` | `c31f3614a953bd4ec59b0758ca8cfc55a30d5aedeacd7f9a3ab31647987e9c13` |
| `CI_PROBE2_WALLET` | `36243363db3fdbce5b446bc4e9b9d61a6310057042ee57330985b93a0b825b59` | `3e02963102c2b1ac86ae10204aeda4c01843abec6552a1da277195a8e53333f1` |
| `CI_PROBE3_WALLET` | `ae3f3b20351aa577439f2c7624ff86e620e9709eab8288ed8349b386afbb3026` | `eacdab6f4f368d751050cccda973479ff887485fb4d7dbf31dc663f065cd631c` |
| `CI_SELLER3_WALLET` | `af60853d1e379af486843814d1851b272a34e744db2ee791667a549788719a3c` | `1006ffcd6dee4b029024e0710a1cc9bcf131ee771705f4db995bfb9f4bac4232` |

CI_OWNER and CI_OWNER2 are credentials of the same ops test identity. In the `drp` leg they stand
for one person with two owner accounts, the pattern DRP-1 is about; both are test identities.

## Anchor accounts created on 20 Nov 2026

Two accounts created on 20 Nov 2026 so that each anchoring service sends from its own account and
no two senders share a nonce: ANCHOR stays with `cvs` (CCDVRA/CCDVAA, `ANCHOR_ACCOUNT` of the
verifier), ANCHOR_INDEX is the indexer's (daily `OTSTD1` root, opt-in) and ANCHOR_DRP the Bureau's
(DRP-1 `OTDRP1` roots). `infra/railway/topology.ts` names them. Their credential deployment and
their faucet drop, which was each account's first incoming transaction (afterwards each held
exactly 20,000 CCD and had sent nothing, next account nonce 1):

| Account | Credential deployment | Faucet drop (20,000 CCD) |
|---|---|---|
| `ANCHOR_INDEX` | `1c61290250283d2032a2cf86489d3a936225a137c4b1cb4139b686704fd45240` | `aefb7a6f2824da39d9f78dd887f8597676897177e0c50e6ec0b63fbe2c6c8f91` |
| `ANCHOR_DRP` | `451d407799c2663625b15e2533239c43c02a6acfd271f8a46a65bae4ce53dd98` | `494646e3ce4af38f6b987a8389bd72a2debdbac5be73f4fbb30163b369c13bb1` |
