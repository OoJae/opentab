//! Success paths of every entrypoint: registerSeller, openLine, openTab,
//! settleTab (pass-through payment, ladder), reportDefault (underpayment
//! proven by later vouchers), cure, closeTab, closeLine, clearFlag,
//! pruneExpired, raiseLimit, admin entrypoints and every view.
mod common;
use common::*;
use concordium_std::{AccountAddress, Amount, HashSha2256, ModuleReference, OwnedEntrypointName, OwnedParameter};
use tab_bureau::{messages::*, types::nogo, *};

fn balance(env: &Env, a: AccountAddress) -> Amount {
    env.chain.account_balance(a).expect("account").total
}

#[test]
fn golden_path_register_open_settle() {
    let mut w = World::new();
    let (buyer, seller) = (w.buyer.clone(), w.seller.clone());

    // sellerOf
    let s = w.env.seller(seller.token).expect("seller registered");
    assert_eq!(s.owner, seller.owner.addr);
    assert_eq!(s.wallet, seller.wallet.addr);
    assert_eq!(s.session_key, seller.session_id);
    assert_eq!(s.policy, default_policy());
    assert_eq!(s.idp, 0);
    assert_eq!(w.env.seller(9999), None);

    // lineOf
    let line = w.env.line(w.line_id);
    assert_eq!(line.buyer_token, buyer.token);
    assert_eq!(line.owner, buyer.owner.addr);
    assert_eq!(line.buyer_wallet, Some(buyer.wallet.addr));
    assert_eq!(line.session_key, buyer.session_id);
    assert_eq!(line.tier, 0);
    assert_eq!(line.standing_key, StandingKey::Account(buyer.owner.addr));
    assert_eq!(line.line_limit, ccd(400));
    assert_eq!(line.open_total, Amount::zero());
    assert_eq!(line.status, LineStatus::Active);
    assert!(!line.ci);
    let lines: Option<Line> = w.env.bureau_view("lineOf", &77u64);
    assert_eq!(lines, None);

    // standingOf / capOf
    let key = StandingKey::Account(buyer.owner.addr);
    let st = w.env.standing(key);
    assert_eq!(st.open_limits, ccd(400));
    assert_eq!(st.k, 0);
    let cap: Amount = w.env.bureau_view("capOf", &CapOfParams { key, tier: 0 });
    assert_eq!(cap, ccd(500));
    let cap2: Amount = w.env.bureau_view("capOf", &CapOfParams { key, tier: 2 });
    assert_eq!(cap2, ccd(5000));

    // openTab
    let tab_id = w.open_tab(ccd(150), 16);
    let tab = w.env.tab(tab_id);
    assert_eq!(tab.line_id, w.line_id);
    assert_eq!(tab.seller_token, seller.token);
    assert_eq!(tab.seller_wallet, seller.wallet.addr);
    assert_eq!(tab.seller_owner, seller.owner.addr);
    assert_eq!(tab.limit, ccd(150));
    assert_eq!(tab.lanes.len(), 16);
    assert_eq!(tab.status, TabStatus::Active);
    assert_eq!(tab.opened_at.timestamp_millis(), w.env.now());
    // Snapshots: the seller key and the settle window at openTab.
    assert_eq!(tab.seller_key, pk(&seller.session));
    assert_eq!(tab.settle_window_ms, 10 * MINUTE);
    assert_eq!(tab.cured_at, None);
    assert_eq!(w.env.line(w.line_id).open_total, ccd(150));
    assert_eq!(w.env.line(w.line_id).open_tabs, vec![tab_id]);
    assert_eq!(w.env.seller(seller.token).unwrap().tabs_today, 1);

    // check_spend
    assert_eq!(w.env.check_spend(tab_id, ccd(10)), SpendDecision::Go);
    assert_eq!(w.env.check_spend(tab_id, ccd(150)), SpendDecision::Go);
    assert_eq!(w.env.check_spend(tab_id, ccd(151)), SpendDecision::NoGo(nogo::OVER_LIMIT));
    assert_eq!(w.env.check_spend(4242, ccd(1)), SpendDecision::NoGo(nogo::TAB_NOT_ACTIVE));

    // settleTab: 120 CCD over lanes 0 and 3, with the seller's CloseAck.
    w.env.advance(20 * MINUTE);
    let seller_before = balance(&w.env, seller.wallet.addr);
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 5, ccd(70)), lane(3, 2, ccd(50))], ccd(120));
    let params = w.env.settle_params(&buyer, close, Some(&seller.session));
    let res = w.env.settle(buyer.wallet.addr, &params, ccd(120)).expect("settleTab");
    let events = bureau_events(&res, w.env.bureau);
    assert_eq!(
        events,
        vec![
            Event::TabSettled { tab_id, cycle: 0, on_time: 1, acked: 1 },
            Event::CapStepped { line_id: w.line_id, k: 1 },
        ]
    );
    let transfers: Vec<_> = res.account_transfers().collect();
    assert_eq!(transfers, vec![(w.env.bureau, ccd(120), seller.wallet.addr)]);
    assert_eq!(balance(&w.env, seller.wallet.addr), seller_before + ccd(120));

    let tab = w.env.tab(tab_id);
    assert_eq!(tab.settled_total, ccd(120));
    assert_eq!(tab.lanes[0], LaneRecord { seq: 5, charged_cumulative: ccd(70) });
    assert_eq!(tab.lanes[3], LaneRecord { seq: 2, charged_cumulative: ccd(50) });
    assert_eq!(tab.lanes[1], LaneRecord { seq: 0, charged_cumulative: Amount::zero() });
    assert_eq!(tab.last_settled_cycle, Some(0));
    assert!(tab.last_acked);
    assert!(tab.last_on_time);

    let st = w.env.standing(key);
    assert_eq!(st.k, 1);
    assert_eq!(st.on_time_cycles, 1);
    let cap: Amount = w.env.bureau_view("capOf", &CapOfParams { key, tier: 0 });
    assert_eq!(cap, ccd(1000));
    assert_eq!(w.env.line(w.line_id).stepped_by, vec![seller.owner.addr]);

    // A second settlement later in the cycle: lanes left out keep their state.
    let close = w.env.close_voucher(tab_id, 0, vec![lane(3, 4, ccd(60))], ccd(130));
    let params = w.env.settle_params(&buyer, close, None);
    let res = w.env.settle(buyer.owner.addr, &params, ccd(10)).expect("second settle");
    assert_eq!(
        bureau_events(&res, w.env.bureau),
        vec![Event::TabSettled { tab_id, cycle: 0, on_time: 1, acked: 0 }]
    );
    let tab = w.env.tab(tab_id);
    assert_eq!(tab.settled_total, ccd(130));
    assert_eq!(tab.lanes[0].charged_cumulative, ccd(70));
    assert!(!tab.last_acked);

    // config view round-trips the init parameter.
    assert_eq!(w.env.config(), test_config(&w.env));
}

