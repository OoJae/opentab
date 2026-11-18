//! Regression tests for the second review round. Each test replays a
//! reported exploit or failure against the live registries and checks that
//! it now fails, or that its damage is contained.
mod common;
use common::*;
use concordium_std::{Amount, HashSha2256};
use tab_bureau::{messages::*, types::nogo, *};

/// Settle `tab_id` up to `total` on lane 0 (seq `seq`), naming `cycle`,
/// optionally with a CloseAck by `ack`. Returns the bureau events.
fn settle_to(w: &mut World, tab_id: u64, cycle: u32, seq: u64, total: Amount, pay: Amount, ack: Option<&ed25519_dalek::SigningKey>) -> Vec<Event> {
    let b = w.buyer.clone();
    let close = w.env.close_voucher(tab_id, cycle, vec![lane(0, seq, total)], total);
    let p = w.env.settle_params(&b, close, ack);
    let res = w.env.settle(b.wallet.addr, &p, pay).expect("settleTab");
    bureau_events(&res, w.env.bureau)
}

fn steps(events: &[Event]) -> Vec<u8> {
    events
        .iter()
        .filter_map(|e| match e {
            Event::CapStepped { k, .. } => Some(*k),
            _ => None,
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Finding: cure a small early default, then close, to escape later-cycle debt.

#[test]
fn defaulted_tab_takes_later_cycle_evidence() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(b.owner.addr);
    let tab_id = w.open_tab(ccd(100), 1);
    let t0 = w.env.now();
    // Cycle 0: 1 CCD of usage.
    let v1 = w.env.voucher(&b, tab_id, 0, 2, ccd(1), t0 + 30 * MINUTE);
    // Inside cycle 0's grace the buyer runs the tab to 99 CCD, then asks to close.
    w.env.advance(HOUR + 5 * MINUTE);
    let v2 = w.env.voucher(&b, tab_id, 0, 50, ccd(99), w.env.now());
    w.env.bureau_call(b.wallet.addr, "closeTab", &tab_id, Amount::zero()).expect("close request");
    // The seller reports cycle 0 as soon as it may: Defaulted for 1 CCD.
    w.env.advance(t0 + HOUR + 20 * MINUTE - w.env.now());
    w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v1.clone()], None)).expect("report cycle 0");
    assert_eq!(w.env.tab(tab_id).reported_total, ccd(1));
    // At +2h20m the seller adds cycle 1's evidence to the Defaulted tab.
    w.env.advance(t0 + 2 * HOUR + 20 * MINUTE - w.env.now());
    let r1 = w.env.report_params(tab_id, 1, vec![v2.clone()], None);
    let res = w.env.report(s.owner.addr, &r1).expect("report cycle 1 on a Defaulted tab");
    assert_eq!(
        bureau_events(&res, w.env.bureau),
        vec![Event::DefaultReported { tab_id, evidence_hash: h(&vouchers_bytes(&r1.vouchers)) }]
    );
    let tab = w.env.tab(tab_id);
    assert_eq!(tab.status, TabStatus::Defaulted);
    assert_eq!(tab.reported_total, ccd(99));
    // Still one open default, counted once; the flag is renewed.
    let st = w.env.standing(key);
    assert_eq!((st.open_defaults, st.defaults_total, st.k), (1, 1, 0));
    assert_eq!(st.flag_until.timestamp_millis(), w.env.now() + DAY);
    // The same or weaker evidence proves nothing new.
    expect_err(w.env.report(s.owner.addr, &r1), Error::NoDebt);
    let r0 = w.env.report_params(tab_id, 1, vec![v1], None);
    expect_err(w.env.report(s.owner.addr, &r0), Error::NoDebt);
    // Paying the stale 1 CCD no longer cures it, and it cannot be closed.
    let ev = settle_to(&mut w, tab_id, 2, 2, ccd(1), ccd(1), None);
    assert!(!ev.contains(&Event::DefaultCured { tab_id }));
    expect_err(w.env.bureau_call(b.wallet.addr, "closeTab", &tab_id, Amount::zero()), Error::TabNotActive);
    // Paying all 99 CCD cures it.
    let ev = settle_to(&mut w, tab_id, 2, 50, ccd(99), ccd(98), None);
    assert!(ev.contains(&Event::DefaultCured { tab_id }));
    assert_eq!(w.env.standing(key).open_defaults, 0);
}

