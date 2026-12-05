//! Properties of the session-signature dispatch (`tab_bureau::sig`, spec §2.0).
//!
//! - `verify_session_sig` accepts each scheme's own signature and never the
//!   other scheme's, nor a high-S, re-targeted or other-key signature, for
//!   random keys and random messages of 0 to 2000 bytes;
//! - the scheme of a random `ExternalKeyId` is only ever the one its
//!   namespace, key type and length name;
//! - `eip191_digest` equals Keccak-256 of the EIP-191 prefix and the message,
//!   computed here independently with `format!` and the `sha3` crate, for
//!   every length from 0 to 2000 bytes;
//! - on the chain (the contract's Wasm and the testing library's host
//!   functions), a voucher signed with the other scheme never proves a default.
//!
//! The pure properties run the contract's own Rust code with [`HostCrypto`],
//! which implements `HasCryptoPrimitives` exactly as
//! `concordium-smart-contract-engine` 7.0.0 implements the host functions:
//! ed25519-zebra, libsecp256k1 (`secp256k1` 0.22.2, low S only), sha2, sha3.
//!
//! Knobs: `PROPS_SEED` (base seed), `PROPS_EVM_CASES` (default 400).
#[path = "../../tab_bureau/tests/common/mod.rs"]
mod common;

use common::{evm::*, *};
use concordium_std::{
    Amount, HasCryptoPrimitives, HashKeccak256, HashSha2256, HashSha3256, PublicKeyEcdsaSecp256k1, PublicKeyEd25519, SignatureEcdsaSecp256k1, SignatureEd25519,
};
use sha3::Digest as _;
use tab_bureau::{
    messages::*,
    sig::{eip191_digest, eip191_message, verify_session_sig},
    *,
};
use tab_bureau_props::Rng;

const DEFAULT_SEED: u64 = 0x0E71_9191_2026_1205;

fn base_seed() -> u64 {
    std::env::var("PROPS_SEED").ok().and_then(|s| s.parse().ok()).unwrap_or(DEFAULT_SEED)
}

fn cases() -> u64 {
    std::env::var("PROPS_EVM_CASES").ok().and_then(|s| s.parse().ok()).unwrap_or(400)
}

/// The host functions as the engine implements them.
struct HostCrypto;

impl HasCryptoPrimitives for HostCrypto {
    fn verify_ed25519_signature(&self, public_key: PublicKeyEd25519, signature: SignatureEd25519, message: &[u8]) -> bool {
        let sig = ed25519_zebra::Signature::try_from(&signature.0[..]);
        let pk = ed25519_zebra::VerificationKey::try_from(&public_key.0[..]);
        match (sig, pk) {
            (Ok(sig), Ok(pk)) => pk.verify(&sig, message).is_ok(),
            _ => false,
        }
    }

    fn verify_ecdsa_secp256k1_signature(&self, public_key: PublicKeyEcdsaSecp256k1, signature: SignatureEcdsaSecp256k1, message_hash: [u8; 32]) -> bool {
        let signature = secp256k1::ecdsa::Signature::from_compact(&signature.0);
        let message = secp256k1::Message::from_slice(&message_hash);
        let public_key = secp256k1::PublicKey::from_slice(&public_key.0);
        match (signature, message, public_key) {
            (Ok(s), Ok(m), Ok(pk)) => secp256k1::Secp256k1::verification_only().verify_ecdsa(&m, &s, &pk).is_ok(),
            _ => false,
        }
    }

    fn hash_sha2_256(&self, data: &[u8]) -> HashSha2256 {
        HashSha2256(sha256(data))
    }

    fn hash_sha3_256(&self, data: &[u8]) -> HashSha3256 {
        HashSha3256(sha3::Sha3_256::digest(data).into())
    }

    fn hash_keccak_256(&self, data: &[u8]) -> HashKeccak256 {
        HashKeccak256(sha3::Keccak256::digest(data).into())
    }
}

fn bytes(rng: &mut Rng, n: usize) -> Vec<u8> {
    (0..n).map(|_| rng.next_u64() as u8).collect()
}

fn seed32(rng: &mut Rng) -> [u8; 32] {
    bytes(rng, 32).try_into().unwrap()
}

/// A random valid secp256k1 secret (rejection sampling; a miss is ~2^-128).
fn evm_key(rng: &mut Rng) -> EvmKey {
    loop {
        let s = seed32(rng);
        if secp256k1::SecretKey::from_slice(&s).is_ok() {
            return EvmKey::from_secret(s);
        }
    }
}

