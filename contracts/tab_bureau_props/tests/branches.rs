//! Pinned branches of the deployed `tab_bureau` that the other suites leave
//! open, and the current behaviour at a few edges that the spec documents
//! (spec/ccd-tab-v1.md §2.4, §3.7, §3.8 and §8 of
//! spec/cis8-namespace-ccdtab.md):
//!
//! - every refusal of `raiseLimit` before its signature check: WrongDomain,
//!   Expired (the message and the line), TabNotActive (Defaulted, close
//!   requested), the line check after `closeLine`, and Flagged;
//! - a voucher dated exactly end(c) counts as evidence for cycle c, so two
//!   vouchers on one lane at end(c) can default a cycle that was settled by
//!   the half-open cycle rule; strictly increasing `issued_at` per lane
//!   prevents it;
//! - after `resolveDefault`, evidence above `reported_total` is a new
//!   default; a seller's `closeTab` gives the claim up for good;
//! - `resolveDefault` restores neither the ladder (`k`) nor `defaults_total`;
//! - a seller key revoked in CIS-8 still signs `raiseLimit` and `ReportV1`
//!   until the seller registers again with a new key.
//!
//! The tests document what this module does; where a later module should
//! behave differently, the spec says so ("next module" notes).
#[path = "../../tab_bureau/tests/common/mod.rs"]
mod common;

use common::*;
use concordium_std::{Amount, ContractAddress, HashSha2256};
use ed25519_dalek::SigningKey;
use tab_bureau::{messages::*, types::nogo, *};

fn limit_raise(env: &Env, tab_id: u64, new_limit: Amount, nonce: u64, expiry_ms: u64, key: &SigningKey) -> RaiseLimitParams {
    let m = LimitRaise {
        genesis: HashSha2256(GENESIS),
        bureau: env.bureau,
        tab_id,
        new_limit,
        nonce,
        expiry: ts(expiry_ms),
    };
    let seller_sig = sign(key, &m.signing_bytes());
    RaiseLimitParams { tab_id, limit: m, seller_sig }
}

fn raise(w: &mut World, p: &RaiseLimitParams) -> UpdateResult {
    let sender = w.buyer.wallet.addr;
    w.env.bureau_call(sender, "raiseLimit", p, Amount::zero())
}

/// Report a default on `tab_id` for cycle 0 with one voucher proving `acked`.
fn default_tab(w: &mut World, tab_id: u64, acked: Amount) {
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let v = w.env.voucher(&b, tab_id, 0, 2, acked, w.env.tab(tab_id).opened_at.timestamp_millis());
    let opens = w.env.tab(tab_id).opened_at.timestamp_millis() + HOUR + 20 * MINUTE;
    if w.env.now() < opens {
        w.env.advance(opens - w.env.now());
    }
    w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v], None)).expect("reportDefault");
}

// ---------------------------------------------------------------- raiseLimit

#[test]
fn raise_limit_refuses_another_domain() {
    let mut w = World::new();
    let s = w.seller.clone();
    let tab_id = w.open_tab(ccd(100), 1);
    let exp = w.env.now() + MINUTE;
    // Another genesis, another bureau, another tab id in the message: each is
    // refused before the signature is read (here a valid seller signature).
    let mut p = limit_raise(&w.env, tab_id, ccd(150), 1, exp, &s.session);
    p.limit.genesis = HashSha2256([7; 32]);
    p.seller_sig = sign(&s.session, &p.limit.signing_bytes());
    expect_err(raise(&mut w, &p), Error::WrongDomain);
    let mut p = limit_raise(&w.env, tab_id, ccd(150), 2, exp, &s.session);
    p.limit.bureau = ContractAddress::new(w.env.bureau.index + 1, 0);
    p.seller_sig = sign(&s.session, &p.limit.signing_bytes());
    expect_err(raise(&mut w, &p), Error::WrongDomain);
    let other = w.open_tab(ccd(10), 1);
    let mut p = limit_raise(&w.env, other, ccd(150), 3, exp, &s.session);
    p.tab_id = tab_id;
    expect_err(raise(&mut w, &p), Error::WrongDomain);
    assert_eq!(w.env.tab(tab_id).limit, ccd(100));
}

