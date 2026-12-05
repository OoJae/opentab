//! The upgrade of the live instance to this module (`migrate: None`).
//!
//! `tests/fixtures/tab_bureau-1d75944d.wasm.v1` holds the exact bytes of the
//! module the testnet instance <13064,0> runs (fetched read-only by
//! `scripts/fetch-bureau-module.ts`; its SHA-256 is the module reference in
//! `docs/deployments/testnet.json`, checked below). The test deploys those
//! bytes, fills the state with lines, tabs, settlements, ladder steps,
//! defaults, cures and closes, then upgrades the instance to this crate's
//! module and checks that:
//! - the root state entry and every view (`config`, `lineOf`, `tabOf`,
//!   `sellerOf`, `standingOf`, `capOf`, `check_spend`) answer byte-identically;
//! - the module exports the same entrypoints;
//! - the existing ed25519 lines and tabs still settle, report and close;
//! - an EVM line, which the old module refuses, now works;
//! - `upgrade` reads only the `Config` prefix of the root entry;
//! - the instance can be moved back to the old module and forward again.
mod common;
use common::{evm::*, *};
use concordium_smart_contract_testing::{module_load_v1, ContractTraceElement, Signer};
use concordium_std::{to_bytes, Amount, Deserial, HashSha2256, ModuleReference};
use std::collections::BTreeSet;
use tab_bureau::{types::nogo, *};

const LIVE_MODULE: &str = "tab_bureau-1d75944d.wasm.v1";
const LIVE_MODULE_REF: &str = "1d75944dfd9882a0b8f3b6106f1718529b6ad5164ad5c53c5d883f7fe2730ab0";

/// Every view answer, keyed by the call.
type Snapshot = Vec<(String, Vec<u8>)>;

struct Upgrade {
    env: Env,
    old_ref: ModuleReference,
    new_ref: ModuleReference,
    b1: Buyer,
    b2: Buyer,
    s1: SellerParty,
    s2: SellerParty,
    sellers: Vec<u64>,
    keys: Vec<StandingKey>,
    /// Ids of b1's line and its Active tabs.
    line1: u64,
    t_active: u64,
    t_defaulted: u64,
}

fn view_raw<P: concordium_std::Serial>(env: &Env, entrypoint: &str, p: &P) -> Vec<u8> {
    env.invoke_raw(env.bureau, entrypoint, to_bytes(p))
        .unwrap_or_else(|e| panic!("{entrypoint}: {:?}", e.kind))
        .return_value
}

fn snapshot(env: &Env, sellers: &[u64], keys: &[StandingKey]) -> Snapshot {
    let mut out: Snapshot = Vec::new();
    out.push(("config()".into(), view_raw(env, "config", &())));
    let mut id = 0u64;
    loop {
        let raw = view_raw(env, "lineOf", &id);
        out.push((format!("lineOf({id})"), raw.clone()));
        if raw == [0u8] {
            break;
        }
        id += 1;
    }
    let mut id = 0u64;
    loop {
        let raw = view_raw(env, "tabOf", &id);
        out.push((format!("tabOf({id})"), raw.clone()));
        if raw == [0u8] {
            break;
        }
        let tab: Option<Tab> = concordium_std::from_bytes(&raw).unwrap();
        let tab = tab.unwrap();
        for after in [tab.settled_total.micro_ccd, tab.settled_total.micro_ccd + 1, tab.settled_total.micro_ccd + tab.limit.micro_ccd + 1] {
            let p = CheckSpendParams { tab_id: id, amount_after: Amount::from_micro_ccd(after) };
            out.push((format!("check_spend({id}, {after})"), view_raw(env, "check_spend", &p)));
        }
        id += 1;
    }
    for token in sellers.iter().chain([999_999u64].iter()) {
        out.push((format!("sellerOf({token})"), view_raw(env, "sellerOf", token)));
    }
    let unknown = StandingKey::Subject(HashSha2256([0xee; 32]));
    for key in keys.iter().chain([unknown].iter()) {
        out.push((format!("standingOf({key:?})"), view_raw(env, "standingOf", key)));
        for tier in 0..3u8 {
            out.push((format!("capOf({key:?}, {tier})"), view_raw(env, "capOf", &CapOfParams { key: *key, tier })));
        }
    }
    out.push(("root state entry".into(), env.chain.contract_state_lookup(env.bureau, &[]).expect("root entry")));
    out
}

