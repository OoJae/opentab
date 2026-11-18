//! Read-only registry access (spec §3.4).
//!
//! `tab_bureau` reads two registries:
//! - CIS-8004 `agentOf(AgentTokenId)`, which on the pinned testnet module
//!   `0e5747…d3eb` returns `Option<AgentView>`, where `AgentView` is the
//!   CIS-8004 §AgentView layout followed by
//!   `on_chain_metadata: u32 count ‖ (key: String ‖ value: Bytestring)*`;
//! - CIS-8 `ownerOfKey(ExternalKeyId)`, which returns `Option<Registration>`
//!   in the CIS-8 §Registration layout.
//!
//! Parsing is strict: an unknown tag, a wrong token id, a short read or a
//! trailing byte is a parse failure, never a default. Before any call the
//! caller checks both module references against the pinned ones.

use crate::{errors::Error, types::*};
use concordium_std::*;

/// The fields of an `AgentView` that `tab_bureau` uses.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentInfo {
    pub owner: AccountAddress,
    pub wallet: Option<AccountAddress>,
    pub active: bool,
}

/// The fields of a CIS-8 `Registration` that `tab_bureau` uses.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KeyRegistration {
    pub owner: AccountAddress,
    pub active: bool,
    /// Whether the registration's `external_key` is byte-identical to the
    /// key that was asked for.
    pub key_matches: bool,
}

/// Why a registry read failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RegistryError {
    /// Module reference mismatch, missing contract or entrypoint, V0
    /// response, trap or out-of-energy in the callee.
    Changed,
    /// The response does not parse strictly.
    Parse,
    /// The registry rejected the query (for `agentOf`: unknown token).
    Rejected,
}

impl From<RegistryError> for Error {
    fn from(e: RegistryError) -> Self {
        match e {
            RegistryError::Changed => Error::RegistryChanged,
            RegistryError::Parse => Error::RegistryParse,
            // A rejected `agentOf` means the agent does not exist.
            RegistryError::Rejected => Error::AgentNotActive,
        }
    }
}

/// A strict little-endian reader over a byte slice.
struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

type PResult<T> = Result<T, RegistryError>;

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Reader { bytes, pos: 0 }
    }

    fn take(&mut self, n: usize) -> PResult<&'a [u8]> {
        let end = self.pos.checked_add(n).ok_or(RegistryError::Parse)?;
        if end > self.bytes.len() {
            return Err(RegistryError::Parse);
        }
        let out = &self.bytes[self.pos..end];
        self.pos = end;
        Ok(out)
    }

    fn u8(&mut self) -> PResult<u8> {
        Ok(self.take(1)?[0])
    }

    fn u32(&mut self) -> PResult<u32> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn u64(&mut self) -> PResult<u64> {
        let b = self.take(8)?;
        let mut a = [0u8; 8];
        a.copy_from_slice(b);
        Ok(u64::from_le_bytes(a))
    }

    fn account(&mut self) -> PResult<AccountAddress> {
        let b = self.take(32)?;
        let mut a = [0u8; 32];
        a.copy_from_slice(b);
        Ok(AccountAddress(a))
    }

    /// `String` or `Bytestring`: a `u32` length, then that many bytes.
    fn bytes_u32(&mut self) -> PResult<&'a [u8]> {
        let n = self.u32()? as usize;
        self.take(n)
    }

    /// An option tag: `0` absent, `1` present, anything else rejects.
    fn option_tag(&mut self) -> PResult<bool> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(RegistryError::Parse),
        }
    }

    /// A two-variant status: `0` Active, `1` Revoked.
    fn status_active(&mut self) -> PResult<bool> {
        match self.u8()? {
            0 => Ok(true),
            1 => Ok(false),
            _ => Err(RegistryError::Parse),
        }
    }

    /// `ExternalKeyId`; returns its raw bytes.
    fn external_key_id(&mut self) -> PResult<&'a [u8]> {
        let start = self.pos;
        self.bytes_u32()?; // namespace
        self.bytes_u32()?; // key_type
        self.bytes_u32()?; // public_key
        Ok(&self.bytes[start..self.pos])
    }

    fn end(&self) -> PResult<()> {
        if self.pos == self.bytes.len() {
            Ok(())
        } else {
            Err(RegistryError::Parse)
        }
    }
}

