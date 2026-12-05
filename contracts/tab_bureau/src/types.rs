//! Wire types of ccd-tab/v1 (spec §1, §2 and §3).
//!
//! Every type here serializes exactly as the spec describes: little-endian
//! integers, `Amount` and `Timestamp` as `u64`, hashes and account addresses
//! as 32 raw bytes, `ContractAddress` as `index: u64 ‖ subindex: u64`,
//! `Option<T>` as `0` or `1 ‖ T`, `String`/`Bytestring` with a `u32` length,
//! and every `Vec<T>` that appears in a contract parameter or return value with
//! a `u16` count (`#[concordium(size_length = 2)]`).

use concordium_std::*;

/// A 32-byte SHA-256 hash (rendered as hex by schema tooling).
pub type Hash32 = HashSha2256;

/// The all-zero hash, used where the spec asks for "32 zero bytes".
pub const ZERO_HASH: HashSha2256 = HashSha2256([0u8; 32]);

/// The hard upper bound on lanes per tab (spec: `max_lanes` is 16).
pub const MAX_LANES_HARD: u16 = 16;

/// How many seller owners one line records in `Line.stepped_by` (spec §3.3).
/// The ladder itself is tracked per standing key (see `State::steppers`).
pub const MAX_STEPPERS: usize = 8;

/// Milliseconds per day, for the sellers' daily new-tab budget.
pub const DAY_MS: u64 = 86_400_000;

/// At most this many tabs of one line are open (not Closed) at a time. This
/// bounds the `Line` record, the `closeLine` loop and the per-seller sums of
/// `openTab` and `raiseLimit`.
pub const MAX_OPEN_TABS_PER_LINE: usize = 32;

/// Accepted tab cycles (`TabAgreementV1.cycle_ms`): 1 minute to 366 days.
/// Shorter cycles would run cycle numbers past the `u32` that reports carry;
/// longer ones would push the report and close times past `u64` arithmetic.
pub const MIN_CYCLE_MS: u64 = 60_000;
pub const MAX_CYCLE_MS: u64 = 366 * DAY_MS;

/// Bounds of `Config.settle_window_ms` (1 minute to 7 days), checked by
/// `init` and `setParams`.
pub const MIN_SETTLE_WINDOW_MS: u64 = 60_000;
pub const MAX_SETTLE_WINDOW_MS: u64 = 7 * DAY_MS;

/// Bounds of `Config.flag_ttl_ms` (1 minute to 366 days), checked by `init`
/// and `setParams`.
pub const MIN_FLAG_TTL_MS: u64 = 60_000;
pub const MAX_FLAG_TTL_MS: u64 = 366 * DAY_MS;

/// How long after credit stops a seller may still serve a call: tab-gate
/// caches `check_spend` for up to 30 s, so a buyer-side close treats calls
/// up to one minute after the stop as part of the tab.
pub const CREDIT_STOP_SLACK_MS: u64 = 60_000;

/// CIS-2 `TokenIdU64` wire form used by CIS-8004: the byte `8`, then the
/// token id as a little-endian `u64`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct AgentTokenId(pub u64);

impl Serial for AgentTokenId {
    fn serial<W: Write>(&self, out: &mut W) -> Result<(), W::Err> {
        out.write_u8(8)?;
        out.write_u64(self.0)
    }
}

impl Deserial for AgentTokenId {
    fn deserial<R: Read>(source: &mut R) -> ParseResult<Self> {
        if source.read_u8()? != 8 {
            return Err(ParseError::default());
        }
        Ok(AgentTokenId(source.read_u64()?))
    }
}

impl schema::SchemaType for AgentTokenId {
    fn get_type() -> schema::Type {
        schema::Type::ByteList(schema::SizeLength::U8)
    }
}

/// CIS-8 `ExternalKeyId`: `namespace: String ‖ key_type: String ‖
/// public_key: Bytestring`, all with `u32` lengths.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct ExternalKeyId {
    pub namespace: String,
    pub key_type: String,
    pub public_key: Vec<u8>,
}

