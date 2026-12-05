//! EVM (secp256k1) session keys for the integration tests.
//!
//! An EVM session key is bound in CIS-8 as `eip155:<chain id>` /
//! `secp256k1-compressed` / 33 bytes with an `ethereum-personal-sign` proof,
//! and signs ccd-tab messages with EIP-191 `personal_sign` as a 64-byte
//! compact `r‖s` (spec §2.0). Signing uses libsecp256k1 (the `secp256k1`
//! crate, RFC 6979, always low S); digests use the `sha3` crate's Keccak-256,
//! built here independently of `tab_bureau::sig`.
//!
//! ALL KEYS HERE ARE TEST-ONLY. They are derived from fixed, public labels.
#![allow(dead_code)]

use super::*;
use concordium_smart_contract_testing::ContractInvokeError;
use concordium_std::{to_bytes, AccountAddress, Amount, Serial, SignatureEd25519};
use secp256k1::{Message, PublicKey, Secp256k1, SecretKey};
use sha3::Keccak256;

/// Base Sepolia, the namespace OpenTab binds EVM keys under.
pub const BASE_SEPOLIA: &str = "eip155:84532";
/// The secp256k1 group order `n`, big-endian.
pub const SECP256K1_N: [u8; 32] = [
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe,
    0xba, 0xae, 0xdc, 0xe6, 0xaf, 0x48, 0xa0, 0x3b, 0xbf, 0xd2, 0x5e, 0x8c, 0xd0, 0x36, 0x41, 0x41,
];
/// The seed text of the TEST-ONLY EVM key of the spec (§2.0, §6): the secret is
/// `keccak256(utf8(seed))`.
pub const SPEC_EVM_SEED: &str = "opentab TEST-ONLY seed: evm session key";

pub fn keccak256(data: &[u8]) -> [u8; 32] {
    Keccak256::digest(data).into()
}

/// `keccak256("\x19Ethereum Signed Message:\n" ‖ decimal(len(m)) ‖ m)`, with
/// the prefix built by `format!` (not by `tab_bureau::sig`).
pub fn eip191_digest_ref(m: &[u8]) -> [u8; 32] {
    let mut h = Keccak256::new();
    h.update(format!("\x19Ethereum Signed Message:\n{}", m.len()).as_bytes());
    h.update(m);
    h.finalize().into()
}

/// `n - s` for a 32-byte big-endian `s` (`0 < s < n`).
pub fn negate_s(s: &[u8]) -> [u8; 32] {
    let mut out = [0u8; 32];
    let mut borrow = 0i16;
    for i in (0..32).rev() {
        let mut d = SECP256K1_N[i] as i16 - s[i] as i16 - borrow;
        if d < 0 {
            d += 256;
            borrow = 1;
        } else {
            borrow = 0;
        }
        out[i] = d as u8;
    }
    out
}

/// The same signature with `s` replaced by `n - s` (high S). It is still a
/// valid ECDSA signature mathematically; libsecp256k1 refuses it.
pub fn high_s(sig: &[u8; 64]) -> [u8; 64] {
    let mut out = *sig;
    out[32..].copy_from_slice(&negate_s(&sig[32..]));
    out
}

/// A TEST-ONLY secp256k1 key.
#[derive(Clone)]
pub struct EvmKey {
    pub secret: SecretKey,
    pub pk33: [u8; 33],
    pub pk65: [u8; 65],
}

impl EvmKey {
    pub fn from_secret(secret: [u8; 32]) -> Self {
        let secp = Secp256k1::new();
        let secret = SecretKey::from_slice(&secret).expect("valid secp256k1 secret");
        let pk = PublicKey::from_secret_key(&secp, &secret);
        EvmKey {
            secret,
            pk33: pk.serialize(),
            pk65: pk.serialize_uncompressed(),
        }
    }

    /// A key derived from a public label: secret = SHA-256 of
    /// "opentab test-only seed: evm:<label>".
    pub fn from_label(label: &str) -> Self {
        Self::from_secret(seed(&format!("evm:{label}")))
    }

    /// The key of the spec's EVM vectors.
    pub fn spec() -> Self {
        Self::from_secret(keccak256(SPEC_EVM_SEED.as_bytes()))
    }

    pub fn secret_bytes(&self) -> [u8; 32] {
        self.secret.secret_bytes()
    }

    /// The CIS-8 key id a line pins: `namespace` / `secp256k1-compressed` / 33 bytes.
    pub fn key_id(&self, namespace: &str) -> ExternalKeyId {
        ExternalKeyId {
            namespace: namespace.to_string(),
            key_type: KEY_TYPE_SECP256K1_COMPRESSED.to_string(),
            public_key: self.pk33.to_vec(),
        }
    }