#[test]
fn ladder_step_rules() {
    let mut w = World::new();
    let (buyer, seller) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(buyer.owner.addr);
    let tab_id = w.open_tab(ccd(200), 4);
    let mut total = 0u64;
    let mut seq = 0u64;
    let mut settle = |w: &mut World, add: u64, ack: Option<&ed25519_dalek::SigningKey>, cycle: u32| {
        total += add;
        seq += 1;
        let close = w.env.close_voucher(tab_id, cycle, vec![lane(0, seq, ccd(total))], ccd(total));
        let params = w.env.settle_params(&w.buyer, close, ack);
        let res = w.env.settle(w.buyer.wallet.addr, &params, ccd(add)).expect("settle");
        bureau_events(&res, w.env.bureau)
    };

    // Below min_step (100 CCD): no step even with an ack and on time.
    let ev = settle(&mut w, 50, Some(&seller.session), 0);
    assert_eq!(ev, vec![Event::TabSettled { tab_id, cycle: 0, on_time: 1, acked: 1 }]);
    // No ack: no step.
    let ev = settle(&mut w, 100, None, 0);
    assert_eq!(ev, vec![Event::TabSettled { tab_id, cycle: 0, on_time: 1, acked: 0 }]);
    // An ack signed by the wrong key is not valid: payment goes through, no step.
    let ev = settle(&mut w, 100, Some(&buyer.session), 0);
    assert_eq!(ev, vec![Event::TabSettled { tab_id, cycle: 0, on_time: 1, acked: 0 }]);
    assert_eq!(w.env.standing(key).k, 0);
    // Late: cycle 0 ends at +1h, grace 10 min. Settle at +1h20m naming cycle 0.
    let opened = w.env.tab(tab_id).opened_at.timestamp_millis();
    w.env.advance(HOUR + 20 * MINUTE);
    let ev = settle(&mut w, 100, Some(&seller.session), 0);
    assert_eq!(ev, vec![Event::TabSettled { tab_id, cycle: 0, on_time: 0, acked: 1 }]);
    assert_eq!(w.env.standing(key).k, 0);
    // Naming the current cycle in the same block does not make it OnTime:
    // the grace period of cycle 0 was missed, so cycle 1 stays Late.
    let ev = settle(&mut w, 100, Some(&seller.session), 1);
    assert_eq!(ev, vec![Event::TabSettled { tab_id, cycle: 1, on_time: 0, acked: 1 }]);
    assert_eq!(w.env.standing(key).k, 0);
    // Inside cycle 2's grace for cycle 1, with an ack and >= min_step: step.
    w.env.advance(opened + 2 * HOUR + 5 * MINUTE - w.env.now());
    let ev = settle(&mut w, 100, Some(&seller.session), 2);
    assert_eq!(
        ev,
        vec![
            Event::TabSettled { tab_id, cycle: 2, on_time: 1, acked: 1 },
            Event::CapStepped { line_id: w.line_id, k: 1 },
        ]
    );
    // The same seller owner cannot earn this standing key a second step.
    let ev = settle(&mut w, 100, Some(&seller.session), 2);
    assert_eq!(ev, vec![Event::TabSettled { tab_id, cycle: 2, on_time: 1, acked: 1 }]);
    assert_eq!(w.env.standing(key).k, 1);
    // On-time cycles count each (tab, cycle) once, from its first settlement
    // when that one is OnTime and acknowledged: cycles 0 and 2.
    assert_eq!(w.env.standing(key).on_time_cycles, 2);

    // A second seller with a different owner earns the next step.
    let seller2 = w.env.new_seller("seller2");
    let tab2 = w.env.open_tab(&buyer, &seller2, w.line_id, ccd(150), 1);
    let close = w.env.close_voucher(tab2, 0, vec![lane(0, 3, ccd(100))], ccd(100));
    let params = w.env.settle_params(&buyer, close, Some(&seller2.session));
    let res = w.env.settle(buyer.wallet.addr, &params, ccd(100)).expect("settle tab2");
    assert_eq!(
        bureau_events(&res, w.env.bureau),
        vec![
            Event::TabSettled { tab_id: tab2, cycle: 0, on_time: 1, acked: 1 },
            Event::CapStepped { line_id: w.line_id, k: 2 },
        ]
    );
    assert_eq!(w.env.line(w.line_id).stepped_by, vec![seller.owner.addr, seller2.owner.addr]);
    let cap: Amount = w.env.bureau_view("capOf", &CapOfParams { key, tier: 0 });
    assert_eq!(cap, ccd(2000));
}

#[test]
fn ladder_raises_the_cap_for_the_next_line() {
    let mut w = World::new();
    let (buyer, seller) = (w.buyer.clone(), w.seller.clone());
    // Cap at k=0 is 500 CCD and 400 are open: a 200 CCD line is over the cap.
    let b2 = Buyer { token: w.env.register_agent(&buyer.owner), ..buyer.clone() };
    let terms = w.env.terms(&b2, ccd(200), 77);
    let att = w.env.attestation(&terms, 0, ZERO_HASH);
    let attestor = w.env.attestor.clone();
    let p = w.env.open_line_params(&b2, terms, att, &attestor);
    expect_err(w.env.open_line_with(&b2, &p), Error::OverLimit);
    // Earn one step: the cap doubles to 1000 CCD.
    let tab_id = w.open_tab(ccd(150), 1);
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 1, ccd(100))], ccd(100));
    let params = w.env.settle_params(&buyer, close, Some(&seller.session));
    w.env.settle(buyer.wallet.addr, &params, ccd(100)).expect("settle");
    let terms = w.env.terms(&b2, ccd(200), 78);
    let att = w.env.attestation(&terms, 0, ZERO_HASH);
    let p = w.env.open_line_params(&b2, terms, att, &attestor);
    w.env.open_line_with(&b2, &p).expect("second line fits the doubled cap");
    assert_eq!(w.env.standing(StandingKey::Account(buyer.owner.addr)).open_limits, ccd(600));
}

