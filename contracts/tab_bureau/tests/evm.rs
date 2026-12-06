//! EVM session keys (spec §1.2, §2.0): a line pinned to an `eip155` /
//! `secp256k1-compressed` key bound in the live CIS-8 module, its tabs,
//! settlements and default reports with EIP-191 `personal_sign` signatures,
//! and the negatives: a wrong scheme or key form, a high-S signature, a
//! 65-byte signature, a key that is not bound or was displaced or revoked,
//! an ed25519 signature on an EVM line and the reverse.
mod common;
use common::{evm::*, *};
use concordium_std::{to_bytes, Amount, SignatureEd25519};
use tab_bureau::{messages::*, registry::parse_owner_of_key, types::nogo, *};

fn seller_policy() -> SellerPolicy {
    default_policy()
}

/// An env with an EVM buyer (line 0, T0, 400 CCD) and an ed25519 seller.
struct EvmWorld {
    env: Env,
    buyer: EvmBuyer,
    seller: SellerParty,
    line_id: u64,
}

impl EvmWorld {
    fn new() -> Self {
        let mut env = Env::new();
        let buyer = env.new_evm_buyer("evm-buyer");
        let seller = env.new_seller("seller");
        let line_id = env.open_evm_line(&buyer, ccd(400));
        EvmWorld {
            env,
            buyer,
            seller,
            line_id,
        }
    }

    fn open_tab(&mut self, limit: Amount, max_lanes: u16) -> u64 {
        let (signer, wallet, s, l) = (self.buyer.signer(), self.buyer.wallet.addr, self.seller.clone(), self.line_id);
        self.env.open_tab_by(&signer, wallet, &s, l, limit, max_lanes)
    }
}

/// openLine params pinning `id` (with the matching `session_key_hash`).
fn open_line_params_for(env: &Env, b: &EvmBuyer, id: &ExternalKeyId, nonce: u64) -> OpenLineParams {
    let mut buyer = b.as_buyer();
    buyer.session_id = id.clone();
    let terms = env.terms(&buyer, ccd(100), nonce);
    let att = env.attestation(&terms, 0, ZERO_HASH);
    let attestor = env.attestor.clone();
    env.open_line_params(&buyer, terms, att, &attestor)
}

// ---------------------------------------------------------------------------
// The full flow