    /// The uncompressed form (`secp256k1-uncompressed`, 65 bytes), which CIS-8
    /// accepts at registration but stores and answers in the compressed form.
    pub fn uncompressed_key_id(&self, namespace: &str) -> ExternalKeyId {
        ExternalKeyId {
            namespace: namespace.to_string(),
            key_type: "secp256k1-uncompressed".to_string(),
            public_key: self.pk65.to_vec(),
        }
    }

    /// The 20-byte EVM address: `keccak256(x ‖ y)[12..]`.
    pub fn address(&self) -> [u8; 20] {
        keccak256(&self.pk65[1..])[12..].try_into().unwrap()
    }

    /// RFC 6979 ECDSA over a 32-byte digest: the compact `r‖s` (low S) and
    /// the recovery id.
    pub fn sign_digest(&self, digest: [u8; 32]) -> ([u8; 64], u8) {
        let secp = Secp256k1::new();
        let msg = Message::from_slice(&digest).unwrap();
        let (recid, sig) = secp.sign_ecdsa_recoverable(&msg, &self.secret).serialize_compact();
        // The plain signer gives the same r‖s.
        assert_eq!(secp.sign_ecdsa(&msg, &self.secret).serialize_compact(), sig);
        (sig, recid.to_i32() as u8)
    }

    /// The 64-byte EIP-191 session signature over the ccd-tab bytes `m`.
    pub fn sign_eip191(&self, m: &[u8]) -> SignatureEd25519 {
        SignatureEd25519(self.sign_digest(eip191_digest_ref(m)).0)
    }

    /// The same signature as [`Self::sign_eip191`] with a high S.
    pub fn sign_eip191_high_s(&self, m: &[u8]) -> SignatureEd25519 {
        SignatureEd25519(high_s(&self.sign_digest(eip191_digest_ref(m)).0))
    }

    /// The 65-byte `personal_sign` output `r‖s‖v`, v = 27 + recovery id.
    pub fn sign_eip191_65(&self, m: &[u8]) -> [u8; 65] {
        let (sig, recid) = self.sign_digest(eip191_digest_ref(m));
        let mut out = [0u8; 65];
        out[..64].copy_from_slice(&sig);
        out[64] = 27 + recid;
        out
    }
}

/// A session key of either scheme, for helpers that sign buyer messages.
#[derive(Clone)]
pub enum SessionSigner {
    Ed25519(ed25519_dalek::SigningKey),
    Evm(EvmKey),
}

impl SessionSigner {
    pub fn sign(&self, m: &[u8]) -> SignatureEd25519 {
        match self {
            SessionSigner::Ed25519(k) => sign(k, m),
            SessionSigner::Evm(k) => k.sign_eip191(m),
        }
    }
}

/// The `registerExternalKey` parameter: key id ‖ String(scheme) ‖
/// Bytestring(proof) ‖ u32 0 (no metadata).
pub fn register_external_key_param(id: &ExternalKeyId, scheme: &str, proof: &[u8]) -> Vec<u8> {
    let mut p = Vec::new();
    id.serial(&mut p).unwrap();
    scheme.to_string().serial(&mut p).unwrap();
    proof.to_vec().serial(&mut p).unwrap();
    p.extend_from_slice(&0u32.to_le_bytes());
    p
}

/// A buyer owner with a buyer agent (with a separate agent wallet) and an EVM
/// session key bound in CIS-8.
#[derive(Clone)]
pub struct EvmBuyer {
    pub owner: Party,
    pub wallet: Party,
    pub token: u64,
    pub key: EvmKey,
    pub session_id: ExternalKeyId,
}

impl EvmBuyer {
    /// The same buyer in the shape of the ed25519 helpers of `common`
    /// (`terms`, `open_line_params`, `open_line`), which never sign with the
    /// session key. Its `session` is a stand-in ed25519 key that is not bound
    /// anywhere: a signature made with it must never verify on this line.
    pub fn as_buyer(&self) -> Buyer {
        Buyer {
            owner: self.owner.clone(),
            wallet: self.wallet.clone(),
            token: self.token,
            session: signing_key(&format!("not-the-session-key:{}", self.owner.label)),
            session_id: self.session_id.clone(),
        }
    }

    pub fn signer(&self) -> SessionSigner {
        SessionSigner::Evm(self.key.clone())
    }
}

impl Env {
    /// CIS-8 `registerExternalKey` of `id` (the compressed or the uncompressed
    /// form of `key`) with an `ethereum-personal-sign` proof by `key`.
    pub fn bind_evm_key_id(&mut self, owner: &Party, key: &EvmKey, id: &ExternalKeyId) -> Result<ExternalKeyId, ContractInvokeError> {
        let msg = cis8_canonical(&owner.addr, &self.cis8, &id.namespace, id, PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN);
        let proof = key.sign_eip191_65(&msg);
        let p = register_external_key_param(id, PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN, &proof);
        let cis8 = self.cis8;
        self.update_raw(owner.addr, cis8, "registerExternalKey", p, Amount::zero()).map(|_| id.clone())
    }

