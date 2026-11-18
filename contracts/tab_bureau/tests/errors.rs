//! Every reject code of spec §3.10 that can be triggered against the live
//! registries, each through the entrypoint(s) that produce it.
//!
//! Not triggerable here (covered by unit tests instead):
//! - `RegistryParse` (-7306): the pinned live registries always answer in
//!   their documented layout; the strict parser is unit-tested in
//!   `src/registry.rs` (trailing bytes, unknown tags, wrong token id).
//! - `TransferFailed` (-7331): the payee is a CIS-8004 `agent_wallet`, which
//!   the live registry only accepts with a signature by an existing account.
mod common;
use common::*;
use concordium_std::{to_bytes, Amount, ContractAddress, HashSha2256};
use tab_bureau::*;

fn line_params(env: &Env, b: &Buyer, limit: Amount, nonce: u64) -> OpenLineParams {
    let terms = env.terms(b, limit, nonce);
    let att = env.attestation(&terms, 0, ZERO_HASH);
    env.open_line_params(b, terms, att, &env.attestor)
}

#[test]
fn every_code_is_distinct_and_in_range() {
    let mut codes: Vec<i32> = Error::ALL.iter().map(|e| e.code()).collect();
    assert_eq!(codes.first(), Some(&-7300));
    assert_eq!(codes.last(), Some(&-7335));
    codes.dedup();
    assert_eq!(codes.len(), 36);
    for e in Error::ALL {
        assert_eq!(Error::from_code(e.code()), Some(e));
    }
}

#[test]
fn parse_params_7300() {
    let mut w = World::new();
    let b = w.buyer.clone();
    // Garbage.
    expect_err(w.env.bureau_call_raw(b.owner.addr, "openLine", vec![1, 2, 3], Amount::zero()), Error::ParseParams);
    // A valid parameter with one trailing byte.
    let p = line_params(&w.env, &b, ccd(10), 9);
    let mut bytes = to_bytes(&p);
    bytes.push(0);
    expect_err(w.env.bureau_call_raw(b.owner.addr, "openLine", bytes, Amount::zero()), Error::ParseParams);
    // AgentTokenId with a length byte other than 8.
    let mut bytes = to_bytes(&RegisterSellerParams {
        seller_token: AgentTokenId(w.seller.token),
        session_key: w.seller.session_id.clone(),
        policy: default_policy(),
    });
    bytes[0] = 4;
    expect_err(w.env.bureau_call_raw(w.seller.owner.addr, "registerSeller", bytes, Amount::zero()), Error::ParseParams);
    // Views parse strictly too.
    let res = w.env.invoke_raw(w.env.bureau, "tabOf", vec![0; 9]);
    assert_eq!(res.unwrap_err().reject_code(), Some(-7300));
    // capOf with a tier that does not exist.
    let key = StandingKey::Account(b.owner.addr);
    let res = w.env.invoke_raw(w.env.bureau, "capOf", to_bytes(&CapOfParams { key, tier: 3 }));
    assert_eq!(res.unwrap_err().reject_code(), Some(-7300));
    // An attestation with an unknown tier.
    let terms = w.env.terms(&b, ccd(10), 10);
    let att = w.env.attestation(&terms, 3, h(b"subject"));
    let attestor = w.env.attestor.clone();
    let p = w.env.open_line_params(&b, terms, att, &attestor);
    expect_err(w.env.open_line_with(&b, &p), Error::ParseParams);
}

#[test]
fn unauthorized_7301() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let stranger = w.env.party("stranger");
    let sp = SetParamsParams {
        tier_base: [ccd(1), ccd(1), ccd(1)],
        max_steps: 1,
        min_step: ccd(1),
        max_lanes: 16,
        settle_window_ms: 1,
        flag_ttl_ms: 1,
        min_identity_age_ms: [0, 0, 0],
        admin: stranger.addr,
    };
    expect_err(w.env.bureau_call(stranger.addr, "setParams", &sp, Amount::zero()), Error::Unauthorized);
    expect_err(w.env.bureau_call(stranger.addr, "closeLine", &w.line_id, Amount::zero()), Error::Unauthorized);
    let tab_id = w.open_tab(ccd(10), 1);
    expect_err(w.env.bureau_call(stranger.addr, "closeTab", &tab_id, Amount::zero()), Error::Unauthorized);
    let v = w.env.voucher(&b, tab_id, 0, 2, ccd(1), w.env.now());
    w.env.advance(2 * HOUR);
    let r = w.env.report_params(tab_id, 0, vec![v], None);
    expect_err(w.env.report(stranger.addr, &r), Error::Unauthorized);
    // The buyer cannot report itself either.
    expect_err(w.env.report(b.owner.addr, &r), Error::Unauthorized);
}