#[test]
fn verify_session_sig_never_accepts_the_other_schemes_signature() {
    let base = base_seed();
    let crypto = HostCrypto;
    for case in 0..cases() {
        let mut rng = Rng::new(Rng::case_seed(base, case));
        let len = rng.range(0, 2000) as usize;
        let m = bytes(&mut rng, len);
        let ed = ed25519_dalek::SigningKey::from_bytes(&seed32(&mut rng));
        let evm = evm_key(&mut rng);
        let ed_key = SessionKey::Ed25519(pk(&ed));
        let evm_key = SessionKey::Secp256k1(PublicKeyEcdsaSecp256k1(evm.pk33));
        let ed_sig = sign(&ed, &m);
        let evm_sig = evm.sign_eip191(&m);
        let ctx = format!("case {case} (PROPS_SEED={base}), {len}-byte message");

        assert!(verify_session_sig(&crypto, &ed_key, &ed_sig, &m), "{ctx}: ed25519 own signature");
        assert!(verify_session_sig(&crypto, &evm_key, &evm_sig, &m), "{ctx}: EVM own signature");
        assert!(!verify_session_sig(&crypto, &ed_key, &evm_sig, &m), "{ctx}: EVM signature under the ed25519 key");
        assert!(!verify_session_sig(&crypto, &evm_key, &ed_sig, &m), "{ctx}: ed25519 signature under the EVM key");
        // The EVM key's signature over the raw bytes' SHA-256 or Keccak-256 (no
        // EIP-191 prefix) is not a session signature either.
        let raw = SignatureEd25519(evm.sign_digest(keccak256(&m)).0);
        assert!(!verify_session_sig(&crypto, &evm_key, &raw, &m), "{ctx}: keccak(m) without the prefix");
        let sha = SignatureEd25519(evm.sign_digest(sha256(&m)).0);
        assert!(!verify_session_sig(&crypto, &evm_key, &sha, &m), "{ctx}: sha256(m)");
        // High S, another key of the same scheme, another message.
        assert!(!verify_session_sig(&crypto, &evm_key, &SignatureEd25519(high_s(&evm_sig.0)), &m), "{ctx}: high S");
        let other = evm_key_other(&mut rng, &evm);
        assert!(!verify_session_sig(&crypto, &SessionKey::Secp256k1(PublicKeyEcdsaSecp256k1(other.pk33)), &evm_sig, &m), "{ctx}: other EVM key");
        let mut m2 = m.clone();
        if m2.is_empty() {
            m2.push(0);
        } else {
            let i = rng.below(m2.len() as u64) as usize;
            m2[i] ^= 1 << rng.below(8);
        }
        assert!(!verify_session_sig(&crypto, &evm_key, &evm_sig, &m2), "{ctx}: EVM signature on another message");
        assert!(!verify_session_sig(&crypto, &ed_key, &ed_sig, &m2), "{ctx}: ed25519 signature on another message");
        // Random 64 bytes never verify under either key.
        let junk = SignatureEd25519(bytes(&mut rng, 64).try_into().unwrap());
        assert!(!verify_session_sig(&crypto, &ed_key, &junk, &m), "{ctx}: junk under ed25519");
        assert!(!verify_session_sig(&crypto, &evm_key, &junk, &m), "{ctx}: junk under EVM");
    }
}

fn evm_key_other(rng: &mut Rng, not: &EvmKey) -> EvmKey {
    loop {
        let k = evm_key(rng);
        if k.pk33 != not.pk33 {
            return k;
        }
    }
}

#[test]
fn the_scheme_is_only_the_one_the_key_id_names() {
    let base = base_seed();
    let namespaces = [
        SESSION_NAMESPACE, ATTESTOR_NAMESPACE, "eip155:84532", "eip155:1", "eip155:0", "eip155:01", "eip155:", "eip155:8453a", "EIP155:1",
        "eip155: 1", "cosmos:cosmoshub-4", "", "eip155:123456789012345678901234567890123", "eip155:12345678901234567890123456789012",
    ];
    let key_types = [KEY_TYPE_ED25519, KEY_TYPE_SECP256K1_COMPRESSED, "secp256k1-uncompressed", "secp256k1", "Ed25519", ""];
    let mut seen = [0u64; 3];
    for case in 0..cases() * 10 {
        let mut rng = Rng::new(Rng::case_seed(base ^ 0x5c4e_e3e5, case));
        let namespace = rng.pick(&namespaces).to_string();
        let key_type = rng.pick(&key_types).to_string();
        let len = *rng.pick(&[0u64, 20, 31, 32, 33, 34, 64, 65]) as usize;
        let mut public_key = bytes(&mut rng, len);
        if len == 33 && rng.chance(3, 4) {
            public_key[0] = *rng.pick(&[2u8, 3]);
        }
        let id = ExternalKeyId { namespace: namespace.clone(), key_type: key_type.clone(), public_key: public_key.clone() };
        let eip155 = namespace
            .strip_prefix("eip155:")
            .map(|r| !r.is_empty() && r.len() <= 32 && !r.starts_with('0') && r.bytes().all(|b| b.is_ascii_digit()))
            .unwrap_or(false);
        let expected = if namespace == SESSION_NAMESPACE && key_type == KEY_TYPE_ED25519 && len == 32 {
            Some(SessionKey::Ed25519(PublicKeyEd25519(public_key.clone().try_into().unwrap())))
        } else if eip155 && key_type == KEY_TYPE_SECP256K1_COMPRESSED && len == 33 && (public_key[0] == 2 || public_key[0] == 3) {
            Some(SessionKey::Secp256k1(PublicKeyEcdsaSecp256k1(public_key.clone().try_into().unwrap())))
        } else {
            None
        };
        assert_eq!(id.buyer_session_key(), expected, "case {case}: {id:?}");
        // Seller keys stay ed25519 only.
        assert_eq!(id.session_ed25519().map(SessionKey::Ed25519), match expected {
            Some(SessionKey::Ed25519(k)) => Some(SessionKey::Ed25519(k)),
            _ => None,
        });
        seen[match expected {
            None => 0,
            Some(SessionKey::Ed25519(_)) => 1,
            Some(SessionKey::Secp256k1(_)) => 2,
        }] += 1;
    }
    assert!(seen.iter().all(|n| *n > 0), "every outcome was drawn: {seen:?}");
}

