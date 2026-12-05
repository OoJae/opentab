# Golden path run 2026-11-20-golden-path-extended-082242Z (CI-flagged)

A local run of the CI golden path on Concordium **testnet** against `tab_bureau` [<13064,0>](https://ccdexplorer.io/testnet/instance/13064/0). Everything here is
CI-flagged: the buyer is the CI probe agent 1307, the sellers are CI agents registered under
`https://ci.opentab.invalid/...`, and line 0 was attested by the flagged CI attestor (`ci = true` on chain,
excluded from metrics). The default and its cure are a CI exercise of the protocol, not a customer's default.
Machine-readable record: `2026-11-20-golden-path-extended-082242Z.json` (`opentab-evidence/v1`; `opentab verify demo --bundle` re-checks it).

- Produced by: a local run, before the first nightly (20 Nov 2026, 11:52 UTC); its commit was not recorded. The title, the first sentence and this line were corrected after the run; the JSON record is unchanged.
- Started: 2026-11-20T08:22:42.921Z
- Setup: created ci-seller-3, ci-probe-2, ci-probe-3; line 0 reused
- Sellers: ci-seller-1 token 1311 (wallet [4REvxqE1…](https://ccdexplorer.io/testnet/account/4REvxqE1oc48FXfHj6ZTiqHdFxHfmSHP6ry4KC9NjdAvk16gaq)); ci-seller-2 token 1312 (wallet [3UrRJHiU…](https://ccdexplorer.io/testnet/account/3UrRJHiUmYPTpac1m1Uo7kQuR71KLwCG2NBV1hmnAE4zPa6ZEZ))
- Tab A 12: 400 paid calls on 16 lanes, settled on time with a CloseAck. Tab D 15: the default leg.

## Measurements

| What | Value |
|---|---|
| Burst | 400 calls on 16 lanes in 6.07 s (66.0 calls/s) |
| CI_WALLET next nonce before / after the burst | 31 / 31 |
| Sponsor cost per paid call (tab A: openTab + settleTab + closeTab fees / 400) | 0.252806 CCD |
| 403 past_due: the first call after the grace period (sent 1.5 s after it ended) was answered, after the grace end | 3.9 s |
| Default reported | cycle 0, 0.004000 CCD proven by the buyer's own vouchers |
| 403 owner_defaulted at seller 2, after DefaultReported finalized | 23.2 s |

## Transactions

| Kind | What | Transaction | Energy (NRG) | Fee (CCD) | Fee paid by |
|---|---|---|---|---|---|
| registerAgent | setup (reused): registerAgent of CI ci-seller-1 (token 1311) | [dd8b1058…](https://ccdexplorer.io/testnet/transaction/dd8b1058cea6b7a6cffd405de6c7c1c9efb37468ba43e65875e34ab9fa6d70ca) | 2294 | 16.510878 | CI_SELLER_OWNER |
| setAgentWallet | setup (reused): setAgentWallet of CI ci-seller-1 (token 1311) | [9bfe69c4…](https://ccdexplorer.io/testnet/transaction/9bfe69c4c47d132094a53f8e7b39fb94ff5f09dba4909d70e8307dc74c0081f2) | 2120 | 15.258527 | CI_SELLER_OWNER |
| registerExternalKey | setup (reused): registerExternalKey of CI ci-seller-1 (token 1311) | [984c68c3…](https://ccdexplorer.io/testnet/transaction/984c68c356eff54129535136f3e0768b2ef11af46417f224fc79a88e7ee53ad6) | 1987 | 14.301270 | CI_SELLER_OWNER |
| registerSeller | setup (reused): registerSeller of CI ci-seller-1 (token 1311) | [9d7e2629…](https://ccdexplorer.io/testnet/transaction/9d7e26295eef2722c303cabb76504ff5c75bb2d0cb035889cf1ef4e5ba84652b) | 3430 | 24.687144 | CI_SELLER_OWNER |
| registerAgent | setup (reused): registerAgent of CI ci-seller-2 (token 1312) | [24c150f9…](https://ccdexplorer.io/testnet/transaction/24c150f9d3491d63defadb11ed5c0240c8ffbcd23d2e1e602ae7eb125d3f8b34) | 2294 | 16.510878 | CI_SELLER_OWNER |
| setAgentWallet | setup (reused): setAgentWallet of CI ci-seller-2 (token 1312) | [5e5ea829…](https://ccdexplorer.io/testnet/transaction/5e5ea829c8fbfc4cd2cdc3f2a498ba26c1796c63e858a7433d1b45065ea6a265) | 2120 | 15.258527 | CI_SELLER_OWNER |
| registerExternalKey | setup (reused): registerExternalKey of CI ci-seller-2 (token 1312) | [4a915b98…](https://ccdexplorer.io/testnet/transaction/4a915b980a0af96205f7efd6172b7e77617ce18256280155b18e92d082b37541) | 1932 | 13.905412 | CI_SELLER_OWNER |
| registerSeller | setup (reused): registerSeller of CI ci-seller-2 (token 1312) | [14664e72…](https://ccdexplorer.io/testnet/transaction/14664e7245fda692d49f3642ac003ffac1cd2f62fc1135fbfe2ebb547f054ec7) | 3449 | 24.823895 | CI_SELLER_OWNER |
| openLine | setup (reused): openLine 0, CI line attested by the CI attestor | [0234fb20…](https://ccdexplorer.io/testnet/transaction/0234fb20640e40b9fd3f46a8c61c44625c52f63fe74aaed94a15bb64e58c573f) | 4420 | 31.812588 | CI_OWNER |
| registerAgent | setup: registerAgent of CI ci-seller-3 (token 1317, 100 CCD tabs) | [cb4eb0d2…](https://ccdexplorer.io/testnet/transaction/cb4eb0d293abfb3a527b57c4cc8212c1bcf8709e435130fa6b959484374f5470) | 2294 | 16.933389 | CI_SELLER_OWNER |
| setAgentWallet | setup: setAgentWallet of CI ci-seller-3 (token 1317, 100 CCD tabs) | [d6842bec…](https://ccdexplorer.io/testnet/transaction/d6842bec6d7a07896e74c7e3db33846e9c07416abac247a0f36927943d7399cf) | 2120 | 15.648991 | CI_SELLER_OWNER |
| registerExternalKey | setup: registerExternalKey of CI ci-seller-3 (token 1317, 100 CCD tabs) | [884ad993…](https://ccdexplorer.io/testnet/transaction/884ad993c2786a2031dce6a72dd71a5f26bb000fe4c2c6996114121ac19d330d) | 1941 | 14.327685 | CI_SELLER_OWNER |
| registerSeller | setup: registerSeller of CI ci-seller-3 (token 1317, 100 CCD tabs) | [22d65467…](https://ccdexplorer.io/testnet/transaction/22d65467634dbd8c01bb1e8858da1b9f43138d7a057d391faa51ffc0ae191ffc) | 3511 | 25.916796 | CI_SELLER_OWNER |
| registerAgent | setup: registerAgent of CI buyer ci-probe-2 (token 1318) | [7d70e9e7…](https://ccdexplorer.io/testnet/transaction/7d70e9e7a71af2f2effd05de4334116986c19f697b6f037c29af1e4bb75f6bca) | 2291 | 16.911245 | CI_OWNER |
| setAgentWallet | setup: setAgentWallet of CI buyer ci-probe-2 (token 1318) | [d158ff38…](https://ccdexplorer.io/testnet/transaction/d158ff3854e9c45705aa1bcf27610dc4efd40bc23c48212253d0352865a00c32) | 2119 | 15.641609 | CI_OWNER |
| registerExternalKey | setup: registerExternalKey of CI buyer ci-probe-2 (token 1318) | [4f0c9e97…](https://ccdexplorer.io/testnet/transaction/4f0c9e972f3d7cfcab16db10ab3faa491813be4dc621174685a032904146ac8a) | 1950 | 14.394119 | CI_OWNER |
| registerAgent | setup: registerAgent of CI buyer ci-probe-3 (token 1319) | [17ce989f…](https://ccdexplorer.io/testnet/transaction/17ce989f2c149cc7850cdefaad95ef8045d477e0398af046ff726d1f83edcf8b) | 2291 | 16.911245 | CI_OWNER2 |
| setAgentWallet | setup: setAgentWallet of CI buyer ci-probe-3 (token 1319) | [f8e5419f…](https://ccdexplorer.io/testnet/transaction/f8e5419f033f75fd584f7fecf67ed3d306fe274a8b50e18000c9a8fa4530def3) | 2119 | 15.641609 | CI_OWNER2 |
| registerExternalKey | setup: registerExternalKey of CI buyer ci-probe-3 (token 1319) | [e1873761…](https://ccdexplorer.io/testnet/transaction/e1873761f01493fbb3cd59f8b6b069ee625b78117d6b9edbdc61f7f8b7724d43) | 1959 | 14.460554 | CI_OWNER2 |
| openLine | setup: openLine 1, cap-step CI line of token 1318 | [4943a42b…](https://ccdexplorer.io/testnet/transaction/4943a42b1462273406b5463c332225c69def6717d79df79e0bebf7036dabbbb1) | 4548 | 33.571514 | CI_OWNER |
| openLine | setup: openLine 2, drp-owner2 CI line of token 1319 | [578a0543…](https://ccdexplorer.io/testnet/transaction/578a0543a84cbf05ce06100b55e2026c7ea13c945c2d488912722429d4709d7c) | 4566 | 33.704383 | CI_OWNER2 |
| registerSeller | S3: registerSeller of CI seller 2 re-sent sponsored (/sponsor/build), ctx.policies() checked in a sponsored tx | [ae5c7111…](https://ccdexplorer.io/testnet/transaction/ae5c7111388f9c01b4d43bea96c8ab82b07f252c5d9c844ec86288b4c7f1f098) | 3658 | 27.001891 | SPONSOR |
| openTab | openTab 12 (tab A, seller 1, 16 lanes), sponsored, sent by CI_WALLET | [c1a1cf6d…](https://ccdexplorer.io/testnet/transaction/c1a1cf6df9736d9fe49316ee4c1160cdc3b1f4cd2b13a75f567dd456486b2248) | 6651 | 49.095018 | SPONSOR |
| settleTab | settleTab 12 cycle 0: 0.400000 CCD to seller 1 wallet, OnTime, acked | [693863a8…](https://ccdexplorer.io/testnet/transaction/693863a8c0a9753b78ec54261459605d53368364da0145bdf69b9f45bd6d2e5d) | 4280 | 31.593246 | SPONSOR |
| exactPayment | x402 exact: 0.050000 CCD from CI_WALLET to seller 2 registry agentWallet, sponsored | [f0329644…](https://ccdexplorer.io/testnet/transaction/f0329644609a91506074336d75f7722d3cea7172780073b494ed8845f517071f) | 635 | 4.687316 | SPONSOR |
| openTab | openTab 13 (tab C1, seller 3, 100 CCD limit) on cap line 1, sent by CI_PROBE2_WALLET | [13271e02…](https://ccdexplorer.io/testnet/transaction/13271e0215152d1e7756e3da24c1f78e473077cbcdc390c1bf46efe07d445134) | 6428 | 47.448921 | SPONSOR |
| settleTab | settleTab 13 cycle 0: 100.000000 CCD to seller 3 wallet, OnTime, no CloseAck: no CapStepped | [9bd2d856…](https://ccdexplorer.io/testnet/transaction/9bd2d856a708ae92a3263b35f0b3a2ac5d7990a6e9d9fdaa39afe7885668fc24) | 2842 | 20.978506 | SPONSOR |
| closeTab | closeTab 13 by seller wallet: tab C1 settled, end of the cap-step leg | [60509b3e…](https://ccdexplorer.io/testnet/transaction/60509b3e37d10b354002ce17b721c8463af31604e756d2371071c2eccc160efe) | 2450 | 18.084919 | SPONSOR |
| openTab | openTab 14 (tab C2, seller 3, 100 CCD limit) on cap line 1, sent by CI_PROBE2_WALLET | [5a246b1f…](https://ccdexplorer.io/testnet/transaction/5a246b1f788b5fef5359820d2f0bb79a3567e1fbf5ce97aa49a9676ca4d51701) | 6491 | 47.913962 | SPONSOR |
| settleTab | settleTab 14 cycle 0: 100.000000 CCD to seller 3 wallet, OnTime, acked: CapStepped k = 1 | [386fafbb…](https://ccdexplorer.io/testnet/transaction/386fafbb28f014c72fdd103616f89b67d24c75eb96971475e98b88753e143761) | 3708 | 27.370971 | SPONSOR |
| closeTab | closeTab 14 by seller wallet: tab C2 settled, end of the cap-step leg | [71228346…](https://ccdexplorer.io/testnet/transaction/712283466161fdf6dd3fb32eadf1e7574296ee9dd290ed4ed0343736f81b9d6a) | 2505 | 18.490907 | SPONSOR |
| openTab | openTab 15 (tab D, seller 1, 1-minute cycle): the default leg | [eca547e4…](https://ccdexplorer.io/testnet/transaction/eca547e4483a244a2abf295a02dc53df8b19e855f42c4d919947e84a9e750d50) | 6526 | 48.172318 | SPONSOR |
| openTab | openTab 16 (tab D2, CI_OWNER2's agent, seller 1, 1-minute cycle): the second owner's default | [16e246d3…](https://ccdexplorer.io/testnet/transaction/16e246d39221b68ac2d3b229f90594a5f925c7db8a23b779e1ceeaa1aac2efe9) | 6491 | 47.913962 | SPONSOR |
| reportDefault | reportDefault tab 15 cycle 0: 0.004000 CCD proven by the buyer's own vouchers, relayed with seller 1's ReportV1 | [166c05a5…](https://ccdexplorer.io/testnet/transaction/166c05a5b451c89463266005f78272a3f04e832a58e51fe3b953e4409815e2ad) | 3592 | 26.488457 | SPONSOR2 |
| reportDefault | reportDefault tab 16 cycle 0: 0.004000 CCD proven by CI_OWNER2's agent's own vouchers, relayed with seller 1's ReportV1 | [01eca7d1…](https://ccdexplorer.io/testnet/transaction/01eca7d1b0c3f7d8ef3e75c627d961c5486a6bb265d8e976482bce1e39a8dea1) | 3446 | 25.411811 | SPONSOR2 |
| openLine | openLine for CI_OWNER's second agent 1318 while CI_OWNER is flagged: rejected on chain with Flagged (-7316) | [fe4a699d…](https://ccdexplorer.io/testnet/transaction/fe4a699d9ccde74a08088ee3bf2ca791932595a947b57ab381ca45869d8d929d) | 3180 | 23.450249 | CI_OWNER |
| anchorDRP | DRP-1 anchor: RegisterData "OTDRP1" ‖ root of seller 1's CI pack (2 owner accounts), sent by the Bureau from ANCHOR | [487719b4…](https://ccdexplorer.io/testnet/transaction/487719b482271ade03f92cddd6b1ba3baf5b33014278ccd7d32a9a3dc66436fc) | 501 | 3.694521 | ANCHOR |
| settleTab | settleTab 15 cycle 12: cure, 0.008000 CCD to seller 1 wallet, DefaultCured, acked | [64eece15…](https://ccdexplorer.io/testnet/transaction/64eece154ea1ce126f078557b0a7e586643d1b3b961120a3f680da37057f013e) | 3363 | 24.799745 | SPONSOR |
| settleTab | settleTab 16 cycle 12: cure of CI_OWNER2's default, 0.008000 CCD to seller 1 wallet, DefaultCured, acked | [46b9fc8b…](https://ccdexplorer.io/testnet/transaction/46b9fc8b80456787854809a90e68fde37026d22938a7b85b19e61c39a530408f) | 3219 | 23.737846 | SPONSOR |
| closeTab | closeTab 12 by seller wallet: tab A settled, end of run | [84375a98…](https://ccdexplorer.io/testnet/transaction/84375a980124ee4b739c6d5a011839362cae38fce57f310eba49f75778f7e9d7) | 2771 | 20.434164 | SPONSOR |
| closeTab | closeTab 15 by seller wallet: tab D cured, end of run | [5d5658db…](https://ccdexplorer.io/testnet/transaction/5d5658db16d0284d1f790ca72ceb9f85d07203f90e59d617956c2cc157309a72) | 2559 | 18.870814 | SPONSOR |
| closeTab | closeTab 16 by seller wallet: tab D2 cured, end of run | [9c480d41…](https://ccdexplorer.io/testnet/transaction/9c480d41b4fa2332da1a4bdff4e527367d0a7541781b11e0579ac8ad843e2064) | 2406 | 17.742547 | SPONSOR |

## The refusal at seller 2 (curl-reproducible)

A fresh handshake from the buyer to seller 2's tab-gate after the default was answered
`403`:

```json
{"error":"owner_defaulted","message":"the line owner has an unpaid tab reported on chain"}
```

The request, exactly as sent. The gate ran locally (`http://127.0.0.1:53598/.well-known/ccd-tab/handshake`) for this run, and a hello is valid for 60 s
after its `iat` and once per nonce, so replaying it later gets a time or replay refusal instead; a fresh hello signed
by the line key gets the same `owner_defaulted` answer while the owner is flagged.

```sh
curl -sS -i -X POST -H 'content-type: application/json' -H 'accept: application/json' --data-binary '{"hello":{"aud":{"badge":"JyP9UVSqm3ZXNu7hfWMdf","url":"http://127.0.0.1:53598/.well-known/ccd-tab/handshake"},"exp":1795163895,"iat":1795163865,"iss":{"badge":"JyP9UPyS6v4tEGvjoZ53p","lineId":"0","sessionKey":"059e1ce90a77faefb7118bbd8fbbe495544c22a84804bb831aac71839d5722c1"},"nonce":"mltpodoqJHw7D3zQWqkPKA","terms":{"cycleMs":60000,"limit":"1000000","maxLanes":1}},"sig":"b33c542a9bfa1695dbee6e9a1e3212f5f1ac4e7427abf61cb4bd3c9854a88ad6f0baf537ed1b2ef0008f8029b6f8fa9291ee9a920c9188167ec2064f23c33208"}' 'http://127.0.0.1:53598/.well-known/ccd-tab/handshake'
```

## Optional legs

This run added the optional legs `rejected-open-line`, `cap-step`, `drp` (`--legs`; local runs only). All CI-labelled.

### Cap step (`cap-step`)

CI_OWNER's second agent 1318 holds cap line 1 (T0, 100 CCD). With CI seller 1317 (owner CI_SELLER_OWNER,
tabs up to 100 CCD at 25 CCD a call) it opened two tabs of 100 CCD one after the other, made four calls on each, and settled
each in cycle 0 (always OnTime) for exactly 100 CCD, the bureau's `min_step`. The first settlement went without a CloseAck
(the runner withheld the close request), the second with one. Only the acked settlement may step the ladder (spec §3.7), and it
did: CI_OWNER's standing key went from k = 0 to k = 1. The unacked one came first, while every other condition of a step held,
so the missing ack is the only reason it earned none. The 200 CCD moved from CI_PROBE2_WALLET to CI_SELLER3_WALLET, both team accounts.

| Tab | settleTab | CloseAck | Ladder |
|---|---|---|---|
| 13 | [9bd2d856…](https://ccdexplorer.io/testnet/transaction/9bd2d856a708ae92a3263b35f0b3a2ac5d7990a6e9d9fdaa39afe7885668fc24) | no | none |
| 14 | [386fafbb…](https://ccdexplorer.io/testnet/transaction/386fafbb28f014c72fdd103616f89b67d24c75eb96971475e98b88753e143761) | yes | CapStepped, k = 1 |

### Rejected openLine (`rejected-open-line`)

While CI_OWNER's standing key was flagged by the default above, CI_OWNER sent `openLine` for its second agent 1318
with valid terms and a CI attestation. The bureau rejected it on chain with `Flagged` (-7316): the same owner's second agent is
refused. Transaction [fe4a699d…](https://ccdexplorer.io/testnet/transaction/fe4a699d9ccde74a08088ee3bf2ca791932595a947b57ab381ca45869d8d929d) is finalized as failed (3180 NRG, fee 23.450249 CCD paid
by CI_OWNER); the bundle expects that rejection (`expect.rejectCode`), and `opentab verify demo` checks it, including that
CI_OWNER was flagged at the block before.

## DRP-1 (`drp`, CI)

CI_OWNER2's agent 1319 also ran up an unpaid tab with seller 1 (tab 16, report
[01eca7d1…](https://ccdexplorer.io/testnet/transaction/01eca7d1b0c3f7d8ef3e75c627d961c5486a6bb265d8e976482bce1e39a8dea1)), so seller 1 held unpaid defaults by two owner accounts. Seller 1 asked a local
Bureau (agents/bureau, nonces in a SQLite file outside the repository) for a DRP-1 pack with a `DrpRequestV1` that its session
key signed inside keyd (`signDrpRequest`). The Bureau built the pack from chain data only and anchored its root with a
RegisterData from ANCHOR: [487719b4…](https://ccdexplorer.io/testnet/transaction/487719b482271ade03f92cddd6b1ba3baf5b33014278ccd7d32a9a3dc66436fc).

- Root: `18331bee068449bc702137766f59caa718a5ae9d58fa6c8657447209d6d1259a`
- Pattern: 2 unpaid defaulted tabs by 2 owner accounts, 0.008000 CCD unpaid when built
- Ready for an Authority: yes (checklist: proven_default met; claimant_is_seller met; still_unpaid met; pattern_across_accounts met; terms_signed met; identity_backed met (informational); credential_policies_current met (informational); no_ci_lines not_met (informational); authority_route claimant_to_confirm; good_faith claimant_to_confirm)
- `pnpm --dir services/drp drp verify 18331bee068449bc702137766f59caa718a5ae9d58fa6c8657447209d6d1259a --pack <pack.json> --key <key.hex> --check-anchor --anchor-sender 4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo` recomputed the root from the pack and its key and found the anchor: passed

This is a CI exercise between team test identities (CI_OWNER and CI_OWNER2 are credentials of the ops test identity in
`docs/provenance.md`), not a case for an Authority. The pack says so: every default carries `ci: true` and its
`no_ci_lines` item is `not_met`. The pack and its key stay with the claimant (the runner's state directory) and are not
published; the bundle carries the anchor with the expected root. Both defaults were cured in the same run.