#[test]
fn wrong_domain_7302() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    // Terms with the mainnet genesis.
    let mut terms = w.env.terms(&b, ccd(10), 1);
    terms.genesis = h(b"another chain");
    let att = w.env.attestation(&terms, 0, ZERO_HASH);
    let attestor = w.env.attestor.clone();
    let p = w.env.open_line_params(&b, terms, att, &attestor);
    expect_err(w.env.open_line_with(&b, &p), Error::WrongDomain);
    // Terms for another bureau instance.
    let mut terms = w.env.terms(&b, ccd(10), 2);
    terms.bureau = ContractAddress::new(999, 0);
    let att = w.env.attestation(&terms, 0, ZERO_HASH);
    let p = w.env.open_line_params(&b, terms, att, &attestor);
    expect_err(w.env.open_line_with(&b, &p), Error::WrongDomain);
    // An attestation for another bureau.
    let terms = w.env.terms(&b, ccd(10), 3);
    let mut att = w.env.attestation(&terms, 0, ZERO_HASH);
    att.bureau = ContractAddress::new(w.env.bureau.index, 1);
    let p = w.env.open_line_params(&b, terms, att, &attestor);
    expect_err(w.env.open_line_with(&b, &p), Error::WrongDomain);
    // An agreement for another genesis.
    let mut ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 1);
    ag.genesis = HashSha2256([0; 32]);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::WrongDomain);
    // A close voucher for another bureau.
    let tab_id = w.open_tab(ccd(10), 1);
    let mut close = w.env.close_voucher(tab_id, 0, vec![lane(0, 1, ccd(1))], ccd(1));
    close.bureau = ContractAddress::new(1, 0);
    let p = w.env.settle_params(&b, close, None);
    expect_err(w.env.settle(b.wallet.addr, &p, ccd(1)), Error::WrongDomain);
    // A voucher for another tab used as default evidence.
    let other_tab = w.open_tab(ccd(10), 1);
    let v = w.env.voucher(&b, other_tab, 0, 2, ccd(1), w.env.now());
    w.env.advance(2 * HOUR);
    let r = w.env.report_params(tab_id, 0, vec![v], None);
    expect_err(w.env.report(s.owner.addr, &r), Error::WrongDomain);
}

#[test]
fn expired_7303() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    // Terms expiry passed.
    let p = line_params(&w.env, &b, ccd(10), 1);
    w.env.advance(HOUR);
    expect_err(w.env.open_line_with(&b, &p), Error::Expired);
    // Attestation expired while the terms are still valid.
    let mut terms = w.env.terms(&b, ccd(10), 2);
    terms.expiry = ts(w.env.now() + 2 * HOUR);
    let mut att = w.env.attestation(&terms, 0, ZERO_HASH);
    att.valid_until = ts(w.env.now() + MINUTE);
    let attestor = w.env.attestor.clone();
    let p = w.env.open_line_params(&b, terms, att, &attestor);
    w.env.advance(MINUTE);
    expect_err(w.env.open_line_with(&b, &p), Error::Expired);
    // Agreement expiry passed.
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 1);
    let p = w.env.open_tab_params(&b, &s, ag);
    w.env.advance(10 * MINUTE);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::Expired);
    // The line itself has expired.
    let until = w.env.line(w.line_id).valid_until.timestamp_millis();
    w.env.advance(until - w.env.now());
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 2);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::Expired);
}

#[test]
fn replay_7304() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    // The same terms cannot open a second line.
    let b2 = Buyer { token: w.env.register_agent(&b.owner), ..b.clone() };
    let p = line_params(&w.env, &b2, ccd(10), 1);
    w.env.open_line_with(&b2, &p).expect("first");
    expect_err(w.env.open_line_with(&b2, &p), Error::Replay);
    // The same agreement cannot open a second tab.
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 77);
    let p = w.env.open_tab_params(&b, &s, ag);
    w.env.open_tab_with(b.wallet.addr, &p).expect("first tab");
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::Replay);
}

#[test]
fn registry_changed_7305_and_repin() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    let good = (w.env.cis8004_ref.bytes, w.env.cis8_ref.bytes);
    // Pin a CIS-8 module ref that the live instance does not run.
    w.env.repin(good.0, [9u8; 32]);
    let b2 = Buyer { token: w.env.register_agent(&b.owner), ..b.clone() };
    let p = line_params(&w.env, &b2, ccd(10), 1);
    expect_err(w.env.open_line_with(&b2, &p), Error::RegistryChanged);
    expect_err(w.env.register_seller(&s, &default_policy()), Error::RegistryChanged);
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 1);
    let tp = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &tp), Error::RegistryChanged);
    // Same for a CIS-8004 mismatch.
    w.env.repin([1u8; 32], good.1);
    expect_err(w.env.open_line_with(&b2, &p), Error::RegistryChanged);
    // Re-pin after review: everything works again.
    w.env.repin(good.0, good.1);
    w.env.open_line_with(&b2, &p).expect("openLine after re-pin");
    w.env.open_tab_with(b.wallet.addr, &tp).expect("openTab after re-pin");
    // A registry address that is not a contract at all.
    let mut cfg = test_config(&w.env);
    cfg.cis8 = ContractAddress::new(4242, 0);
    let bureau2 = w.env.init_bureau(&cfg).expect("init second bureau");
    w.env.bureau = bureau2;
    expect_err(w.env.register_seller(&s, &default_policy()), Error::RegistryChanged);
}