/// Parse the return value of CIS-8004 `agentOf` strictly.
///
/// Returns `Ok(None)` when the registry answers "no such agent".
pub fn parse_agent_of(bytes: &[u8], expected_token: u64) -> PResult<Option<AgentInfo>> {
    let mut r = Reader::new(bytes);
    if !r.option_tag()? {
        r.end()?;
        return Ok(None);
    }
    // token_id: AgentTokenId
    if r.u8()? != 8 {
        return Err(RegistryError::Parse);
    }
    if r.u64()? != expected_token {
        return Err(RegistryError::Parse);
    }
    let owner = r.account()?;
    // agent_uri: OptionalString
    if r.option_tag()? {
        r.bytes_u32()?;
    }
    // metadata_hash: OptionalHash256
    if r.option_tag()? {
        r.take(32)?;
    }
    // external_reference: OptionalExtRef
    if r.option_tag()? {
        r.take(16)?; // contract_address
        match r.u8()? {
            0 => {
                r.external_key_id()?; // Cis8
            }
            _ => return Err(RegistryError::Parse),
        }
    }
    // agent_wallet: OptionalAddress
    let wallet = if r.option_tag()? {
        Some(r.account()?)
    } else {
        None
    };
    // status: AgentStatus
    let active = r.status_active()?;
    // registered_at: Timestamp
    r.u64()?;
    // revoked_at: OptionalTimestamp
    if r.option_tag()? {
        r.u64()?;
    }
    // revocation_reason: OptionalString
    if r.option_tag()? {
        r.bytes_u32()?;
    }
    // on_chain_metadata: u32 count ‖ (key: String ‖ value: Bytestring)*
    let n = r.u32()?;
    for _ in 0..n {
        r.bytes_u32()?;
        r.bytes_u32()?;
    }
    r.end()?;
    Ok(Some(AgentInfo {
        owner,
        wallet,
        active,
    }))
}

/// Parse the return value of CIS-8 `ownerOfKey` strictly.
///
/// `expected_key` is the serialized `ExternalKeyId` that was asked for.
pub fn parse_owner_of_key(bytes: &[u8], expected_key: &[u8]) -> PResult<Option<KeyRegistration>> {
    let mut r = Reader::new(bytes);
    if !r.option_tag()? {
        r.end()?;
        return Ok(None);
    }
    let owner = r.account()?;
    let key = r.external_key_id()?;
    // proof_scheme: String
    r.bytes_u32()?;
    // metadata: u32 count ‖ (key: String ‖ value: String)*
    let n = r.u32()?;
    for _ in 0..n {
        r.bytes_u32()?;
        r.bytes_u32()?;
    }
    let active = r.status_active()?;
    // last_updated: Timestamp
    r.u64()?;
    r.end()?;
    Ok(Some(KeyRegistration {
        owner,
        active,
        key_matches: key == expected_key,
    }))
}

/// The displacement check (spec §3.4): a session key is valid for `owner`
/// only if `ownerOfKey(key)` returns a registration with `status = Active`,
/// `owner` equal to `owner`, and a byte-identical `external_key`.
pub fn key_valid_for(reg: &Option<KeyRegistration>, owner: &AccountAddress) -> bool {
    match reg {
        Some(r) => r.active && r.key_matches && r.owner == *owner,
        None => false,
    }
}

/// Compare both registries' module references with the pinned ones.
pub fn check_module_refs(host: &Host<crate::contract::State>, config: &Config) -> Result<(), RegistryError> {
    let a = host
        .contract_module_reference(config.cis8004)
        .map_err(|_| RegistryError::Changed)?;
    if a.bytes != config.cis8004_module.0 {
        return Err(RegistryError::Changed);
    }
    let b = host
        .contract_module_reference(config.cis8)
        .map_err(|_| RegistryError::Changed)?;
    if b.bytes != config.cis8_module.0 {
        return Err(RegistryError::Changed);
    }
    Ok(())
}