#[test]
fn a_cure_restarts_the_sellers_report_window() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(b.owner.addr);
    let tab_id = w.open_tab(ccd(100), 1);
    let t0 = w.env.now();
    let v1 = w.env.voucher(&b, tab_id, 0, 2, ccd(1), t0 + 30 * MINUTE);
    w.env.advance(HOUR + 5 * MINUTE);
    let v2 = w.env.voucher(&b, tab_id, 0, 50, ccd(99), w.env.now());
    w.env.bureau_call(b.wallet.addr, "closeTab", &tab_id, Amount::zero()).expect("close request");
    w.env.advance(t0 + HOUR + 20 * MINUTE - w.env.now());
    w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v1], None)).expect("report cycle 0");
    // The seller's reporter misses cycle 1. When the buyer's close would
    // fall due (cycle 1's report opened at +2h20m, plus one cycle), it cures
    // the stale 1 CCD and tries to close in the next transaction.
    w.env.advance(t0 + 3 * HOUR + 20 * MINUTE - w.env.now());
    let ev = settle_to(&mut w, tab_id, 3, 2, ccd(1), ccd(1), None);
    assert!(ev.contains(&Event::DefaultCured { tab_id }));
    assert_eq!(w.env.tab(tab_id).cured_at.map(|t| t.timestamp_millis()), Some(w.env.now()));
    expect_err(w.env.bureau_call(b.wallet.addr, "closeTab", &tab_id, Amount::zero()), Error::TooEarly);
    // The cure restarted the window: cycle 3's report opens at +4h20m, and
    // the 99 CCD voucher from cycle 1 still proves the debt there.
    w.env.advance(t0 + 4 * HOUR + 20 * MINUTE - w.env.now());
    expect_err(w.env.bureau_call(b.wallet.addr, "closeTab", &tab_id, Amount::zero()), Error::TooEarly);
    w.env.report(s.owner.addr, &w.env.report_params(tab_id, 3, vec![v2], None)).expect("report after the cure");
    assert_eq!(w.env.tab(tab_id).reported_total, ccd(99));
    let st = w.env.standing(key);
    assert_eq!((st.open_defaults, st.defaults_total), (1, 2));
}

// ---------------------------------------------------------------------------
// Finding: one seller owner steps the same standing key once per line, with
// zero limits and CCD that goes straight back.

#[test]
fn one_seller_owner_steps_a_standing_key_once_across_lines() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(b.owner.addr);
    // Zero limits are refused.
    let b2 = Buyer { token: w.env.register_agent(&b.owner), ..b.clone() };
    let terms = w.env.terms(&b2, Amount::zero(), 1);
    let att = w.env.attestation(&terms, 0, ZERO_HASH);
    let attestor = w.env.attestor.clone();
    let p = w.env.open_line_params(&b2, terms, att, &attestor);
    expect_err(w.env.open_line_with(&b2, &p), Error::OverLimit);
    let ag = w.env.agreement(w.line_id, &s, Amount::zero(), 1, 9001);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::OverLimit);

    // Line 1: an acknowledged, on-time 100 CCD settlement steps k to 1.
    let t1 = w.open_tab(ccd(100), 1);
    let ev = settle_to(&mut w, t1, 0, 1, ccd(100), ccd(100), Some(&s.session));
    assert_eq!(steps(&ev), vec![1]);
    // Line 2 of the same owner, same seller owner: no second step.
    let line2 = w.env.open_line(&b2, ccd(100));
    let t2 = w.env.open_tab(&b2, &s, line2, ccd(100), 1);
    let close = w.env.close_voucher(t2, 0, vec![lane(0, 1, ccd(100))], ccd(100));
    let p = w.env.settle_params(&b2, close, Some(&s.session));
    let res = w.env.settle(b2.wallet.addr, &p, ccd(100)).expect("settle on line 2");
    assert_eq!(steps(&bureau_events(&res, w.env.bureau)), Vec::<u8>::new());
    assert_eq!(w.env.standing(key).k, 1);

    // A settlement above the tab's limit earns no step; one within it does.
    let s2 = w.env.new_seller("seller2");
    let t3 = w.env.open_tab(&b, &s2, w.line_id, ccd(100), 1);
    let ev = settle_to(&mut w, t3, 0, 1, ccd(150), ccd(150), Some(&s2.session));
    assert_eq!(steps(&ev), Vec::<u8>::new());
    let ev = settle_to(&mut w, t3, 0, 2, ccd(250), ccd(100), Some(&s2.session));
    assert_eq!(steps(&ev), vec![2]);
    let cap: Amount = w.env.bureau_view("capOf", &CapOfParams { key, tier: 0 });
    assert_eq!(cap, ccd(2000));
    // The lines still record who stepped through them.
    assert_eq!(w.env.line(w.line_id).stepped_by, vec![s.owner.addr, s2.owner.addr]);
    assert_eq!(w.env.line(line2).stepped_by, Vec::<concordium_std::AccountAddress>::new());
}

