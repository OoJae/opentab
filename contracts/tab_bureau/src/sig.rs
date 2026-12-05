//! Session signatures (spec §2.0): the one place a buyer's session signature
//! is checked, whichever scheme the line's pinned key uses.
//!
//! - **ed25519** (`ccdtab:session-v1` / `ed25519` / 32 bytes): ed25519 over
//!   the exact message bytes `m`, as in every earlier draft.
//! - **EVM** (`eip155:<chain id>` / `secp256k1-compressed` / 33 bytes):
//!   EIP-191 `personal_sign` over the same bytes `m`, i.e. ECDSA secp256k1
//!   over `keccak256("\x19Ethereum Signed Message:\n" ‖ decimal(len(m)) ‖ m)`,
//!   carried as the 64-byte compact signature `r‖s`. The host accepts only
//!   low-S signatures (libsecp256k1 `verify_ecdsa`).
//!
//! The scheme is chosen by the pinned key ([`SessionKey`]), never by the
//! message or the signature, and every signature slot stays 64 bytes. All
//! hashes of the protocol (`commitment_id`, `close_hash`, `terms_hash`,
//! `agreement_hash`, `vouchers_hash`) stay SHA-256 of `m` whatever the key.

use crate::types::{SessionKey, SessionSig};
use concordium_std::*;

/// The EIP-191 version `0x45` prefix, before the decimal length.
pub const EIP191_PREFIX: &[u8] = b"\x19Ethereum Signed Message:\n";

/// `"\x19Ethereum Signed Message:\n" ‖ ascii(decimal len(m)) ‖ m`: the bytes
/// an EVM `personal_sign` hashes for the message `m`.
pub fn eip191_message(m: &[u8]) -> Vec<u8> {
    // The decimal digits of len(m), most significant first, without
    // `core::fmt` (it would add several kilobytes of Wasm).
    let mut digits = [0u8; 20];
    let mut n = m.len();
    let mut start = digits.len();
    loop {
        start -= 1;
        digits[start] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    let mut out = Vec::with_capacity(EIP191_PREFIX.len() + (digits.len() - start) + m.len());
    out.extend_from_slice(EIP191_PREFIX);
    out.extend_from_slice(&digits[start..]);
    out.extend_from_slice(m);
    out
}

/// `keccak256(eip191_message(m))`: the digest an EVM session key signs.
pub fn eip191_digest(crypto: &impl HasCryptoPrimitives, m: &[u8]) -> [u8; 32] {
    crypto.hash_keccak_256(&eip191_message(m)).0
}

/// Whether `sig` is `key`'s session signature over the message bytes `m`.
///
/// An ed25519 key runs the very same host call as every earlier module; a
/// secp256k1 key runs one keccak and one `verify_ecdsa_secp256k1_signature`.
/// A signature of one scheme never verifies under a key of the other.
pub fn verify_session_sig(crypto: &impl HasCryptoPrimitives, key: &SessionKey, sig: &SessionSig, m: &[u8]) -> bool {
    match key {
        SessionKey::Ed25519(pk) => crypto.verify_ed25519_signature(*pk, *sig, m),
        SessionKey::Secp256k1(pk) => {
            crypto.verify_ecdsa_secp256k1_signature(*pk, SignatureEcdsaSecp256k1(sig.0), eip191_digest(crypto, m))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eip191_message_prefixes_the_decimal_length() {
        for (len, text) in [(0usize, "0"), (1, "1"), (9, "9"), (10, "10"), (172, "172"), (1000, "1000"), (65_535, "65535")] {
            let m = vec![0xabu8; len];
            let out = eip191_message(&m);
            let mut expected = EIP191_PREFIX.to_vec();
            expected.extend_from_slice(text.as_bytes());
            expected.extend_from_slice(&m);
            assert_eq!(out, expected, "len {len}");
        }
        assert_eq!(EIP191_PREFIX.len(), 26);
    }
}