/// Invoke a registry view and return its raw return value.
fn invoke_view(
    host: &Host<crate::contract::State>,
    to: &ContractAddress,
    entrypoint: &'static str,
    param: &[u8],
) -> PResult<Vec<u8>> {
    let response = host.invoke_contract_raw_read_only(
        to,
        Parameter::new_unchecked(param),
        EntrypointName::new_unchecked(entrypoint),
        Amount::zero(),
    );
    match response {
        Ok(Some(mut rv)) => {
            let size = rv.size() as usize;
            let mut buf = vec![0u8; size];
            rv.read_exact(&mut buf).map_err(|_| RegistryError::Parse)?;
            Ok(buf)
        }
        // A V0 contract answered: not the registry we pinned.
        Ok(None) => Err(RegistryError::Changed),
        Err(CallContractError::LogicReject {
            ..
        }) => Err(RegistryError::Rejected),
        Err(_) => Err(RegistryError::Changed),
    }
}

/// CIS-8004 `agentOf(token)`. `Ok(None)` if the agent does not exist.
pub fn agent_of(
    host: &Host<crate::contract::State>,
    config: &Config,
    token: u64,
) -> PResult<Option<AgentInfo>> {
    let mut param = [0u8; 9];
    param[0] = 8;
    param[1..].copy_from_slice(&token.to_le_bytes());
    match invoke_view(host, &config.cis8004, "agentOf", &param) {
        Ok(bytes) => parse_agent_of(&bytes, token),
        // `agentOf` rejects (AgentNotFound) for unknown tokens on some
        // registry versions; treat that as "no such agent".
        Err(RegistryError::Rejected) => Ok(None),
        Err(e) => Err(e),
    }
}