#[test]
fn agent_not_active_7307() {
    let mut env = Env::new();
    // Seller agent revoked before registration.
    let s = env.new_seller_party("revoked-seller");
    env.revoke_agent(&s.owner, s.token);
    expect_err(env.register_seller(&s, &default_policy()), Error::AgentNotActive);
    // Unknown seller token.
    let s2 = SellerParty { token: 4040, ..s.clone() };
    expect_err(env.register_seller(&s2, &default_policy()), Error::AgentNotActive);
    // Buyer agent revoked before openLine.
    let b = env.new_buyer("revoked-buyer");
    let p = line_params(&env, &b, ccd(10), 1);
    env.revoke_agent(&b.owner, b.token);
    expect_err(env.open_line_with(&b, &p), Error::AgentNotActive);
    // Seller agent revoked after registration: openTab is refused.
    let b = env.new_buyer("buyer");
    let s = env.new_seller("seller");
    let line_id = env.open_line(&b, ccd(100));
    env.revoke_agent(&s.owner, s.token);
    let ag = env.agreement(line_id, &s, ccd(10), 1, 1);
    let p = env.open_tab_params(&b, &s, ag);
    expect_err(env.open_tab_with(b.wallet.addr, &p), Error::AgentNotActive);
}

#[test]
fn not_agent_owner_7308() {
    let mut env = Env::new();
    let b = env.new_buyer("buyer");
    let s = env.new_seller_party("seller");
    // registerSeller sent by someone else (here: the seller's wallet account).
    let p = RegisterSellerParams {
        seller_token: AgentTokenId(s.token),
        session_key: s.session_id.clone(),
        policy: default_policy(),
    };
    expect_err(env.bureau_call(s.wallet.addr, "registerSeller", &p, Amount::zero()), Error::NotAgentOwner);
    // openLine sent by the agent wallet instead of the owner.
    let lp = line_params(&env, &b, ccd(10), 1);
    expect_err(env.bureau_call(b.wallet.addr, "openLine", &lp, Amount::zero()), Error::NotAgentOwner);
    // Terms naming another owner than the sender.
    let mut terms = env.terms(&b, ccd(10), 2);
    terms.owner = b.wallet.addr;
    let att = env.attestation(&terms, 0, ZERO_HASH);
    let attestor = env.attestor.clone();
    let lp = env.open_line_params(&b, terms, att, &attestor);
    expect_err(env.open_line_with(&b, &lp), Error::NotAgentOwner);
    // openTab with a registered seller agent that has changed hands (the new
    // owner set the same wallet again) but was not registered again.
    env.register_seller(&s, &default_policy()).unwrap();
    let line_id = env.open_line(&b, ccd(100));
    let new_owner = env.party("seller-new-owner");
    env.transfer_agent(&s.owner, &new_owner, s.token);
    env.set_agent_wallet(s.token, &new_owner, &s.wallet).unwrap();
    let ag = env.agreement(line_id, &s, ccd(10), 1, 1);
    let p = env.open_tab_params(&b, &s, ag);
    expect_err(env.open_tab_with(b.wallet.addr, &p), Error::NotAgentOwner);
}

#[test]
fn no_agent_wallet_7309() {
    let mut env = Env::new();
    let s = env.new_seller_party("seller");
    // A CIS-2 transfer resets agent_wallet to None.
    let new_owner = env.party("new-seller-owner");
    env.transfer_agent(&s.owner, &new_owner, s.token);
    let key = signing_key("session:new-seller-owner");
    let id = env.bind_session_key(&new_owner, &key);
    let s2 = SellerParty { owner: new_owner.clone(), session: key, session_id: id, ..s.clone() };
    expect_err(env.register_seller(&s2, &default_policy()), Error::NoAgentWallet);
    // Once the new owner sets a wallet, registration works.
    let w2 = env.party("new-seller-wallet");
    env.set_agent_wallet(s.token, &new_owner, &w2).expect("set wallet");
    env.register_seller(&s2, &default_policy()).expect("registerSeller");
}