#[test]
fn evm_line_open_tab_settle_report_cure_close() {
    let mut w = EvmWorld::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let signer = b.signer();

    // The live CIS-8 module answers ownerOfKey with the compressed key id the
    // line pins, Active and owned by the buyer owner.
    let reg = parse_owner_of_key(&w.env.owner_of_key_raw(&b.session_id), &to_bytes(&b.session_id))
        .expect("strict parse")
        .expect("registered");
    assert!(reg.active && reg.key_matches);
    assert_eq!(reg.owner, b.owner.addr);

    // openLine pinned the EVM key id exactly.
    let line = w.env.line(w.line_id);
    assert_eq!(line.session_key, b.session_id);
    assert_eq!(line.session_key.namespace, BASE_SEPOLIA);
    assert_eq!(line.session_key.key_type, KEY_TYPE_SECP256K1_COMPRESSED);
    assert_eq!(line.session_key.public_key, b.key.pk33.to_vec());
    assert_eq!(line.session_key.buyer_session_key(), Some(SessionKey::Secp256k1(concordium_std::PublicKeyEcdsaSecp256k1(b.key.pk33))));

    // openTab: TabAgreementV1 signed EIP-191 by the EVM key, ed25519 by the seller.
    let tab = w.open_tab(ccd(190), 16);
    assert_eq!(w.env.check_spend(tab, ccd(1)), SpendDecision::Go);

    // settleTab: a 16-lane EVM close with the seller's CloseAck earns a step.
    let lanes: Vec<LaneState> = (0..16u16).map(|l| lane(l, 10, ccd(10))).collect();
    let close = w.env.close_voucher(tab, 0, lanes, ccd(160));
    let p = w.env.settle_params_by(&signer, close, Some(&s.session));
    let before = w.env.chain.account_balance(s.wallet.addr).unwrap().total;
    let res = w.env.settle(b.wallet.addr, &p, ccd(160)).expect("settleTab");
    assert_eq!(
        bureau_events(&res, w.env.bureau),
        vec![
            Event::TabSettled { tab_id: tab, cycle: 0, on_time: 1, acked: 1 },
            Event::CapStepped { line_id: w.line_id, k: 1 },
        ]
    );
    assert_eq!(w.env.chain.account_balance(s.wallet.addr).unwrap().total, before + ccd(160));
    let key = StandingKey::Account(b.owner.addr);
    assert_eq!(w.env.standing(key).k, 1);
    assert_eq!(w.env.standing(key).on_time_cycles, 1);

    // A second tab, two EVM vouchers, no payment: a relay reports the default
    // with the seller's ReportV1 signature.
    let tab2 = w.open_tab(ccd(10), 2);
    let t = w.env.now();
    let vouchers = vec![
        w.env.voucher_by(&signer, tab2, 0, 3, ccd(2), t),
        w.env.voucher_by(&signer, tab2, 1, 2, ccd(1), t),
    ];
    w.env.advance(HOUR + 20 * MINUTE);
    let relay = w.env.party("relay");
    let p = w.env.report_params(tab2, 0, vouchers.clone(), Some(&s.session));
    let res = w.env.report(relay.addr, &p).expect("reportDefault from EVM vouchers");
    assert_eq!(
        bureau_events(&res, w.env.bureau),
        vec![Event::DefaultReported { tab_id: tab2, evidence_hash: h(&vouchers_bytes(&vouchers)) }]
    );
    let t2 = w.env.tab(tab2);
    assert_eq!(t2.status, TabStatus::Defaulted);
    assert_eq!(t2.reported_total, ccd(3));
    let st = w.env.standing(key);
    assert_eq!((st.open_defaults, st.defaults_total, st.k), (1, 1, 0));
    assert_eq!(w.env.check_spend(tab, ccd(161)), SpendDecision::NoGo(nogo::OWNER_DEFAULTED));

    // The seller owner can also report more evidence directly (16-lane tab).
    let more: Vec<SignedVoucher> = (0..16u16).map(|l| w.env.voucher_by(&signer, tab, l, 11, ccd(11), t)).collect();
    let p = w.env.report_params(tab, 0, more, None);
    w.env.report(s.owner.addr, &p).expect("reportDefault, 16 EVM vouchers");
    assert_eq!(w.env.tab(tab).reported_total, ccd(176));
    assert_eq!(w.env.standing(key).open_defaults, 2);

    // Cure both with EVM closes.
    let close = w.env.close_voucher(tab2, 1, vec![lane(0, 3, ccd(2)), lane(1, 2, ccd(1))], ccd(3));
    let p = w.env.settle_params_by(&signer, close, None);
    let res = w.env.settle(b.wallet.addr, &p, ccd(3)).expect("cure tab2");
    assert!(bureau_events(&res, w.env.bureau).contains(&Event::DefaultCured { tab_id: tab2 }));
    let lanes: Vec<LaneState> = (0..16u16).map(|l| lane(l, 11, ccd(11))).collect();
    let close = w.env.close_voucher(tab, 1, lanes, ccd(176));
    let p = w.env.settle_params_by(&signer, close, Some(&s.session));
    let res = w.env.settle(b.wallet.addr, &p, ccd(16)).expect("cure tab");
    assert!(bureau_events(&res, w.env.bureau).contains(&Event::DefaultCured { tab_id: tab }));
    assert_eq!(w.env.standing(key).open_defaults, 0);
    assert_eq!(w.env.tab(tab).status, TabStatus::Active);

    // Close: the seller closes both tabs, the owner closes the line.
    for id in [tab, tab2] {
        w.env.bureau_call(s.owner.addr, "closeTab", &id, Amount::zero()).expect("closeTab");
        assert_eq!(w.env.tab(id).status, TabStatus::Closed);
    }
    let line_id = w.line_id;
    w.env.bureau_call(b.owner.addr, "closeLine", &line_id, Amount::zero()).expect("closeLine");
    assert_eq!(w.env.line(line_id).status, LineStatus::Closed);
    assert_eq!(w.env.standing(key).open_limits, Amount::zero());
}

