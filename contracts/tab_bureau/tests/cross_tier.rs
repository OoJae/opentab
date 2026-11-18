//! Cross-tier standing: a T1/T2 line answers for its subject key and for its
//! owner's own account key, so a default under one tier blocks the same owner
//! under every tier, and a cure or an admin resolution releases both.
mod common;
use common::*;
use concordium_std::{Amount, HashSha2256, Timestamp};
use tab_bureau::{types::nogo, *};

/// Open a line for `b` at `tier` (subject key `subject` for T1/T2).
fn open_line_tier(env: &mut Env, b: &Buyer, limit: Amount, nonce: u64, tier: u8, subject: HashSha2256) -> Result<u64, Error> {
    let terms = env.terms(b, limit, nonce);
    let att = env.attestation(&terms, tier, subject);
    let attestor = env.attestor.clone();
    let p = env.open_line_params(b, terms, att, &attestor);
    match env.open_line_with(b, &p) {
        Ok(res) => match bureau_events(&res, env.bureau).as_slice() {
            [Event::LineOpened { line_id, .. }] => Ok(*line_id),
            other => panic!("unexpected events {other:?}"),
        },
        Err(e) => Err(reject_error(&e)),
    }
}

/// The contract error a rejected update carries.
fn reject_error(e: &concordium_smart_contract_testing::ContractInvokeError) -> Error {
    let code = e.reject_code().expect("a contract rejection");
    Error::from_code(code).unwrap_or_else(|| panic!("unknown reject code {code}"))
}

/// Another agent of the same owner, with its own session key bound in CIS-8.
fn second_agent(env: &mut Env, b: &Buyer, label: &str) -> Buyer {
    let token = env.register_agent(&b.owner);
    env.set_agent_wallet(token, &b.owner, &b.wallet).expect("wallet for second agent");
    let session = signing_key(&format!("session:{label}"));
    let session_id = env.bind_session_key(&b.owner, &session);
    Buyer { token, session, session_id, ..b.clone() }
}

fn now(env: &Env) -> Timestamp {
    Timestamp::from_timestamp_millis(env.now())
}

/// Report a 9 CCD default on `tab_id` (opened just now, 1 h cycle) for cycle 0.
fn default_tab(env: &mut Env, b: &Buyer, s: &SellerParty, tab_id: u64) {
    let v = env.voucher(b, tab_id, 0, 2, ccd(9), env.now());
    env.advance(HOUR + 20 * MINUTE);
    let report = env.report_params(tab_id, 0, vec![v], None);
    env.report(s.owner.addr, &report).expect("reportDefault");
}

#[test]
fn t0_default_blocks_the_same_owner_under_t1() {
    let mut w = World::new();
    let (buyer, seller) = (w.buyer.clone(), w.seller.clone());
    let tab_id = w.open_tab(ccd(100), 1);
    default_tab(&mut w.env, &buyer, &seller, tab_id);
    assert!(w.env.standing(StandingKey::Account(buyer.owner.addr)).is_flagged(now(&w.env)));

    // Upgrading to T1 under a clean document key does not escape the flag.
    let subject = h(b"HMAC(doc of the T0 defaulter)");
    let b2 = second_agent(&mut w.env, &buyer, "t0-defaulter-agent-2");
    assert_eq!(open_line_tier(&mut w.env, &b2, ccd(100), 7, 1, subject), Err(Error::Flagged));
}