    /// Bind `key` in its compressed form under `namespace`.
    pub fn bind_evm_key(&mut self, owner: &Party, key: &EvmKey, namespace: &str) -> Result<ExternalKeyId, ContractInvokeError> {
        let id = key.key_id(namespace);
        self.bind_evm_key_id(owner, key, &id)
    }

    /// A buyer whose session key is an EVM key bound under `eip155:84532`.
    pub fn new_evm_buyer(&mut self, label: &str) -> EvmBuyer {
        let owner = self.party(&format!("{label}-owner"));
        let wallet = self.party(&format!("{label}-wallet"));
        let token = self.register_agent(&owner);
        self.set_agent_wallet(token, &owner, &wallet).expect("set buyer wallet");
        let key = EvmKey::from_label(&format!("session:{label}"));
        let session_id = self.bind_evm_key(&owner, &key, BASE_SEPOLIA).expect("bind EVM session key");
        EvmBuyer {
            owner,
            wallet,
            token,
            key,
            session_id,
        }
    }

    /// Open a T0 line pinned to the EVM buyer's key; returns the line id.
    pub fn open_evm_line(&mut self, b: &EvmBuyer, line_limit: Amount) -> u64 {
        self.open_line(&b.as_buyer(), line_limit)
    }

    /// `OpenTabParams` with the buyer signature by `buyer` (either scheme).
    pub fn open_tab_params_by(&self, buyer: &SessionSigner, s: &SellerParty, agreement: TabAgreement) -> OpenTabParams {
        let bytes = agreement.signing_bytes();
        OpenTabParams {
            agreement,
            buyer_sig: buyer.sign(&bytes),
            seller_sig: sign(&s.session, &bytes),
        }
    }

    /// Open a tab (sent by `sender`) with the buyer signature by `buyer`.
    pub fn open_tab_by(&mut self, buyer: &SessionSigner, sender: AccountAddress, s: &SellerParty, line_id: u64, limit: Amount, max_lanes: u16) -> u64 {
        self.nonce_counter += 1;
        let nonce = self.nonce_counter;
        let ag = self.agreement(line_id, s, limit, max_lanes, nonce);
        let params = self.open_tab_params_by(buyer, s, ag);
        let res = self.open_tab_with(sender, &params).expect("openTab");
        match bureau_events(&res, self.bureau).as_slice() {
            [Event::TabOpened { tab_id, .. }] => *tab_id,
            other => panic!("unexpected events {other:?}"),
        }
    }

    /// `SettleTabParams` with the close signed by `buyer` (either scheme).
    pub fn settle_params_by(&self, buyer: &SessionSigner, close: CloseVoucher, ack_by: Option<&ed25519_dalek::SigningKey>) -> SettleTabParams {
        let bytes = close.signing_bytes();
        let ack_sig = ack_by.map(|k| {
            let ack = ack_for_close(&close, h(&bytes));
            sign(k, &ack.signing_bytes())
        });
        SettleTabParams {
            close,
            buyer_sig: buyer.sign(&bytes),
            ack_sig,
        }
    }

    /// A voucher signed by `buyer` (either scheme), with the fields of [`Env::voucher`].
    pub fn voucher_by(&self, buyer: &SessionSigner, tab_id: u64, lane: u16, seq: u64, acked: Amount, issued_at: u64) -> SignedVoucher {
        let unsigned = self.voucher(&self.dummy_buyer(), tab_id, lane, seq, acked, issued_at);
        let sig = buyer.sign(&unsigned.voucher.signing_bytes());
        SignedVoucher {
            voucher: unsigned.voucher,
            sig,
        }
    }

    fn dummy_buyer(&self) -> Buyer {
        let p = Party {
            label: "unused".into(),
            addr: AccountAddress([0u8; 32]),
            key: signing_key("unused"),
        };
        Buyer {
            owner: p.clone(),
            wallet: p,
            token: 0,
            session: signing_key("unused"),
            session_id: ExternalKeyId::session_key([0u8; 32]),
        }
    }
}

/// `to_bytes` of a parameter with the 64 bytes at `at` followed by one more
/// byte: the parameter a client would build from a 65-byte `r‖s‖v` signature.
pub fn with_65_byte_sig<P: Serial>(param: &P, sig: &SignatureEd25519, v: u8) -> Vec<u8> {
    let bytes = to_bytes(param);
    let at = bytes.windows(64).position(|w| w == sig.0).expect("signature in the parameter");
    let mut out = bytes[..at + 64].to_vec();
    out.push(v);
    out.extend_from_slice(&bytes[at + 64..]);
    out
}