// ---------------------------------------------------------------------------
// Finding: a revoked or rotated-out key still opens tabs, and a default can
// be forged for any amount with backdated vouchers.

#[test]
fn leaked_key_opens_no_tabs_and_forged_debt_is_capped() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(b.owner.addr);
    let tab_id = w.open_tab(ccd(100), 1);
    let opened = w.env.tab(tab_id).opened_at.timestamp_millis();
    // The owner revokes the leaked key; the thief binds it to its own account.
    w.env.revoke_key(&b.owner, &b.session_id);
    let thief = w.env.party("thief");
    w.env.bind_session_key(&thief, &b.session);
    assert_eq!(w.env.check_spend(tab_id, ccd(1)), SpendDecision::NoGo(nogo::KEY_REVOKED_OR_DISPLACED));
    // With a registered seller of its own, the thief cannot open a tab on the line.
    let accomplice = w.env.new_seller("accomplice");
    let mut ag = w.env.agreement(w.line_id, &accomplice, ccd(10), 1, 777);
    ag.cycle_ms = MINUTE;
    ag.grace_ms = 0;
    let p = w.env.open_tab_params(&b, &accomplice, ag);
    expect_err(w.env.open_tab_with(thief.addr, &p), Error::KeyNotBound);
    // On the tab opened before the leak: a voucher dated before the tab is refused...
    let backdated = w.env.voucher(&b, tab_id, 0, 9, ccd(1_000_000_000), opened - DAY);
    w.env.advance(HOUR + 20 * MINUTE);
    let r = w.env.report_params(tab_id, 0, vec![backdated], None);
    expect_err(w.env.report(s.owner.addr, &r), Error::CycleOutOfRange);
    // ... and a forged 1e9 CCD voucher proves at most one limit.
    let forged = w.env.voucher(&b, tab_id, 0, 9, ccd(1_000_000_000), opened + MINUTE);
    w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![forged], None)).expect("report");
    assert_eq!(w.env.tab(tab_id).reported_total, ccd(100));
    assert_eq!(w.env.standing(key).open_defaults, 1);
}

// ---------------------------------------------------------------------------
// Finding: a buyer-side close leaves the seller exactly one settle window to
// report the final cycle, and calls served just after the stop are lost.

#[test]
fn the_seller_keeps_one_cycle_to_report_after_a_buyer_stop() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let tab_id = w.open_tab(ccd(100), 1);
    let t0 = w.env.now();
    let v = w.env.voucher(&b, tab_id, 0, 9, ccd(40), t0 + 5 * MINUTE);
    w.env.advance(10 * MINUTE);
    w.env.bureau_call(b.owner.addr, "closeTab", &tab_id, Amount::zero()).expect("close request");
    // Cycle 0's report opens at +1h20m. The old rule let the buyer close at
    // +1h30m; the seller now has until +2h20m.
    w.env.advance(t0 + HOUR + 30 * MINUTE - w.env.now());
    expect_err(w.env.bureau_call(b.owner.addr, "closeTab", &tab_id, Amount::zero()), Error::TooEarly);
    w.env.advance(t0 + 2 * HOUR + 20 * MINUTE - 1 - w.env.now());
    expect_err(w.env.bureau_call(b.owner.addr, "closeTab", &tab_id, Amount::zero()), Error::TooEarly);
    w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v], None)).expect("report in the window");
    assert_eq!(w.env.tab(tab_id).status, TabStatus::Defaulted);
}

#[test]
fn calls_served_just_after_a_buyer_stop_stay_reportable() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let tab_id = w.open_tab(ccd(100), 1);
    let t0 = w.env.now();
    // The buyer stops credit 30 s before cycle 0 ends; a cached check_spend
    // lets tab-gate serve one more call 20 s into cycle 1.
    w.env.advance(HOUR - 30_000);
    w.env.bureau_call(b.wallet.addr, "closeTab", &tab_id, Amount::zero()).expect("close request");
    let late = w.env.voucher(&b, tab_id, 0, 3, ccd(7), t0 + HOUR + 20_000);
    // That voucher needs cycle 1's report (opens at +2h20m), and the buyer
    // cannot close before it has been open for a cycle.
    w.env.advance(t0 + 2 * HOUR + 20 * MINUTE - w.env.now());
    expect_err(w.env.bureau_call(b.wallet.addr, "closeTab", &tab_id, Amount::zero()), Error::TooEarly);
    w.env.report(s.owner.addr, &w.env.report_params(tab_id, 1, vec![late], None)).expect("report cycle 1");
    assert_eq!(w.env.tab(tab_id).reported_total, ccd(7));
}

