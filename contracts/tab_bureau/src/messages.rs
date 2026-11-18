//! Signing bytes of the ccd-tab/v1 messages (spec §2).
//!
//! Every signed message is `domain tag ‖ serialize(body)`. The tag is raw
//! ASCII with no length prefix; it separates message kinds so one kind can
//! never be replayed as another. Signers sign these bytes directly with
//! ed25519; `H(x)` is SHA-256 of these bytes.

use crate::types::*;
use concordium_std::*;

/// `"CCD-TAB/v1/line"` (15 bytes).
pub const TAG_LINE: &[u8] = b"CCD-TAB/v1/line";
/// `"CCD-TAB/v1/consent"` (18 bytes).
pub const TAG_CONSENT: &[u8] = b"CCD-TAB/v1/consent";
/// `"CCD-TAB/v1/tab"` (14 bytes).
pub const TAG_TAB: &[u8] = b"CCD-TAB/v1/tab";
/// `"CCD-TAB/v1/voucher"` (18 bytes).
pub const TAG_VOUCHER: &[u8] = b"CCD-TAB/v1/voucher";
/// `"CCD-TAB/v1/receipt"` (18 bytes).
pub const TAG_RECEIPT: &[u8] = b"CCD-TAB/v1/receipt";
/// `"CCD-TAB/v1/close"` (16 bytes).
pub const TAG_CLOSE: &[u8] = b"CCD-TAB/v1/close";
/// `"CCD-TAB/v1/close-ack"` (20 bytes).
pub const TAG_CLOSE_ACK: &[u8] = b"CCD-TAB/v1/close-ack";
/// `"CCD-TAB/v1/report"` (17 bytes).
pub const TAG_REPORT: &[u8] = b"CCD-TAB/v1/report";
/// `"CCD-TAB/v1/limit"` (16 bytes).
pub const TAG_LIMIT: &[u8] = b"CCD-TAB/v1/limit";

/// A ccd-tab/v1 signed message: a domain tag followed by the serialized body.
pub trait SignedMessage: Serial {
    /// The message's domain tag.
    const TAG: &'static [u8];
    /// The spec name of the message, e.g. `"VoucherV1"`.
    const NAME: &'static str;

    /// The exact bytes that are signed and hashed: `TAG ‖ serialize(self)`.
    fn signing_bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(Self::TAG.len() + 256);
        out.extend_from_slice(Self::TAG);
        // Writing to a `Vec` cannot fail.
        let _ = self.serial(&mut out);
        out
    }
}

impl SignedMessage for LineTerms {
    const NAME: &'static str = "LineTermsV1";
    const TAG: &'static [u8] = TAG_LINE;
}

impl SignedMessage for ConsentAttestation {
    const NAME: &'static str = "ConsentAttestationV1";
    const TAG: &'static [u8] = TAG_CONSENT;
}

impl SignedMessage for TabAgreement {
    const NAME: &'static str = "TabAgreementV1";
    const TAG: &'static [u8] = TAG_TAB;
}

impl SignedMessage for Voucher {
    const NAME: &'static str = "VoucherV1";
    const TAG: &'static [u8] = TAG_VOUCHER;
}

impl SignedMessage for Receipt {
    const NAME: &'static str = "ReceiptV1";
    const TAG: &'static [u8] = TAG_RECEIPT;
}

impl SignedMessage for CloseVoucher {
    const NAME: &'static str = "CloseVoucherV1";
    const TAG: &'static [u8] = TAG_CLOSE;
}

impl SignedMessage for CloseAck {
    const NAME: &'static str = "CloseAckV1";
    const TAG: &'static [u8] = TAG_CLOSE_ACK;
}

impl SignedMessage for Report {
    const NAME: &'static str = "ReportV1";
    const TAG: &'static [u8] = TAG_REPORT;
}

impl SignedMessage for LimitRaise {
    const NAME: &'static str = "LimitV1";
    const TAG: &'static [u8] = TAG_LIMIT;
}