/// Namespace of buyer and seller session keys in CIS-8 (spec §1.2).
pub const SESSION_NAMESPACE: &str = "ccdtab:session-v1";
/// Namespace of attestor keys in CIS-8 (spec §1.2).
pub const ATTESTOR_NAMESPACE: &str = "ccdtab:attestor-v1";
/// Key type of every ccd-tab key in CIS-8.
pub const KEY_TYPE_ED25519: &str = "ed25519";
/// CIS-8 proof scheme used to bind ccd-tab keys (raw ed25519).
pub const PROOF_SCHEME: &str = "solana-ed25519";
/// Key type of an EVM session key in CIS-8: a 33-byte SEC1 compressed
/// secp256k1 key (spec §1.2). The live CIS-8 module stores and returns EVM
/// keys in this form, so it is the only form a line may pin.
pub const KEY_TYPE_SECP256K1_COMPRESSED: &str = "secp256k1-compressed";
/// CIS-8 proof scheme that binds an EVM key (EIP-191 `personal_sign`).
pub const PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN: &str = "ethereum-personal-sign";
/// Prefix of the CAIP-2 namespace of an EVM chain (`eip155:<chain id>`).
pub const EIP155_NAMESPACE_PREFIX: &str = "eip155:";

/// A buyer session key, by signature scheme (spec §1.2, §2.0). The scheme is
/// a function of the pinned `ExternalKeyId` alone, never of a message or a
/// signature.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionKey {
    /// `ccdtab:session-v1` / `ed25519` / 32 bytes: ed25519 over the message.
    Ed25519(PublicKeyEd25519),
    /// `eip155:<chain id>` / `secp256k1-compressed` / 33 bytes: ECDSA
    /// secp256k1 over the EIP-191 `personal_sign` digest of the message.
    Secp256k1(PublicKeyEcdsaSecp256k1),
}

/// A 64-byte session signature: ed25519 `R‖S`, or secp256k1 `r‖s` (low S),
/// as the line's pinned key requires. The same type as before, so every
/// parameter layout and the schema (`ByteArray(64)`) are unchanged.
pub type SessionSig = SignatureEd25519;

/// Whether `namespace` is `eip155:` followed by an EIP-155 chain id: 1 to 32
/// decimal digits (the CAIP-2 reference length), without a leading zero.
pub fn is_eip155_namespace(namespace: &str) -> bool {
    match namespace.strip_prefix(EIP155_NAMESPACE_PREFIX) {
        Some(reference) => {
            let digits = reference.as_bytes();
            !digits.is_empty()
                && digits.len() <= 32
                && digits[0] != b'0'
                && digits.iter().all(|d| d.is_ascii_digit())
        }
        None => false,
    }
}

impl ExternalKeyId {
    /// A ccd-tab session key: namespace `ccdtab:session-v1`, type `ed25519`.
    pub fn session_key(public_key: [u8; 32]) -> Self {
        ExternalKeyId {
            namespace: String::from(SESSION_NAMESPACE),
            key_type: String::from(KEY_TYPE_ED25519),
            public_key: public_key.to_vec(),
        }
    }

    /// The ed25519 public key if this is a well-formed ccd-tab session key
    /// (namespace `ccdtab:session-v1`, key type `ed25519`, 32-byte key).
    pub fn session_ed25519(&self) -> Option<PublicKeyEd25519> {
        if self.namespace != SESSION_NAMESPACE || self.key_type != KEY_TYPE_ED25519 {
            return None;
        }
        let bytes: [u8; 32] = self.public_key.as_slice().try_into().ok()?;
        Some(PublicKeyEd25519(bytes))
    }

    /// The secp256k1 public key if this is a well-formed EVM session key:
    /// namespace `eip155:<chain id>` (see [`is_eip155_namespace`]), key type
    /// `secp256k1-compressed`, and a 33-byte key whose first byte is `02` or
    /// `03`. An uncompressed key (65 bytes, `secp256k1-uncompressed`) is not
    /// one: CIS-8 answers `ownerOfKey` with the compressed form.
    pub fn session_secp256k1(&self) -> Option<PublicKeyEcdsaSecp256k1> {
        if !is_eip155_namespace(&self.namespace) || self.key_type != KEY_TYPE_SECP256K1_COMPRESSED {
            return None;
        }
        let bytes: [u8; 33] = self.public_key.as_slice().try_into().ok()?;
        if bytes[0] != 0x02 && bytes[0] != 0x03 {
            return None;
        }
        Some(PublicKeyEcdsaSecp256k1(bytes))
    }