#[test]
fn key_not_bound_7310() {
    let mut env = Env::new();
    let b = env.new_buyer("buyer");
    // The session key hash in the terms does not match the key sent.
    let mut terms = env.terms(&b, ccd(10), 1);
    terms.session_key_hash = h(b"another key");
    let att = env.attestation(&terms, 0, ZERO_HASH);
    let attestor = env.attestor.clone();
    let p = env.open_line_params(&b, terms, att, &attestor);
    expect_err(env.open_line_with(&b, &p), Error::KeyNotBound);
    // A key that was never bound in CIS-8.
    let unbound = signing_key("session:unbound");
    let b_unbound = Buyer {
        session_id: ExternalKeyId::session_key(unbound.verifying_key().to_bytes()),
        session: unbound,
        ..b.clone()
    };
    let p = line_params(&env, &b_unbound, ccd(10), 2);
    expect_err(env.open_line_with(&b_unbound, &p), Error::KeyNotBound);
    // A key bound by another account.
    let other = env.party("other");
    let theirs = signing_key("session:other");
    let id = env.bind_session_key(&other, &theirs);
    let b_theirs = Buyer { session: theirs, session_id: id, ..b.clone() };
    let p = line_params(&env, &b_theirs, ccd(10), 3);
    expect_err(env.open_line_with(&b_theirs, &p), Error::KeyNotBound);
    // A key bound under another namespace (exact ExternalKeyId only).
    let solana = signing_key("session:solana-ns");
    let id = env.bind_key_ns(&b.owner, &solana, "solana:mainnet").expect("bind");
    let b_ns = Buyer { session: solana, session_id: id, ..b.clone() };
    let p = line_params(&env, &b_ns, ccd(10), 4);
    expect_err(env.open_line_with(&b_ns, &p), Error::KeyNotBound);
    // A revoked key.
    env.revoke_key(&b.owner, &b.session_id);
    let p = line_params(&env, &b, ccd(10), 5);
    expect_err(env.open_line_with(&b, &p), Error::KeyNotBound);
    // registerSeller with a revoked seller key.
    let s = env.new_seller_party("seller");
    env.revoke_key(&s.owner, &s.session_id);
    expect_err(env.register_seller(&s, &default_policy()), Error::KeyNotBound);
    // openTab with a line whose pinned buyer key was revoked after openLine,
    // and with a registered seller whose pinned key was revoked since.
    let b = env.new_buyer("buyer-2");
    let s = env.new_seller("seller-2");
    let line_id = env.open_line(&b, ccd(100));
    let ag = env.agreement(line_id, &s, ccd(10), 1, 1);
    let p = env.open_tab_params(&b, &s, ag);
    env.revoke_key(&s.owner, &s.session_id);
    expect_err(env.open_tab_with(b.wallet.addr, &p), Error::KeyNotBound);
    env.revoke_key(&b.owner, &b.session_id);
    expect_err(env.open_tab_with(b.wallet.addr, &p), Error::KeyNotBound);
}

#[test]
fn bad_signature_7311() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    let b2 = Buyer { token: w.env.register_agent(&b.owner), ..b.clone() };
    // Attestation signature by the wrong key.
    let terms = w.env.terms(&b2, ccd(10), 1);
    let att = w.env.attestation(&terms, 0, ZERO_HASH);
    let mut p = w.env.open_line_params(&b2, terms.clone(), att.clone(), &w.env.attestor.clone());
    p.attestation_sig = sign(&b.session, &att.signing_bytes());
    expect_err(w.env.open_line_with(&b2, &p), Error::BadSignature);
    // Attestation for other terms.
    let mut att2 = att.clone();
    att2.terms_hash = h(b"other terms");
    let p = w.env.open_line_params(&b2, terms, att2, &w.env.attestor.clone());
    expect_err(w.env.open_line_with(&b2, &p), Error::BadSignature);
    // openTab: buyer signature by the wrong key.
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 1);
    let mut p = w.env.open_tab_params(&b, &s, ag.clone());
    p.buyer_sig = sign(&s.session, &ag.signing_bytes());
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::BadSignature);
    // openTab: seller signature by the wrong key.
    let mut p = w.env.open_tab_params(&b, &s, ag.clone());
    p.seller_sig = sign(&b.session, &ag.signing_bytes());
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::BadSignature);
    // settleTab: close voucher signed by the seller instead of the buyer.
    let tab_id = w.open_tab(ccd(10), 1);
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 1, ccd(1))], ccd(1));
    let mut p = w.env.settle_params(&b, close.clone(), None);
    p.buyer_sig = sign(&s.session, &close.signing_bytes());
    expect_err(w.env.settle(b.wallet.addr, &p, ccd(1)), Error::BadSignature);
    // reportDefault: a voucher not signed by the pinned buyer key.
    let mut v = w.env.voucher(&b, tab_id, 0, 2, ccd(1), w.env.now());
    v.sig = sign(&s.session, &v.voucher.signing_bytes());
    w.env.advance(2 * HOUR);
    let r = w.env.report_params(tab_id, 0, vec![v], None);
    expect_err(w.env.report(s.owner.addr, &r), Error::BadSignature);
}

#[test]
fn unknown_attestor_7312() {
    let mut env = Env::new();
    let b = env.new_buyer("buyer");
    let rogue = signing_key("attestor:rogue");
    let terms = env.terms(&b, ccd(10), 1);
    let att = env.attestation(&terms, 0, ZERO_HASH);
    let p = env.open_line_params(&b, terms, att, &rogue);
    expect_err(env.open_line_with(&b, &p), Error::UnknownAttestor);
}

#[test]
fn policy_idp_7313() {
    let mut env = Env::new();
    let id = Identity { idp: 7, ..Identity::default_for_tests() };
    let b = env.new_buyer_with("idp7", id);
    let p = line_params(&env, &b, ccd(10), 1);
    expect_err(env.open_line_with(&b, &p), Error::PolicyIdp);
    // Sellers are checked too.
    let owner = env.party_with("idp7-seller-owner", id);
    let wallet = env.party("idp7-seller-wallet");
    let token = env.register_agent(&owner);
    env.set_agent_wallet(token, &owner, &wallet).unwrap();
    let key = signing_key("session:idp7-seller");
    let sid = env.bind_session_key(&owner, &key);
    let s = SellerParty { owner, wallet, token, session: key, session_id: sid };
    expect_err(env.register_seller(&s, &default_policy()), Error::PolicyIdp);
}