#[test]
fn ed25519_and_evm_lines_side_by_side() {
    let mut env = Env::new();
    let ed = env.new_buyer("ed-buyer");
    let evm = env.new_evm_buyer("evm-buyer");
    let s = env.new_seller("seller");
    let ed_line = env.open_line(&ed, ccd(400));
    let evm_line = env.open_evm_line(&evm, ccd(400));
    let ed_tab = env.open_tab(&ed, &s, ed_line, ccd(50), 1);
    let evm_tab = env.open_tab_by(&evm.signer(), evm.wallet.addr, &s, evm_line, ccd(50), 1);
    let ed_signer = SessionSigner::Ed25519(ed.session.clone());
    for (tab, signer, payer) in [(ed_tab, ed_signer, ed.wallet.addr), (evm_tab, evm.signer(), evm.wallet.addr)] {
        let close = env.close_voucher(tab, 0, vec![lane(0, 1, ccd(5))], ccd(5));
        let p = env.settle_params_by(&signer, close, Some(&s.session));
        let res = env.settle(payer, &p, ccd(5)).expect("settle");
        assert_eq!(bureau_events(&res, env.bureau)[0], Event::TabSettled { tab_id: tab, cycle: 0, on_time: 1, acked: 1 });
    }
}

#[test]
fn the_chain_id_plays_no_role_in_verification() {
    // Any eip155 chain id with 1 to 32 digits and no leading zero.
    for (i, namespace) in ["eip155:1", "eip155:8453", "eip155:12345678901234567890123456789012"].into_iter().enumerate() {
        let mut env = Env::new();
        let s = env.new_seller("seller");
        let owner = env.party("owner");
        let wallet = env.party("wallet");
        let token = env.register_agent(&owner);
        env.set_agent_wallet(token, &owner, &wallet).expect("wallet");
        let key = EvmKey::from_label(&format!("chain-{i}"));
        let session_id = env.bind_evm_key(&owner, &key, namespace).expect("bind");
        let b = EvmBuyer { owner, wallet, token, key, session_id };
        let line_id = env.open_evm_line(&b, ccd(100));
        let tab = env.open_tab_by(&b.signer(), b.wallet.addr, &s, line_id, ccd(10), 1);
        let close = env.close_voucher(tab, 0, vec![lane(0, 1, ccd(1))], ccd(1));
        let p = env.settle_params_by(&b.signer(), close, None);
        env.settle(b.wallet.addr, &p, ccd(1)).expect(namespace);
    }
}

#[test]
fn a_65_byte_personal_sign_output_works_once_v_is_dropped() {
    let mut w = EvmWorld::new();
    let s = w.seller.clone();
    w.env.nonce_counter += 1;
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, w.env.nonce_counter);
    let bytes = ag.signing_bytes();
    let sig65 = w.buyer.key.sign_eip191_65(&bytes);
    assert!(sig65[64] == 27 || sig65[64] == 28);
    let p = OpenTabParams {
        agreement: ag,
        buyer_sig: SignatureEd25519(sig65[..64].try_into().unwrap()),
        seller_sig: sign(&s.session, &bytes),
    };
    w.env.open_tab_with(w.buyer.wallet.addr, &p).expect("openTab with r‖s of a 65-byte signature");
}

// ---------------------------------------------------------------------------
// Negatives: the pinned key