fn assert_same(before: &Snapshot, after: &Snapshot, what: &str) {
    assert_eq!(before.len(), after.len(), "{what}: number of views");
    for ((k1, v1), (k2, v2)) in before.iter().zip(after.iter()) {
        assert_eq!(k1, k2, "{what}: view order");
        assert_eq!(hex::encode(v1), hex::encode(v2), "{what}: {k1}");
    }
}

fn exports(env: &Env, module: ModuleReference) -> BTreeSet<String> {
    env.chain.get_module(module).expect("module").artifact.export.keys().map(|n| n.name.clone()).collect()
}

fn upgrade_to(env: &mut Env, module: ModuleReference, from: ModuleReference) {
    let res = env.admin_call("upgrade", &UpgradeParams { module, migrate: None }).expect("upgrade");
    assert_eq!(bureau_events(&res, env.bureau), vec![Event::ParamsChanged { what: params_changed::UPGRADE }]);
    let upgraded: Vec<_> = res
        .effective_trace_elements()
        .filter_map(|e| match e {
            ContractTraceElement::Upgraded { address, from, to } => Some((*address, *from, *to)),
            _ => None,
        })
        .collect();
    assert_eq!(upgraded, vec![(env.bureau, from, module)]);
    assert!(res.effective_trace_elements().all(|e| !matches!(e, ContractTraceElement::Transferred { .. })));
    assert_eq!(env.chain.get_contract(env.bureau).unwrap().module_reference, module);
    assert_eq!(env.chain.contract_balance(env.bureau), Some(Amount::zero()));
}