#[test]
fn underpayment_proven_by_later_vouchers_then_cure() {
    let mut w = World::new();
    let (buyer, seller) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(buyer.owner.addr);
    let tab_id = w.open_tab(ccd(150), 4);
    let opened = w.env.now();

    // Calls in cycle 0. The buyer's voucher seq 8 on lane 0 acknowledges 30
    // CCD of receipts; voucher seq 3 on lane 2 acknowledges 12 CCD.
    w.env.advance(30 * MINUTE);
    let v0 = w.env.voucher(&buyer, tab_id, 0, 8, ccd(30), w.env.now());
    let v2 = w.env.voucher(&buyer, tab_id, 2, 3, ccd(12), w.env.now());
    // The buyer settles an understated close: lane 0 at 10 CCD only.
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 4, ccd(10))], ccd(10));
    let params = w.env.settle_params(&buyer, close, None);
    w.env.settle(buyer.wallet.addr, &params, ccd(10)).expect("understated settle");

    // Too early: cycle 0 ends at +1h; grace 10 min; settle window 10 min.
    let report = w.env.report_params(tab_id, 0, vec![v0.clone(), v2.clone()], None);
    expect_err(w.env.report(seller.owner.addr, &report), Error::TooEarly);
    w.env.advance(opened + HOUR + 20 * MINUTE - w.env.now() - 1);
    expect_err(w.env.report(seller.owner.addr, &report), Error::TooEarly);
    w.env.advance(1);

    // A stranger without a ReportV1 signature may not report.
    let stranger = w.env.party("stranger");
    expect_err(w.env.report(stranger.addr, &report), Error::Unauthorized);

    // The seller's wallet reports. Debt = (30 + 12) - 10 = 32 CCD.
    let res = w.env.report(seller.wallet.addr, &report).expect("reportDefault");
    let evidence = h(&vouchers_bytes(&report.vouchers));
    assert_eq!(bureau_events(&res, w.env.bureau), vec![Event::DefaultReported { tab_id, evidence_hash: evidence }]);
    let tab = w.env.tab(tab_id);
    assert_eq!(tab.status, TabStatus::Defaulted);
    assert_eq!(tab.reported_total, ccd(42));
    let st = w.env.standing(key);
    assert_eq!(st.open_defaults, 1);
    assert_eq!(st.k, 0);
    assert_eq!(st.defaults_total, 1);
    assert_eq!(st.flag_until.timestamp_millis(), w.env.now() + DAY);
    assert!(st.is_flagged(concordium_std::Timestamp::from_timestamp_millis(w.env.now())));

    // Refused everywhere that reads the bureau.
    assert_eq!(w.env.check_spend(tab_id, ccd(1)), SpendDecision::NoGo(nogo::TAB_NOT_ACTIVE));
    // The same evidence again proves nothing new on the Defaulted tab.
    expect_err(w.env.report(seller.owner.addr, &report), Error::NoDebt);

    // Partial payment: forwarded, but the tab stays Defaulted. Paid after
    // cycle 0's grace period, so Late.
    let close = w.env.close_voucher(tab_id, 1, vec![lane(0, 8, ccd(30))], ccd(30));
    let params = w.env.settle_params(&buyer, close, None);
    let res = w.env.settle(buyer.wallet.addr, &params, ccd(20)).expect("partial cure");
    assert_eq!(bureau_events(&res, w.env.bureau), vec![Event::TabSettled { tab_id, cycle: 1, on_time: 0, acked: 0 }]);
    assert_eq!(w.env.tab(tab_id).status, TabStatus::Defaulted);
    assert_eq!(w.env.tab(tab_id).cured_at, None);
    assert_eq!(w.env.standing(key).open_defaults, 1);

    // Paying the rest of the proven debt cures the tab.
    let close = w.env.close_voucher(tab_id, 1, vec![lane(0, 8, ccd(30)), lane(2, 3, ccd(12))], ccd(42));
    let params = w.env.settle_params(&buyer, close, None);
    let res = w.env.settle(buyer.wallet.addr, &params, ccd(12)).expect("cure");
    assert_eq!(
        bureau_events(&res, w.env.bureau),
        vec![Event::TabSettled { tab_id, cycle: 1, on_time: 0, acked: 0 }, Event::DefaultCured { tab_id }]
    );
    assert_eq!(w.env.tab(tab_id).status, TabStatus::Active);
    assert_eq!(w.env.tab(tab_id).cured_at.map(|t| t.timestamp_millis()), Some(w.env.now()));
    let st = w.env.standing(key);
    assert_eq!(st.open_defaults, 0);
    assert!(!st.is_flagged(concordium_std::Timestamp::from_timestamp_millis(w.env.now())));
    assert_eq!(st.defaults_total, 1);
    assert_eq!(w.env.check_spend(tab_id, ccd(43)), SpendDecision::Go);

    // The same evidence now proves no debt.
    w.env.advance(HOUR);
    let report = w.env.report_params(tab_id, 1, vec![v0, v2], None);
    expect_err(w.env.report(seller.owner.addr, &report), Error::NoDebt);
}

#[test]
fn relay_reports_with_report_signature() {
    let mut w = World::new();
    let (buyer, seller) = (w.buyer.clone(), w.seller.clone());
    let tab_id = w.open_tab(ccd(100), 2);
    let v = w.env.voucher(&buyer, tab_id, 1, 2, ccd(5), w.env.now() + MINUTE);
    w.env.advance(HOUR + 21 * MINUTE);
    let relay = w.env.party("relay");
    // A ReportV1 signed by the wrong key is rejected.
    let bad = w.env.report_params(tab_id, 0, vec![v.clone()], Some(&buyer.session));
    expect_err(w.env.report(relay.addr, &bad), Error::BadSignature);
    // Signed by the seller's pinned key: any relay can submit it.
    let good = w.env.report_params(tab_id, 0, vec![v], Some(&seller.session));
    let res = w.env.report(relay.addr, &good).expect("relayed report");
    assert!(matches!(bureau_events(&res, w.env.bureau).as_slice(), [Event::DefaultReported { .. }]));
}