#[test]
fn only_eip155_secp256k1_compressed_33_byte_keys_are_evm_session_keys() {
    let mut env = Env::new();
    let b = env.new_evm_buyer("evm-buyer");
    let pk33 = b.key.pk33.to_vec();
    let id = |ns: &str, kt: &str, pk: Vec<u8>| ExternalKeyId { namespace: ns.into(), key_type: kt.into(), public_key: pk };

    // Forms that CIS-8 binds but a line must not pin.
    let uncompressed = b.key.uncompressed_key_id(BASE_SEPOLIA);
    let ccdtab_ns = id(SESSION_NAMESPACE, KEY_TYPE_SECP256K1_COMPRESSED, pk33.clone());
    env.bind_evm_key_id(&b.owner, &b.key, &ccdtab_ns).expect("CIS-8 binds an EVM key under any namespace");
    let mut wrong_prefix = pk33.clone();
    wrong_prefix[0] = 0x04;

    let cases = vec![
        ("uncompressed 65-byte key", uncompressed),
        ("ccdtab:session-v1 namespace", ccdtab_ns),
        ("eip155:0", id("eip155:0", KEY_TYPE_SECP256K1_COMPRESSED, pk33.clone())),
        ("leading zero", id("eip155:084532", KEY_TYPE_SECP256K1_COMPRESSED, pk33.clone())),
        ("no chain id", id("eip155:", KEY_TYPE_SECP256K1_COMPRESSED, pk33.clone())),
        ("non-digit chain id", id("eip155:8453a", KEY_TYPE_SECP256K1_COMPRESSED, pk33.clone())),
        ("33-digit chain id", id(&format!("eip155:{}", "1".repeat(33)), KEY_TYPE_SECP256K1_COMPRESSED, pk33.clone())),
        ("upper-case namespace", id("EIP155:84532", KEY_TYPE_SECP256K1_COMPRESSED, pk33.clone())),
        ("key type secp256k1", id(BASE_SEPOLIA, "secp256k1", pk33.clone())),
        ("ed25519 key type under eip155", id(BASE_SEPOLIA, KEY_TYPE_ED25519, pk33[1..].to_vec())),
        ("prefix 04", id(BASE_SEPOLIA, KEY_TYPE_SECP256K1_COMPRESSED, wrong_prefix)),
        ("32-byte key", id(BASE_SEPOLIA, KEY_TYPE_SECP256K1_COMPRESSED, pk33[1..].to_vec())),
        ("34-byte key", id(BASE_SEPOLIA, KEY_TYPE_SECP256K1_COMPRESSED, [pk33.clone(), vec![0]].concat())),
    ];
    for (i, (label, bad)) in cases.into_iter().enumerate() {
        assert_eq!(bad.buyer_session_key(), None, "{label}");
        let p = open_line_params_for(&env, &b, &bad, 1000 + i as u64);
        let res = env.open_line_with(&b.as_buyer(), &p);
        match res {
            Ok(_) => panic!("{label}: openLine accepted"),
            Err(e) => assert_eq!(e.reject_code(), Some(Error::KeyNotBound.code()), "{label}"),
        }
    }
    // The compressed form under eip155:84532 is accepted.
    let p = open_line_params_for(&env, &b, &b.session_id, 2000);
    env.open_line_with(&b.as_buyer(), &p).expect("compressed id");
}

#[test]
fn an_evm_key_that_is_not_bound_opens_no_line() {
    let mut env = Env::new();
    let b = env.new_evm_buyer("evm-buyer");
    // A second EVM key nobody registered.
    let unbound = EvmKey::from_label("never-bound");
    let p = open_line_params_for(&env, &b, &unbound.key_id(BASE_SEPOLIA), 1);
    expect_err(env.open_line_with(&b.as_buyer(), &p), Error::KeyNotBound);
    // The buyer's own key, but under another chain (bindings are per namespace).
    let p = open_line_params_for(&env, &b, &b.key.key_id("eip155:8453"), 2);
    expect_err(env.open_line_with(&b.as_buyer(), &p), Error::KeyNotBound);
    // A key bound by another account.
    let stranger = env.party("stranger");
    let theirs = EvmKey::from_label("theirs");
    let id = env.bind_evm_key(&stranger, &theirs, BASE_SEPOLIA).expect("bind");
    let p = open_line_params_for(&env, &b, &id, 3);
    expect_err(env.open_line_with(&b.as_buyer(), &p), Error::KeyNotBound);
}

#[test]
fn a_line_pins_the_compressed_id_even_when_the_key_was_bound_uncompressed() {
    let mut env = Env::new();
    let owner = env.party("owner");
    let wallet = env.party("wallet");
    let token = env.register_agent(&owner);
    env.set_agent_wallet(token, &owner, &wallet).expect("wallet");
    let key = EvmKey::from_label("bound-uncompressed");
    env.bind_evm_key_id(&owner, &key, &key.uncompressed_key_id(BASE_SEPOLIA)).expect("bind uncompressed");
    let compressed = key.key_id(BASE_SEPOLIA);
    let b = EvmBuyer { owner, wallet, token, key, session_id: compressed };
    let s = env.new_seller("seller");
    let line_id = env.open_evm_line(&b, ccd(100));
    let tab = env.open_tab_by(&b.signer(), b.wallet.addr, &s, line_id, ccd(10), 1);
    assert_eq!(env.check_spend(tab, ccd(1)), SpendDecision::Go);
}