// ---------------------------------------------------------------------------
// Finding: OnTime follows the cycle the buyer names.

#[test]
fn naming_the_current_cycle_does_not_make_a_late_payer_on_time() {
    let mut w = World::new();
    let s = w.seller.clone();
    let key = StandingKey::Account(w.buyer.owner.addr);
    let tab_id = w.open_tab(ccd(200), 1);
    let t0 = w.env.now();
    // Always pays half an hour into the next cycle, naming the current one.
    for c in 1..=3u64 {
        w.env.advance(t0 + c * HOUR + 30 * MINUTE - w.env.now());
        let ev = settle_to(&mut w, tab_id, c as u32, c, ccd(10 * c), ccd(10), Some(&s.session));
        assert_eq!(ev, vec![Event::TabSettled { tab_id, cycle: c as u32, on_time: 0, acked: 1 }]);
    }
    assert_eq!(w.env.standing(key).on_time_cycles, 0);
    // Inside the grace period it is OnTime; without an ack it is not
    // counted as an on-time cycle.
    w.env.advance(t0 + 4 * HOUR + 5 * MINUTE - w.env.now());
    let ev = settle_to(&mut w, tab_id, 3, 4, ccd(40), ccd(10), None);
    assert_eq!(ev, vec![Event::TabSettled { tab_id, cycle: 3, on_time: 1, acked: 0 }]);
    assert_eq!(w.env.standing(key).on_time_cycles, 0);
    // The next cycle, OnTime and acknowledged: counted once.
    w.env.advance(t0 + 5 * HOUR + 5 * MINUTE - w.env.now());
    let ev = settle_to(&mut w, tab_id, 5, 5, ccd(50), ccd(10), Some(&s.session));
    assert_eq!(ev, vec![Event::TabSettled { tab_id, cycle: 5, on_time: 1, acked: 1 }]);
    settle_to(&mut w, tab_id, 5, 6, ccd(60), ccd(10), Some(&s.session));
    assert_eq!(w.env.standing(key).on_time_cycles, 1);
    // A close may not name a cycle two behind the current one.
    w.env.advance(2 * HOUR);
    let close = w.env.close_voucher(tab_id, 5, vec![lane(0, 7, ccd(70))], ccd(70));
    let p = w.env.settle_params(&w.buyer, close, None);
    expect_err(w.env.settle(w.buyer.wallet.addr, &p, ccd(10)), Error::CycleOutOfRange);
}

// ---------------------------------------------------------------------------
// Finding: per_seller_max is enforced per tab, not per seller.

#[test]
fn per_seller_max_bounds_all_open_tabs_with_one_seller() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    // per_seller_max is 200 CCD.
    let t1 = w.open_tab(ccd(150), 1);
    let t2 = w.open_tab(ccd(50), 1);
    let ag = w.env.agreement(w.line_id, &s, ccd(1), 1, 501);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::OverLimit);
    // Another seller agent of the same owner counts as the same seller.
    let token2 = w.env.register_agent(&s.owner);
    let wallet2 = w.env.party("seller-wallet-2");
    w.env.set_agent_wallet(token2, &s.owner, &wallet2).unwrap();
    let s_other = SellerParty { token: token2, wallet: wallet2, ..s.clone() };
    w.env.register_seller(&s_other, &default_policy()).unwrap();
    let ag = w.env.agreement(w.line_id, &s_other, ccd(1), 1, 502);
    let p = w.env.open_tab_params(&b, &s_other, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::OverLimit);
    // raiseLimit counts the seller's other tabs too: 150 + 51 > 200.
    let m = LimitRaise {
        genesis: HashSha2256(GENESIS),
        bureau: w.env.bureau,
        tab_id: t2,
        new_limit: ccd(51),
        nonce: 1,
        expiry: ts(w.env.now() + MINUTE),
    };
    let sig = sign(&s.session, &m.signing_bytes());
    let rp = RaiseLimitParams { tab_id: t2, limit: m, seller_sig: sig };
    expect_err(w.env.bureau_call(b.wallet.addr, "raiseLimit", &rp, Amount::zero()), Error::OverLimit);
    // Closing a tab frees its share.
    w.env.bureau_call(s.owner.addr, "closeTab", &t1, Amount::zero()).expect("seller closes t1");
    w.env.bureau_call(b.wallet.addr, "raiseLimit", &rp, Amount::zero()).expect("raise after close");
    w.env.open_tab(&b, &s_other, w.line_id, ccd(149), 1);
}