/// The live module, a filled state built with it, and this crate's module deployed next to it.
fn filled_state_on_the_live_module() -> Upgrade {
    let mut env = Env::without_bureau();
    let module = module_load_v1(fixture(LIVE_MODULE)).expect("load the live module fixture");
    let deployed = env
        .chain
        .module_deploy_v1(Signer::with_one_key(), env.deployer.addr, module)
        .expect("deploy the live module");
    let old_ref = deployed.module_reference;
    assert_eq!(hex::encode(old_ref.bytes), LIVE_MODULE_REF, "the fixture's SHA-256 is the live module reference");
    let new_ref = env.bureau_ref;
    assert_ne!(old_ref, new_ref);
    // init with the live module.
    env.bureau_ref = old_ref;
    let config = test_config(&env);
    env.bureau = env.init_bureau(&config).expect("init with the live module");
    env.bureau_ref = new_ref;
    assert_eq!(env.chain.get_contract(env.bureau).unwrap().module_reference, old_ref);

    // Sellers: s2 re-registers with a rotated key after its first tab.
    let s1 = env.new_seller("s1");
    let s2 = env.new_seller("s2");
    // Buyers: b1 T0, b2 T1 (Subject standing key), b3 T0 whose line closes.
    let b1 = env.new_buyer("b1");
    let b2 = env.new_buyer("b2");
    let b3 = env.new_buyer("b3");
    let line1 = env.open_line(&b1, ccd(450));
    let subject = HashSha2256(sha256(b"b2 subject"));
    let terms = env.terms(&b2, ccd(1500), 7);
    let att = env.attestation(&terms, 1, subject);
    let attestor = env.attestor.clone();
    let p = env.open_line_params(&b2, terms, att, &attestor);
    env.open_line_with(&b2, &p).expect("T1 line");
    let line2 = 1;
    let line3 = env.open_line(&b3, ccd(100));

    // b1: one 16-lane tab settled on time with an ack (a ladder step), one
    // 2-lane tab defaulted, one tab whose close the buyer requested.
    let t_active = env.open_tab(&b1, &s1, line1, ccd(150), 16);
    let t_defaulted = env.open_tab(&b1, &s2, line1, ccd(20), 2);
    let t_close_requested = env.open_tab(&b1, &s1, line1, ccd(10), 1);
    // b2: a tab defaulted and then cured, and a tab the seller closed.
    let t_cured = env.open_tab(&b2, &s1, line2, ccd(100), 4);
    let t_closed = env.open_tab(&b2, &s2, line2, ccd(50), 1);
    // b3: a tab that stays open when the line closes.
    let t_reserved = env.open_tab(&b3, &s1, line3, ccd(30), 1);

    let lanes: Vec<LaneState> = (0..16u16).map(|l| lane(l, 7, ccd(7))).collect();
    let close = env.close_voucher(t_active, 0, lanes, ccd(112));
    let p = env.settle_params(&b1, close, Some(&s1.session));
    let res = env.settle(b1.wallet.addr, &p, ccd(112)).expect("settle with ack");
    assert!(bureau_events(&res, env.bureau).iter().any(|e| matches!(e, Event::CapStepped { .. })));
    let close = env.close_voucher(t_closed, 0, vec![lane(0, 1, ccd(3))], ccd(3));
    let p = env.settle_params(&b2, close, Some(&s2.session));
    env.settle(b2.wallet.addr, &p, ccd(3)).expect("settle b2");
    env.bureau_call(b1.wallet.addr, "closeTab", &t_close_requested, Amount::zero()).expect("close request");

    let t = env.now();
    let v_def = vec![env.voucher(&b1, t_defaulted, 0, 4, ccd(4), t), env.voucher(&b1, t_defaulted, 1, 2, ccd(2), t)];
    let v_cur = vec![env.voucher(&b2, t_cured, 2, 5, ccd(9), t)];
    env.advance(HOUR + 20 * MINUTE);
    let p = env.report_params(t_defaulted, 0, v_def, None);
    env.report(s2.owner.addr, &p).expect("report t_defaulted");
    let relay = env.party("relay");
    let p = env.report_params(t_cured, 0, v_cur, Some(&s1.session));
    env.report(relay.addr, &p).expect("report t_cured by relay");
    let close = env.close_voucher(t_cured, 1, vec![lane(2, 5, ccd(9))], ccd(9));
    let p = env.settle_params(&b2, close, None);
    env.settle(b2.wallet.addr, &p, ccd(9)).expect("cure");
    env.bureau_call(s2.owner.addr, "closeTab", &t_closed, Amount::zero()).expect("seller closes");
    env.bureau_call(b3.owner.addr, "closeLine", &line3, Amount::zero()).expect("closeLine");

    // s2 rotates its session key (registerSeller again).
    let rotated = signing_key("session:s2-rotated");
    let rotated_id = env.bind_session_key(&s2.owner, &rotated);
    let mut s2r = s2.clone();
    s2r.session = rotated;
    s2r.session_id = rotated_id;
    env.register_seller(&s2r, &default_policy()).expect("re-register s2");

    // Check the state really has every kind of record.
    assert_eq!(env.tab(t_active).last_acked, true);
    assert_eq!(env.tab(t_defaulted).status, TabStatus::Defaulted);
    assert!(env.tab(t_cured).cured_at.is_some());
    assert_eq!(env.tab(t_closed).status, TabStatus::Closed);
    assert!(env.tab(t_close_requested).close_requested_at.is_some());
    assert_eq!(env.tab(t_reserved).status, TabStatus::Active);
    assert_eq!(env.line(line3).status, LineStatus::Closed);
    assert_eq!(env.standing(StandingKey::Account(b1.owner.addr)).open_defaults, 1);
    assert_eq!(env.standing(StandingKey::Subject(subject)).defaults_total, 1);

    let sellers = vec![s1.token, s2.token];
    let keys = vec![
        StandingKey::Account(b1.owner.addr),
        StandingKey::Account(b2.owner.addr),
        StandingKey::Account(b3.owner.addr),
        StandingKey::Subject(subject),
    ];
    Upgrade {
        env,
        old_ref,
        new_ref,
        b1,
        b2,
        s1,
        s2: s2r,
        sellers,
        keys,
        line1,
        t_active,
        t_defaulted,
    }
}