#[test]
fn a_displaced_evm_key_opens_no_tab_but_its_signatures_stay_evidence() {
    let mut w = EvmWorld::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let tab = w.open_tab(ccd(20), 1);
    let t = w.env.now();
    let voucher = w.env.voucher_by(&b.signer(), tab, 0, 2, ccd(4), t);

    // Another account registers the same key id: CIS-8 displaces the owner.
    let thief = w.env.party("thief");
    w.env.bind_evm_key(&thief, &b.key, BASE_SEPOLIA).expect("displacement");
    let reg = parse_owner_of_key(&w.env.owner_of_key_raw(&b.session_id), &to_bytes(&b.session_id)).unwrap().unwrap();
    assert_eq!(reg.owner, thief.addr);

    assert_eq!(w.env.check_spend(tab, ccd(1)), SpendDecision::NoGo(nogo::KEY_REVOKED_OR_DISPLACED));
    w.env.nonce_counter += 1;
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, w.env.nonce_counter);
    let p = w.env.open_tab_params_by(&b.signer(), &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::KeyNotBound);
    // A new line cannot pin it either.
    let p = open_line_params_for(&w.env, &b, &b.session_id, 77);
    expect_err(w.env.open_line_with(&b.as_buyer(), &p), Error::KeyNotBound);

    // What the key signed while it was bound still settles and still proves a default.
    w.env.advance(HOUR + 20 * MINUTE);
    let p = w.env.report_params(tab, 0, vec![voucher], None);
    w.env.report(s.owner.addr, &p).expect("report from vouchers of a displaced key");
    let close = w.env.close_voucher(tab, 1, vec![lane(0, 2, ccd(4))], ccd(4));
    let p = w.env.settle_params_by(&b.signer(), close, None);
    w.env.settle(b.wallet.addr, &p, ccd(4)).expect("cure");
}

#[test]
fn a_revoked_evm_key_opens_no_tab() {
    let mut w = EvmWorld::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let tab = w.open_tab(ccd(20), 1);
    w.env.revoke_key(&b.owner, &b.session_id);
    assert_eq!(w.env.check_spend(tab, ccd(1)), SpendDecision::NoGo(nogo::KEY_REVOKED_OR_DISPLACED));
    w.env.nonce_counter += 1;
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 1, w.env.nonce_counter);
    let p = w.env.open_tab_params_by(&b.signer(), &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::KeyNotBound);
}

#[test]
fn seller_session_keys_stay_ed25519() {
    let mut env = Env::new();
    let owner = env.party("seller-owner");
    let wallet = env.party("seller-wallet");
    let token = env.register_agent(&owner);
    env.set_agent_wallet(token, &owner, &wallet).expect("wallet");
    let key = EvmKey::from_label("seller-evm");
    let id = env.bind_evm_key(&owner, &key, BASE_SEPOLIA).expect("bind");
    let p = RegisterSellerParams { seller_token: AgentTokenId(token), session_key: id, policy: seller_policy() };
    expect_err(env.bureau_call(owner.addr, "registerSeller", &p, Amount::zero()), Error::KeyNotBound);
}

// ---------------------------------------------------------------------------
// Negatives: the signature

/// The three buyer-signed messages, each with a signature from `make` in place
/// of the right one, must fail with `BadSignature` (`ParseParams` for raw
/// parameter bytes).
struct Targets {
    tab: u64,
}

fn agreement_for(w: &mut EvmWorld) -> TabAgreement {
    w.env.nonce_counter += 1;
    let s = w.seller.clone();
    w.env.agreement(w.line_id, &s, ccd(10), 1, w.env.nonce_counter)
}

fn setup_targets(w: &mut EvmWorld) -> Targets {
    let tab = w.open_tab(ccd(20), 2);
    Targets { tab }
}

