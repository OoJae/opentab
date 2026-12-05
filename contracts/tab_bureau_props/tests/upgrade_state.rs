//! A `tab_bureau` upgrade against filled state, before it is sent on chain.
//!
//! The instance is created from the FROM module and filled with lines, tabs
//! in every status, settlements, a ladder step, defaults, a cure, a resolve,
//! a limit raise, a re-registered seller and a pending admin. Then:
//!
//! 1. every migrate probe that `scripts/testnet/upgrade-bureau.ts` sends as a
//!    dry run (an `upgrade` to the TO module whose migrate call is one view:
//!    `config`, each `lineOf`, `tabOf`, `sellerOf`, `standingOf`, `capOf` and
//!    `check_spend`) succeeds, so the TO module reads every record a view
//!    returns, and its trace has the shape the script's `upgradeTraceChecks`
//!    accepts (with `check_spend`'s registry reads);
//! 2. the upgrade with `migrate: None` succeeds and logs ParamsChanged(4);
//! 3. every view returns the same bytes after the upgrade as before it;
//! 4. the stored data that no view returns still works: `used_terms` and
//!    `used_agreements` refuse an old openLine, openTab and raiseLimit message
//!    with Replay, and `steppers` keeps the seller owner that stepped a key in
//!    `fill` from stepping it again, while a new seller owner steps it;
//! 5. the upgraded instance still takes calls (a new line, tab and settlement).
//!
//! Step 4 is the only check of `steppers`, `used_terms` and `used_agreements`
//! before an upgrade: the live migrate probes and the script's comparison call
//! views only.
//!
//! Modules (environment):
//! - `TAB_BUREAU_UPGRADE_FROM`: the module the instance runs, e.g. the
//!   on-chain bytes (`upgrade-bureau.ts --save-onchain-module <path>` writes
//!   them from getModuleSource), or
//!   `contracts/tab_bureau/target/verifiable/tab_bureau-sourcelink.wasm.v1`;
//! - `TAB_BUREAU_UPGRADE_TO`: the candidate module.
//!
//! Either is a versioned `.wasm.v1` file or a raw `.wasm`. Each defaults to
//! the harness's build of this source (`TAB_BUREAU_WASM`, else a
//! `cargo build`), so without the variables the test upgrades a module to
//! itself; with them it is the check `docs/runbooks/bureau-upgrade.md`
//! requires before an upgrade.
#[path = "../../tab_bureau/tests/common/mod.rs"]
mod common;

use common::*;
use concordium_smart_contract_testing::{
    module_load_v1, module_load_v1_raw, ContractTraceElement, Energy, ModuleDeployErrorKind, OwnedParameter,
    OwnedReceiveName, Signer, UpdateContractPayload,
};
use concordium_std::{to_bytes, AccountAddress, Address, Amount, ModuleReference, OwnedEntrypointName};
use tab_bureau::{messages::*, *};

/// Deploys the module named by `var` (a `.wasm.v1` or raw `.wasm` file), or
/// returns the harness's module when `var` is unset.
fn module_from_env(env: &mut Env, var: &str) -> ModuleReference {
    let Ok(path) = std::env::var(var) else { return env.bureau_ref };
    let module = if path.ends_with(".wasm.v1") { module_load_v1(&path) } else { module_load_v1_raw(&path) }
        .unwrap_or_else(|e| panic!("load {path}: {e:?}"));
    let module_ref = module.get_module_ref();
    let deployer = env.deployer.addr;
    match env.chain.module_deploy_v1(Signer::with_one_key(), deployer, module) {
        Ok(d) => d.module_reference,
        // The same bytes as a module already on the test chain.
        Err(e) if matches!(e.kind, ModuleDeployErrorKind::DuplicateModule(_)) => module_ref,
        Err(e) => panic!("deploy {path}: {e:?}"),
    }
}

/// One view call: entrypoint and parameter bytes.
type Call = (String, Vec<u8>);