#[test]
fn flag_blocks_new_lines_and_tabs_then_clear_and_prune() {
    let mut w = World::new();
    let (buyer, seller) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(buyer.owner.addr);
    let tab_a = w.open_tab(ccd(100), 1);
    let tab_b = w.open_tab(ccd(100), 1);
    let v = w.env.voucher(&buyer, tab_a, 0, 2, ccd(9), w.env.now());
    w.env.advance(HOUR + 20 * MINUTE);
    w.env.report(seller.owner.addr, &w.env.report_params(tab_a, 0, vec![v], None)).expect("report");

    // Other tabs of the same standing key are refused.
    assert_eq!(w.env.check_spend(tab_b, ccd(1)), SpendDecision::NoGo(nogo::OWNER_DEFAULTED));
    // A new tab on the flagged line is refused.
    let ag = w.env.agreement(w.line_id, &seller, ccd(10), 1, 991);
    let p = w.env.open_tab_params(&buyer, &seller, ag);
    expect_err(w.env.open_tab_with(buyer.wallet.addr, &p), Error::Flagged);
    // A new line for another agent of the same owner is refused.
    let b2 = Buyer { token: w.env.register_agent(&buyer.owner), ..buyer.clone() };
    let terms = w.env.terms(&b2, ccd(10), 5);
    let att = w.env.attestation(&terms, 0, ZERO_HASH);
    let attestor = w.env.attestor.clone();
    let p = w.env.open_line_params(&b2, terms, att, &attestor);
    expect_err(w.env.open_line_with(&b2, &p), Error::Flagged);

    // clearFlag: admin only, emits FlagCleared with the evidence hash.
    let evidence = h(b"human review #1");
    let clear = ClearFlagParams { key, evidence_hash: evidence };
    expect_err(w.env.bureau_call(buyer.owner.addr, "clearFlag", &clear, Amount::zero()), Error::Unauthorized);
    let missing = ClearFlagParams { key: StandingKey::Subject(h(b"nobody")), evidence_hash: evidence };
    expect_err(w.env.admin_call("clearFlag", &missing), Error::NotFound);
    let res = w.env.admin_call("clearFlag", &clear).expect("clearFlag");
    assert_eq!(bureau_events(&res, w.env.bureau), vec![Event::FlagCleared { evidence_hash: evidence }]);
    // tab_b sat idle through cycle 0; a call on it is fine again.
    assert_eq!(w.env.check_spend(tab_b, Amount::zero()), SpendDecision::Go);
    assert_eq!(w.env.check_spend(tab_b, ccd(1)), SpendDecision::Go);
    w.env.open_line_with(&b2, &p).expect("line after clearFlag");

    // pruneExpired only deletes records with nothing open and an expired flag.
    let prune = PruneParams { keys: vec![key, StandingKey::Subject(h(b"nobody"))] };
    let stranger = w.env.party("pruner");
    w.env.bureau_call(stranger.addr, "pruneExpired", &prune, Amount::zero()).expect("prune (no-op)");
    assert_ne!(w.env.standing(key), Standing::default());
}

#[test]
fn prune_deletes_expired_flags_with_nothing_open() {
    let mut w = World::new();
    let (buyer, seller) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(buyer.owner.addr);
    let tab_id = w.open_tab(ccd(100), 1);
    let v = w.env.voucher(&buyer, tab_id, 0, 2, ccd(9), w.env.now());
    w.env.advance(HOUR + 20 * MINUTE);
    w.env.report(seller.owner.addr, &w.env.report_params(tab_id, 0, vec![v], None)).expect("report");
    // Cure, then let the seller close the tab and the owner close the line.
    let close = w.env.close_voucher(tab_id, 1, vec![lane(0, 2, ccd(9))], ccd(9));
    let params = w.env.settle_params(&buyer, close, None);
    w.env.settle(buyer.wallet.addr, &params, ccd(9)).expect("cure");
    w.env.bureau_call(seller.owner.addr, "closeTab", &tab_id, Amount::zero()).expect("seller closes");
    let line_id = w.line_id;
    w.env.bureau_call(buyer.owner.addr, "closeLine", &line_id, Amount::zero()).expect("closeLine");
    let st = w.env.standing(key);
    assert_eq!(st.open_limits, Amount::zero());
    assert_eq!(st.open_defaults, 0);
    let prune = PruneParams { keys: vec![key] };
    // Flag not yet expired: kept.
    w.env.bureau_call(buyer.owner.addr, "pruneExpired", &prune, Amount::zero()).expect("prune");
    assert_ne!(w.env.standing(key), Standing::default());
    w.env.advance(DAY);
    w.env.bureau_call(buyer.owner.addr, "pruneExpired", &prune, Amount::zero()).expect("prune");
    assert_eq!(w.env.standing(key), Standing::default());
}