    /// A buyer session key of either scheme (spec §1.2, §3.5 condition 5).
    /// Seller session keys stay ed25519 ([`Self::session_ed25519`]).
    pub fn buyer_session_key(&self) -> Option<SessionKey> {
        self.session_ed25519()
            .map(SessionKey::Ed25519)
            .or_else(|| self.session_secp256k1().map(SessionKey::Secp256k1))
    }
}

// ---------------------------------------------------------------------------
// §2 Signed messages. Each struct is the message *body* (all fields after the
// domain tag). `messages.rs` prepends the tag to build the signing bytes.
// ---------------------------------------------------------------------------

/// §2.1 `LineTermsV1` body.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct LineTerms {
    pub genesis: Hash32,
    pub bureau: ContractAddress,
    pub buyer_token: AgentTokenId,
    pub owner: AccountAddress,
    /// `H(serialize(ExternalKeyId of the buyer session key))`.
    pub session_key_hash: Hash32,
    pub line_limit: Amount,
    pub per_seller_max: Amount,
    pub max_cycle_ms: u64,
    pub valid_until: Timestamp,
    pub nonce: u64,
    /// `openLine` must land before this.
    pub expiry: Timestamp,
}

/// §2.2 `ConsentAttestationV1` body.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct ConsentAttestation {
    pub genesis: Hash32,
    pub bureau: ContractAddress,
    pub owner: AccountAddress,
    pub terms_hash: Hash32,
    pub vra_tx: Hash32,
    pub vaa_tx: Hash32,
    pub statements_hash: Hash32,
    /// 0 = T0, 1 = T1, 2 = T2.
    pub tier: u8,
    /// HMAC subject key for T1/T2; 32 zero bytes for T0.
    pub subject_key: Hash32,
    pub valid_until: Timestamp,
}

/// §2.3 `TabAgreementV1` body.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct TabAgreement {
    pub genesis: Hash32,
    pub bureau: ContractAddress,
    pub line_id: u64,
    pub seller_token: AgentTokenId,
    /// Must equal the seller's snapshot wallet.
    pub seller_wallet: AccountAddress,
    pub limit: Amount,
    pub cycle_ms: u64,
    pub grace_ms: u64,
    /// 1..=16.
    pub max_lanes: u16,
    pub price_schedule_hash: Hash32,
    pub terms_hash: Hash32,
    pub handshake_hash: Hash32,
    pub nonce: u64,
    pub expiry: Timestamp,
}

/// §2.4 `VoucherV1` body.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Voucher {
    pub genesis: Hash32,
    pub bureau: ContractAddress,
    pub tab_id: u64,
    pub lane: u16,
    pub seq: u64,
    pub acked_cumulative: Amount,
    pub max_price: Amount,
    pub request_hash: Hash32,
    pub prev_receipt_hash: Hash32,
    pub issued_at: Timestamp,
}

/// §2.5 `ReceiptV1` body.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Receipt {
    pub genesis: Hash32,
    pub bureau: ContractAddress,
    pub tab_id: u64,
    pub lane: u16,
    pub seq: u64,
    pub voucher_hash: Hash32,
    pub response_hash: Hash32,
    pub charged: Amount,
    pub charged_cumulative: Amount,
    pub issued_at: Timestamp,
}

/// §2.6 `LaneState`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct LaneState {
    pub lane: u16,
    /// Highest receipted seq on this lane.
    pub seq: u64,
    /// That receipt's `charged_cumulative`.
    pub charged_cumulative: Amount,
    pub last_receipt_hash: Hash32,
}

/// §2.6 `CloseVoucherV1` body (`lane_count: u16` then the lanes).
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct CloseVoucher {
    pub genesis: Hash32,
    pub bureau: ContractAddress,
    pub tab_id: u64,
    pub cycle: u32,
    #[concordium(size_length = 2)]
    pub lanes: Vec<LaneState>,
    /// Sum of `charged_cumulative` over all lanes ever used.
    pub total: Amount,
    pub issued_at: Timestamp,
}