#[test]
fn the_live_module_upgrades_with_migrate_none_and_every_view_is_unchanged() {
    let mut u = filled_state_on_the_live_module();
    let env = &mut u.env;

    // The live module refuses an EVM line.
    let evm = env.new_evm_buyer("evm-before");
    let terms = env.terms(&evm.as_buyer(), ccd(100), 1);
    let att = env.attestation(&terms, 0, ZERO_HASH);
    let attestor = env.attestor.clone();
    let p = env.open_line_params(&evm.as_buyer(), terms, att, &attestor);
    expect_err(env.open_line_with(&evm.as_buyer(), &p), Error::KeyNotBound);

    let before = snapshot(env, &u.sellers, &u.keys);
    assert!(before.len() > 50, "{} views", before.len());
    assert_eq!(exports(env, u.old_ref), exports(env, u.new_ref), "same entrypoints");

    // A non-admin cannot upgrade.
    let stranger = env.party("stranger");
    let res = env.bureau_call(stranger.addr, "upgrade", &UpgradeParams { module: u.new_ref, migrate: None }, Amount::zero());
    expect_err(res, Error::Unauthorized);

    upgrade_to(env, u.new_ref, u.old_ref);
    let after = snapshot(env, &u.sellers, &u.keys);
    assert_same(&before, &after, "after the upgrade");

    // ed25519 flows on the existing records.
    let (b1, b2, s1, s2) = (u.b1.clone(), u.b2.clone(), u.s1.clone(), u.s2.clone());
    assert_eq!(env.check_spend(u.t_active, ccd(113)), SpendDecision::NoGo(nogo::OWNER_DEFAULTED));
    // Cure the defaulted tab (b1's flag lifts), then settle the active one with an ack.
    let close = env.close_voucher(u.t_defaulted, 1, vec![lane(0, 4, ccd(4)), lane(1, 2, ccd(2))], ccd(6));
    let p = env.settle_params(&b1, close, Some(&s2.session));
    let res = env.settle(b1.wallet.addr, &p, ccd(6)).expect("cure after the upgrade (rotated seller key acks)");
    let events = bureau_events(&res, env.bureau);
    assert!(events.contains(&Event::DefaultCured { tab_id: u.t_defaulted }));
    assert!(matches!(events[0], Event::TabSettled { acked: 1, .. }));
    assert_eq!(env.check_spend(u.t_active, ccd(113)), SpendDecision::Go);
    let lanes: Vec<LaneState> = (0..16u16).map(|l| lane(l, 8, ccd(8))).collect();
    let close = env.close_voucher(u.t_active, 1, lanes, ccd(128));
    let p = env.settle_params(&b1, close, Some(&s1.session));
    env.settle(b1.wallet.addr, &p, ccd(16)).expect("settle the old tab");
    // A new tab on the old line, a report on it, and a T1 tab.
    let t_new = env.open_tab(&b1, &s1, u.line1, ccd(30), 1);
    let t = env.now();
    let v = vec![env.voucher(&b1, t_new, 0, 1, ccd(1), t)];
    env.advance(HOUR + 20 * MINUTE);
    let p = env.report_params(t_new, 0, v, None);
    env.report(s1.owner.addr, &p).expect("report with ed25519 vouchers after the upgrade");
    let t_b2 = env.open_tab(&b2, &s2, 1, ccd(20), 1);
    env.bureau_call(s2.owner.addr, "closeTab", &t_b2, Amount::zero()).expect("closeTab");

    // An EVM line now works.
    let evm_line = env.open_evm_line(&evm, ccd(100));
    let evm_tab = env.open_tab_by(&evm.signer(), evm.wallet.addr, &s1, evm_line, ccd(10), 1);
    let close = env.close_voucher(evm_tab, 0, vec![lane(0, 1, ccd(1))], ccd(1));
    let p = env.settle_params_by(&evm.signer(), close, Some(&s1.session));
    env.settle(evm.wallet.addr, &p, ccd(1)).expect("EVM settle after the upgrade");
}