#[test]
fn close_tab_and_close_line() {
    let mut w = World::new();
    let (buyer, seller) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(buyer.owner.addr);
    // Three tabs with one seller, within its per_seller_max (200 CCD).
    let t1 = w.open_tab(ccd(60), 1);
    let t2 = w.open_tab(ccd(60), 1);
    let t3 = w.open_tab(ccd(60), 1);
    let opened = w.env.now();
    assert_eq!(w.env.line(w.line_id).open_total, ccd(180));

    // A stranger cannot close a tab.
    let stranger = w.env.party("stranger");
    expect_err(w.env.bureau_call(stranger.addr, "closeTab", &t1, Amount::zero()), Error::Unauthorized);

    // Buyer, step 1: stop new credit. No event; the limit stays reserved.
    w.env.advance(20 * MINUTE);
    let res = w.env.bureau_call(buyer.wallet.addr, "closeTab", &t1, Amount::zero()).expect("close request");
    assert!(bureau_events(&res, w.env.bureau).is_empty());
    let tab = w.env.tab(t1);
    assert_eq!(tab.status, TabStatus::Active);
    assert_eq!(tab.close_requested_at.map(|t| t.timestamp_millis()), Some(w.env.now()));
    assert_eq!(w.env.check_spend(t1, Amount::zero()), SpendDecision::NoGo(nogo::TAB_NOT_ACTIVE));
    assert_eq!(w.env.line(w.line_id).open_total, ccd(180));
    // Asking again before the seller's report window has passed: TooEarly.
    expect_err(w.env.bureau_call(buyer.owner.addr, "closeTab", &t1, Amount::zero()), Error::TooEarly);
    // A closing tab can still be settled and still be reported.
    let close = w.env.close_voucher(t1, 0, vec![lane(0, 1, ccd(3))], ccd(3));
    let params = w.env.settle_params(&buyer, close, Some(&seller.session));
    w.env.settle(buyer.wallet.addr, &params, ccd(3)).expect("settle while closing");
    // Cycle 0 ends at +1h; grace 10 min; settle window 10 min; then the
    // seller keeps one cycle (1 h) to report it: the close completes at +2h20m.
    w.env.advance(opened + 2 * HOUR + 20 * MINUTE - w.env.now() - 1);
    expect_err(w.env.bureau_call(buyer.wallet.addr, "closeTab", &t1, Amount::zero()), Error::TooEarly);
    w.env.advance(1);
    let res = w.env.bureau_call(buyer.wallet.addr, "closeTab", &t1, Amount::zero()).expect("buyer closes t1");
    assert_eq!(bureau_events(&res, w.env.bureau), vec![Event::TabClosed { tab_id: t1 }]);
    assert_eq!(w.env.tab(t1).status, TabStatus::Closed);
    assert_eq!(w.env.line(w.line_id).open_total, ccd(120));
    // A closed tab takes no settlement, report or second close.
    let close = w.env.close_voucher(t1, 1, vec![lane(0, 2, ccd(4))], ccd(4));
    let params = w.env.settle_params(&buyer, close, None);
    expect_err(w.env.settle(buyer.wallet.addr, &params, ccd(1)), Error::TabNotActive);
    expect_err(w.env.bureau_call(seller.owner.addr, "closeTab", &t1, Amount::zero()), Error::TabNotActive);
    assert_eq!(w.env.check_spend(t1, ccd(1)), SpendDecision::NoGo(nogo::TAB_NOT_ACTIVE));

    // The seller may close at any time to stop new credit.
    w.env.bureau_call(seller.wallet.addr, "closeTab", &t2, Amount::zero()).expect("seller closes t2");
    assert_eq!(w.env.line(w.line_id).open_total, ccd(60));

    // closeLine: owner only. t3 may still owe, so it stops taking credit and
    // stays reserved.
    expect_err(w.env.bureau_call(buyer.wallet.addr, "closeLine", &w.line_id, Amount::zero()), Error::Unauthorized);
    let line_id = w.line_id;
    let res = w.env.bureau_call(buyer.owner.addr, "closeLine", &line_id, Amount::zero()).expect("closeLine");
    assert_eq!(bureau_events(&res, w.env.bureau), vec![Event::LineClosed { line_id }]);
    let line = w.env.line(line_id);
    assert_eq!(line.status, LineStatus::Closed);
    assert_eq!(line.open_tabs, vec![t3]);
    assert_eq!(w.env.tab(t3).close_requested_at.map(|t| t.timestamp_millis()), Some(w.env.now()));
    assert_eq!(w.env.standing(key).open_limits, ccd(60));
    assert_eq!(w.env.check_spend(t3, ccd(1)), SpendDecision::NoGo(nogo::TAB_NOT_ACTIVE));
    expect_err(w.env.bureau_call(buyer.owner.addr, "closeLine", &line_id, Amount::zero()), Error::LineNotActive);
    // New tabs on a closed line are refused.
    let ag = w.env.agreement(line_id, &seller, ccd(10), 1, 4444);
    let p = w.env.open_tab_params(&buyer, &seller, ag);
    expect_err(w.env.open_tab_with(buyer.wallet.addr, &p), Error::LineNotActive);
    // t3 can still be settled, and its close releases the rest of the cap.
    let close = w.env.close_voucher(t3, 1, vec![lane(0, 1, ccd(2))], ccd(2));
    let params = w.env.settle_params(&buyer, close, None);
    w.env.settle(buyer.wallet.addr, &params, ccd(2)).expect("settle on closed line");
    w.env.bureau_call(seller.owner.addr, "closeTab", &t3, Amount::zero()).expect("seller closes t3");
    assert_eq!(w.env.standing(key).open_limits, Amount::zero());
    assert_eq!(w.env.line(line_id).open_total, Amount::zero());
}

#[test]
fn closing_tab_can_still_be_reported() {
    let mut w = World::new();
    let (buyer, seller) = (w.buyer.clone(), w.seller.clone());
    let t = w.open_tab(ccd(100), 1);
    // Calls on the tab, then the buyer tries to walk away without paying.
    let v = w.env.voucher(&buyer, t, 0, 9, ccd(40), w.env.now() + 5 * MINUTE);
    w.env.advance(10 * MINUTE);
    w.env.bureau_call(buyer.owner.addr, "closeTab", &t, Amount::zero()).expect("close request");
    // The seller reports in its window, before the buyer can complete the close.
    w.env.advance(HOUR + 10 * MINUTE);
    expect_err(w.env.bureau_call(buyer.owner.addr, "closeTab", &t, Amount::zero()), Error::TooEarly);
    w.env.report(seller.owner.addr, &w.env.report_params(t, 0, vec![v], None)).expect("report");
    assert_eq!(w.env.tab(t).status, TabStatus::Defaulted);
    // A Defaulted tab cannot be closed by anyone until it is cured.
    w.env.advance(DAY);
    expect_err(w.env.bureau_call(buyer.owner.addr, "closeTab", &t, Amount::zero()), Error::TabNotActive);
    expect_err(w.env.bureau_call(seller.owner.addr, "closeTab", &t, Amount::zero()), Error::TabNotActive);
}

