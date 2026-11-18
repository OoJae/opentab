//! Registry changes after `openLine` and `openTab`: displacement of a pinned
//! key by another account, revocation, transfer and re-keying of the buyer
//! agent, a revoked seller, and module-reference mismatch. Standing stays
//! with the line's snapshot key; receipted calls stay payable and provable.
mod common;
use common::*;
use concordium_std::{to_bytes, Amount};
use tab_bureau::{registry::parse_owner_of_key, types::nogo, *};

/// A world with one open tab and some unsettled, voucher-acknowledged usage.
fn world_with_tab() -> (World, u64, SignedVoucher) {
    let mut w = World::new();
    let b = w.buyer.clone();
    let tab_id = w.open_tab(ccd(100), 2);
    let v = w.env.voucher(&b, tab_id, 0, 4, ccd(6), w.env.now());
    (w, tab_id, v)
}

/// After the change: settlement with the pinned key still works, and the
/// seller can still prove a default against the snapshot standing key.
fn settle_and_report_still_work(w: &mut World, tab_id: u64, v: SignedVoucher) {
    let b = w.buyer.clone();
    let s = w.seller.clone();
    let close = w.env.close_voucher(tab_id, 0, vec![lane(1, 1, ccd(2))], ccd(2));
    let p = w.env.settle_params(&b, close, None);
    w.env.settle(b.wallet.addr, &p, ccd(2)).expect("settle with the pinned key");
    w.env.advance(2 * HOUR);
    let r = w.env.report_params(tab_id, 0, vec![v], None);
    w.env.report(s.owner.addr, &r).expect("report against the snapshot");
    let st = w.env.standing(StandingKey::Account(b.owner.addr));
    assert_eq!(st.open_defaults, 1);
    assert_eq!(st.defaults_total, 1);
}

#[test]
fn displacement_of_pinned_key_by_another_account() {
    let (mut w, tab_id, v) = world_with_tab();
    let b = w.buyer.clone();
    assert_eq!(w.env.check_spend(tab_id, ccd(1)), SpendDecision::Go);
    // Another account registers the same ExternalKeyId with a valid proof
    // (it holds the key), displacing the buyer owner in CIS-8.
    let thief = w.env.party("thief");
    let id = w.env.bind_session_key(&thief, &b.session);
    assert_eq!(id, b.session_id);
    let reg = parse_owner_of_key(&w.env.owner_of_key_raw(&b.session_id), &to_bytes(&b.session_id))
        .unwrap()
        .unwrap();
    assert_eq!(reg.owner, thief.addr);
    // New credit stops at the next check_spend.
    assert_eq!(w.env.check_spend(tab_id, ccd(1)), SpendDecision::NoGo(nogo::KEY_REVOKED_OR_DISPLACED));
    // The displaced key opens no new tab on the owner's line.
    let s = w.seller.clone();
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 4242);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(thief.addr, &p), Error::KeyNotBound);
    // The displaced key cannot open a new line for the buyer owner.
    let b2 = Buyer { token: w.env.register_agent(&b.owner), ..b.clone() };
    let terms = w.env.terms(&b2, ccd(10), 1);
    let att = w.env.attestation(&terms, 0, ZERO_HASH);
    let attestor = w.env.attestor.clone();
    let p = w.env.open_line_params(&b2, terms, att, &attestor);
    expect_err(w.env.open_line_with(&b2, &p), Error::KeyNotBound);
    // Nor for the thief, who does not own the buyer agent.
    expect_err(w.env.bureau_call(thief.addr, "openLine", &p, Amount::zero()), Error::NotAgentOwner);
    settle_and_report_still_work(&mut w, tab_id, v);
}

#[test]
fn buyer_agent_revoked_after_open_tab() {
    let (mut w, tab_id, v) = world_with_tab();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    w.env.revoke_agent(&b.owner, b.token);
    assert_eq!(w.env.check_spend(tab_id, ccd(1)), SpendDecision::NoGo(nogo::AGENT_REVOKED));
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 1);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::AgentNotActive);
    settle_and_report_still_work(&mut w, tab_id, v);
}

#[test]
fn buyer_agent_revoked_after_open_line() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    w.env.revoke_agent(&b.owner, b.token);
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 1);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::AgentNotActive);
}

