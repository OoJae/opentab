//! The disclosure steps, as Concordium's prototype tool `identity_disclosure`
//! (concordium-base, rust-bins) performs them: each guardian decrypts its own share, the
//! Authority combines a threshold of shares by Lagrange interpolation.
//!
//! concordium_base's `reveal_id_cred_pub` and `reveal_prf_key` "always succeed in computing
//! something": they interpolate whatever they are given. The threshold is enforced here, as the
//! prototype tool does, and the tests show that interpolating fewer shares than the threshold
//! gives a value that matches no identity record and finds no account.

use std::{collections::BTreeSet, fmt, thread};

use concordium_base::{
    curve_arithmetic::{Curve, Value},
    dodis_yampolskiy_prf as prf,
    elgamal::{chunks_to_value, BabyStepGiantStep, Message},
    id::{
        anonymity_revoker::{reveal_id_cred_pub, reveal_prf_key},
        constants::ArCurve,
        secret_sharing::Threshold,
        types::{
            account_address_from_registration_id, AccountAddress, AnonymityRevocationRecord,
            ArIdentity, GlobalContext, CHUNK_SIZE,
        },
    },
};

use crate::world::{Credential, Guardian};

/// One guardian's decryption of its share of a credential's public holder identifier.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct IdCredPubShare {
    pub guardian: ArIdentity,
    pub point: ArCurve,
}

/// One guardian's decryption of its share of an identity's linking key (the PRF key).
#[derive(Clone, Debug)]
pub struct LinkingKeyShare {
    pub guardian: ArIdentity,
    pub share: Value<ArCurve>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum DisclosureError {
    /// Fewer shares than the threshold the identity was issued with.
    BelowThreshold { have: usize, need: u8 },
    /// The same guardian's share twice. Refused outright, even with enough other guardians:
    /// concordium_base's interpolation would add the repeated share twice and return a wrong value.
    DuplicateGuardian(ArIdentity),
    /// The guardian holds no share of this credential or record.
    NotAGuardian(ArIdentity),
}

impl fmt::Display for DisclosureError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DisclosureError::BelowThreshold { have, need } => {
                write!(f, "{have} share(s), the threshold is {need}")
            }
            DisclosureError::DuplicateGuardian(id) => write!(f, "guardian {id} appears twice"),
            DisclosureError::NotAGuardian(id) => {
                write!(f, "guardian {id} holds no share of this data")
            }
        }
    }
}

impl std::error::Error for DisclosureError {}

/// Refuses any guardian listed twice, then fewer guardians than the threshold.
pub fn check_threshold(
    threshold: Threshold,
    guardians: impl IntoIterator<Item = ArIdentity>,
) -> Result<(), DisclosureError> {
    let mut seen = BTreeSet::new();
    for id in guardians {
        if !seen.insert(id) {
            return Err(DisclosureError::DuplicateGuardian(id));
        }
    }
    let need = u8::from(threshold);
    if seen.len() < usize::from(need) {
        return Err(DisclosureError::BelowThreshold {
            have: seen.len(),
            need,
        });
    }
    Ok(())
}

impl Guardian {
    /// Legal scenario 1: decrypts this guardian's share of the credential's public holder
    /// identifier (`encIdCredPubShare`, read from the chain). One ElGamal decryption.
    pub fn decrypt_id_cred_pub_share(
        &self,
        credential: &Credential,
    ) -> Result<IdCredPubShare, DisclosureError> {
        let data = credential
            .values
            .ar_data
            .get(&self.id())
            .ok_or(DisclosureError::NotAGuardian(self.id()))?;
        Ok(IdCredPubShare {
            guardian: self.id(),
            point: self.secret.decrypt(&data.enc_id_cred_pub_share).value,
        })
    }