#[test]
fn t1_default_flags_subject_and_owner_account_until_cured() {
    let mut env = Env::new();
    let seller = env.new_seller("seller");
    let buyer = env.new_buyer("t1-buyer");
    let subject = h(b"HMAC(idDocNo || idDocIssuer)");
    let subject_key = StandingKey::Subject(subject);
    let account_key = StandingKey::Account(buyer.owner.addr);

    // Before the default: a T1 line and, for a second agent, a T0 line.
    let t1_line = open_line_tier(&mut env, &buyer, ccd(500), 1, 1, subject).expect("T1 line");
    let b2 = second_agent(&mut env, &buyer, "t1-buyer-agent-2");
    let t0_line = open_line_tier(&mut env, &b2, ccd(200), 2, 0, ZERO_HASH).expect("T0 line");
    let t1_tab = env.open_tab(&buyer, &seller, t1_line, ccd(100), 1);
    let t0_tab = env.open_tab(&b2, &seller, t0_line, ccd(100), 1);
    assert_eq!(env.check_spend(t0_tab, ccd(1)), SpendDecision::Go);

    default_tab(&mut env, &buyer, &seller, t1_tab);

    // Both keys carry the default.
    for key in [subject_key, account_key] {
        let st = env.standing(key);
        assert_eq!(st.open_defaults, 1, "{key:?}");
        assert_eq!(st.defaults_total, 1, "{key:?}");
        assert_eq!(st.k, 0, "{key:?}");
        assert_eq!(st.flag_until.timestamp_millis(), env.now() + DAY, "{key:?}");
    }
    // The owner's T0 tab is frozen too.
    assert_eq!(env.check_spend(t0_tab, ccd(1)), SpendDecision::NoGo(nogo::OWNER_DEFAULTED));
    // A new T0 line for the same owner is refused.
    let b3 = second_agent(&mut env, &buyer, "t1-buyer-agent-3");
    assert_eq!(open_line_tier(&mut env, &b3, ccd(50), 3, 0, ZERO_HASH), Err(Error::Flagged));
    // A fresh account presenting the same document is refused.
    let fresh = env.new_buyer("t1-buyer-fresh-account");
    assert_eq!(open_line_tier(&mut env, &fresh, ccd(50), 4, 1, subject), Err(Error::Flagged));
    // A new tab on the owner's T0 line is refused.
    let ag = env.agreement(t0_line, &seller, ccd(10), 1, 991);
    let p = env.open_tab_params(&b2, &seller, ag);
    let err = env.open_tab_with(b2.wallet.addr, &p).expect_err("openTab while flagged");
    assert_eq!(reject_error(&err), Error::Flagged);

    // Paying the proven debt cures both keys.
    let close = env.close_voucher(t1_tab, 1, vec![lane(0, 2, ccd(9))], ccd(9));
    let params = env.settle_params(&buyer, close, None);
    env.settle(buyer.wallet.addr, &params, ccd(9)).expect("cure");
    assert_eq!(env.tab(t1_tab).status, TabStatus::Active);
    for key in [subject_key, account_key] {
        let st = env.standing(key);
        assert_eq!(st.open_defaults, 0, "{key:?}");
        assert!(!st.is_flagged(now(&env)), "{key:?}");
        assert_eq!(st.defaults_total, 1, "{key:?}");
    }
    open_line_tier(&mut env, &b3, ccd(50), 5, 0, ZERO_HASH).expect("T0 line after cure");
}

#[test]
fn resolve_default_releases_both_keys() {
    let mut env = Env::new();
    let seller = env.new_seller("seller");
    let buyer = env.new_buyer("t1-buyer");
    let subject = h(b"HMAC(reviewed document)");
    let line = open_line_tier(&mut env, &buyer, ccd(500), 1, 1, subject).expect("T1 line");
    let tab_id = env.open_tab(&buyer, &seller, line, ccd(100), 1);
    default_tab(&mut env, &buyer, &seller, tab_id);
    assert_eq!(env.standing(StandingKey::Account(buyer.owner.addr)).open_defaults, 1);

    let evidence = h(b"human review: disputed default");
    env.admin_call("resolveDefault", &ResolveDefaultParams { tab_id, evidence_hash: evidence })
        .expect("resolveDefault");
    assert_eq!(env.standing(StandingKey::Subject(subject)).open_defaults, 0);
    assert_eq!(env.standing(StandingKey::Account(buyer.owner.addr)).open_defaults, 0);
    assert!(!env.standing(StandingKey::Account(buyer.owner.addr)).is_flagged(now(&env)));
}

#[test]
fn t0_lines_have_no_linked_key() {
    // A T0 default touches only the account key; nothing is written under any
    // subject key, and a different owner presenting a document is unaffected.
    let mut w = World::new();
    let (buyer, seller) = (w.buyer.clone(), w.seller.clone());
    let tab_id = w.open_tab(ccd(100), 1);
    default_tab(&mut w.env, &buyer, &seller, tab_id);
    let other = w.env.new_buyer("unrelated-owner");
    let subject = h(b"HMAC(unrelated document)");
    open_line_tier(&mut w.env, &other, ccd(100), 1, 1, subject).expect("unrelated T1 line");
    assert_eq!(w.env.standing(StandingKey::Subject(subject)).open_defaults, 0);
}