// ---------------------------------------------------------------------------
// Finding: seller-side authority and signatures follow the current seller
// registration rather than the tab's snapshot.

#[test]
fn a_new_owner_of_the_seller_agent_cannot_act_on_old_tabs() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let tab_id = w.open_tab(ccd(100), 1);
    let v = w.env.voucher(&b, tab_id, 0, 5, ccd(40), w.env.now());
    // The seller agent changes hands; the new owner registers it with its
    // own wallet and key.
    let new_owner = w.env.party("seller-new-owner");
    w.env.transfer_agent(&s.owner, &new_owner, s.token);
    let new_wallet = w.env.party("seller-new-wallet");
    w.env.set_agent_wallet(s.token, &new_owner, &new_wallet).unwrap();
    let new_key = signing_key("session:seller-new-owner");
    let new_id = w.env.bind_session_key(&new_owner, &new_key);
    let s2 = SellerParty { owner: new_owner.clone(), wallet: new_wallet, token: s.token, session: new_key, session_id: new_id };
    w.env.register_seller(&s2, &default_policy()).expect("re-register");
    // The new owner can neither close nor report the previous owner's tab.
    expect_err(w.env.bureau_call(new_owner.addr, "closeTab", &tab_id, Amount::zero()), Error::Unauthorized);
    w.env.advance(HOUR + 20 * MINUTE);
    let r = w.env.report_params(tab_id, 0, vec![v.clone()], None);
    expect_err(w.env.report(new_owner.addr, &r), Error::Unauthorized);
    // Its key does not sign for this tab (ReportV1, CloseAckV1, LimitV1)...
    let relay = w.env.party("relay");
    let bad = w.env.report_params(tab_id, 0, vec![v.clone()], Some(&s2.session));
    expect_err(w.env.report(relay.addr, &bad), Error::BadSignature);
    let ev = settle_to(&mut w, tab_id, 1, 2, ccd(10), ccd(10), Some(&s2.session));
    assert_eq!(ev, vec![Event::TabSettled { tab_id, cycle: 1, on_time: 0, acked: 0 }]);
    let m = LimitRaise {
        genesis: HashSha2256(GENESIS),
        bureau: w.env.bureau,
        tab_id,
        new_limit: ccd(150),
        nonce: 1,
        expiry: ts(w.env.now() + MINUTE),
    };
    let rp = RaiseLimitParams { tab_id, limit: m.clone(), seller_sig: sign(&s2.session, &m.signing_bytes()) };
    expect_err(w.env.bureau_call(b.wallet.addr, "raiseLimit", &rp, Amount::zero()), Error::UnknownSeller);
    // ... while the previous owner's snapshot key still does.
    let ev = settle_to(&mut w, tab_id, 1, 3, ccd(20), ccd(10), Some(&s.session));
    assert_eq!(ev, vec![Event::TabSettled { tab_id, cycle: 1, on_time: 0, acked: 1 }]);
    let good = w.env.report_params(tab_id, 0, vec![v], Some(&s.session));
    w.env.report(relay.addr, &good).expect("relayed report with the snapshot key");
    let tab = w.env.tab(tab_id);
    assert_eq!((tab.status, tab.reported_total), (TabStatus::Defaulted, ccd(40)));
    // The receivable still pays the previous owner's snapshot wallet.
    let before = w.env.chain.account_balance(s.wallet.addr).unwrap().total;
    settle_to(&mut w, tab_id, 1, 5, ccd(40), ccd(20), None);
    assert_eq!(w.env.chain.account_balance(s.wallet.addr).unwrap().total, before + ccd(20));
    assert_eq!(w.env.tab(tab_id).status, TabStatus::Active);
}

// ---------------------------------------------------------------------------
// Finding: clearFlag makes a record unprunable and cannot resolve the tab;
// pruning wipes a re-earned k.

#[test]
fn a_cleared_flag_still_expires() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(b.owner.addr);
    let tab_id = w.open_tab(ccd(100), 1);
    let v = w.env.voucher(&b, tab_id, 0, 2, ccd(9), w.env.now());
    w.env.advance(HOUR + 20 * MINUTE);
    w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v], None)).expect("report");
    w.env.admin_call("clearFlag", &ClearFlagParams { key, evidence_hash: h(b"review") }).expect("clearFlag");
    assert_eq!(w.env.standing(key).flag_until.timestamp_millis(), w.env.now());
    settle_to(&mut w, tab_id, 1, 2, ccd(9), ccd(9), None);
    w.env.bureau_call(s.owner.addr, "closeTab", &tab_id, Amount::zero()).expect("seller closes");
    let line_id = w.line_id;
    w.env.bureau_call(b.owner.addr, "closeLine", &line_id, Amount::zero()).expect("closeLine");
    let st = w.env.standing(key);
    assert_eq!((st.open_limits, st.open_defaults, st.defaults_total), (Amount::zero(), 0, 1));
    w.env.advance(10 * DAY);
    w.env.bureau_call(b.owner.addr, "pruneExpired", &PruneParams { keys: vec![key] }, Amount::zero()).expect("prune");
    assert_eq!(w.env.standing(key), Standing::default());
}