    /// Decrypts this guardian's share of the linking key from the identity provider's record.
    /// The share is encrypted in the exponent in eight 32-bit chunks (`CHUNK_SIZE`), so each
    /// chunk is a discrete logarithm, found with the baby-step giant-step table.
    pub fn decrypt_linking_key_share(
        &self,
        record: &AnonymityRevocationRecord<ArCurve>,
        table: &LinkingKeyTable,
    ) -> Result<LinkingKeyShare, DisclosureError> {
        let data = record
            .ar_data
            .get(&self.id())
            .ok_or(DisclosureError::NotAGuardian(self.id()))?;
        // concordium_base's decrypt_from_chunks_given_table, with the eight independent chunk
        // searches run in parallel: on average 2^15 giant steps each.
        let chunks: Vec<u64> = thread::scope(|s| {
            let handles: Vec<_> = data
                .enc_prf_key_share
                .iter()
                .map(|cipher| s.spawn(|| self.secret.decrypt_exponent(cipher, &table.0)))
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().expect("a chunk search panicked"))
                .collect()
        });
        let values: Vec<Value<ArCurve>> = chunks.into_iter().map(Value::from).collect();
        Ok(LinkingKeyShare {
            guardian: self.id(),
            share: chunks_to_value::<ArCurve>(&values, CHUNK_SIZE),
        })
    }
}

/// The baby-step giant-step table for 32-bit chunks in the exponent of the global context's
/// `h` (2^16 entries, as `identity_disclosure decrypt-linking-key` uses). Built once and shared.
pub struct LinkingKeyTable(BabyStepGiantStep<ArCurve>);

impl LinkingKeyTable {
    pub fn new(global: &GlobalContext<ArCurve>) -> LinkingKeyTable {
        LinkingKeyTable(BabyStepGiantStep::new(
            global.encryption_in_exponent_generator(),
            1 << 16,
        ))
    }
}

/// The Authority's combination of id-cred-pub shares: at least `threshold` distinct guardians.
pub fn combine_id_cred_pub(
    threshold: Threshold,
    shares: &[IdCredPubShare],
) -> Result<ArCurve, DisclosureError> {
    check_threshold(threshold, shares.iter().map(|s| s.guardian))?;
    Ok(interpolate_id_cred_pub(shares))
}

/// Lagrange interpolation of whatever shares it gets, with no threshold check: what someone
/// holding fewer shares than the threshold could compute. Used to show it reveals nothing.
pub fn interpolate_id_cred_pub(shares: &[IdCredPubShare]) -> ArCurve {
    let shares: Vec<(ArIdentity, Message<ArCurve>)> = shares
        .iter()
        .map(|s| (s.guardian, Message { value: s.point }))
        .collect();
    reveal_id_cred_pub(&shares)
}

/// The Authority's combination of linking-key shares: at least `threshold` distinct guardians.
pub fn combine_linking_key(
    threshold: Threshold,
    shares: &[LinkingKeyShare],
) -> Result<prf::SecretKey<ArCurve>, DisclosureError> {
    check_threshold(threshold, shares.iter().map(|s| s.guardian))?;
    Ok(interpolate_linking_key(shares))
}

/// As [`interpolate_id_cred_pub`], for the linking key.
pub fn interpolate_linking_key(shares: &[LinkingKeyShare]) -> prf::SecretKey<ArCurve> {
    let shares: Vec<(ArIdentity, Value<ArCurve>)> = shares
        .iter()
        .map(|s| (s.guardian, s.share.clone()))
        .collect();
    prf::SecretKey::new(reveal_prf_key(&shares))
}

/// A credential id the linking key computes, and the account address it opens.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LinkedCredential {
    pub counter: u8,
    pub cred_id: ArCurve,
    pub address: AccountAddress,
}

/// Every credential id the identity can ever have: `credId = g^(1/(linkingKey + counter))` for
/// counter `0..=max_accounts` (`identity_disclosure compute-credids`). Matching them against the
/// chain finds every account of the identity.
pub fn linked_credentials(
    global: &GlobalContext<ArCurve>,
    linking_key: &prf::SecretKey<ArCurve>,
    max_accounts: u8,
) -> Vec<LinkedCredential> {
    let g = global.on_chain_commitment_key.g;
    (0..=max_accounts)
        .filter_map(|counter| {
            // Fails only when linkingKey + counter is zero, which has negligible probability.
            let exponent = linking_key.prf_exponent(counter).ok()?;
            let cred_id = g.mul_by_scalar(&exponent);
            Some(LinkedCredential {
                counter,
                cred_id,
                address: account_address_from_registration_id(&cred_id),
            })
        })
        .collect()
}