#[test]
fn raise_limit_refuses_an_expired_message_and_an_expired_line() {
    let mut w = World::new();
    let s = w.seller.clone();
    let tab_id = w.open_tab(ccd(100), 1);
    // The LimitV1 expiry is exclusive: at `expiry` it is refused.
    let now = w.env.now();
    let p = limit_raise(&w.env, tab_id, ccd(150), 1, now, &s.session);
    expect_err(raise(&mut w, &p), Error::Expired);
    let p = limit_raise(&w.env, tab_id, ccd(150), 2, now + 1, &s.session);
    raise(&mut w, &p).expect("one ms before expiry");
    assert_eq!(w.env.tab(tab_id).limit, ccd(150));
    // Once the line's valid_until has passed, a fresh message is refused too.
    let valid_until = w.env.line(w.line_id).valid_until.timestamp_millis();
    w.env.advance(valid_until - w.env.now());
    let p = limit_raise(&w.env, tab_id, ccd(160), 3, w.env.now() + MINUTE, &s.session);
    expect_err(raise(&mut w, &p), Error::Expired);
    assert_eq!(w.env.tab(tab_id).limit, ccd(150));
}

#[test]
fn raise_limit_refuses_a_defaulted_tab_and_a_close_request() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let defaulted = w.open_tab(ccd(50), 1);
    let closing = w.open_tab(ccd(50), 1);
    // The buyer's first closeTab stops new credit: no more raises.
    w.env.bureau_call(b.owner.addr, "closeTab", &closing, Amount::zero()).expect("close request");
    assert!(w.env.tab(closing).close_requested_at.is_some());
    let p = limit_raise(&w.env, closing, ccd(60), 1, w.env.now() + MINUTE, &s.session);
    expect_err(raise(&mut w, &p), Error::TabNotActive);
    default_tab(&mut w, defaulted, ccd(5));
    assert_eq!(w.env.tab(defaulted).status, TabStatus::Defaulted);
    let p = limit_raise(&w.env, defaulted, ccd(60), 2, w.env.now() + MINUTE, &s.session);
    expect_err(raise(&mut w, &p), Error::TabNotActive);
}

#[test]
fn raise_limit_after_close_line_answers_tab_not_active() {
    // closeLine records a close request on every tab it leaves open (also a
    // Defaulted one), and close requests are never cleared, so the
    // LineNotActive check of raiseLimit (after the tab check) cannot be
    // reached by a tab of a Closed line in this module. The same holds for
    // check_spend's LineNotActive (reason 2).
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let active = w.open_tab(ccd(50), 1);
    let defaulted = w.open_tab(ccd(50), 1);
    default_tab(&mut w, defaulted, ccd(5));
    let line_id = w.line_id;
    w.env.bureau_call(b.owner.addr, "closeLine", &line_id, Amount::zero()).expect("closeLine");
    assert_eq!(w.env.line(line_id).status, LineStatus::Closed);
    for t in [active, defaulted] {
        assert!(w.env.tab(t).close_requested_at.is_some(), "tab {t} has a close request");
    }
    let p = limit_raise(&w.env, active, ccd(60), 1, w.env.now() + MINUTE, &s.session);
    expect_err(raise(&mut w, &p), Error::TabNotActive);
    assert_eq!(w.env.check_spend(active, ccd(1)), SpendDecision::NoGo(nogo::TAB_NOT_ACTIVE));
    // A resolve returns the Defaulted tab to Active; its close request stays.
    w.env
        .admin_call("resolveDefault", &ResolveDefaultParams { tab_id: defaulted, evidence_hash: h(b"review") })
        .expect("resolveDefault");
    assert_eq!(w.env.tab(defaulted).status, TabStatus::Active);
    let p = limit_raise(&w.env, defaulted, ccd(60), 2, w.env.now() + MINUTE, &s.session);
    expect_err(raise(&mut w, &p), Error::TabNotActive);
}