#[test]
fn buyer_may_close_after_line_expiry_windows() {
    let mut w = World::new();
    let buyer = w.buyer.clone();
    let t = w.open_tab(ccd(100), 1);
    let line = w.env.line(w.line_id);
    // At expiry the tab already takes no credit; the seller still has the
    // report window of the expiry cycle.
    let until = line.valid_until.timestamp_millis();
    w.env.advance(until - w.env.now());
    assert_eq!(w.env.check_spend(t, ccd(1)), SpendDecision::NoGo(nogo::LINE_EXPIRED));
    // Credit stopped at valid_until; tab-gate may serve for one more minute.
    // End of the cycle (1 h) that contains that minute, + grace 10 min, +
    // the settle window (10 min), + one cycle for the seller to report.
    let tab = w.env.tab(t);
    let opened = tab.opened_at.timestamp_millis();
    let c = (until + MINUTE - opened) / tab.cycle_ms;
    let free_at = opened + (c + 1) * tab.cycle_ms + tab.grace_ms + 10 * MINUTE + tab.cycle_ms;
    w.env.advance(free_at - w.env.now() - 1);
    // A first call stops credit (already stopped by expiry) and records the request.
    w.env.bureau_call(buyer.wallet.addr, "closeTab", &t, Amount::zero()).expect("request");
    expect_err(w.env.bureau_call(buyer.wallet.addr, "closeTab", &t, Amount::zero()), Error::TooEarly);
    w.env.advance(1);
    let res = w.env.bureau_call(buyer.wallet.addr, "closeTab", &t, Amount::zero()).expect("buyer closes");
    assert_eq!(bureau_events(&res, w.env.bureau), vec![Event::TabClosed { tab_id: t }]);
    assert_eq!(w.env.line(w.line_id).open_total, Amount::zero());
}

#[test]
fn close_line_stops_credit_then_tabs_close_after_the_report_window() {
    let mut w = World::new();
    let (buyer, seller) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(buyer.owner.addr);
    let t1 = w.open_tab(ccd(100), 1);
    let t2 = w.open_tab(ccd(50), 1);
    let opened = w.env.now();
    let close = w.env.close_voucher(t1, 0, vec![lane(0, 1, ccd(3))], ccd(3));
    let params = w.env.settle_params(&buyer, close, Some(&seller.session));
    w.env.settle(buyer.wallet.addr, &params, ccd(3)).expect("acked settle");
    let line_id = w.line_id;
    let res = w.env.bureau_call(buyer.owner.addr, "closeLine", &line_id, Amount::zero()).expect("closeLine");
    // Nothing can be closed yet: both tabs stop taking credit.
    assert_eq!(bureau_events(&res, w.env.bureau), vec![Event::LineClosed { line_id }]);
    assert_eq!(w.env.tab(t1).status, TabStatus::Active);
    assert!(w.env.tab(t1).close_requested_at.is_some());
    assert!(w.env.tab(t2).close_requested_at.is_some());
    assert_eq!(w.env.standing(key).open_limits, ccd(150));
    expect_err(w.env.bureau_call(buyer.owner.addr, "closeTab", &t1, Amount::zero()), Error::TooEarly);
    // Once cycle 0's report has been open for one cycle, the buyer
    // completes both closes and the cap is fully released.
    w.env.advance(opened + 2 * HOUR + 20 * MINUTE - w.env.now());
    for t in [t1, t2] {
        let res = w.env.bureau_call(buyer.owner.addr, "closeTab", &t, Amount::zero()).expect("complete close");
        assert_eq!(bureau_events(&res, w.env.bureau), vec![Event::TabClosed { tab_id: t }]);
    }
    assert_eq!(w.env.standing(key).open_limits, Amount::zero());
    assert_eq!(w.env.line(line_id).open_tabs, Vec::<u64>::new());
}

#[test]
fn settle_pays_snapshot_wallet_after_seller_rotates_wallet() {
    let mut w = World::new();
    let (buyer, seller) = (w.buyer.clone(), w.seller.clone());
    let tab_id = w.open_tab(ccd(100), 1);
    let new_wallet = w.env.party("seller-wallet-2");
    w.env.set_agent_wallet(seller.token, &seller.owner, &new_wallet).expect("rotate wallet");
    // New tabs are refused until the seller re-registers.
    let ag = w.env.agreement(w.line_id, &seller, ccd(10), 1, 31337);
    let p = w.env.open_tab_params(&buyer, &seller, ag);
    expect_err(w.env.open_tab_with(buyer.wallet.addr, &p), Error::WalletChanged);
    // Existing tabs keep paying their snapshot wallet.
    let before = balance(&w.env, seller.wallet.addr);
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 1, ccd(7))], ccd(7));
    let params = w.env.settle_params(&buyer, close, None);
    let res = w.env.settle(buyer.wallet.addr, &params, ccd(7)).expect("settle");
    assert_eq!(res.account_transfers().collect::<Vec<_>>(), vec![(w.env.bureau, ccd(7), seller.wallet.addr)]);
    assert_eq!(balance(&w.env, seller.wallet.addr), before + ccd(7));
    // Re-registering picks up the new wallet for new tabs.
    w.env.register_seller(&seller, &default_policy()).expect("re-register");
    assert_eq!(w.env.seller(seller.token).unwrap().wallet, new_wallet.addr);
    let s2 = SellerParty { wallet: new_wallet.clone(), ..seller.clone() };
    let t2 = w.env.open_tab(&buyer, &s2, w.line_id, ccd(10), 1);
    assert_eq!(w.env.tab(t2).seller_wallet, new_wallet.addr);
    assert_eq!(w.env.tab(tab_id).seller_wallet, seller.wallet.addr);
}

#[test]
fn check_spend_has_no_time_only_past_due() {
    // An idle tab stays usable: after a cycle with no calls, the next call
    // must not look overdue (settleTab cannot clear a zero amount due, so a
    // time-only PastDue would freeze the tab for good). PastDue (reason 10)
    // is decided by tab-gate from its receipts.
    let mut w = World::new();
    let buyer = w.buyer.clone();
    let tab_id = w.open_tab(ccd(100), 1);
    // Idle through cycle 0 and its grace period, then a first call.
    w.env.advance(HOUR + 10 * MINUTE + 1);
    assert_eq!(w.env.check_spend(tab_id, ccd(5)), SpendDecision::Go);
    // Idle for several more cycles.
    w.env.advance(5 * HOUR);
    assert_eq!(w.env.check_spend(tab_id, ccd(5)), SpendDecision::Go);
    // Settling still works and the tab stays usable afterwards.
    let close = w.env.close_voucher(tab_id, 6, vec![lane(0, 3, ccd(5))], ccd(5));
    let params = w.env.settle_params(&buyer, close, None);
    w.env.settle(buyer.wallet.addr, &params, ccd(5)).expect("settle");
    assert_eq!(w.env.check_spend(tab_id, ccd(6)), SpendDecision::Go);
    w.env.advance(3 * HOUR);
    assert_eq!(w.env.check_spend(tab_id, ccd(6)), SpendDecision::Go);
    // The limit still binds.
    assert_eq!(w.env.check_spend(tab_id, ccd(106)), SpendDecision::NoGo(nogo::OVER_LIMIT));
}