#[test]
fn eip191_digest_equals_an_independent_keccak_for_0_to_2000_bytes() {
    let mut rng = Rng::new(base_seed() ^ 0xe191);
    for len in 0..=2000usize {
        let m = bytes(&mut rng, len);
        let mut reference = sha3::Keccak256::new();
        reference.update(format!("\x19Ethereum Signed Message:\n{len}").as_bytes());
        reference.update(&m);
        let reference: [u8; 32] = reference.finalize().into();
        assert_eq!(eip191_digest(&HostCrypto, &m), reference, "length {len}");
        let prefix_len = 26 + len.to_string().len();
        assert_eq!(eip191_message(&m).len(), prefix_len + len, "length {len}");
        // Keccak-256 is not SHA3-256: the two differ.
        assert_ne!(reference, <[u8; 32]>::from(sha3::Sha3_256::digest(eip191_message(&m))), "length {len}");
    }
}

#[test]
fn on_chain_a_voucher_signed_with_the_other_scheme_proves_nothing() {
    let base = base_seed();
    let n = std::env::var("PROPS_EVM_CHAIN_CASES").ok().and_then(|s| s.parse().ok()).unwrap_or(6u64);
    for case in 0..n {
        let mut rng = Rng::new(Rng::case_seed(base ^ 0xc4a1, case));
        let mut env = Env::new();
        let s = env.new_seller("seller");
        let ed = env.new_buyer("ed-buyer");
        let evm = env.new_evm_buyer("evm-buyer");
        let ed_line = env.open_line(&ed, ccd(400));
        let evm_line = env.open_evm_line(&evm, ccd(400));
        let lanes = rng.range(1, 16) as u16;
        let ed_tab = env.open_tab(&ed, &s, ed_line, ccd(100), lanes);
        let evm_tab = env.open_tab_by(&evm.signer(), evm.wallet.addr, &s, evm_line, ccd(100), lanes);
        let t = env.now();
        let lane = rng.below(lanes as u64) as u16;
        let seq = rng.range(1, 1_000_000);
        let acked = Amount::from_micro_ccd(rng.range(1, 100_000_000));
        let issued = t + rng.below(30 * MINUTE);
        let ed_signer = SessionSigner::Ed25519(ed.session.clone());
        // Each tab gets a voucher signed by the other scheme's key (bound by
        // its own owner, so only the scheme is wrong) and one by its own.
        let evm_of_ed_owner = EvmKey::from_label(&format!("ed-owner-evm-{case}"));
        env.bind_evm_key(&ed.owner, &evm_of_ed_owner, BASE_SEPOLIA).expect("bind");
        let ed_of_evm_owner = signing_key(&format!("evm-owner-ed-{case}"));
        env.bind_session_key(&evm.owner, &ed_of_evm_owner);
        let wrong_on_ed = env.voucher_by(&SessionSigner::Evm(evm_of_ed_owner), ed_tab, lane, seq, acked, issued);
        let wrong_on_evm = env.voucher_by(&SessionSigner::Ed25519(ed_of_evm_owner), evm_tab, lane, seq, acked, issued);
        let right_on_ed = env.voucher_by(&ed_signer, ed_tab, lane, seq, acked, issued);
        let right_on_evm = env.voucher_by(&evm.signer(), evm_tab, lane, seq, acked, issued);
        assert_eq!(h(&right_on_ed.voucher.signing_bytes()), h(&wrong_on_ed.voucher.signing_bytes()), "the scheme does not change the message hash");
        env.advance(HOUR + 20 * MINUTE + rng.below(HOUR));
        let ctx = format!("case {case} (PROPS_SEED={base})");
        for (tab, wrong, right) in [(ed_tab, wrong_on_ed, right_on_ed), (evm_tab, wrong_on_evm, right_on_evm)] {
            let p = env.report_params(tab, 0, vec![wrong], None);
            match env.report(s.owner.addr, &p) {
                Ok(_) => panic!("{ctx}: tab {tab} accepted a voucher of the other scheme"),
                Err(e) => assert_eq!(e.reject_code(), Some(Error::BadSignature.code()), "{ctx}: tab {tab}"),
            }
            let p = env.report_params(tab, 0, vec![right], None);
            env.report(s.owner.addr, &p).unwrap_or_else(|e| panic!("{ctx}: tab {tab}: own scheme refused: {:?}", e.reject_code()));
        }
    }
}