#[test]
fn raise_limit_refuses_a_flagged_owner_until_the_flag_expires() {
    let mut w = World::new();
    let s = w.seller.clone();
    let healthy = w.open_tab(ccd(50), 1);
    let bad = w.open_tab(ccd(50), 1);
    default_tab(&mut w, bad, ccd(5));
    let p = limit_raise(&w.env, healthy, ccd(60), 1, w.env.now() + MINUTE, &s.session);
    expect_err(raise(&mut w, &p), Error::Flagged);
    // The flag runs for flag_ttl (1 day here) even while the default stays open.
    let flag_until = w.env.standing(StandingKey::Account(w.buyer.owner.addr)).flag_until.timestamp_millis();
    w.env.advance(flag_until - w.env.now());
    let p = limit_raise(&w.env, healthy, ccd(60), 2, w.env.now() + MINUTE, &s.session);
    raise(&mut w, &p).expect("the flag has expired");
    assert_eq!(w.env.tab(healthy).limit, ccd(60));
}

// ------------------------------------------------- vouchers dated at end(c)

/// A tab with three calls on lane 0: call 1 in cycle 0 (its receipt charges
/// 1 CCD), then calls 2 and 3 dated `end(0) + t2_offset` and
/// `end(0) + t3_offset` (call 2 charges 2 CCD, so voucher 3 acknowledges
/// 3 CCD). Cycle 0 is settled at its last receipt (1 CCD) during the grace,
/// as keyd and the client close it. Returns the world, the tab and the
/// vouchers of calls 2 and 3.
fn settled_cycle_with_late_calls(t2_offset: u64, t3_offset: u64) -> (World, u64, SignedVoucher, SignedVoucher) {
    let mut w = World::new();
    let b = w.buyer.clone();
    let tab_id = w.open_tab(ccd(100), 1);
    let end0 = w.env.tab(tab_id).opened_at.timestamp_millis() + HOUR;
    let v2 = w.env.voucher(&b, tab_id, 0, 2, ccd(1), end0 + t2_offset);
    let v3 = w.env.voucher(&b, tab_id, 0, 3, ccd(3), end0 + t3_offset);
    w.env.advance(HOUR + 5 * MINUTE);
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 1, ccd(1))], ccd(1));
    let params = w.env.settle_params(&b, close, None);
    w.env.settle(b.wallet.addr, &params, ccd(1)).expect("settle cycle 0 at its last receipt");
    w.env.advance(15 * MINUTE);
    (w, tab_id, v2, v3)
}

#[test]
fn two_vouchers_at_end_of_cycle_default_a_settled_cycle() {
    // Today's behaviour (contract.rs, reportDefault check 5): the evidence
    // window of cycle c includes end(c). By the half-open rule every clock
    // uses, calls 2 and 3 (both dated end(0)) belong to cycle 1, so the buyer
    // settled cycle 0 in full; the seller can still report cycle 0 with
    // voucher 3, which proves the receipt of call 2.
    let (mut w, tab_id, _v2, v3) = settled_cycle_with_late_calls(0, 0);
    let s = w.seller.clone();
    let res = w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v3], None)).expect("report");
    assert_eq!(bureau_events(&res, w.env.bureau).len(), 1);
    let tab = w.env.tab(tab_id);
    assert_eq!((tab.status, tab.settled_total, tab.reported_total), (TabStatus::Defaulted, ccd(1), ccd(3)));
}

#[test]
fn strictly_increasing_issued_at_keeps_a_settled_cycle_safe() {
    // With issued_at strictly increasing on the lane (spec §2.4), at most the
    // lane's first voucher of cycle 1 is dated end(0), and it carries the last
    // receipt of cycle 0, which the close stated: no debt can be proven.
    let (mut w, tab_id, v2, v3) = settled_cycle_with_late_calls(0, 1);
    let s = w.seller.clone();
    expect_err(w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v3], None)), Error::CycleOutOfRange);
    expect_err(w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v2], None)), Error::NoDebt);
    assert_eq!(w.env.tab(tab_id).status, TabStatus::Active);
}