/// Signing bytes of `LineTermsV1`.
pub fn line_terms_bytes(m: &LineTerms) -> Vec<u8> {
    m.signing_bytes()
}

/// Signing bytes of `ConsentAttestationV1`.
pub fn consent_attestation_bytes(m: &ConsentAttestation) -> Vec<u8> {
    m.signing_bytes()
}

/// Signing bytes of `TabAgreementV1`.
pub fn tab_agreement_bytes(m: &TabAgreement) -> Vec<u8> {
    m.signing_bytes()
}

/// Signing bytes of `VoucherV1`.
pub fn voucher_bytes(m: &Voucher) -> Vec<u8> {
    m.signing_bytes()
}

/// Signing bytes of `ReceiptV1`.
pub fn receipt_bytes(m: &Receipt) -> Vec<u8> {
    m.signing_bytes()
}

/// Signing bytes of `CloseVoucherV1`.
pub fn close_voucher_bytes(m: &CloseVoucher) -> Vec<u8> {
    m.signing_bytes()
}

/// Signing bytes of `CloseAckV1`.
pub fn close_ack_bytes(m: &CloseAck) -> Vec<u8> {
    m.signing_bytes()
}

/// Signing bytes of `ReportV1`.
pub fn report_bytes(m: &Report) -> Vec<u8> {
    m.signing_bytes()
}

/// Signing bytes of `LimitV1`.
pub fn limit_bytes(m: &LimitRaise) -> Vec<u8> {
    m.signing_bytes()
}

/// Serialized `ExternalKeyId` (the preimage of `LineTermsV1.session_key_hash`).
pub fn external_key_bytes(key: &ExternalKeyId) -> Vec<u8> {
    to_bytes(key)
}

/// Serialized vouchers exactly as they appear in `ReportDefaultParams`:
/// a `u16` count, then each `SignedVoucher` (voucher body ‖ signature).
/// `ReportV1.vouchers_hash` and the `DefaultReported` evidence hash are
/// SHA-256 of these bytes.
pub fn vouchers_bytes(vouchers: &[SignedVoucher]) -> Vec<u8> {
    let mut out = Vec::with_capacity(2 + vouchers.len() * 236);
    let _ = (vouchers.len() as u16).serial(&mut out);
    for v in vouchers {
        let _ = v.serial(&mut out);
    }
    out
}

/// The `CloseAckV1` that `settleTab` verifies `ack_sig` against: it binds
/// the close's tab and cycle, `close_hash = H(CloseVoucherV1)`, and echoes the
/// close voucher's `issued_at`.
pub fn ack_for_close(close: &CloseVoucher, close_hash: Hash32) -> CloseAck {
    CloseAck {
        genesis: close.genesis,
        bureau: close.bureau,
        tab_id: close.tab_id,
        cycle: close.cycle,
        close_hash,
        issued_at: close.issued_at,
    }
}

/// The `ReportV1` that `reportDefault` verifies `report_sig` against.
/// `cycle_end` is `opened_at + (cycle + 1) * cycle_ms` of the tab.
pub fn report_for(
    genesis: Hash32,
    bureau: ContractAddress,
    tab_id: u64,
    cycle: u32,
    vouchers_hash: Hash32,
    cycle_end: Timestamp,
) -> Report {
    Report {
        genesis,
        bureau,
        tab_id,
        cycle,
        vouchers_hash,
        issued_at: cycle_end,
    }
}

/// Preimage of the `LineOpened` commitment: `terms_hash ‖ attestation_hash`,
/// where `attestation_hash = H(ConsentAttestationV1)`.
pub fn line_commitment_preimage(terms_hash: &Hash32, attestation_hash: &Hash32) -> [u8; 64] {
    let mut out = [0u8; 64];
    out[..32].copy_from_slice(&terms_hash.0);
    out[32..].copy_from_slice(&attestation_hash.0);
    out
}