#[test]
fn raise_limit_by_seller_signature() {
    let mut w = World::new();
    let (buyer, seller) = (w.buyer.clone(), w.seller.clone());
    let tab_id = w.open_tab(ccd(100), 1);
    let raise = |env: &Env, new_limit: Amount, nonce: u64, key: &ed25519_dalek::SigningKey| {
        let m = LimitRaise {
            genesis: HashSha2256(GENESIS),
            bureau: env.bureau,
            tab_id,
            new_limit,
            nonce,
            expiry: ts(env.now() + MINUTE),
        };
        let sig = sign(key, &m.signing_bytes());
        RaiseLimitParams { tab_id, limit: m, seller_sig: sig }
    };
    let p = raise(&w.env, ccd(150), 1, &buyer.session);
    expect_err(w.env.bureau_call(buyer.wallet.addr, "raiseLimit", &p, Amount::zero()), Error::BadSignature);
    let p = raise(&w.env, ccd(201), 2, &seller.session);
    expect_err(w.env.bureau_call(buyer.wallet.addr, "raiseLimit", &p, Amount::zero()), Error::OverLimit);
    let p = raise(&w.env, ccd(100), 3, &seller.session);
    expect_err(w.env.bureau_call(buyer.wallet.addr, "raiseLimit", &p, Amount::zero()), Error::OverLimit);
    let p = raise(&w.env, ccd(200), 4, &seller.session);
    w.env.bureau_call(buyer.wallet.addr, "raiseLimit", &p, Amount::zero()).expect("raiseLimit");
    assert_eq!(w.env.tab(tab_id).limit, ccd(200));
    assert_eq!(w.env.line(w.line_id).open_total, ccd(200));
    expect_err(w.env.bureau_call(buyer.wallet.addr, "raiseLimit", &p, Amount::zero()), Error::Replay);
    // Line headroom: 400 - 200 = 200 left; a second seller's tab of 200
    // fits, then no raise.
    let seller2 = w.env.new_seller("seller2");
    let t2 = w.env.open_tab(&buyer, &seller2, w.line_id, ccd(200), 1);
    let p = LimitRaise {
        genesis: HashSha2256(GENESIS),
        bureau: w.env.bureau,
        tab_id: t2,
        new_limit: ccd(201),
        nonce: 5,
        expiry: ts(w.env.now() + MINUTE),
    };
    let sig = sign(&seller2.session, &p.signing_bytes());
    let p = RaiseLimitParams { tab_id: t2, limit: p, seller_sig: sig };
    expect_err(w.env.bureau_call(buyer.wallet.addr, "raiseLimit", &p, Amount::zero()), Error::OverLimit);
}

#[test]
fn admin_entrypoints() {
    let mut w = World::new();
    let buyer = w.buyer.clone();
    let mut cfg = w.env.config();

    let sp = SetParamsParams {
        tier_base: [ccd(1), ccd(2), ccd(3)],
        max_steps: 3,
        min_step: ccd(7),
        max_lanes: 8,
        settle_window_ms: 2 * MINUTE,
        flag_ttl_ms: 2 * HOUR,
        min_identity_age_ms: [4, 5, 6],
        admin: w.env.admin.addr,
    };
    expect_err(w.env.bureau_call(buyer.owner.addr, "setParams", &sp, Amount::zero()), Error::Unauthorized);
    let bad = SetParamsParams { max_lanes: 17, ..sp.clone() };
    expect_err(w.env.admin_call("setParams", &bad), Error::LaneOutOfRange);
    let res = w.env.admin_call("setParams", &sp).expect("setParams");
    assert_eq!(bureau_events(&res, w.env.bureau), vec![Event::ParamsChanged { what: 1 }]);
    cfg.tier_base = sp.tier_base;
    cfg.max_steps = 3;
    cfg.min_step = ccd(7);
    cfg.max_lanes = 8;
    cfg.settle_window_ms = 2 * MINUTE;
    cfg.flag_ttl_ms = 2 * HOUR;
    cfg.min_identity_age_ms = [4, 5, 6];
    assert_eq!(w.env.config(), cfg);

    let al = SetAllowListsParams { allowed_idps: vec![1], attestors: vec![], ci_attestors: vec![pk(&w.env.attestor)] };
    expect_err(w.env.bureau_call(buyer.owner.addr, "setAllowLists", &al, Amount::zero()), Error::Unauthorized);
    let res = w.env.admin_call("setAllowLists", &al).expect("setAllowLists");
    assert_eq!(bureau_events(&res, w.env.bureau), vec![Event::ParamsChanged { what: 2 }]);
    cfg.allowed_idps = vec![1];
    cfg.attestors = vec![];
    cfg.ci_attestors = vec![pk(&w.env.attestor)];
    assert_eq!(w.env.config(), cfg);

    let rp = RepinParams { cis8004_module: h(b"x"), cis8_module: h(b"y") };
    expect_err(w.env.bureau_call(buyer.owner.addr, "repinRegistry", &rp, Amount::zero()), Error::Unauthorized);
    let res = w.env.admin_call("repinRegistry", &rp).expect("repinRegistry");
    assert_eq!(bureau_events(&res, w.env.bureau), vec![Event::ParamsChanged { what: 3 }]);
    assert_eq!(w.env.config().cis8004_module, h(b"x"));

    // Admin rotation: setParams proposes, the proposed account accepts.
    let new_admin = w.env.party("admin-2");
    let rotate = SetParamsParams { admin: new_admin.addr, ..sp.clone() };
    w.env.admin_call("setParams", &rotate).expect("propose admin");
    assert_eq!(w.env.config().admin, w.env.admin.addr);
    let res = w.env.bureau_call_raw(new_admin.addr, "acceptAdmin", vec![], Amount::zero()).expect("accept admin");
    assert_eq!(bureau_events(&res, w.env.bureau), vec![Event::ParamsChanged { what: 5 }]);
    assert_eq!(w.env.config().admin, new_admin.addr);
    expect_err(w.env.admin_call("setParams", &sp), Error::Unauthorized);
    w.env.bureau_call(new_admin.addr, "setParams", &rotate, Amount::zero()).expect("new admin");
    let old_admin = w.env.admin.clone();
    w.env.admin = new_admin;

    // upgrade: non-admin refused; unknown module refused; same module works.
    let up = UpgradeParams { module: w.env.bureau_ref, migrate: None };
    expect_err(w.env.bureau_call(old_admin.addr, "upgrade", &up, Amount::zero()), Error::Unauthorized);
    let missing = UpgradeParams { module: ModuleReference::from([7u8; 32]), migrate: None };
    expect_err(w.env.admin_call("upgrade", &missing), Error::NotFound);
    let res = w.env.admin_call("upgrade", &up).expect("upgrade");
    assert_eq!(bureau_events(&res, w.env.bureau), vec![Event::ParamsChanged { what: 4 }]);
    // Upgrade with a migration call on self (here: the config view).
    let up2 = UpgradeParams {
        module: w.env.bureau_ref,
        migrate: Some((OwnedEntrypointName::new_unchecked("config".into()), OwnedParameter::empty())),
    };
    w.env.admin_call("upgrade", &up2).expect("upgrade with migrate");
    // State survives the upgrade.
    assert_eq!(w.env.line(w.line_id).owner, buyer.owner.addr);
}