// ------------------------------------------------------------ resolveDefault

#[test]
fn after_resolve_default_more_evidence_is_a_new_default() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(b.owner.addr);
    let tab_id = w.open_tab(ccd(100), 1);
    let t0 = w.env.now();
    let v1 = w.env.voucher(&b, tab_id, 0, 2, ccd(30), t0 + 10 * MINUTE);
    // A later voucher of the same cycle that the seller held back.
    let v2 = w.env.voucher(&b, tab_id, 0, 3, ccd(35), t0 + 20 * MINUTE);
    w.env.advance(HOUR + 20 * MINUTE);
    w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v1.clone()], None)).expect("report");
    w.env
        .admin_call("resolveDefault", &ResolveDefaultParams { tab_id, evidence_hash: h(b"review") })
        .expect("resolveDefault");
    let st = w.env.standing(key);
    assert_eq!((st.open_defaults, st.defaults_total), (0, 1));
    // The same evidence is refused ...
    expect_err(w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v1], None)), Error::NoDebt);
    // ... but anything above reported_total is counted as a second default.
    w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v2], None)).expect("report after resolve");
    let st = w.env.standing(key);
    assert_eq!((st.open_defaults, st.defaults_total, st.k), (1, 2, 0));
    assert!(st.is_flagged(ts(w.env.now())));
    assert_eq!(w.env.tab(tab_id).status, TabStatus::Defaulted);
}

#[test]
fn a_seller_close_after_resolve_default_ends_the_claim() {
    // The pairing the review runbook uses: resolveDefault, then the seller
    // closes the tab, which gives up further claims on it.
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(b.owner.addr);
    let tab_id = w.open_tab(ccd(100), 1);
    let t0 = w.env.now();
    let v1 = w.env.voucher(&b, tab_id, 0, 2, ccd(30), t0 + 10 * MINUTE);
    let v2 = w.env.voucher(&b, tab_id, 0, 3, ccd(35), t0 + 20 * MINUTE);
    w.env.advance(HOUR + 20 * MINUTE);
    w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v1], None)).expect("report");
    w.env
        .admin_call("resolveDefault", &ResolveDefaultParams { tab_id, evidence_hash: h(b"review") })
        .expect("resolveDefault");
    w.env.bureau_call(s.owner.addr, "closeTab", &tab_id, Amount::zero()).expect("seller closes");
    assert_eq!(w.env.tab(tab_id).status, TabStatus::Closed);
    expect_err(w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v2], None)), Error::TabNotActive);
    let st = w.env.standing(key);
    assert_eq!((st.open_defaults, st.defaults_total), (0, 1));
    assert!(!st.is_flagged(ts(w.env.now())));
}

#[test]
fn resolve_default_keeps_the_ladder_reset_and_defaults_total() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let key = StandingKey::Account(b.owner.addr);
    let tab_id = w.open_tab(ccd(100), 1);
    // One acknowledged, on-time settlement of 100 CCD earns a ladder step.
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 1, ccd(100))], ccd(100));
    let params = w.env.settle_params(&b, close, Some(&s.session));
    let res = w.env.settle(b.wallet.addr, &params, ccd(100)).expect("settle");
    assert!(bureau_events(&res, w.env.bureau).iter().any(|e| matches!(e, Event::CapStepped { k: 1, .. })));
    assert_eq!(w.env.standing(key).k, 1);
    let flag_before = w.env.standing(key).flag_until;
    let v = w.env.voucher(&b, tab_id, 0, 2, ccd(130), w.env.now());
    w.env.advance(HOUR + 20 * MINUTE);
    w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v], None)).expect("report");
    let after_report = w.env.standing(key);
    assert_eq!((after_report.k, after_report.defaults_total, after_report.open_defaults), (0, 1, 1));
    assert!(after_report.flag_until > flag_before);
    let res = w
        .env
        .admin_call("resolveDefault", &ResolveDefaultParams { tab_id, evidence_hash: h(b"review") })
        .expect("resolveDefault");
    assert_eq!(
        bureau_events(&res, w.env.bureau),
        vec![Event::DefaultCured { tab_id }, Event::FlagCleared { evidence_hash: h(b"review") }]
    );
    // The step and the default count are not restored, and flag_until is left
    // as it was (FlagCleared here does not move it; with open_defaults at 0
    // the key is no longer flagged).
    let st = w.env.standing(key);
    assert_eq!((st.k, st.defaults_total, st.open_defaults), (0, 1, 0));
    assert_eq!(st.flag_until, after_report.flag_until);
    assert!(!st.is_flagged(ts(w.env.now())));
    assert_eq!(w.env.bureau_view::<_, Amount>("capOf", &CapOfParams { key, tier: 0 }), ccd(500));
}

