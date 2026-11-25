//! The Authority's request: a DRP-1 pack (services/drp). The simulation reads only what the
//! scene needs (format, network, root and anchor, readiness, the subjects' credential shapes)
//! and never copies an account, a credential id or an encrypted share out of it, as services/drp's
//! own logs do not.
//!
//! It does not recompute the root: that needs the claimant's pack key and is `drp verify`'s job
//! (with `--check-anchor` for the anchor on testnet). It does check the cheap invariants that
//! need no key: the format, the hex shapes, and that the anchor payload is `"OTDRP1" ‖ root`.

use std::path::Path;

use anyhow::{bail, ensure, Context};
use serde::Deserialize;
use sha2::{Digest, Sha256};

/// services/drp's MAX_PACK_BYTES.
pub const MAX_PACK_BYTES: u64 = 4 * 1024 * 1024;
/// services/drp's ANCHOR_PREFIX.
const ANCHOR_PREFIX: &[u8] = b"OTDRP1";
/// CAIP-2 id of Concordium testnet (its genesis hash, first 16 bytes).
pub const TESTNET_CAIP2: &str = "ccd:4221332d34e1694168c2a0c0b3fd0f27";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pack {
    format: String,
    network: String,
    bureau: String,
    ready_for_authority: bool,
    defaults: Vec<serde::de::IgnoredAny>,
    subjects: Vec<Subject>,
    pattern: Pattern,
    integrity: Integrity,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Subject {
    credentials: Vec<CredentialEntry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CredentialEntry {
    #[serde(rename = "type")]
    kind: String,
    revocation_threshold: Option<u32>,
    ar_data: Vec<ArShare>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArShare {
    ar_identity: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pattern {
    owner_accounts: u32,
    unpaid_micro_ccd: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Integrity {
    root: String,
    anchor: Anchor,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Anchor {
    payload: String,
    tx_hash: Option<String>,
}

/// What the transcript says about a subject (an owner account) of the pack: the shape of its
/// first credential, not its values.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SubjectShape {
    pub credentials: usize,
    /// `normal` or `initial` (an initial account has no guardian shares at all).
    pub kind: String,
    pub threshold: Option<u32>,
    pub guardians: Vec<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DrpSummary {
    /// SHA-256 of the pack file's bytes.
    pub file_sha256: String,
    pub network: String,
    pub bureau: String,
    pub root: String,
    /// The anchoring transaction the pack records (not covered by the root).
    pub anchor_tx: Option<String>,
    pub ready_for_authority: bool,
    pub defaults: usize,
    pub owner_accounts: u32,
    pub unpaid_micro_ccd: String,
    pub subjects: Vec<SubjectShape>,
}

impl DrpSummary {
    pub fn is_testnet(&self) -> bool {
        self.network == TESTNET_CAIP2
    }
}

fn is_hex(s: &str, bytes: usize) -> bool {
    s.len() == bytes * 2 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Reads and checks a DRP-1 pack file.
pub fn read_pack(path: &Path) -> anyhow::Result<DrpSummary> {
    let size = std::fs::metadata(path)
        .with_context(|| format!("cannot read the DRP-1 pack {}", path.display()))?
        .len();
    ensure!(
        size <= MAX_PACK_BYTES,
        "a DRP-1 pack is at most {MAX_PACK_BYTES} bytes"
    );
    let bytes = std::fs::read(path)
        .with_context(|| format!("cannot read the DRP-1 pack {}", path.display()))?;
    parse_pack(&bytes)
}

/// Parses and checks DRP-1 pack bytes.
pub fn parse_pack(bytes: &[u8]) -> anyhow::Result<DrpSummary> {
    let pack: Pack = serde_json::from_slice(bytes).context("not a DRP-1 pack (JSON)")?;
    ensure!(
        pack.format == "DRP-1",
        "not a DRP-1 pack: format {:?}",
        pack.format
    );
    let root = pack.integrity.root;
    ensure!(
        is_hex(&root, 32),
        "integrity.root is not 32 bytes of lowercase hex"
    );
    let expected_payload = format!("{}{root}", hex::encode(ANCHOR_PREFIX));
    ensure!(
        pack.integrity.anchor.payload == expected_payload,
        "integrity.anchor.payload is not \"OTDRP1\" followed by the root"
    );
    if let Some(tx) = &pack.integrity.anchor.tx_hash {
        ensure!(
            is_hex(tx, 32),
            "integrity.anchor.txHash is not 32 bytes of lowercase hex"
        );
    }
    let mut subjects = Vec::with_capacity(pack.subjects.len());
    for (i, s) in pack.subjects.iter().enumerate() {
        let Some(first) = s.credentials.first() else {
            bail!("subjects[{i}] has no credential");
        };
        subjects.push(SubjectShape {
            credentials: s.credentials.len(),
            kind: first.kind.clone(),
            threshold: first.revocation_threshold,
            guardians: first.ar_data.iter().map(|a| a.ar_identity).collect(),
        });
    }
    Ok(DrpSummary {
        file_sha256: hex::encode(Sha256::digest(bytes)),
        network: pack.network,
        bureau: pack.bureau,
        root,
        anchor_tx: pack.integrity.anchor.tx_hash,
        ready_for_authority: pack.ready_for_authority,
        defaults: pack.defaults.len(),
        owner_accounts: pack.pattern.owner_accounts,
        unpaid_micro_ccd: pack.pattern.unpaid_micro_ccd,
        subjects,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_shapes() {
        assert!(is_hex(&"ab".repeat(32), 32));
        assert!(!is_hex(&"AB".repeat(32), 32));
        assert!(!is_hex(&"ab".repeat(31), 32));
        assert!(!is_hex(&"zz".repeat(32), 32));
    }
}