/// openTab, settleTab and reportDefault on `w`'s line with the buyer signature
/// replaced by `forge(bytes)`; each must fail with `err`.
fn refuse_all(w: &mut EvmWorld, t: &Targets, label: &str, forge: &dyn Fn(&[u8]) -> SignatureEd25519) {
    let s = w.seller.clone();
    let payer = w.buyer.wallet.addr;
    // openTab
    let ag = agreement_for(w);
    let bytes = ag.signing_bytes();
    let p = OpenTabParams { agreement: ag, buyer_sig: forge(&bytes), seller_sig: sign(&s.session, &bytes) };
    match w.env.open_tab_with(payer, &p) {
        Ok(_) => panic!("{label}: openTab accepted"),
        Err(e) => assert_eq!(e.reject_code(), Some(Error::BadSignature.code()), "{label}: openTab"),
    }
    // settleTab
    let close = w.env.close_voucher(t.tab, 0, vec![lane(0, 1, ccd(1))], ccd(1));
    let bytes = close.signing_bytes();
    let p = SettleTabParams { close, buyer_sig: forge(&bytes), ack_sig: None };
    match w.env.settle(payer, &p, ccd(1)) {
        Ok(_) => panic!("{label}: settleTab accepted"),
        Err(e) => assert_eq!(e.reject_code(), Some(Error::BadSignature.code()), "{label}: settleTab"),
    }
    // reportDefault: one good EVM voucher and one forged one.
    let now = w.env.now();
    let good = w.env.voucher_by(&w.buyer.signer(), t.tab, 0, 2, ccd(2), now);
    let mut bad = w.env.voucher_by(&w.buyer.signer(), t.tab, 1, 2, ccd(2), now);
    bad.sig = forge(&bad.voucher.signing_bytes());
    let p = w.env.report_params(t.tab, 0, vec![good, bad], None);
    let saved = w.env.now();
    w.env.advance(HOUR + 20 * MINUTE);
    let res = w.env.report(s.owner.addr, &p);
    match res {
        Ok(_) => panic!("{label}: reportDefault accepted"),
        Err(e) => assert_eq!(e.reject_code(), Some(Error::BadSignature.code()), "{label}: reportDefault"),
    }
    // Time only moves forward in the test chain; later cases use later cycles,
    // so re-check that the tab is still Active and unsettled.
    assert!(w.env.now() > saved);
    assert_eq!(w.env.tab(t.tab).status, TabStatus::Active);
}

#[test]
fn high_s_signatures_are_refused() {
    let mut w = EvmWorld::new();
    let t = setup_targets(&mut w);
    let key = w.buyer.key.clone();
    // The high-S twin is a valid ECDSA signature: normalizing it gives the original.
    let m = b"any message";
    let mut sig = secp256k1::ecdsa::Signature::from_compact(&key.sign_eip191_high_s(m).0).unwrap();
    sig.normalize_s();
    assert_eq!(sig.serialize_compact(), key.sign_eip191(m).0);
    refuse_all(&mut w, &t, "high S", &|m| key.sign_eip191_high_s(m));
}

#[test]
fn signatures_of_another_construction_are_refused() {
    let key = EvmKey::from_label("session:evm-buyer");
    let other = EvmKey::from_label("someone-else");
    let ed = signing_key("an ed25519 key");
    type Forge = Box<dyn Fn(&[u8]) -> SignatureEd25519>;
    let cases: Vec<(&str, Forge)> = vec![
        // keccak256(m) with no EIP-191 prefix (eth_sign of a raw hash).
        ("raw keccak, no prefix", Box::new({ let k = key.clone(); move |m: &[u8]| SignatureEd25519(k.sign_digest(keccak256(m)).0) })),
        // SHA-256 of m, the protocol's message hash.
        ("sha256 digest", Box::new({ let k = key.clone(); move |m: &[u8]| SignatureEd25519(k.sign_digest(sha256(m)).0) })),
        // personal_sign of the 32-byte SHA-256 hash instead of the message bytes.
        ("personal_sign of H(m)", Box::new({ let k = key.clone(); move |m: &[u8]| k.sign_eip191(&sha256(m)) })),
        // Another EVM key.
        ("another EVM key", Box::new(move |m: &[u8]| other.sign_eip191(m))),
        // An ed25519 signature on the EVM line.
        ("ed25519 signature on an EVM line", Box::new(move |m: &[u8]| sign(&ed, m))),
        // The right signature with r and s swapped.
        ("r and s swapped", Box::new({ let k = key.clone(); move |m: &[u8]| {
            let s = k.sign_eip191(m).0;
            let mut out = [0u8; 64];
            out[..32].copy_from_slice(&s[32..]);
            out[32..].copy_from_slice(&s[..32]);
            SignatureEd25519(out)
        } })),
        // All zero.
        ("zero signature", Box::new(|_m: &[u8]| SignatureEd25519([0u8; 64]))),
    ];
    for (label, forge) in cases {
        let mut w = EvmWorld::new();
        assert_eq!(w.buyer.key.pk33, key.pk33, "the world's buyer key");
        let t = setup_targets(&mut w);
        refuse_all(&mut w, &t, label, forge.as_ref());
    }
}

#[test]
fn ed25519_signature_against_an_evm_line_is_refused() {
    let mut w = EvmWorld::new();
    let t = setup_targets(&mut w);
    // The same owner's ed25519 session key, bound in CIS-8: still not this line's key.
    let ed = signing_key("owner's ed25519 session key");
    let owner = w.buyer.owner.clone();
    w.env.bind_session_key(&owner, &ed);
    refuse_all(&mut w, &t, "ed25519 on EVM line", &|m| sign(&ed, m));
}