#[test]
fn ci_attestor_lines_are_flagged_ci() {
    let mut env = Env::new();
    let b = env.new_buyer("ci-buyer");
    let terms = env.terms(&b, ccd(100), 1);
    let att = env.attestation(&terms, 0, ZERO_HASH);
    let ci = env.ci_attestor.clone();
    let p = env.open_line_params(&b, terms, att, &ci);
    let res = env.open_line_with(&b, &p).expect("openLine with CI attestor");
    let line_id = match bureau_events(&res, env.bureau).as_slice() {
        [Event::LineOpened { line_id, .. }] => *line_id,
        other => panic!("{other:?}"),
    };
    assert!(env.line(line_id).ci);
}

#[test]
fn line_opened_commitment_and_tiers() {
    let mut env = Env::new();
    let b = env.new_buyer("t1-buyer");
    let subject = h(b"HMAC(k_bureau, idDocNo || idDocIssuer)");
    let terms = env.terms(&b, ccd(1500), 1);
    let att = env.attestation(&terms, 1, subject);
    let attestor = env.attestor.clone();
    let p = env.open_line_params(&b, terms.clone(), att.clone(), &attestor);
    let res = env.open_line_with(&b, &p).expect("T1 openLine");
    let terms_hash = h(&terms.signing_bytes());
    let att_hash = h(&att.signing_bytes());
    let commitment = h(&line_commitment_preimage(&terms_hash, &att_hash));
    assert_eq!(bureau_events(&res, env.bureau), vec![Event::LineOpened { line_id: 0, commitment }]);
    let line = env.line(0);
    assert_eq!(line.tier, 1);
    assert_eq!(line.standing_key, StandingKey::Subject(subject));
    assert_eq!(line.terms_hash, terms_hash);
    assert_eq!(env.standing(StandingKey::Subject(subject)).open_limits, ccd(1500));
    // The T1 subject key is shared across accounts: a second account with the
    // same verified document shares the cap (2000 CCD for T1).
    let b2 = env.new_buyer("t1-buyer-other-account");
    let terms = env.terms(&b2, ccd(600), 1);
    let att = env.attestation(&terms, 1, subject);
    let p = env.open_line_params(&b2, terms, att, &attestor);
    expect_err(env.open_line_with(&b2, &p), Error::OverLimit);
    let terms = env.terms(&b2, ccd(500), 2);
    let att = env.attestation(&terms, 1, subject);
    let p = env.open_line_params(&b2, terms, att, &attestor);
    env.open_line_with(&b2, &p).expect("fits the shared T1 cap");
    // T1 with an all-zero subject key is malformed.
    let terms = env.terms(&b2, ccd(1), 3);
    let att = env.attestation(&terms, 2, ZERO_HASH);
    let p = env.open_line_params(&b2, terms, att, &attestor);
    expect_err(env.open_line_with(&b2, &p), Error::ParseParams);
}

#[test]
fn daily_budget_resets_next_day() {
    let mut env = Env::new();
    let b = env.new_buyer("budget-buyer");
    let s = env.new_seller_party("budget-seller");
    let policy = SellerPolicy { max_new_tabs_per_day: 2, ..default_policy() };
    env.register_seller(&s, &policy).expect("registerSeller");
    let line_id = env.open_line(&b, ccd(400));
    env.open_tab(&b, &s, line_id, ccd(10), 1);
    env.open_tab(&b, &s, line_id, ccd(10), 1);
    let ag = env.agreement(line_id, &s, ccd(10), 1, 999);
    let p = env.open_tab_params(&b, &s, ag);
    expect_err(env.open_tab_with(b.wallet.addr, &p), Error::DailyBudget);
    // Re-registering keeps today's count.
    env.register_seller(&s, &policy).expect("re-register");
    expect_err(env.open_tab_with(b.wallet.addr, &p), Error::DailyBudget);
    env.advance(DAY);
    let ag = env.agreement(line_id, &s, ccd(10), 1, 1000);
    let p = env.open_tab_params(&b, &s, ag);
    env.open_tab_with(b.wallet.addr, &p).expect("next day");
    assert_eq!(env.seller(s.token).unwrap().tabs_today, 1);
}

#[test]
fn every_entrypoint_leaves_zero_balance() {
    // The harness asserts self_balance() == 0 after every bureau call; this
    // test drives a full lifecycle through it and checks the count.
    let mut w = World::new();
    let (buyer, seller) = (w.buyer.clone(), w.seller.clone());
    let tab_id = w.open_tab(ccd(100), 2);
    let close = w.env.close_voucher(tab_id, 0, vec![lane(1, 1, ccd(1))], ccd(1));
    let params = w.env.settle_params(&buyer, close, Some(&seller.session));
    // Overpaying and underpaying are both rejected and leave nothing behind.
    expect_err(w.env.settle(buyer.wallet.addr, &params, ccd(2)), Error::AmountMismatch);
    expect_err(w.env.settle(buyer.wallet.addr, &params, Amount::from_micro_ccd(999_999)), Error::AmountMismatch);
    w.env.settle(buyer.wallet.addr, &params, ccd(1)).expect("settle");
    assert_eq!(w.env.chain.contract_balance(w.env.bureau), Some(Amount::zero()));
    assert!(w.env.bureau_updates >= 6);
}