#[test]
fn policy_validity_7314() {
    let mut env = Env::new();
    // Credential valid for 10 more days; the terms run for 30 days.
    let id = Identity { valid_to: START_MS + 10 * DAY, ..Identity::default_for_tests() };
    let b = env.new_buyer_with("short-id", id);
    let p = line_params(&env, &b, ccd(10), 1);
    expect_err(env.open_line_with(&b, &p), Error::PolicyValidity);
    // Shorter terms pass.
    let mut terms = env.terms(&b, ccd(10), 2);
    terms.valid_until = ts(START_MS + 9 * DAY);
    let att = env.attestation(&terms, 0, ZERO_HASH);
    let attestor = env.attestor.clone();
    let p = env.open_line_params(&b, terms, att, &attestor);
    env.open_line_with(&b, &p).expect("valid credential");
}

#[test]
fn policy_age_7315() {
    let mut env = Env::new();
    let admin_params = SetParamsParams {
        tier_base: [ccd(500), ccd(2000), ccd(5000)],
        max_steps: 7,
        min_step: ccd(100),
        max_lanes: 16,
        settle_window_ms: 10 * MINUTE,
        flag_ttl_ms: DAY,
        min_identity_age_ms: [30 * DAY, 90 * DAY, 180 * DAY],
        admin: env.admin.addr,
    };
    env.admin_call("setParams", &admin_params).expect("setParams");
    let young = Identity { created_at: START_MS - 10 * DAY, ..Identity::default_for_tests() };
    let b = env.new_buyer_with("young", young);
    let p = line_params(&env, &b, ccd(10), 1);
    expect_err(env.open_line_with(&b, &p), Error::PolicyAge);
    let old = Identity { created_at: START_MS - 31 * DAY, ..Identity::default_for_tests() };
    let b = env.new_buyer_with("old-enough", old);
    let p = line_params(&env, &b, ccd(10), 2);
    env.open_line_with(&b, &p).expect("T0 age met");
    // The same identity is too young for T1 (90 days).
    let b2 = Buyer { token: env.register_agent(&b.owner), ..b.clone() };
    let terms = env.terms(&b2, ccd(10), 3);
    let att = env.attestation(&terms, 1, h(b"subject"));
    let attestor = env.attestor.clone();
    let p = env.open_line_params(&b2, terms, att, &attestor);
    expect_err(env.open_line_with(&b2, &p), Error::PolicyAge);
}

#[test]
fn unknown_seller_7317() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let unregistered = w.env.new_seller_party("unregistered");
    let ag = w.env.agreement(w.line_id, &unregistered, ccd(10), 1, 1);
    let p = w.env.open_tab_params(&b, &unregistered, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::UnknownSeller);
}

#[test]
fn seller_policy_7318() {
    let mut w = World::new();
    let b = w.buyer.clone();
    // Malformed policies are refused at registration.
    let s = w.env.new_seller_party("picky");
    for bad in [
        SellerPolicy { min_cycle_ms: 0, ..default_policy() },
        SellerPolicy { min_cycle_ms: DAY, max_cycle_ms: HOUR, ..default_policy() },
        SellerPolicy { min_buyer_tier: 3, ..default_policy() },
        SellerPolicy { admit_badge_invalid: 2, ..default_policy() },
    ] {
        expect_err(w.env.register_seller(&s, &bad), Error::SellerPolicy);
    }
    // A T0 buyer at a seller that wants T1.
    w.env.register_seller(&s, &SellerPolicy { min_buyer_tier: 1, ..default_policy() }).unwrap();
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 1);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::SellerPolicy);
    // A k=0 buyer at a seller that wants k >= 1.
    w.env.register_seller(&s, &SellerPolicy { min_buyer_k: 1, ..default_policy() }).unwrap();
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 2);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::SellerPolicy);
}

#[test]
fn daily_budget_7319() {
    let mut env = Env::new();
    let b = env.new_buyer("buyer");
    let s = env.new_seller_party("seller");
    env.register_seller(&s, &SellerPolicy { max_new_tabs_per_day: 1, ..default_policy() }).unwrap();
    let line_id = env.open_line(&b, ccd(100));
    env.open_tab(&b, &s, line_id, ccd(10), 1);
    let ag = env.agreement(line_id, &s, ccd(10), 1, 4321);
    let p = env.open_tab_params(&b, &s, ag);
    expect_err(env.open_tab_with(b.wallet.addr, &p), Error::DailyBudget);
}