#[test]
fn resolve_default_returns_a_reviewed_tab_to_active() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(b.owner.addr);
    let tab_id = w.open_tab(ccd(100), 1);
    let other = w.open_tab(ccd(10), 1);
    let v = w.env.voucher(&b, tab_id, 0, 2, ccd(30), w.env.now());
    w.env.advance(HOUR + 20 * MINUTE);
    let r = w.env.report_params(tab_id, 0, vec![v], None);
    w.env.report(s.owner.addr, &r).expect("report");
    let evidence = h(b"review: forged with a leaked key");
    let p = ResolveDefaultParams { tab_id, evidence_hash: evidence };
    expect_err(w.env.bureau_call(b.owner.addr, "resolveDefault", &p, Amount::zero()), Error::Unauthorized);
    let not_defaulted = ResolveDefaultParams { tab_id: other, evidence_hash: evidence };
    expect_err(w.env.admin_call("resolveDefault", &not_defaulted), Error::TabNotActive);
    let missing = ResolveDefaultParams { tab_id: 999, evidence_hash: evidence };
    expect_err(w.env.admin_call("resolveDefault", &missing), Error::NotFound);
    let res = w.env.admin_call("resolveDefault", &p).expect("resolveDefault");
    assert_eq!(
        bureau_events(&res, w.env.bureau),
        vec![Event::DefaultCured { tab_id }, Event::FlagCleared { evidence_hash: evidence }]
    );
    let tab = w.env.tab(tab_id);
    assert_eq!(tab.status, TabStatus::Active);
    assert_eq!(tab.reported_total, ccd(30));
    assert_eq!(tab.cured_at.map(|t| t.timestamp_millis()), Some(w.env.now()));
    assert_eq!(w.env.standing(key).open_defaults, 0);
    // The reviewed evidence cannot be reported again.
    expect_err(w.env.report(s.owner.addr, &r), Error::NoDebt);
    // With nothing open, the buyer can close the tab once its window has passed.
    w.env.bureau_call(b.owner.addr, "closeTab", &tab_id, Amount::zero()).expect("close request");
    w.env.advance(2 * HOUR + 20 * MINUTE);
    w.env.bureau_call(b.owner.addr, "closeTab", &tab_id, Amount::zero()).expect("buyer closes");
}

#[test]
fn pruning_keeps_steps_earned_after_a_cured_default() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(b.owner.addr);
    let tab_a = w.open_tab(ccd(100), 1);
    let v = w.env.voucher(&b, tab_a, 0, 2, ccd(9), w.env.now());
    w.env.advance(HOUR + 20 * MINUTE);
    w.env.report(s.owner.addr, &w.env.report_params(tab_a, 0, vec![v], None)).expect("report");
    settle_to(&mut w, tab_a, 1, 2, ccd(9), ccd(9), None);
    // k is re-earned with another seller.
    let s2 = w.env.new_seller("seller2");
    let tab_b = w.env.open_tab(&b, &s2, w.line_id, ccd(100), 1);
    let ev = settle_to(&mut w, tab_b, 0, 1, ccd(100), ccd(100), Some(&s2.session));
    assert_eq!(steps(&ev), vec![1]);
    w.env.bureau_call(s.owner.addr, "closeTab", &tab_a, Amount::zero()).expect("close a");
    w.env.bureau_call(s2.owner.addr, "closeTab", &tab_b, Amount::zero()).expect("close b");
    let line_id = w.line_id;
    w.env.bureau_call(b.owner.addr, "closeLine", &line_id, Amount::zero()).expect("closeLine");
    w.env.advance(2 * DAY);
    let stranger = w.env.party("pruner");
    w.env.bureau_call(stranger.addr, "pruneExpired", &PruneParams { keys: vec![key] }, Amount::zero()).expect("prune");
    // The default record is gone; the ladder step and on-time cycle stay.
    let st = w.env.standing(key);
    assert_eq!((st.k, st.on_time_cycles, st.defaults_total, st.flag_until.timestamp_millis()), (1, 1, 0, 0));
    let cap: Amount = w.env.bureau_view("capOf", &CapOfParams { key, tier: 0 });
    assert_eq!(cap, ccd(1000));
}

