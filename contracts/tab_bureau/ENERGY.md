# tab_bureau energy

Measured by `cargo test -p tab_bureau --test energy`, which regenerates this file. The numbers
come from `concordium-smart-contract-testing` 5.0.0 running the release build of `tab_bureau`
(raw `wasm32v1-none` output, 200467 bytes including custom sections) against the live testnet
CIS-8004 (`0e5747…d3eb`) and CIS-8 (`3236c1…9afd`) module bytes.

Each figure is the whole transaction's energy as the testing library charges it: the header cost
for a transaction with one signature and this parameter size, module loading, execution, the
cross-contract registry reads, host-function costs (ed25519, secp256k1, SHA-256, Keccak-256,
module-reference queries) and state storage. A sponsored `AccountTransactionV1` adds the cost of the sponsor's signature.
Views are measured as dry runs (`InvokeInstance`). Convert to CCD with the chain's
`euroPerEnergy` and `microCCDPerEuro` (`GetBlockChainParameters`); clients should still dry-run
every call and set the energy limit from the result plus a margin.

| Entrypoint | Case | Energy (NRG) |
|---|---|---:|
| `registerSeller` | agentOf + ownerOfKey + policies | 3451 |
| `openLine` | T0; agentOf + ownerOfKey + 1 ed25519 | 4441 |
| `openTab` | 16 lanes; 2 x agentOf + 2 x ownerOfKey + 2 ed25519 | 6283 |
| `check_spend` | view, dry run (no transaction header); 2 x agentOf + ownerOfKey | 2821 |
| `settleTab` | 1 lane, no CloseAck; 1 ed25519 + transfer | 2874 |
| `settleTab` | 16 lanes + CloseAck + CapStepped; 2 ed25519 + transfer | 4663 |
| `openTab` | 1 lane, second tab with the same seller (per-seller sum reads 1 tab) | 6199 |
| `reportDefault` | 1 voucher, sent by the seller owner | 2414 |
| `reportDefault` | 16 vouchers (16 ed25519), sent by the seller owner | 8587 |
| `settleTab` | 16 lanes, cures a Defaulted tab | 3873 |
| `closeTab` | by the seller owner | 2541 |
| `closeLine` | one open tab left reserved | 2400 |
| `openTab` | 16 lanes, the 32nd open tab of a line (per-seller sum reads 31 tabs) | 7261 |
| `closeLine` | 32 open tabs, all left reserved | 13854 |
| `openLine` | T0, EVM buyer key; agentOf + ownerOfKey + 1 ed25519 (attestor) | 4556 |
| `openTab` | 16 lanes, EVM buyer key; 2 x agentOf + 2 x ownerOfKey + 1 secp256k1 + 1 ed25519 | 6508 |
| `settleTab` | 1 lane, no CloseAck, EVM buyer key; 1 secp256k1 + transfer | 2942 |
| `settleTab` | 16 lanes + CloseAck + CapStepped, EVM buyer key; 1 secp256k1 + 1 ed25519 + transfer | 4700 |
| `reportDefault` | 1 EVM voucher, sent by the seller owner | 2470 |
| `reportDefault` | 16 EVM vouchers (16 secp256k1), sent by the seller owner | 8438 |
| `settleTab` | 16 lanes, cures a Defaulted tab, EVM buyer key | 3863 |

Scenario: T0 line of 400 CCD; one seller; one 16-lane tab of 190 CCD and one 1-lane tab of
10 CCD (per_seller_max 200), both with 1 h cycles. The 16-lane `settleTab` carries a seller
`CloseAckV1` and earns a ladder step. `reportDefault` with 16 vouchers verifies 16 buyer
signatures. The last two rows use a second line that holds the most open tabs allowed
(32), all with one seller: `openTab` then sums 31 tab limits for `per_seller_max`, and
`closeLine` reads every tab. The rows marked "EVM buyer key" repeat the first scenario on a
line pinned to an `eip155:84532` / `secp256k1-compressed` key: each buyer signature is one
Keccak-256 over the EIP-191 prefix and the message plus one secp256k1 verification (flat
100 NRG) instead of one ed25519 verification (100 NRG plus 0.1 NRG per byte). One call's figure
also moves by up to about 100 NRG with the shape of the state (the storage a new record takes),
so single EVM and ed25519 rows differ by more than the signatures do; per voucher, the 16-voucher
`reportDefault` rows show the signature cost alone. The test fails if any figure exceeds its
ceiling in `tests/energy.rs`.
