# Provenance

- We had **no agent before this hackathon**. All code and agents in this repository were written
  from **18 Nov 2026** onwards, during the Concordium Trusted Agents Hackathon.
- Agents built here: Scout (buyer), Meter and Notary (sellers), Bureau (eligibility attestor), and
  Lapse-1/Lapse-2 (a staged defaulter, always labelled STAGED).
- The LLM steps use Anthropic's Claude (`claude-opus-5-5`).

## Team-controlled accounts

Every account we control is listed here, so that usage metrics can separate our activity from
external activity. External metrics exclude all of these accounts.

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

Explorer: `https://ccdexplorer.io/testnet/account/<address>`.