/// §2.7 `CloseAckV1` body.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct CloseAck {
    pub genesis: Hash32,
    pub bureau: ContractAddress,
    pub tab_id: u64,
    pub cycle: u32,
    /// `H(CloseVoucherV1)`, tag included.
    pub close_hash: Hash32,
    pub issued_at: Timestamp,
}

/// §2.8 `ReportV1` body.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Report {
    pub genesis: Hash32,
    pub bureau: ContractAddress,
    pub tab_id: u64,
    pub cycle: u32,
    /// `H(serialized vouchers exactly as in ReportDefaultParams)`.
    pub vouchers_hash: Hash32,
    pub issued_at: Timestamp,
}

/// §2.9 `LimitV1` body (P2).
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct LimitRaise {
    pub genesis: Hash32,
    pub bureau: ContractAddress,
    pub tab_id: u64,
    pub new_limit: Amount,
    pub nonce: u64,
    pub expiry: Timestamp,
}

// ---------------------------------------------------------------------------
// §3.2 Configuration
// ---------------------------------------------------------------------------

/// §3.2 `Config`, the `init` parameter and the return value of `config`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub genesis: Hash32,
    pub cis8004: ContractAddress,
    /// Pinned CIS-8004 module reference.
    pub cis8004_module: Hash32,
    pub cis8: ContractAddress,
    /// Pinned CIS-8 module reference.
    pub cis8_module: Hash32,
    pub admin: AccountAddress,
    /// Identity providers accepted in `ctx.policies()`.
    #[concordium(size_length = 2)]
    pub allowed_idps: Vec<u32>,
    #[concordium(size_length = 2)]
    pub attestors: Vec<PublicKeyEd25519>,
    /// Flagged attestors; their lines are excluded from metrics.
    #[concordium(size_length = 2)]
    pub ci_attestors: Vec<PublicKeyEd25519>,
    /// T0, T1, T2 base caps.
    pub tier_base: [Amount; 3],
    /// Cap ladder ceiling: `cap = base * 2^min(k, max_steps)`.
    pub max_steps: u8,
    /// Smallest settlement that can earn a ladder step.
    pub min_step: Amount,
    /// 1..=16.
    pub max_lanes: u16,
    pub settle_window_ms: u64,
    pub flag_ttl_ms: u64,
    /// Per tier; 0 on testnet.
    pub min_identity_age_ms: [u64; 3],
}

// ---------------------------------------------------------------------------
// §3.6 / §3.7 parameters
// ---------------------------------------------------------------------------

/// §3.6 `SellerPolicy`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct SellerPolicy {
    pub max_tab_limit: Amount,
    pub min_buyer_tier: u8,
    pub min_buyer_k: u8,
    pub min_cycle_ms: u64,
    pub max_cycle_ms: u64,
    pub max_new_tabs_per_day: u32,
    pub price_schedule_hash: Hash32,
    /// 0 or 1 (informational for tab-gate).
    pub admit_badge_invalid: u8,
}

/// §3.6 `RegisterSellerParams`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct RegisterSellerParams {
    pub seller_token: AgentTokenId,
    pub session_key: ExternalKeyId,
    pub policy: SellerPolicy,
}

/// §3.6 `OpenLineParams`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct OpenLineParams {
    pub terms: LineTerms,
    pub session_key: ExternalKeyId,
    pub attestation: ConsentAttestation,
    pub attestor_key: PublicKeyEd25519,
    pub attestation_sig: SignatureEd25519,
}

/// §3.6 `OpenTabParams`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct OpenTabParams {
    pub agreement: TabAgreement,
    /// By the line's pinned session key, in its scheme ([`SessionSig`]).
    pub buyer_sig: SessionSig,
    /// By the seller's pinned session key.
    pub seller_sig: SignatureEd25519,
}

/// §3.6 `SettleTabParams`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct SettleTabParams {
    pub close: CloseVoucher,
    /// By the line's pinned session key, in its scheme ([`SessionSig`]).
    pub buyer_sig: SessionSig,
    /// `CloseAckV1` signature by the seller key. The acknowledged message is
    /// rebuilt from `close` with `issued_at = close.issued_at`.
    pub ack_sig: Option<SignatureEd25519>,
}