/// CIS-8 `ownerOfKey(key)`.
pub fn owner_of_key(
    host: &Host<crate::contract::State>,
    config: &Config,
    key: &ExternalKeyId,
) -> PResult<Option<KeyRegistration>> {
    let key_bytes = to_bytes(key);
    match invoke_view(host, &config.cis8, "ownerOfKey", &key_bytes) {
        Ok(bytes) => parse_owner_of_key(&bytes, &key_bytes),
        // A rejected lookup (e.g. a malformed key) means "not bound".
        Err(RegistryError::Rejected) => Ok(None),
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;

    fn agent_view(token: u64, wallet: Option<[u8; 32]>, status: u8, trailing: &[u8]) -> Vec<u8> {
        let mut v = std::vec![1u8, 8];
        v.extend_from_slice(&token.to_le_bytes());
        v.extend_from_slice(&[7u8; 32]); // owner
        v.push(1); // agent_uri Some
        v.extend_from_slice(&3u32.to_le_bytes());
        v.extend_from_slice(b"uri");
        v.push(1); // metadata_hash Some
        v.extend_from_slice(&[9u8; 32]);
        v.push(1); // external_reference Some
        v.extend_from_slice(&[0u8; 16]);
        v.push(0); // Cis8
        for s in [&b"ccdtab:session-v1"[..], &b"ed25519"[..], &[5u8; 32][..]] {
            v.extend_from_slice(&(s.len() as u32).to_le_bytes());
            v.extend_from_slice(s);
        }
        match wallet {
            Some(w) => {
                v.push(1);
                v.extend_from_slice(&w);
            }
            None => v.push(0),
        }
        v.push(status);
        v.extend_from_slice(&1234u64.to_le_bytes()); // registered_at
        v.push(0); // revoked_at None
        v.push(0); // revocation_reason None
        v.extend_from_slice(&1u32.to_le_bytes()); // one metadata entry
        v.extend_from_slice(&1u32.to_le_bytes());
        v.extend_from_slice(b"k");
        v.extend_from_slice(&2u32.to_le_bytes());
        v.extend_from_slice(b"vv");
        v.extend_from_slice(trailing);
        v
    }

    #[test]
    fn agent_view_parses() {
        let v = agent_view(42, Some([3u8; 32]), 0, &[]);
        let a = parse_agent_of(&v, 42).unwrap().unwrap();
        assert_eq!(a.owner, AccountAddress([7u8; 32]));
        assert_eq!(a.wallet, Some(AccountAddress([3u8; 32])));
        assert!(a.active);
        let v = agent_view(42, None, 1, &[]);
        let a = parse_agent_of(&v, 42).unwrap().unwrap();
        assert_eq!(a.wallet, None);
        assert!(!a.active);
    }

    #[test]
    fn agent_view_is_strict() {
        // trailing byte
        assert_eq!(parse_agent_of(&agent_view(42, None, 0, &[0]), 42), Err(RegistryError::Parse));
        // unknown status tag
        assert_eq!(parse_agent_of(&agent_view(42, None, 2, &[]), 42), Err(RegistryError::Parse));
        // wrong token id
        assert_eq!(parse_agent_of(&agent_view(42, None, 0, &[]), 43), Err(RegistryError::Parse));
        // truncated
        let v = agent_view(42, None, 0, &[]);
        assert_eq!(parse_agent_of(&v[..v.len() - 1], 42), Err(RegistryError::Parse));
        // unknown option tag
        let mut v = agent_view(42, None, 0, &[]);
        v[0] = 2;
        assert_eq!(parse_agent_of(&v, 42), Err(RegistryError::Parse));
        // unknown external reference kind
        let mut v = agent_view(42, None, 0, &[]);
        let kind_pos = 1 + 9 + 32 + 1 + 4 + 3 + 1 + 32 + 1 + 16;
        assert_eq!(v[kind_pos], 0);
        v[kind_pos] = 1;
        assert_eq!(parse_agent_of(&v, 42), Err(RegistryError::Parse));
        // bad token id length prefix
        let mut v = agent_view(42, None, 0, &[]);
        v[1] = 4;
        assert_eq!(parse_agent_of(&v, 42), Err(RegistryError::Parse));
        // None with trailing bytes
        assert_eq!(parse_agent_of(&[0, 0], 42), Err(RegistryError::Parse));
        assert_eq!(parse_agent_of(&[0], 42), Ok(None));
        assert_eq!(parse_agent_of(&[], 42), Err(RegistryError::Parse));
    }

    fn registration(key: &[u8], status: u8, trailing: &[u8]) -> Vec<u8> {
        let mut v = std::vec![1u8];
        v.extend_from_slice(&[4u8; 32]);
        v.extend_from_slice(key);
        v.extend_from_slice(&14u32.to_le_bytes());
        v.extend_from_slice(b"solana-ed25519");
        v.extend_from_slice(&0u32.to_le_bytes());
        v.push(status);
        v.extend_from_slice(&99u64.to_le_bytes());
        v.extend_from_slice(trailing);
        v
    }

    #[test]
    fn registration_parses_and_is_strict() {
        let key = to_bytes(&ExternalKeyId::session_key([5u8; 32]));
        let other = to_bytes(&ExternalKeyId::session_key([6u8; 32]));
        let r = parse_owner_of_key(&registration(&key, 0, &[]), &key).unwrap().unwrap();
        assert!(r.active && r.key_matches);
        assert_eq!(r.owner, AccountAddress([4u8; 32]));
        assert!(key_valid_for(&Some(r.clone()), &AccountAddress([4u8; 32])));
        assert!(!key_valid_for(&Some(r), &AccountAddress([5u8; 32])));
        let r = parse_owner_of_key(&registration(&other, 0, &[]), &key).unwrap().unwrap();
        assert!(!r.key_matches);
        assert!(!key_valid_for(&Some(r), &AccountAddress([4u8; 32])));
        let r = parse_owner_of_key(&registration(&key, 1, &[]), &key).unwrap().unwrap();
        assert!(!r.active);
        assert_eq!(parse_owner_of_key(&registration(&key, 0, &[1]), &key), Err(RegistryError::Parse));
        assert_eq!(parse_owner_of_key(&registration(&key, 7, &[]), &key), Err(RegistryError::Parse));
        assert_eq!(parse_owner_of_key(&[0], &key), Ok(None));
        assert!(!key_valid_for(&None, &AccountAddress([4u8; 32])));
    }
}