/// The calls `upgrade-bureau.ts` reads (and probes): config, every line and
/// tab up to the first missing id, check_spend at each tab's settled total,
/// each seller, and standingOf and capOf (tiers 0-2) of every standing key.
fn view_calls(env: &Env, sellers: &[u64]) -> Vec<Call> {
    let mut calls: Vec<Call> = vec![("config".into(), vec![])];
    let mut keys: Vec<StandingKey> = Vec::new();
    for id in 0u64.. {
        calls.push(("lineOf".into(), to_bytes(&id)));
        let line: Option<Line> = env.bureau_view("lineOf", &id);
        let Some(line) = line else { break };
        for k in [line.standing_key, StandingKey::Account(line.owner)] {
            if !keys.contains(&k) {
                keys.push(k);
            }
        }
    }
    for id in 0u64.. {
        calls.push(("tabOf".into(), to_bytes(&id)));
        let tab: Option<Tab> = env.bureau_view("tabOf", &id);
        let Some(tab) = tab else { break };
        calls.push(("check_spend".into(), to_bytes(&CheckSpendParams { tab_id: id, amount_after: tab.settled_total })));
    }
    for token in sellers {
        calls.push(("sellerOf".into(), to_bytes(token)));
    }
    for key in keys {
        calls.push(("standingOf".into(), to_bytes(&key)));
        for tier in 0u8..3 {
            calls.push(("capOf".into(), to_bytes(&CapOfParams { key, tier })));
        }
    }
    calls
}

fn snapshot(env: &Env, calls: &[Call]) -> Vec<(String, Vec<u8>)> {
    calls
        .iter()
        .map(|(entrypoint, param)| {
            let res = env
                .invoke_raw(env.bureau, entrypoint, param.clone())
                .unwrap_or_else(|e| panic!("view {entrypoint} failed: {:?}", e.kind));
            (format!("{entrypoint}({})", hex::encode(param)), res.return_value)
        })
        .collect()
}

fn upgrade_payload(env: &Env, p: &UpgradeParams) -> UpdateContractPayload {
    UpdateContractPayload {
        address: env.bureau,
        receive_name: OwnedReceiveName::new_unchecked("tab_bureau.upgrade".into()),
        message: OwnedParameter::from_serial(p).unwrap(),
        amount: Amount::zero(),
    }
}

/// A dry run of `upgrade` by the admin (nothing is kept).
fn dry_run_upgrade(env: &Env, p: &UpgradeParams) -> UpdateResult {
    let admin = env.admin.addr;
    env.chain.contract_invoke(admin, Address::Account(admin), Energy::from(ENERGY), upgrade_payload(env, p))
}

/// What `upgradeTraceChecks` in `scripts/testnet/upgrade-bureau.ts` reads from
/// the trace of an upgrade: the Upgraded events (from, to), the receive names
/// of the Updated events on the bureau in trace order, the number of Updated
/// events on other contracts (the registry reads of `check_spend`), whether
/// every Resumed succeeded, and whether any CCD moved.
#[derive(Debug, PartialEq)]
struct TraceShape {
    upgraded: Vec<(ModuleReference, ModuleReference)>,
    bureau_updates: Vec<String>,
    other_updates: usize,
    all_resumed_ok: bool,
    transferred: bool,
}

fn trace_shape(env: &Env, res: &concordium_smart_contract_testing::ContractInvokeSuccess) -> TraceShape {
    let mut shape =
        TraceShape { upgraded: vec![], bureau_updates: vec![], other_updates: 0, all_resumed_ok: true, transferred: false };
    for el in res.effective_trace_elements() {
        match el {
            ContractTraceElement::Upgraded { address, from, to } if *address == env.bureau => shape.upgraded.push((*from, *to)),
            ContractTraceElement::Updated { data } if data.address == env.bureau => {
                shape.bureau_updates.push(data.receive_name.as_receive_name().entrypoint_name().to_string())
            }
            ContractTraceElement::Updated { .. } => shape.other_updates += 1,
            ContractTraceElement::Resumed { success, .. } => shape.all_resumed_ok &= *success,
            ContractTraceElement::Transferred { .. } => shape.transferred = true,
            _ => {}
        }
    }
    shape
}

fn probe(module: ModuleReference, (entrypoint, param): &Call) -> UpgradeParams {
    UpgradeParams {
        module,
        migrate: Some((OwnedEntrypointName::new_unchecked(entrypoint.clone()), OwnedParameter::new_unchecked(param.clone()))),
    }
}