/// §3.6 `SignedVoucher`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct SignedVoucher {
    pub voucher: Voucher,
    /// By the line's pinned session key, in its scheme ([`SessionSig`]).
    pub sig: SessionSig,
}

/// §3.6 `ReportDefaultParams`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct ReportDefaultParams {
    pub tab_id: u64,
    pub cycle: u32,
    /// At most 16, one per lane, increasing lanes.
    #[concordium(size_length = 2)]
    pub vouchers: Vec<SignedVoucher>,
    /// `ReportV1` by the seller key. The reported message is rebuilt with
    /// `issued_at` = the end of `cycle` (`opened_at + (cycle + 1) * cycle_ms`).
    pub report_sig: Option<SignatureEd25519>,
}

/// §3.7 `clearFlag(StandingKey, evidence_hash)`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct ClearFlagParams {
    pub key: StandingKey,
    pub evidence_hash: Hash32,
}

/// `resolveDefault(tab_id, evidence_hash)` by the admin after human review
/// (not in the spec): returns a Defaulted tab to Active without payment.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct ResolveDefaultParams {
    pub tab_id: u64,
    pub evidence_hash: Hash32,
}

/// §3.7 `pruneExpired(Vec<StandingKey>)`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct PruneParams {
    #[concordium(size_length = 2)]
    pub keys: Vec<StandingKey>,
}

/// §3.7 `raiseLimit(tab_id, LimitV1 body, seller_sig)` (P2).
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct RaiseLimitParams {
    pub tab_id: u64,
    pub limit: LimitRaise,
    pub seller_sig: SignatureEd25519,
}

/// §3.7 `setParams`: every numeric parameter of [`Config`], plus the admin.
/// An `admin` other than the current one is only proposed: it takes over
/// when that account calls `acceptAdmin`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct SetParamsParams {
    pub tier_base: [Amount; 3],
    pub max_steps: u8,
    pub min_step: Amount,
    pub max_lanes: u16,
    pub settle_window_ms: u64,
    pub flag_ttl_ms: u64,
    pub min_identity_age_ms: [u64; 3],
    pub admin: AccountAddress,
}

/// §3.7 `setAllowLists`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct SetAllowListsParams {
    #[concordium(size_length = 2)]
    pub allowed_idps: Vec<u32>,
    #[concordium(size_length = 2)]
    pub attestors: Vec<PublicKeyEd25519>,
    #[concordium(size_length = 2)]
    pub ci_attestors: Vec<PublicKeyEd25519>,
}

/// §3.7 `repinRegistry(cis8004_module, cis8_module)`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct RepinParams {
    pub cis8004_module: Hash32,
    pub cis8_module: Hash32,
}

/// §3.7 `upgrade`: the new module and an optional migration call on self.
#[derive(Serial, Deserial, SchemaType, Clone, Debug)]
pub struct UpgradeParams {
    pub module: ModuleReference,
    pub migrate: Option<(OwnedEntrypointName, OwnedParameter)>,
}

/// §3.8 `check_spend(tab_id, amount_after)`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct CheckSpendParams {
    pub tab_id: u64,
    /// The tab's cumulative charged total (all lanes) after the call being
    /// decided. Outstanding = `amount_after - settled_total`.
    pub amount_after: Amount,
}

/// §3.8 `capOf(StandingKey, tier)`.
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct CapOfParams {
    pub key: StandingKey,
    pub tier: u8,
}

// ---------------------------------------------------------------------------
// §3.3 State records (also the view return values)
// ---------------------------------------------------------------------------

/// `StandingKey ::= (0) AccountAddress | (1) Hash`.
#[derive(Serial, Deserial, SchemaType, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum StandingKey {
    /// T0: the owner account.
    Account(AccountAddress),
    /// T1/T2: the HMAC subject key.
    Subject(Hash32),
}

/// Payment standing of one standing key (spec §3.3, field order as spec).
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Standing {
    pub k: u8,
    pub open_limits: Amount,
    pub open_defaults: u16,
    pub flag_until: Timestamp,
    pub defaults_total: u32,
    pub on_time_cycles: u32,
}

impl Default for Standing {
    fn default() -> Self {
        Standing {
            k: 0,
            open_limits: Amount::zero(),
            open_defaults: 0,
            flag_until: Timestamp::from_timestamp_millis(0),
            defaults_total: 0,
            on_time_cycles: 0,
        }
    }
}