#[test]
fn upgrade_reads_only_the_config_prefix_of_the_root_entry() {
    let mut u = filled_state_on_the_live_module();
    upgrade_to(&mut u.env, u.new_ref, u.old_ref);
    let root = u.env.chain.contract_state_lookup(u.env.bureau, &[]).expect("root entry");
    let mut cursor = concordium_std::Cursor::new(&root[..]);
    let config = Config::deserial(&mut cursor).expect("Config is the first field of State");
    assert_eq!(config, u.env.config());
    assert_eq!(to_bytes(&config), root[..cursor.offset].to_vec());
    assert!(cursor.offset < root.len(), "the rest of State follows the Config prefix");
    // The admin check reads that prefix: a change of admin (setParams then
    // acceptAdmin) moves the upgrade right.
    let next_admin = u.env.party("next-admin");
    let c = u.env.config();
    let p = SetParamsParams {
        tier_base: c.tier_base,
        max_steps: c.max_steps,
        min_step: c.min_step,
        max_lanes: c.max_lanes,
        settle_window_ms: c.settle_window_ms,
        flag_ttl_ms: c.flag_ttl_ms,
        min_identity_age_ms: c.min_identity_age_ms,
        admin: next_admin.addr,
    };
    u.env.admin_call("setParams", &p).expect("propose admin");
    u.env.bureau_call(next_admin.addr, "acceptAdmin", &(), Amount::zero()).expect("accept admin");
    let old_admin = u.env.admin.addr;
    let res = u.env.bureau_call(old_admin, "upgrade", &UpgradeParams { module: u.old_ref, migrate: None }, Amount::zero());
    expect_err(res, Error::Unauthorized);
    let res = u.env.bureau_call(next_admin.addr, "upgrade", &UpgradeParams { module: u.old_ref, migrate: None }, Amount::zero());
    res.expect("the new admin upgrades");
    // A module that is not deployed: NotFound, as before.
    let res = u.env.bureau_call(next_admin.addr, "upgrade", &UpgradeParams { module: ModuleReference::from([7u8; 32]), migrate: None }, Amount::zero());
    expect_err(res, Error::NotFound);
}

#[test]
fn rollback_to_the_live_module_and_forward_again() {
    let mut u = filled_state_on_the_live_module();
    upgrade_to(&mut u.env, u.new_ref, u.old_ref);

    // An EVM line and tab under the new module.
    let s1 = u.s1.clone();
    let evm = u.env.new_evm_buyer("evm");
    let evm_line = u.env.open_evm_line(&evm, ccd(100));
    let evm_tab = u.env.open_tab_by(&evm.signer(), evm.wallet.addr, &s1, evm_line, ccd(10), 1);
    let mut keys = u.keys.clone();
    keys.push(StandingKey::Account(evm.owner.addr));
    let on_new = snapshot(&u.env, &u.sellers, &keys);

    // Back to the live module: every view answers as under the new module,
    // the EVM records included (both read the same bytes, and check_spend's
    // CIS-8 read is generic), but an EVM tab cannot settle (the live module
    // knows no EVM key: KeyNotBound) until the instance moves forward again.
    upgrade_to(&mut u.env, u.old_ref, u.new_ref);
    let on_old = snapshot(&u.env, &u.sellers, &keys);
    assert_same(&on_new, &on_old, "after the rollback");
    assert_eq!(u.env.line(evm_line).session_key, evm.session_id);
    assert_eq!(u.env.check_spend(evm_tab, ccd(1)), SpendDecision::Go);
    let p = p_evm(&u.env, &evm, evm_tab);
    expect_err(u.env.settle(evm.wallet.addr, &p, ccd(1)), Error::KeyNotBound);
    // ed25519 still works on the live module.
    let b1 = u.b1.clone();
    let close = u.env.close_voucher(u.t_active, 0, (0..16u16).map(|l| lane(l, 8, ccd(8))).collect(), ccd(128));
    let p = u.env.settle_params(&b1, close, None);
    u.env.settle(b1.wallet.addr, &p, ccd(16)).expect("ed25519 settle on the live module");

    // Forward again: the same views, and the EVM tab settles.
    let on_old = snapshot(&u.env, &u.sellers, &keys);
    upgrade_to(&mut u.env, u.new_ref, u.old_ref);
    assert_same(&on_old, &snapshot(&u.env, &u.sellers, &keys), "after moving forward again");
    let p = p_evm(&u.env, &evm, evm_tab);
    u.env.settle(evm.wallet.addr, &p, ccd(1)).expect("EVM settle after moving forward again");
}

fn p_evm(env: &Env, evm: &EvmBuyer, tab: u64) -> SettleTabParams {
    let close = env.close_voucher(tab, 0, vec![lane(0, 1, ccd(1))], ccd(1));
    env.settle_params_by(&evm.signer(), close, None)
}
