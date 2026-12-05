//! Energy measurements for the main entrypoints, run against the live
//! registry modules. Regenerates `contracts/tab_bureau/ENERGY.md` (the
//! numbers are deterministic for a given build) and enforces ceilings so a
//! regression shows up as a failing test.
mod common;
use common::{evm::*, *};
use concordium_smart_contract_testing::ContractInvokeSuccess;

use concordium_std::Amount;
use std::path::PathBuf;
use tab_bureau::*;

struct Row {
    name: &'static str,
    detail: &'static str,
    energy: u64,
    ceiling: u64,
}

fn nrg(res: &ContractInvokeSuccess) -> u64 {
    res.energy_used.energy
}

#[test]
fn measure_energy() {
    let mut rows = Vec::new();
    let mut env = Env::new();
    let buyer = env.new_buyer("energy-buyer");
    let seller_party = env.new_seller_party("energy-seller");

    let res = env.register_seller(&seller_party, &default_policy()).expect("registerSeller");
    rows.push(Row { name: "registerSeller", detail: "agentOf + ownerOfKey + policies", energy: nrg(&res), ceiling: 7_000 });

    let terms = env.terms(&buyer, ccd(400), 1);
    let att = env.attestation(&terms, 0, ZERO_HASH);
    let attestor = env.attestor.clone();
    let p = env.open_line_params(&buyer, terms, att, &attestor);
    let res = env.open_line_with(&buyer, &p).expect("openLine");
    rows.push(Row { name: "openLine", detail: "T0; agentOf + ownerOfKey + 1 ed25519", energy: nrg(&res), ceiling: 9_000 });
    let line_id = 0;

    let ag = env.agreement(line_id, &seller_party, ccd(190), 16, 1);
    let p = env.open_tab_params(&buyer, &seller_party, ag);
    let res = env.open_tab_with(buyer.wallet.addr, &p).expect("openTab");
    rows.push(Row {
        name: "openTab",
        detail: "16 lanes; 2 x agentOf + 2 x ownerOfKey + 2 ed25519",
        energy: nrg(&res),
        ceiling: 12_000,
    });
    let tab_id = 0;

    // check_spend as a dry-run (InvokeInstance).
    let spend = env
        .invoke_raw(env.bureau, "check_spend", concordium_std::to_bytes(&CheckSpendParams { tab_id, amount_after: ccd(1) }))
        .expect("check_spend");
    rows.push(Row { name: "check_spend", detail: "view, dry run (no transaction header); 2 x agentOf + ownerOfKey", energy: spend.energy_used.energy, ceiling: 6_000 });

    // settleTab: 1 lane, no ack.
    let close = env.close_voucher(tab_id, 0, vec![lane(0, 1, ccd(1))], ccd(1));
    let p = env.settle_params(&buyer, close, None);
    let res = env.settle(buyer.wallet.addr, &p, ccd(1)).expect("settleTab 1 lane");
    rows.push(Row { name: "settleTab", detail: "1 lane, no CloseAck; 1 ed25519 + transfer", energy: nrg(&res), ceiling: 6_000 });

    // settleTab: all 16 lanes, with CloseAck and a ladder step.
    let lanes: Vec<LaneState> = (0..16u16).map(|l| lane(l, 10, ccd(10))).collect();
    let close = env.close_voucher(tab_id, 0, lanes, ccd(160));
    let p = env.settle_params(&buyer, close, Some(&seller_party.session));
    let res = env.settle(buyer.wallet.addr, &p, ccd(159)).expect("settleTab 16 lanes");
    assert_eq!(bureau_events(&res, env.bureau).len(), 2, "TabSettled + CapStepped");
    rows.push(Row { name: "settleTab", detail: "16 lanes + CloseAck + CapStepped; 2 ed25519 + transfer", energy: nrg(&res), ceiling: 9_000 });

    // reportDefault with 1 voucher (on a second, 1-lane tab) and with 16
    // vouchers (16 ed25519 verifications).
    let ag = env.agreement(line_id, &seller_party, ccd(10), 1, 2);
    let p = env.open_tab_params(&buyer, &seller_party, ag);
    let res = env.open_tab_with(buyer.wallet.addr, &p).expect("second tab");
    rows.push(Row {
        name: "openTab",
        detail: "1 lane, second tab with the same seller (per-seller sum reads 1 tab)",
        energy: nrg(&res),
        ceiling: 12_000,
    });
    let small_tab = 1;
    let t = env.now();
    let vouchers: Vec<SignedVoucher> = (0..16u16).map(|l| env.voucher(&buyer, tab_id, l, 12, ccd(11), t)).collect();
    let one = vec![env.voucher(&buyer, small_tab, 0, 3, ccd(2), t)];
    env.advance(HOUR + 20 * MINUTE);
    let p1 = env.report_params(small_tab, 0, one, None);
    let res = env.report(seller_party.owner.addr, &p1).expect("reportDefault 1");
    rows.push(Row { name: "reportDefault", detail: "1 voucher, sent by the seller owner", energy: nrg(&res), ceiling: 6_000 });
    let p = env.report_params(tab_id, 0, vouchers, None);
    let res = env.report(seller_party.owner.addr, &p).expect("reportDefault 16");
    rows.push(Row { name: "reportDefault", detail: "16 vouchers (16 ed25519), sent by the seller owner", energy: nrg(&res), ceiling: 17_000 });

    // Cure the default and close.
    let lanes: Vec<LaneState> = (0..16u16).map(|l| lane(l, 12, ccd(11))).collect();
    let close = env.close_voucher(tab_id, 1, lanes, ccd(176));
    let p = env.settle_params(&buyer, close, None);
    let res = env.settle(buyer.wallet.addr, &p, ccd(16)).expect("cure");
    rows.push(Row { name: "settleTab", detail: "16 lanes, cures a Defaulted tab", energy: nrg(&res), ceiling: 8_000 });
    let res = env.bureau_call(seller_party.owner.addr, "closeTab", &tab_id, Amount::zero()).expect("closeTab");
    rows.push(Row { name: "closeTab", detail: "by the seller owner", energy: nrg(&res), ceiling: 5_000 });
    let res = env.bureau_call(buyer.owner.addr, "closeLine", &line_id, Amount::zero()).expect("closeLine");
    rows.push(Row { name: "closeLine", detail: "one open tab left reserved", energy: nrg(&res), ceiling: 5_000 });

    // Worst case for the per-seller sum and closeLine: a line with the most
    // open tabs, all with one seller.
    let busy_buyer = env.new_buyer("energy-busy-buyer");
    let busy_seller = env.new_seller_party("energy-busy-seller");
    env.register_seller(&busy_seller, &SellerPolicy { max_new_tabs_per_day: 1000, ..default_policy() })
        .expect("registerSeller");
    let busy_line = env.open_line(&busy_buyer, ccd(100));
    for _ in 0..MAX_OPEN_TABS_PER_LINE - 1 {
        env.open_tab(&busy_buyer, &busy_seller, busy_line, ccd(1), 1);
    }
    let ag = env.agreement(busy_line, &busy_seller, ccd(1), 16, 99_999);
    let p = env.open_tab_params(&busy_buyer, &busy_seller, ag);
    let res = env.open_tab_with(busy_buyer.wallet.addr, &p).expect("last openTab");
    rows.push(Row {
        name: "openTab",
        detail: "16 lanes, the 32nd open tab of a line (per-seller sum reads 31 tabs)",
        energy: nrg(&res),
        ceiling: 12_000,
    });
    let res = env.bureau_call(busy_buyer.owner.addr, "closeLine", &busy_line, Amount::zero()).expect("busy closeLine");
    rows.push(Row { name: "closeLine", detail: "32 open tabs, all left reserved", energy: nrg(&res), ceiling: 20_000 });

    // The same scenario with an EVM buyer key (EIP-191 secp256k1 signatures):
    // a fresh line, seller and tabs in the same chain. Ceilings are the
    // measured figures plus 5 %.
    let evm_buyer = env.new_evm_buyer("energy-evm-buyer");
    let evm = evm_buyer.signer();
    let evm_seller = env.new_seller_party("energy-evm-seller");
    env.register_seller(&evm_seller, &default_policy()).expect("registerSeller");
    let b = evm_buyer.as_buyer();
    let terms = env.terms(&b, ccd(400), 1);
    let att = env.attestation(&terms, 0, ZERO_HASH);
    let p = env.open_line_params(&b, terms, att, &attestor);
    let res = env.open_line_with(&b, &p).expect("openLine (EVM)");
    let evm_line = match bureau_events(&res, env.bureau).as_slice() {
        [Event::LineOpened { line_id, .. }] => *line_id,
        other => panic!("unexpected events {other:?}"),
    };
    rows.push(Row { name: "openLine", detail: "T0, EVM buyer key; agentOf + ownerOfKey + 1 ed25519 (attestor)", energy: nrg(&res), ceiling: 4_784 });
    let ag = env.agreement(evm_line, &evm_seller, ccd(190), 16, 1);
    let p = env.open_tab_params_by(&evm, &evm_seller, ag);
    let res = env.open_tab_with(b.wallet.addr, &p).expect("openTab (EVM)");
    rows.push(Row {
        name: "openTab",
        detail: "16 lanes, EVM buyer key; 2 x agentOf + 2 x ownerOfKey + 1 secp256k1 + 1 ed25519",
        energy: nrg(&res),
        ceiling: 6_834,
    });
    let evm_tab = bureau_events(&res, env.bureau).iter().find_map(|e| match e {
        Event::TabOpened { tab_id, .. } => Some(*tab_id),
        _ => None,
    }).unwrap();
    let close = env.close_voucher(evm_tab, 0, vec![lane(0, 1, ccd(1))], ccd(1));
    let p = env.settle_params_by(&evm, close, None);
    let res = env.settle(b.wallet.addr, &p, ccd(1)).expect("settleTab 1 lane (EVM)");
    rows.push(Row { name: "settleTab", detail: "1 lane, no CloseAck, EVM buyer key; 1 secp256k1 + transfer", energy: nrg(&res), ceiling: 3_090 });
    let lanes: Vec<LaneState> = (0..16u16).map(|l| lane(l, 10, ccd(10))).collect();
    let close = env.close_voucher(evm_tab, 0, lanes, ccd(160));
    let p = env.settle_params_by(&evm, close, Some(&evm_seller.session));
    let res = env.settle(b.wallet.addr, &p, ccd(159)).expect("settleTab 16 lanes (EVM)");
    assert_eq!(bureau_events(&res, env.bureau).len(), 2, "TabSettled + CapStepped");
    rows.push(Row {
        name: "settleTab",
        detail: "16 lanes + CloseAck + CapStepped, EVM buyer key; 1 secp256k1 + 1 ed25519 + transfer",
        energy: nrg(&res),
        ceiling: 4_935,
    });
    let ag = env.agreement(evm_line, &evm_seller, ccd(10), 1, 2);
    let p = env.open_tab_params_by(&evm, &evm_seller, ag);
    env.open_tab_with(b.wallet.addr, &p).expect("second EVM tab");
    let evm_small = evm_tab + 1;
    let t = env.now();
    let vouchers: Vec<SignedVoucher> = (0..16u16).map(|l| env.voucher_by(&evm, evm_tab, l, 12, ccd(11), t)).collect();
    let one = vec![env.voucher_by(&evm, evm_small, 0, 3, ccd(2), t)];
    env.advance(HOUR + 20 * MINUTE);
    let p1 = env.report_params(evm_small, 0, one, None);
    let res = env.report(evm_seller.owner.addr, &p1).expect("reportDefault 1 (EVM)");
    rows.push(Row { name: "reportDefault", detail: "1 EVM voucher, sent by the seller owner", energy: nrg(&res), ceiling: 2_594 });
    let p = env.report_params(evm_tab, 0, vouchers, None);
    let res = env.report(evm_seller.owner.addr, &p).expect("reportDefault 16 (EVM)");
    rows.push(Row { name: "reportDefault", detail: "16 EVM vouchers (16 secp256k1), sent by the seller owner", energy: nrg(&res), ceiling: 8_860 });
    let lanes: Vec<LaneState> = (0..16u16).map(|l| lane(l, 12, ccd(11))).collect();
    let close = env.close_voucher(evm_tab, 1, lanes, ccd(176));
    let p = env.settle_params_by(&evm, close, None);
    let res = env.settle(b.wallet.addr, &p, ccd(16)).expect("cure (EVM)");
    rows.push(Row { name: "settleTab", detail: "16 lanes, cures a Defaulted tab, EVM buyer key", energy: nrg(&res), ceiling: 4_057 });

    let mut table = String::new();
    table.push_str("| Entrypoint | Case | Energy (NRG) |\n|---|---|---:|\n");
    for r in &rows {
        table.push_str(&format!("| `{}` | {} | {} |\n", r.name, r.detail, r.energy));
    }
    println!("{table}");
    for r in &rows {
        assert!(r.energy <= r.ceiling, "{} ({}) used {} NRG > ceiling {}", r.name, r.detail, r.energy, r.ceiling);
    }

    let wasm_size = std::fs::metadata(tab_bureau_wasm()).map(|m| m.len()).unwrap_or(0);
    let doc = format!(
        "# tab_bureau energy\n\
\n\
Measured by `cargo test -p tab_bureau --test energy`, which regenerates this file. The numbers\n\
come from `concordium-smart-contract-testing` 5.0.0 running the release build of `tab_bureau`\n\
(raw `wasm32v1-none` output, {wasm_size} bytes including custom sections) against the live testnet\n\
CIS-8004 (`0e5747…d3eb`) and CIS-8 (`3236c1…9afd`) module bytes.\n\
\n\
Each figure is the whole transaction's energy as the testing library charges it: the header cost\n\
for a transaction with one signature and this parameter size, module loading, execution, the\n\
cross-contract registry reads, host-function costs (ed25519, secp256k1, SHA-256, Keccak-256,\n\
module-reference queries) and state storage. A sponsored `AccountTransactionV1` adds the cost of the sponsor's signature.\n\
Views are measured as dry runs (`InvokeInstance`). Convert to CCD with the chain's\n\
`euroPerEnergy` and `microCCDPerEuro` (`GetBlockChainParameters`); clients should still dry-run\n\
every call and set the energy limit from the result plus a margin.\n\
\n\
{table}\n\
Scenario: T0 line of 400 CCD; one seller; one 16-lane tab of 190 CCD and one 1-lane tab of\n\
10 CCD (per_seller_max 200), both with 1 h cycles. The 16-lane `settleTab` carries a seller\n\
`CloseAckV1` and earns a ladder step. `reportDefault` with 16 vouchers verifies 16 buyer\n\
signatures. The last two rows use a second line that holds the most open tabs allowed\n\
({max_tabs}), all with one seller: `openTab` then sums 31 tab limits for `per_seller_max`, and\n\
`closeLine` reads every tab. The rows marked \"EVM buyer key\" repeat the first scenario on a\n\
line pinned to an `eip155:84532` / `secp256k1-compressed` key: each buyer signature is one\n\
Keccak-256 over the EIP-191 prefix and the message plus one secp256k1 verification (flat\n\
100 NRG) instead of one ed25519 verification (100 NRG plus 0.1 NRG per byte). One call's figure\n\
also moves by up to about 100 NRG with the shape of the state (the storage a new record takes),\n\
so single EVM and ed25519 rows differ by more than the signatures do; per voucher, the 16-voucher\n\
`reportDefault` rows show the signature cost alone. The test fails if any figure exceeds its\n\
ceiling in `tests/energy.rs`.\n",
        max_tabs = MAX_OPEN_TABS_PER_LINE
    );
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("ENERGY.md");
    if std::fs::read_to_string(&path).ok().as_deref() != Some(doc.as_str()) {
        std::fs::write(&path, doc).expect("write ENERGY.md");
    }
}