/// What `fill` leaves for the checks after the upgrade.
struct Filled {
    /// The seller tokens (for `sellerOf`).
    sellers: Vec<u64>,
    /// b1, whose standing key s1's seller owner stepped (k = 1).
    b1: Buyer,
    s1: SellerParty,
    /// Messages the instance already took, still unexpired at the end of the
    /// test, so that sending one again reaches the replay check: (entrypoint,
    /// sender, parameter). An openLine (`used_terms`), an openTab and a
    /// raiseLimit (`used_agreements`).
    used: Vec<(&'static str, AccountAddress, Vec<u8>)>,
}

/// Fills the instance: every tab status, settlements with and without acks,
/// a ladder step, a default, more evidence, a cure, a resolve, a raise, a
/// closed line, a re-registered seller and a pending admin.
fn fill(env: &mut Env) -> Filled {
    let mut used = Vec::new();
    let b1 = env.new_buyer("up-b1");
    let b2 = env.new_buyer("up-b2");
    let s1 = env.new_seller("up-s1");
    let s2 = env.new_seller("up-s2");
    let l1 = env.open_line(&b1, ccd(400));
    let l2 = env.open_line(&b2, ccd(300));
    // Tab 0: settled with an ack (a ladder step), then a limit raise.
    let t0 = env.open_tab(&b1, &s1, l1, ccd(100), 2);
    let close = env.close_voucher(t0, 0, vec![lane(0, 1, ccd(100))], ccd(100));
    let params = env.settle_params(&b1, close, Some(&s1.session));
    env.settle(b1.wallet.addr, &params, ccd(100)).expect("settle t0");
    let m = LimitRaise {
        genesis: concordium_std::HashSha2256(GENESIS),
        bureau: env.bureau,
        tab_id: t0,
        new_limit: ccd(150),
        nonce: 77,
        // Unexpired at the end of the test, so that a resend reaches the replay check.
        expiry: ts(env.now() + DAY),
    };
    let sig = sign(&s1.session, &m.signing_bytes());
    let raise = RaiseLimitParams { tab_id: t0, limit: m, seller_sig: sig };
    env.bureau_call(b1.wallet.addr, "raiseLimit", &raise, Amount::zero()).expect("raiseLimit");
    used.push(("raiseLimit", b1.wallet.addr, to_bytes(&raise)));
    // Tab 1 (line 2): defaulted, more evidence, then cured.
    let t1 = env.open_tab(&b2, &s2, l2, ccd(50), 1);
    let v1 = env.voucher(&b2, t1, 0, 2, ccd(10), env.now());
    // Tab 2 (line 2): defaulted, then resolved by the admin.
    let t2 = env.open_tab(&b2, &s1, l2, ccd(40), 1);
    let v2 = env.voucher(&b2, t2, 0, 2, ccd(7), env.now());
    // Tab 3 (line 1): closed by its seller.
    let t3 = env.open_tab(&b1, &s2, l1, ccd(20), 1);
    env.bureau_call(s2.owner.addr, "closeTab", &t3, Amount::zero()).expect("seller closes t3");
    env.advance(HOUR + 20 * MINUTE);
    env.report(s2.owner.addr, &env.report_params(t1, 0, vec![v1], None)).expect("report t1");
    env.report(s1.owner.addr, &env.report_params(t2, 0, vec![v2], None)).expect("report t2");
    let v1b = env.voucher(&b2, t1, 0, 3, ccd(12), env.now());
    env.advance(HOUR);
    env.report(s2.owner.addr, &env.report_params(t1, 1, vec![v1b], None)).expect("more evidence t1");
    let close = env.close_voucher(t1, 2, vec![lane(0, 3, ccd(12))], ccd(12));
    let params = env.settle_params(&b2, close, None);
    env.settle(b2.wallet.addr, &params, ccd(12)).expect("cure t1");
    env.admin_call("resolveDefault", &ResolveDefaultParams { tab_id: t2, evidence_hash: h(b"up: review") })
        .expect("resolve t2");
    // A third line, closed with an open tab on it (a close request). Its
    // terms and the tab's agreement stay unexpired to the end of the test.
    let b3 = env.new_buyer("up-b3");
    let terms = LineTerms { expiry: ts(env.now() + DAY), ..env.terms(&b3, ccd(100), env.now()) };
    let att = env.attestation(&terms, 0, ZERO_HASH);
    let attestor = env.attestor.clone();
    let open_line = env.open_line_params(&b3, terms, att, &attestor);
    let res = env.open_line_with(&b3, &open_line).expect("openLine l3");
    let l3 = match bureau_events(&res, env.bureau).as_slice() {
        [Event::LineOpened { line_id, .. }] => *line_id,
        other => panic!("unexpected events {other:?}"),
    };
    used.push(("openLine", b3.owner.addr, to_bytes(&open_line)));
    let agreement = TabAgreement { expiry: ts(env.now() + DAY), ..env.agreement(l3, &s1, ccd(30), 1, 9_001) };
    let open_tab = env.open_tab_params(&b3, &s1, agreement);
    env.open_tab_with(b3.wallet.addr, &open_tab).expect("openTab t4");
    used.push(("openTab", b3.wallet.addr, to_bytes(&open_tab)));
    env.bureau_call(b3.owner.addr, "closeLine", &l3, Amount::zero()).expect("closeLine");
    // s2 registers again with a new key; a pending admin proposal.
    let fresh = signing_key("session:up-s2-rotated");
    let fresh_id = env.bind_session_key(&s2.owner, &fresh);
    let rotated = SellerParty { session: fresh, session_id: fresh_id, ..s2.clone() };
    env.register_seller(&rotated, &default_policy()).expect("re-register s2");
    let cfg = env.config();
    let proposed = env.party("up-admin-2");
    env.admin_call(
        "setParams",
        &SetParamsParams {
            tier_base: cfg.tier_base,
            max_steps: cfg.max_steps,
            min_step: cfg.min_step,
            max_lanes: cfg.max_lanes,
            settle_window_ms: cfg.settle_window_ms,
            flag_ttl_ms: cfg.flag_ttl_ms,
            min_identity_age_ms: cfg.min_identity_age_ms,
            admin: proposed.addr,
        },
    )
    .expect("propose an admin");
    Filled { sellers: vec![s1.token, s2.token], b1, s1, used }
}

/// Settles `tab_id` (a 1-lane tab of `b`) up to `total` in cycle 0, with a
/// CloseAck by `ack`; returns the bureau events.
fn settle_acked(env: &mut Env, b: &Buyer, tab_id: u64, total: Amount, ack: &SellerParty) -> Vec<Event> {
    let close = env.close_voucher(tab_id, 0, vec![lane(0, 1, total)], total);
    let params = env.settle_params(b, close, Some(&ack.session));
    let res = env.settle(b.wallet.addr, &params, total).expect("settleTab");
    bureau_events(&res, env.bureau)
}

#[test]
fn upgrade_against_filled_state_keeps_every_view() {
    let mut env = Env::without_bureau();
    let from = module_from_env(&mut env, "TAB_BUREAU_UPGRADE_FROM");
    let to = module_from_env(&mut env, "TAB_BUREAU_UPGRADE_TO");
    env.bureau_ref = from;
    println!("upgrade under test: {} -> {}", hex::encode(from.bytes), hex::encode(to.bytes));
    let config = test_config(&env);
    env.bureau = env.init_bureau(&config).expect("init from the FROM module");
    assert_eq!(env.chain.get_contract(env.bureau).unwrap().module_reference, from);
    let filled = fill(&mut env);
    let calls = view_calls(&env, &filled.sellers);
    // config; lineOf 0-3 (3 lines and the first missing id); tabOf 0-5 with
    // check_spend of tabs 0-4; 2 sellers; standingOf and capOf (3 tiers) of 3
    // owner keys.
    assert_eq!(calls.len(), 1 + 4 + 6 + 5 + 2 + 3 * 4, "view calls of the filled state");
    let before = snapshot(&env, &calls);
    // Each used message is refused by the replay check before the upgrade
    // (and not by a later check), so step 4 can tell whether the TO module
    // still finds it.
    for (entrypoint, sender, param) in &filled.used {
        expect_err(env.bureau_call_raw(*sender, entrypoint, param.clone(), Amount::zero()), Error::Replay);
    }
    let b1_key = StandingKey::Account(filled.b1.owner.addr);
    assert_eq!(env.standing(b1_key).k, 1, "s1's seller owner stepped b1's key in fill");

    // 1. Every migrate probe succeeds, and none of them changes anything. Its
    // trace is the one the script accepts: one Upgraded from -> to; on the
    // bureau, the view (called by the instance itself) and then `upgrade`;
    // other contracts only for the registry reads of check_spend (agentOf
    // and ownerOfKey, on a tab that gets that far); no CCD.
    let mut registry_reads = 0;
    for call in &calls {
        let res = dry_run_upgrade(&env, &probe(to, call));
        let res = res.unwrap_or_else(|e| panic!("migrate probe {}({}) failed: {:?}", call.0, hex::encode(&call.1), e.kind));
        let shape = trace_shape(&env, &res);
        assert_eq!(shape.upgraded, vec![(from, to)], "{}", call.0);
        assert_eq!(shape.bureau_updates, vec![call.0.clone(), "upgrade".to_string()], "{}", call.0);
        assert!(shape.all_resumed_ok && !shape.transferred, "{}", call.0);
        assert!(shape.other_updates == 0 || call.0 == "check_spend", "{}: calls another contract", call.0);
        if shape.other_updates > 0 {
            assert_eq!(shape.other_updates, 3, "check_spend reads agentOf twice and ownerOfKey once");
            registry_reads += 1;
        }
        assert_eq!(bureau_events(&res, env.bureau), vec![Event::ParamsChanged { what: 4 }], "{}", call.0);
    }
    // Tabs 0-2 reach the registry reads (their owners have no open default);
    // tab 3 is closed and tab 4 has a close request.
    assert!(registry_reads > 0, "no probe read the registries: the trace the script must accept is not covered");
    assert_eq!(env.chain.get_contract(env.bureau).unwrap().module_reference, from, "probes are dry runs");
    assert_eq!(snapshot(&env, &calls), before);

    // 2. The upgrade itself, as the script sends it.
    let res = env.admin_call("upgrade", &UpgradeParams { module: to, migrate: None }).expect("upgrade");
    assert_eq!(bureau_events(&res, env.bureau), vec![Event::ParamsChanged { what: 4 }]);
    assert_eq!(
        trace_shape(&env, &res),
        TraceShape {
            upgraded: vec![(from, to)],
            bureau_updates: vec!["upgrade".to_string()],
            other_updates: 0,
            all_resumed_ok: true,
            transferred: false
        }
    );
    assert_eq!(env.chain.get_contract(env.bureau).unwrap().module_reference, to);

    // 3. Every view returns the same bytes.
    let after = snapshot(&env, &calls);
    for ((name, a), (_, b)) in before.iter().zip(after.iter()) {
        assert_eq!(a, b, "{name} changed across the upgrade");
    }

    // 4. The stored data no view returns. A TO module that changed the layout
    // of `used_terms` or `used_agreements` would not find these messages; one
    // that changed the layout of `steppers` would trap (or forget s1) on the
    // settlements below.
    for (entrypoint, sender, param) in &filled.used {
        let code = env.bureau_call_raw(*sender, entrypoint, param.clone(), Amount::zero()).err().and_then(|e| e.reject_code());
        assert_eq!(
            code,
            Some(Error::Replay.code()),
            "{entrypoint}: an old message must still be a Replay after the upgrade, got {:?}",
            code.and_then(Error::from_code)
        );
    }
    // A second line of b1's owner (the same standing key). s1's seller owner
    // already stepped the key: an acknowledged, on-time min_step settlement
    // does not step it again. A seller owner that has not stepped it does.
    let b1b = Buyer { token: env.register_agent(&filled.b1.owner), ..filled.b1.clone() };
    let line = env.open_line(&b1b, ccd(200));
    let t = env.open_tab(&b1b, &filled.s1, line, ccd(100), 1);
    let ev = settle_acked(&mut env, &b1b, t, ccd(100), &filled.s1);
    assert!(!ev.iter().any(|e| matches!(e, Event::CapStepped { .. })), "s1 stepped b1's key twice: {ev:?}");
    assert_eq!(env.standing(b1_key).k, 1);
    let s3 = env.new_seller("up-after-stepper");
    let t = env.open_tab(&b1b, &s3, line, ccd(100), 1);
    let ev = settle_acked(&mut env, &b1b, t, ccd(100), &s3);
    assert!(ev.contains(&Event::CapStepped { line_id: line, k: 2 }), "a new seller owner steps b1's key: {ev:?}");
    assert_eq!(env.standing(b1_key).k, 2);

    // 5. The upgraded instance still takes calls.
    let b = env.new_buyer("up-after");
    let s = env.new_seller("up-after-seller");
    let line = env.open_line(&b, ccd(100));
    let tab = env.open_tab(&b, &s, line, ccd(10), 1);
    let close = env.close_voucher(tab, 0, vec![lane(0, 1, ccd(3))], ccd(3));
    let params = env.settle_params(&b, close, None);
    env.settle(b.wallet.addr, &params, ccd(3)).expect("settle after the upgrade");
    assert_eq!(env.tab(tab).settled_total, ccd(3));
}

#[test]
fn a_probe_into_a_module_without_the_contract_fails() {
    // The probe must be able to fail: upgrading to a module that has no
    // `tab_bureau` contract (here the CIS-8 module) is refused, as a probe
    // into a module that cannot read the state is.
    let w = World::new();
    let cis8 = w.env.chain.get_contract(w.env.cis8).unwrap().module_reference;
    let call: Call = ("config".into(), vec![]);
    expect_err(dry_run_upgrade(&w.env, &probe(cis8, &call)), Error::NotFound);
    // A probe into a view with a malformed parameter fails too (and maps to NotFound).
    let bad: Call = ("lineOf".into(), vec![1, 2, 3]);
    expect_err(dry_run_upgrade(&w.env, &probe(w.env.bureau_ref, &bad)), Error::NotFound);
    // And a well-formed probe into this module succeeds.
    let good: Call = ("lineOf".into(), to_bytes(&w.line_id));
    dry_run_upgrade(&w.env, &probe(w.env.bureau_ref, &good)).expect("probe");
}