impl Standing {
    /// A standing key is flagged while `open_defaults > 0 && now < flag_until`.
    pub fn is_flagged(&self, now: Timestamp) -> bool {
        self.open_defaults > 0 && now < self.flag_until
    }
}

/// A registered seller (`sellerOf` returns this record).
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Seller {
    /// Owner snapshot (the registering account).
    pub owner: AccountAddress,
    /// `agent_wallet` snapshot; settlements of this seller's tabs pay the
    /// wallet snapshotted into each tab at `openTab`.
    pub wallet: AccountAddress,
    /// Identity provider of the owner's first credential.
    pub idp: u32,
    /// `created_at` of the owner's first credential.
    pub created_at: Timestamp,
    /// Pinned seller session key.
    pub session_key: ExternalKeyId,
    pub policy: SellerPolicy,
    pub registered_at: Timestamp,
    /// Day index (`block_time_ms / 86_400_000`) of `tabs_today`.
    pub day: u64,
    /// New tabs opened on `day`.
    pub tabs_today: u32,
}

/// Status of a line.
#[derive(Serial, Deserial, SchemaType, Clone, Copy, Debug, PartialEq, Eq)]
pub enum LineStatus {
    Active,
    Closed,
}

/// A credit line (`lineOf` returns this record).
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Line {
    pub buyer_token: u64,
    /// Owner snapshot.
    pub owner: AccountAddress,
    /// `agent_wallet` snapshot of the buyer agent at `openLine`.
    pub buyer_wallet: Option<AccountAddress>,
    /// Pinned buyer session key.
    pub session_key: ExternalKeyId,
    pub tier: u8,
    pub standing_key: StandingKey,
    pub line_limit: Amount,
    pub per_seller_max: Amount,
    pub max_cycle_ms: u64,
    pub valid_until: Timestamp,
    /// Sum of the limits of this line's tabs that are Active or Defaulted.
    pub open_total: Amount,
    /// Opened with a flagged CI attestor.
    pub ci: bool,
    pub status: LineStatus,
    /// Seller owners that have earned a ladder step through this line (≤ 8,
    /// for display). Whether a seller owner may step the standing key again
    /// is decided per standing key, across all of its lines.
    #[concordium(size_length = 2)]
    pub stepped_by: Vec<AccountAddress>,
    /// Ids of this line's tabs that are not Closed (at most
    /// [`MAX_OPEN_TABS_PER_LINE`]).
    #[concordium(size_length = 2)]
    pub open_tabs: Vec<u64>,
    pub terms_hash: Hash32,
    pub opened_at: Timestamp,
}

/// Recorded state of one lane: `(seq, charged_cumulative)`.
#[derive(Serial, Deserial, SchemaType, Clone, Copy, Debug, PartialEq, Eq)]
pub struct LaneRecord {
    pub seq: u64,
    pub charged_cumulative: Amount,
}

/// Status of a tab.
#[derive(Serial, Deserial, SchemaType, Clone, Copy, Debug, PartialEq, Eq)]
pub enum TabStatus {
    Active,
    Defaulted,
    Closed,
}