#[test]
fn over_limit_7320() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    // Line above the T0 cap (500 CCD, 400 already open).
    let b2 = Buyer { token: w.env.register_agent(&b.owner), ..b.clone() };
    let p = line_params(&w.env, &b2, ccd(101), 1);
    expect_err(w.env.open_line_with(&b2, &p), Error::OverLimit);
    // Tab above per_seller_max (200).
    let ag = w.env.agreement(w.line_id, &s, ccd(201), 1, 1);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::OverLimit);
    // Tab above the seller's max_tab_limit (150 here).
    w.env.register_seller(&s, &SellerPolicy { max_tab_limit: ccd(150), ..default_policy() }).unwrap();
    let ag = w.env.agreement(w.line_id, &s, ccd(151), 1, 2);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::OverLimit);
    // A zero limit.
    let ag = w.env.agreement(w.line_id, &s, Amount::zero(), 1, 5);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::OverLimit);
    // per_seller_max (200) counts all of one seller's open tabs: 150 + 51 > 200.
    w.open_tab(ccd(150), 1);
    let ag = w.env.agreement(w.line_id, &s, ccd(51), 1, 6);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::OverLimit);
    w.open_tab(ccd(50), 1);
    // Tab above the line's headroom (400 - 150 - 50 - 150 = 50).
    let s2 = w.env.new_seller("seller2");
    let s3 = w.env.new_seller("seller3");
    w.env.open_tab(&b, &s2, w.line_id, ccd(150), 1);
    let ag = w.env.agreement(w.line_id, &s3, ccd(51), 1, 3);
    let p = w.env.open_tab_params(&b, &s3, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::OverLimit);
    w.env.open_tab(&b, &s3, w.line_id, ccd(50), 1);
    // A zero line limit.
    let b3 = Buyer { token: w.env.register_agent(&b.owner), ..b.clone() };
    let p = line_params(&w.env, &b3, Amount::zero(), 2);
    expect_err(w.env.open_line_with(&b3, &p), Error::OverLimit);
}

#[test]
fn cycle_out_of_range_7321() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    // Below the seller's minimum cycle (1 min).
    let mut ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 1);
    ag.cycle_ms = MINUTE - 1;
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::CycleOutOfRange);
    // Above the line's max_cycle_ms (1 day) though within the seller policy.
    let mut ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 2);
    ag.cycle_ms = DAY + 1;
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::CycleOutOfRange);
    // A grace period longer than the cycle.
    let mut ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 4);
    ag.grace_ms = ag.cycle_ms + 1;
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::CycleOutOfRange);
    // settleTab naming a cycle that has not started.
    let tab_id = w.open_tab(ccd(10), 1);
    let opened = w.env.now();
    let close = w.env.close_voucher(tab_id, 1, vec![lane(0, 1, ccd(1))], ccd(1));
    let p = w.env.settle_params(&b, close, None);
    expect_err(w.env.settle(b.wallet.addr, &p, ccd(1)), Error::CycleOutOfRange);
    // settleTab naming a cycle older than the previous one (cycle 0 in cycle 2).
    w.env.advance(2 * HOUR);
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 1, ccd(1))], ccd(1));
    let p = w.env.settle_params(&b, close, None);
    expect_err(w.env.settle(b.wallet.addr, &p, ccd(1)), Error::CycleOutOfRange);
    // settleTab naming a cycle before the last settled one.
    let close = w.env.close_voucher(tab_id, 2, vec![lane(0, 1, ccd(1))], ccd(1));
    let p = w.env.settle_params(&b, close, None);
    w.env.settle(b.wallet.addr, &p, ccd(1)).expect("cycle 2");
    let close = w.env.close_voucher(tab_id, 1, vec![lane(0, 2, ccd(2))], ccd(2));
    let p = w.env.settle_params(&b, close, None);
    expect_err(w.env.settle(b.wallet.addr, &p, ccd(1)), Error::CycleOutOfRange);
    // A default report whose voucher was issued after the reported cycle ended.
    let v = w.env.voucher(&b, tab_id, 0, 3, ccd(5), w.env.now());
    w.env.advance(DAY);
    let r = w.env.report_params(tab_id, 0, vec![v], None);
    expect_err(w.env.report(s.owner.addr, &r), Error::CycleOutOfRange);
    // ... or before the tab was opened.
    let v = w.env.voucher(&b, tab_id, 0, 3, ccd(5), opened - 1);
    let r = w.env.report_params(tab_id, 0, vec![v], None);
    expect_err(w.env.report(s.owner.addr, &r), Error::CycleOutOfRange);
    // init and setParams refuse windows outside their bounds.
    let mut cfg = test_config(&w.env);
    cfg.settle_window_ms = 0;
    assert_eq!(w.env.init_bureau(&cfg), Err(Error::CycleOutOfRange.code()));
    let mut cfg = test_config(&w.env);
    cfg.flag_ttl_ms = u64::MAX;
    assert_eq!(w.env.init_bureau(&cfg), Err(Error::CycleOutOfRange.code()));
}

#[test]
fn lane_out_of_range_7322() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    for max_lanes in [0u16, 17] {
        let ag = w.env.agreement(w.line_id, &s, ccd(10), max_lanes, max_lanes as u64 + 100);
        let p = w.env.open_tab_params(&b, &s, ag);
        expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::LaneOutOfRange);
    }
    let tab_id = w.open_tab(ccd(10), 4);
    let close = w.env.close_voucher(tab_id, 0, vec![lane(4, 1, ccd(1))], ccd(1));
    let p = w.env.settle_params(&b, close, None);
    expect_err(w.env.settle(b.wallet.addr, &p, ccd(1)), Error::LaneOutOfRange);
    // init refuses a configuration with more than 16 lanes.
    let mut cfg = test_config(&w.env);
    cfg.max_lanes = 17;
    assert_eq!(w.env.init_bureau(&cfg), Err(Error::LaneOutOfRange.code()));
}