#[test]
fn evm_signature_against_an_ed25519_line_is_refused() {
    let mut env = Env::new();
    let b = env.new_buyer("ed-buyer");
    let s = env.new_seller("seller");
    let line_id = env.open_line(&b, ccd(400));
    let tab = env.open_tab(&b, &s, line_id, ccd(20), 2);
    // An EVM key the same owner bound: still not this line's key.
    let key = EvmKey::from_label("ed-buyer-evm");
    env.bind_evm_key(&b.owner, &key, BASE_SEPOLIA).expect("bind");
    let forge = |m: &[u8]| key.sign_eip191(m);

    env.nonce_counter += 1;
    let ag = env.agreement(line_id, &s, ccd(10), 1, env.nonce_counter);
    let bytes = ag.signing_bytes();
    let p = OpenTabParams { agreement: ag, buyer_sig: forge(&bytes), seller_sig: sign(&s.session, &bytes) };
    expect_err(env.open_tab_with(b.wallet.addr, &p), Error::BadSignature);

    let close = env.close_voucher(tab, 0, vec![lane(0, 1, ccd(1))], ccd(1));
    let bytes = close.signing_bytes();
    let p = SettleTabParams { close, buyer_sig: forge(&bytes), ack_sig: None };
    expect_err(env.settle(b.wallet.addr, &p, ccd(1)), Error::BadSignature);

    let t = env.now();
    let good = env.voucher(&b, tab, 0, 2, ccd(2), t);
    let mut bad = env.voucher(&b, tab, 1, 2, ccd(2), t);
    bad.sig = forge(&bad.voucher.signing_bytes());
    env.advance(HOUR + 20 * MINUTE);
    let p = env.report_params(tab, 0, vec![good.clone(), bad], None);
    expect_err(env.report(s.owner.addr, &p), Error::BadSignature);
    // The ed25519 voucher alone proves the default.
    let p = env.report_params(tab, 0, vec![good], None);
    env.report(s.owner.addr, &p).expect("ed25519 report");
}

#[test]
fn sixty_five_byte_signatures_are_refused() {
    let mut w = EvmWorld::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let tab = w.open_tab(ccd(20), 2);

    // openTab with the 65-byte r‖s‖v in the buyer_sig slot.
    let ag = agreement_for(&mut w);
    let bytes = ag.signing_bytes();
    let sig65 = b.key.sign_eip191_65(&bytes);
    let p = OpenTabParams { agreement: ag, buyer_sig: SignatureEd25519(sig65[..64].try_into().unwrap()), seller_sig: sign(&s.session, &bytes) };
    let raw = with_65_byte_sig(&p, &p.buyer_sig, sig65[64]);
    expect_err(w.env.bureau_call_raw(b.wallet.addr, "openTab", raw, Amount::zero()), Error::ParseParams);

    // settleTab.
    let close = w.env.close_voucher(tab, 0, vec![lane(0, 1, ccd(1))], ccd(1));
    let sig65 = b.key.sign_eip191_65(&close.signing_bytes());
    let p = SettleTabParams { close, buyer_sig: SignatureEd25519(sig65[..64].try_into().unwrap()), ack_sig: None };
    let raw = with_65_byte_sig(&p, &p.buyer_sig, sig65[64]);
    expect_err(w.env.bureau_call_raw(b.wallet.addr, "settleTab", raw, ccd(1)), Error::ParseParams);

    // reportDefault with one voucher carrying 65 bytes.
    let t = w.env.now();
    let v = w.env.voucher_by(&b.signer(), tab, 0, 2, ccd(2), t);
    let sig65 = b.key.sign_eip191_65(&v.voucher.signing_bytes());
    w.env.advance(HOUR + 20 * MINUTE);
    let p = w.env.report_params(tab, 0, vec![v.clone()], None);
    let raw = with_65_byte_sig(&p, &v.sig, sig65[64]);
    expect_err(w.env.bureau_call_raw(s.owner.addr, "reportDefault", raw, Amount::zero()), Error::ParseParams);

    // The 64-byte form of the very same signatures is accepted.
    w.env.report(s.owner.addr, &p).expect("64-byte voucher signature");
}