#[test]
fn buyer_agent_transferred_after_open_tab() {
    let (mut w, tab_id, v) = world_with_tab();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    let new_owner = w.env.party("new-buyer-owner");
    w.env.transfer_agent(&b.owner, &new_owner, b.token);
    assert_eq!(w.env.check_spend(tab_id, ccd(1)), SpendDecision::NoGo(nogo::OWNER_CHANGED));
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 1);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::NotAgentOwner);
    // The new owner cannot use the old owner's session key for a line.
    let nb = Buyer { owner: new_owner.clone(), ..b.clone() };
    let terms = w.env.terms(&nb, ccd(10), 1);
    let att = w.env.attestation(&terms, 0, ZERO_HASH);
    let attestor = w.env.attestor.clone();
    let p = w.env.open_line_params(&nb, terms, att, &attestor);
    expect_err(w.env.open_line_with(&nb, &p), Error::KeyNotBound);
    // Transferring the agent does not shed the old owner's standing.
    settle_and_report_still_work(&mut w, tab_id, v);
}

#[test]
fn buyer_agent_transferred_after_open_line() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    let new_owner = w.env.party("new-buyer-owner");
    w.env.transfer_agent(&b.owner, &new_owner, b.token);
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 1);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::NotAgentOwner);
}

#[test]
fn buyer_rekeyed_after_open_tab() {
    let (mut w, tab_id, v) = world_with_tab();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    // The owner revokes the pinned key and binds a new one.
    w.env.revoke_key(&b.owner, &b.session_id);
    let fresh = signing_key("session:buyer-rekeyed");
    let fresh_id = w.env.bind_session_key(&b.owner, &fresh);
    assert_eq!(w.env.check_spend(tab_id, ccd(1)), SpendDecision::NoGo(nogo::KEY_REVOKED_OR_DISPLACED));
    // openTab only accepts the line's pinned key.
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 1);
    let rekeyed = Buyer { session: fresh.clone(), session_id: fresh_id.clone(), ..b.clone() };
    let p = w.env.open_tab_params(&rekeyed, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::BadSignature);
    // A new line for the same agent with the new key works (the cap is shared).
    let terms = w.env.terms(&rekeyed, ccd(50), 2);
    let att = w.env.attestation(&terms, 0, ZERO_HASH);
    let attestor = w.env.attestor.clone();
    let p = w.env.open_line_params(&rekeyed, terms, att, &attestor);
    w.env.open_line_with(&rekeyed, &p).expect("line with the new key");
    // Re-keying does not shed the debt proven with the old pinned key.
    settle_and_report_still_work(&mut w, tab_id, v);
}

#[test]
fn seller_revoked_after_open_tab_receipts_stay_payable() {
    let (mut w, tab_id, _v) = world_with_tab();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    w.env.revoke_agent(&s.owner, s.token);
    assert_eq!(w.env.check_spend(tab_id, ccd(1)), SpendDecision::NoGo(nogo::SELLER_NOT_ACTIVE));
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 1);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::AgentNotActive);
    // Receipted calls remain payable to the snapshot wallet.
    let before = w.env.chain.account_balance(s.wallet.addr).unwrap().total;
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 4, ccd(6))], ccd(6));
    let p = w.env.settle_params(&b, close, None);
    w.env.settle(b.wallet.addr, &p, ccd(6)).expect("settle after seller revoked");
    assert_eq!(w.env.chain.account_balance(s.wallet.addr).unwrap().total, before + ccd(6));
}

#[test]
fn module_ref_mismatch_halts_new_credit_but_not_settlement() {
    let (mut w, tab_id, _v) = world_with_tab();
    let b = w.buyer.clone();
    let good = (w.env.cis8004_ref.bytes, w.env.cis8_ref.bytes);
    w.env.repin([0xaa; 32], good.1);
    assert_eq!(w.env.check_spend(tab_id, ccd(1)), SpendDecision::NoGo(nogo::REGISTRY_CHANGED));
    // Settlement needs no registry read.
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 4, ccd(6))], ccd(6));
    let p = w.env.settle_params(&b, close, None);
    w.env.settle(b.wallet.addr, &p, ccd(6)).expect("settle while registry is unpinned");
    w.env.repin(good.0, good.1);
    assert_eq!(w.env.check_spend(tab_id, ccd(7)), SpendDecision::Go);
}