#[test]
fn lane_regressed_7323_total_mismatch_7324_amount_mismatch_7325() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let tab_id = w.open_tab(ccd(100), 2);
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 5, ccd(10))], ccd(10));
    let p = w.env.settle_params(&b, close, None);
    w.env.settle(b.wallet.addr, &p, ccd(10)).unwrap();
    // A lower seq than recorded.
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 4, ccd(11))], ccd(11));
    let p = w.env.settle_params(&b, close, None);
    expect_err(w.env.settle(b.wallet.addr, &p, ccd(1)), Error::LaneRegressed);
    // A lower charged_cumulative than recorded.
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 6, ccd(9))], ccd(9));
    let p = w.env.settle_params(&b, close, None);
    expect_err(w.env.settle(b.wallet.addr, &p, Amount::zero()), Error::LaneRegressed);
    // Total that omits the recorded lane 0.
    let close = w.env.close_voucher(tab_id, 0, vec![lane(1, 1, ccd(3))], ccd(3));
    let p = w.env.settle_params(&b, close, None);
    expect_err(w.env.settle(b.wallet.addr, &p, ccd(3)), Error::TotalMismatch);
    // Attached amount different from total - settled.
    let close = w.env.close_voucher(tab_id, 0, vec![lane(1, 1, ccd(3))], ccd(13));
    let p = w.env.settle_params(&b, close, None);
    expect_err(w.env.settle(b.wallet.addr, &p, ccd(13)), Error::AmountMismatch);
    expect_err(w.env.settle(b.wallet.addr, &p, ccd(2)), Error::AmountMismatch);
    // Nothing due.
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 6, ccd(10))], ccd(10));
    let p = w.env.settle_params(&b, close, None);
    expect_err(w.env.settle(b.wallet.addr, &p, Amount::zero()), Error::AmountMismatch);
}

#[test]
fn too_early_7326_no_debt_7327_tab_not_active_7328() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    let tab_id = w.open_tab(ccd(100), 1);
    let v = w.env.voucher(&b, tab_id, 0, 3, ccd(5), w.env.now());
    let r = w.env.report_params(tab_id, 0, vec![v.clone()], None);
    expect_err(w.env.report(s.owner.addr, &r), Error::TooEarly);
    // Fully settled: no debt.
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 2, ccd(5))], ccd(5));
    let p = w.env.settle_params(&b, close, None);
    w.env.settle(b.wallet.addr, &p, ccd(5)).unwrap();
    w.env.advance(2 * HOUR);
    expect_err(w.env.report(s.owner.addr, &r), Error::NoDebt);
    // No vouchers at all proves nothing.
    let r0 = w.env.report_params(tab_id, 0, vec![], None);
    expect_err(w.env.report(s.owner.addr, &r0), Error::NoDebt);
    // Closed tab: no report, no settlement.
    w.env.bureau_call(s.owner.addr, "closeTab", &tab_id, Amount::zero()).unwrap();
    expect_err(w.env.report(s.owner.addr, &r), Error::TabNotActive);
    expect_err(w.env.bureau_call(s.owner.addr, "closeTab", &tab_id, Amount::zero()), Error::TabNotActive);
}

#[test]
fn line_not_active_7329() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    let line_id = w.line_id;
    w.env.bureau_call(b.owner.addr, "closeLine", &line_id, Amount::zero()).unwrap();
    let ag = w.env.agreement(line_id, &s, ccd(10), 1, 1);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::LineNotActive);
    expect_err(w.env.bureau_call(b.owner.addr, "closeLine", &line_id, Amount::zero()), Error::LineNotActive);
}

#[test]
fn non_zero_amount_7330() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    let b2 = Buyer { token: w.env.register_agent(&b.owner), ..b.clone() };
    let p = line_params(&w.env, &b2, ccd(10), 1);
    expect_err(w.env.bureau_call(b2.owner.addr, "openLine", &p, ccd(1)), Error::NonZeroAmount);
    let rp = RegisterSellerParams {
        seller_token: AgentTokenId(s.token),
        session_key: s.session_id.clone(),
        policy: default_policy(),
    };
    expect_err(w.env.bureau_call(s.owner.addr, "registerSeller", &rp, Amount::from_micro_ccd(1)), Error::NonZeroAmount);
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 1);
    let tp = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.bureau_call(b.wallet.addr, "openTab", &tp, ccd(5)), Error::NonZeroAmount);
    let tab_id = w.open_tab(ccd(10), 1);
    expect_err(w.env.bureau_call(s.owner.addr, "closeTab", &tab_id, ccd(1)), Error::NonZeroAmount);
    let v = w.env.voucher(&b, tab_id, 0, 2, ccd(1), w.env.now());
    w.env.advance(2 * HOUR);
    let r = w.env.report_params(tab_id, 0, vec![v], None);
    expect_err(w.env.bureau_call(s.owner.addr, "reportDefault", &r, ccd(1)), Error::NonZeroAmount);
    expect_err(
        w.env.bureau_call(w.env.admin.addr, "repinRegistry", &RepinParams { cis8004_module: ZERO_HASH, cis8_module: ZERO_HASH }, ccd(1)),
        Error::NonZeroAmount,
    );
    // init with CCD attached.
    let cfg = test_config(&w.env);
    assert_eq!(w.env.init_bureau_with_amount(&cfg, ccd(1)), Err(Error::NonZeroAmount.code()));
}