/// A tab between a line and a seller (`tabOf` returns this record).
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Tab {
    pub line_id: u64,
    pub seller_token: u64,
    /// Seller owner snapshot. Only this account (or `seller_wallet`) acts
    /// for the seller side of this tab.
    pub seller_owner: AccountAddress,
    /// Seller wallet snapshot: every settlement of this tab pays it.
    pub seller_wallet: AccountAddress,
    /// Seller session key snapshot at `openTab`. `CloseAckV1` and `ReportV1`
    /// signatures are checked against the seller's current pinned key while
    /// the seller record still belongs to `seller_owner`, and against this
    /// snapshot once the seller agent has changed hands.
    pub seller_key: PublicKeyEd25519,
    pub limit: Amount,
    pub cycle_ms: u64,
    pub grace_ms: u64,
    /// `Config.settle_window_ms` when the tab was opened. Later `setParams`
    /// calls do not change the timing of existing tabs.
    pub settle_window_ms: u64,
    pub max_lanes: u16,
    pub opened_at: Timestamp,
    /// Exactly `max_lanes` entries, indexed by lane number.
    #[concordium(size_length = 2)]
    pub lanes: Vec<LaneRecord>,
    /// Always equals the sum of `lanes[*].charged_cumulative`.
    pub settled_total: Amount,
    /// Cycle named by the last settlement.
    pub last_settled_cycle: Option<u32>,
    /// Block time of the last settlement.
    pub last_settled_at: Option<Timestamp>,
    /// Whether the last settlement carried a valid seller `CloseAckV1`.
    pub last_acked: bool,
    /// Whether the last settlement was OnTime.
    pub last_on_time: bool,
    /// Lane total proven by the last default report (0 if never reported).
    /// A Defaulted tab is cured once `settled_total >= reported_total`.
    pub reported_total: Amount,
    pub status: TabStatus,
    /// Set by the buyer side (`closeTab` or `closeLine`): the tab takes no new
    /// credit from then on, and the buyer can complete the close once the
    /// seller has had a full report window for the cycle of this time.
    pub close_requested_at: Option<Timestamp>,
    /// Block time of the last cure (or `resolveDefault`). A cure restarts the
    /// seller's report window before a buyer-side close can complete.
    pub cured_at: Option<Timestamp>,
    pub agreement_hash: Hash32,
}

/// §3.8 `SpendDecision ::= (0) Go | (1) NoGo(reason: u8)`.
#[derive(Serial, Deserial, SchemaType, Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpendDecision {
    Go,
    NoGo(u8),
}

/// `NoGo` reasons of `check_spend` (spec §3.8).
pub mod nogo {
    pub const TAB_NOT_ACTIVE: u8 = 1;
    pub const LINE_NOT_ACTIVE: u8 = 2;
    pub const LINE_EXPIRED: u8 = 3;
    pub const OWNER_DEFAULTED: u8 = 4;
    pub const AGENT_REVOKED: u8 = 5;
    pub const OWNER_CHANGED: u8 = 6;
    pub const KEY_REVOKED_OR_DISPLACED: u8 = 7;
    pub const SELLER_NOT_ACTIVE: u8 = 8;
    pub const OVER_LIMIT: u8 = 9;
    pub const PAST_DUE: u8 = 10;
    pub const REGISTRY_CHANGED: u8 = 11;
}

/// `ParamsChanged.what` values.
pub mod params_changed {
    pub const SET_PARAMS: u8 = 1;
    pub const SET_ALLOW_LISTS: u8 = 2;
    pub const REPIN_REGISTRY: u8 = 3;
    pub const UPGRADE: u8 = 4;
    /// The admin proposed by `setParams` accepted the role.
    pub const ACCEPT_ADMIN: u8 = 5;
}

// ---------------------------------------------------------------------------
// §3.9 Events
// ---------------------------------------------------------------------------

/// Events of `tab_bureau`. The first byte is the tag; fields follow in order.
/// Tags avoid CIS-2 (251–255), CIS-8004 (240–245) and CIS-8 (231–233).
#[derive(Serial, Deserial, SchemaType, Clone, Debug, PartialEq, Eq)]
#[concordium(repr(u8))]
pub enum Event {
    #[concordium(tag = 1)]
    SellerRegistered { token_id: u64, policy_hash: Hash32 },
    #[concordium(tag = 2)]
    LineOpened { line_id: u64, commitment: Hash32 },
    #[concordium(tag = 3)]
    TabOpened { tab_id: u64, line_id: u64, seller_token: u64 },
    #[concordium(tag = 4)]
    TabSettled { tab_id: u64, cycle: u32, on_time: u8, acked: u8 },
    #[concordium(tag = 5)]
    CapStepped { line_id: u64, k: u8 },
    #[concordium(tag = 6)]
    DefaultReported { tab_id: u64, evidence_hash: Hash32 },
    #[concordium(tag = 7)]
    DefaultCured { tab_id: u64 },
    #[concordium(tag = 8)]
    TabClosed { tab_id: u64 },
    #[concordium(tag = 9)]
    LineClosed { line_id: u64 },
    #[concordium(tag = 10)]
    FlagCleared { evidence_hash: Hash32 },
    #[concordium(tag = 11)]
    ParamsChanged { what: u8 },
}