// ---------------------------------------------------------------------------
// Finding: grace_ms is not validated.

#[test]
fn huge_grace_and_cycle_bounds_are_refused() {
    let mut env = Env::new();
    let b = env.new_buyer("buyer");
    let s = env.new_seller_party("seller");
    env.register_seller(&s, &SellerPolicy { max_cycle_ms: u64::MAX, ..default_policy() }).unwrap();
    let mut terms = env.terms(&b, ccd(100), 1);
    terms.max_cycle_ms = u64::MAX;
    let att = env.attestation(&terms, 0, ZERO_HASH);
    let attestor = env.attestor.clone();
    let p = env.open_line_params(&b, terms, att, &attestor);
    let res = env.open_line_with(&b, &p).expect("openLine");
    let line_id = match bureau_events(&res, env.bureau).as_slice() {
        [Event::LineOpened { line_id, .. }] => *line_id,
        other => panic!("{other:?}"),
    };
    let mut ag = env.agreement(line_id, &s, ccd(50), 1, 1);
    ag.grace_ms = u64::MAX - 1;
    let pp = env.open_tab_params(&b, &s, ag);
    expect_err(env.open_tab_with(b.wallet.addr, &pp), Error::CycleOutOfRange);
    let mut ag = env.agreement(line_id, &s, ccd(50), 1, 2);
    ag.cycle_ms = MAX_CYCLE_MS + 1;
    let pp = env.open_tab_params(&b, &s, ag);
    expect_err(env.open_tab_with(b.wallet.addr, &pp), Error::CycleOutOfRange);
    // The longest accepted cycle, with a full-cycle grace, still reports.
    let mut ag = env.agreement(line_id, &s, ccd(50), 1, 3);
    ag.cycle_ms = MAX_CYCLE_MS;
    ag.grace_ms = MAX_CYCLE_MS;
    let pp = env.open_tab_params(&b, &s, ag);
    env.open_tab_with(b.wallet.addr, &pp).expect("openTab");
    let v = env.voucher(&b, 0, 0, 2, ccd(50), env.now());
    env.advance(2 * MAX_CYCLE_MS + 10 * MINUTE);
    env.report(s.owner.addr, &env.report_params(0, 0, vec![v], None)).expect("report");
}

// ---------------------------------------------------------------------------
// Finding: ladder steps while a default is open.

#[test]
fn no_ladder_step_while_a_default_is_open() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(b.owner.addr);
    let tab_a = w.open_tab(ccd(100), 1);
    let v = w.env.voucher(&b, tab_a, 0, 2, ccd(9), w.env.now());
    w.env.advance(HOUR + 15 * MINUTE);
    let s2 = w.env.new_seller("seller2");
    let tab_b = w.env.open_tab(&b, &s2, w.line_id, ccd(200), 1);
    w.env.advance(5 * MINUTE);
    w.env.report(s.owner.addr, &w.env.report_params(tab_a, 0, vec![v], None)).expect("report");
    // OnTime, acknowledged, 100 CCD on tab B: no step while A is in default.
    let ev = settle_to(&mut w, tab_b, 0, 1, ccd(100), ccd(100), Some(&s2.session));
    assert_eq!(ev, vec![Event::TabSettled { tab_id: tab_b, cycle: 0, on_time: 1, acked: 1 }]);
    assert_eq!(w.env.standing(key).k, 0);
    // Once A is cured, the next such settlement steps.
    settle_to(&mut w, tab_a, 1, 2, ccd(9), ccd(9), None);
    let ev = settle_to(&mut w, tab_b, 0, 2, ccd(200), ccd(100), Some(&s2.session));
    assert_eq!(steps(&ev), vec![1]);
}

// ---------------------------------------------------------------------------
// Finding: zero limits and unbounded open_tabs.

#[test]
fn a_line_holds_a_bounded_number_of_open_tabs() {
    let mut env = Env::new();
    let b = env.new_buyer("buyer");
    let s = env.new_seller_party("seller");
    env.register_seller(&s, &SellerPolicy { max_new_tabs_per_day: 1000, ..default_policy() }).unwrap();
    let line_id = env.open_line(&b, ccd(400));
    let mut tabs = Vec::new();
    for _ in 0..MAX_OPEN_TABS_PER_LINE {
        tabs.push(env.open_tab(&b, &s, line_id, ccd(1), 1));
    }
    let ag = env.agreement(line_id, &s, ccd(1), 1, 10_000);
    let p = env.open_tab_params(&b, &s, ag);
    expect_err(env.open_tab_with(b.wallet.addr, &p), Error::OverLimit);
    env.bureau_call(s.owner.addr, "closeTab", &tabs[0], Amount::zero()).expect("seller closes one");
    env.open_tab_with(b.wallet.addr, &p).expect("room for one more");
    // closeLine reaches every open tab in one call.
    env.bureau_call(b.owner.addr, "closeLine", &line_id, Amount::zero()).expect("closeLine");
    for t in env.line(line_id).open_tabs {
        assert!(env.tab(t).close_requested_at.is_some());
    }
}