#[test]
fn same_owner_7332() {
    let mut env = Env::new();
    let b = env.new_buyer("selfdealer");
    // The buyer's owner also owns a registered seller agent.
    let wallet = env.party("selfdealer-seller-wallet");
    let token = env.register_agent(&b.owner);
    env.set_agent_wallet(token, &b.owner, &wallet).unwrap();
    let key = signing_key("session:selfdealer-seller");
    let sid = env.bind_session_key(&b.owner, &key);
    let s = SellerParty { owner: b.owner.clone(), wallet, token, session: key, session_id: sid };
    env.register_seller(&s, &default_policy()).unwrap();
    let line_id = env.open_line(&b, ccd(100));
    let ag = env.agreement(line_id, &s, ccd(10), 1, 1);
    let p = env.open_tab_params(&b, &s, ag);
    expect_err(env.open_tab_with(b.wallet.addr, &p), Error::SameOwner);
    // Another owner's seller agent that pays into the buyer's agent wallet.
    let other = env.new_seller_party("pays-the-buyer");
    env.set_agent_wallet(other.token, &other.owner, &b.wallet).unwrap();
    let other = SellerParty { wallet: b.wallet.clone(), ..other };
    env.register_seller(&other, &default_policy()).unwrap();
    let ag = env.agreement(line_id, &other, ccd(10), 1, 2);
    let p = env.open_tab_params(&b, &other, ag);
    expect_err(env.open_tab_with(b.wallet.addr, &p), Error::SameOwner);
    // A seller agent owned by the buyer's agent-wallet account.
    let token = env.register_agent(&b.wallet);
    let w2 = env.party("buyer-wallet-seller-wallet");
    env.set_agent_wallet(token, &b.wallet, &w2).unwrap();
    let key = signing_key("session:buyer-wallet-seller");
    let sid = env.bind_session_key(&b.wallet, &key);
    let by_wallet = SellerParty { owner: b.wallet.clone(), wallet: w2, token, session: key, session_id: sid };
    env.register_seller(&by_wallet, &default_policy()).unwrap();
    let ag = env.agreement(line_id, &by_wallet, ccd(10), 1, 3);
    let p = env.open_tab_params(&b, &by_wallet, ag);
    expect_err(env.open_tab_with(b.wallet.addr, &p), Error::SameOwner);
}

#[test]
fn not_found_7333() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    let ag = w.env.agreement(999, &s, ccd(10), 1, 1);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::NotFound);
    let close = w.env.close_voucher(999, 0, vec![lane(0, 1, ccd(1))], ccd(1));
    let p = w.env.settle_params(&b, close, None);
    expect_err(w.env.settle(b.wallet.addr, &p, ccd(1)), Error::NotFound);
    expect_err(w.env.bureau_call(b.owner.addr, "closeTab", &999u64, Amount::zero()), Error::NotFound);
    expect_err(w.env.bureau_call(b.owner.addr, "closeLine", &999u64, Amount::zero()), Error::NotFound);
    let r = ReportDefaultParams { tab_id: 999, cycle: 0, vouchers: vec![], report_sig: None };
    expect_err(w.env.report(s.owner.addr, &r), Error::NotFound);
}

#[test]
fn overflow_7334() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let tab_id = w.open_tab(ccd(10), 2);
    let half = Amount::from_micro_ccd(u64::MAX / 2 + 1);
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 1, half), lane(1, 1, half)], Amount::zero());
    let p = w.env.settle_params(&b, close, None);
    expect_err(w.env.settle(b.wallet.addr, &p, ccd(1)), Error::Overflow);
}

#[test]
fn wallet_changed_7335() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    // The agreement names a wallet other than the seller's snapshot.
    let mut ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 1);
    ag.seller_wallet = s.owner.addr;
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::WalletChanged);
    // The seller rotated its registry wallet after registering.
    let w2 = w.env.party("seller-wallet-2");
    w.env.set_agent_wallet(s.token, &s.owner, &w2).unwrap();
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 2);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::WalletChanged);
}

#[test]
fn flagged_7316() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    let tab_id = w.open_tab(ccd(10), 1);
    let v = w.env.voucher(&b, tab_id, 0, 2, ccd(3), w.env.now());
    w.env.advance(2 * HOUR);
    w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v], None)).unwrap();
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, 9);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::Flagged);
    let b2 = Buyer { token: w.env.register_agent(&b.owner), ..b.clone() };
    let p = line_params(&w.env, &b2, ccd(10), 1);
    expect_err(w.env.open_line_with(&b2, &p), Error::Flagged);
    // The flag stops affecting decisions after the TTL (1 day), even uncured.
    w.env.advance(DAY);
    let p = line_params(&w.env, &b2, ccd(10), 2);
    w.env.open_line_with(&b2, &p).expect("flag expired");
}