// ------------------------------------------------------- revoked seller keys

/// The seller registers again with a fresh session key (same token and owner).
fn rotate_seller_key(w: &mut World) -> SigningKey {
    let s = w.seller.clone();
    let fresh = signing_key("session:seller-rotated");
    let fresh_id = w.env.bind_session_key(&s.owner, &fresh);
    let rotated = SellerParty { session: fresh.clone(), session_id: fresh_id, ..s };
    w.env.register_seller(&rotated, &default_policy()).expect("registerSeller with a new key");
    fresh
}

#[test]
fn a_revoked_seller_key_still_raises_limits_until_the_seller_registers_a_new_key() {
    let mut w = World::new();
    let s = w.seller.clone();
    let tab_id = w.open_tab(ccd(50), 1);
    // The seller owner revokes the (leaked) session key in CIS-8. raiseLimit
    // reads no registry in this module, so the revoked key still works.
    w.env.revoke_key(&s.owner, &s.session_id);
    let p = limit_raise(&w.env, tab_id, ccd(100), 1, w.env.now() + MINUTE, &s.session);
    raise(&mut w, &p).expect("raiseLimit with the revoked key");
    assert_eq!(w.env.tab(tab_id).limit, ccd(100));
    // registerSeller with a new key is what stops the old one, also for the
    // tabs opened before (the seller side signs with the current key).
    let fresh = rotate_seller_key(&mut w);
    let p = limit_raise(&w.env, tab_id, ccd(120), 2, w.env.now() + MINUTE, &s.session);
    expect_err(raise(&mut w, &p), Error::BadSignature);
    let p = limit_raise(&w.env, tab_id, ccd(120), 3, w.env.now() + MINUTE, &fresh);
    raise(&mut w, &p).expect("raiseLimit with the new key");
    assert_eq!(w.env.tab(tab_id).limit, ccd(120));
}

#[test]
fn a_revoked_seller_key_still_signs_reports_until_the_seller_registers_a_new_key() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let first = w.open_tab(ccd(50), 1);
    let second = w.open_tab(ccd(50), 1);
    let v1 = w.env.voucher(&b, first, 0, 2, ccd(5), w.env.now());
    let v2 = w.env.voucher(&b, second, 0, 2, ccd(5), w.env.now());
    w.env.advance(HOUR + 20 * MINUTE);
    w.env.revoke_key(&s.owner, &s.session_id);
    let relay = w.env.party("relay");
    let rp = w.env.report_params(first, 0, vec![v1], Some(&s.session));
    w.env.report(relay.addr, &rp).expect("relayed ReportV1 signed with the revoked key");
    let fresh = rotate_seller_key(&mut w);
    let rp = w.env.report_params(second, 0, vec![v2.clone()], Some(&s.session));
    expect_err(w.env.report(relay.addr, &rp), Error::BadSignature);
    let rp = w.env.report_params(second, 0, vec![v2], Some(&fresh));
    w.env.report(relay.addr, &rp).expect("relayed ReportV1 signed with the new key");
}