// ---------------------------------------------------------------------------
// Finding: unbounded, retroactive windows and a one-step admin transfer.

#[test]
fn windows_are_bounded_and_snapshotted() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let base = SetParamsParams {
        tier_base: [ccd(500), ccd(2000), ccd(5000)],
        max_steps: 7,
        min_step: ccd(100),
        max_lanes: 16,
        settle_window_ms: 10 * MINUTE,
        flag_ttl_ms: DAY,
        min_identity_age_ms: [0, 0, 0],
        admin: w.env.admin.addr,
    };
    for bad in [
        SetParamsParams { settle_window_ms: 0, ..base.clone() },
        SetParamsParams { settle_window_ms: u64::MAX, ..base.clone() },
        SetParamsParams { flag_ttl_ms: 0, ..base.clone() },
        SetParamsParams { flag_ttl_ms: u64::MAX, ..base.clone() },
    ] {
        expect_err(w.env.admin_call("setParams", &bad), Error::CycleOutOfRange);
    }
    let tab_id = w.open_tab(ccd(100), 1);
    let v = w.env.voucher(&b, tab_id, 0, 2, ccd(5), w.env.now());
    // A later change of the settle window applies to new tabs only.
    w.env.admin_call("setParams", &SetParamsParams { settle_window_ms: 7 * DAY, ..base.clone() }).unwrap();
    let t2 = w.open_tab(ccd(10), 1);
    assert_eq!(w.env.tab(t2).settle_window_ms, 7 * DAY);
    assert_eq!(w.env.tab(tab_id).settle_window_ms, 10 * MINUTE);
    w.env.advance(HOUR + 20 * MINUTE);
    w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v], None)).expect("report on the snapshot window");
}

#[test]
fn admin_transfer_needs_acceptance() {
    let mut w = World::new();
    let admin = w.env.admin.clone();
    let sp = SetParamsParams {
        tier_base: [ccd(500), ccd(2000), ccd(5000)],
        max_steps: 7,
        min_step: ccd(100),
        max_lanes: 16,
        settle_window_ms: 10 * MINUTE,
        flag_ttl_ms: DAY,
        min_identity_age_ms: [0, 0, 0],
        admin: admin.addr,
    };
    // A mistyped admin is only proposed: the current admin keeps every power.
    let typo = w.env.party("typo");
    w.env.admin_call("setParams", &SetParamsParams { admin: typo.addr, ..sp.clone() }).unwrap();
    assert_eq!(w.env.config().admin, admin.addr);
    let stranger = w.env.party("stranger");
    expect_err(w.env.bureau_call_raw(stranger.addr, "acceptAdmin", vec![], Amount::zero()), Error::Unauthorized);
    // Naming the current admin withdraws the proposal.
    w.env.admin_call("setParams", &sp).unwrap();
    expect_err(w.env.bureau_call_raw(typo.addr, "acceptAdmin", vec![], Amount::zero()), Error::Unauthorized);
    // A real handover.
    let next = w.env.party("next-admin");
    w.env.admin_call("setParams", &SetParamsParams { admin: next.addr, ..sp.clone() }).unwrap();
    expect_err(w.env.bureau_call_raw(next.addr, "acceptAdmin", vec![0], Amount::zero()), Error::ParseParams);
    expect_err(w.env.bureau_call_raw(next.addr, "acceptAdmin", vec![], ccd(1)), Error::NonZeroAmount);
    let res = w.env.bureau_call_raw(next.addr, "acceptAdmin", vec![], Amount::zero()).expect("acceptAdmin");
    assert_eq!(bureau_events(&res, w.env.bureau), vec![Event::ParamsChanged { what: params_changed::ACCEPT_ADMIN }]);
    assert_eq!(w.env.config().admin, next.addr);
    expect_err(w.env.admin_call("setParams", &sp), Error::Unauthorized);
    // Accepting twice does nothing.
    expect_err(w.env.bureau_call_raw(next.addr, "acceptAdmin", vec![], Amount::zero()), Error::Unauthorized);
}
