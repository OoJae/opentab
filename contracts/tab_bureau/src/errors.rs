//! Rejection errors of `tab_bureau` (spec §3.10, codes -7300 to -7335).

use concordium_std::*;

/// Every way an entrypoint of `tab_bureau` can reject.
///
/// The numeric code of each variant is fixed by the spec and returned to the
/// caller as the contract's reject reason. Codes are assigned explicitly (see
/// [`Error::code`]); they do not follow declaration order.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Error {
    /// -7300: the parameter could not be parsed, had trailing bytes, or holds
    /// a value outside its domain.
    ParseParams,
    /// -7301: the sender may not call this entrypoint.
    Unauthorized,
    /// -7302: a signed message names another genesis, bureau or tab.
    WrongDomain,
    /// -7303: a signed message or the line has expired.
    Expired,
    /// -7304: the terms, agreement or limit message was already used.
    Replay,
    /// -7305: a registry module reference differs from the pinned one, or a
    /// registry could not be invoked.
    RegistryChanged,
    /// -7306: a registry response could not be parsed strictly.
    RegistryParse,
    /// -7307: the agent is revoked or does not exist.
    AgentNotActive,
    /// -7308: the agent's owner is not who it must be.
    NotAgentOwner,
    /// -7309: the agent has no `agent_wallet`.
    NoAgentWallet,
    /// -7310: a session key is revoked, displaced or does not match.
    KeyNotBound,
    /// -7311: a signature (or the message it covers) does not verify.
    BadSignature,
    /// -7312: the attestor key is not allow-listed.
    UnknownAttestor,
    /// -7313: a credential's identity provider is not allowed.
    PolicyIdp,
    /// -7314: a credential expires too early.
    PolicyValidity,
    /// -7315: a credential is too young for the tier.
    PolicyAge,
    /// -7316: the standing key is flagged.
    Flagged,
    /// -7317: the seller token is not registered.
    UnknownSeller,
    /// -7318: the seller policy rejects this buyer or is malformed.
    SellerPolicy,
    /// -7319: the seller's daily new-tab budget is used up.
    DailyBudget,
    /// -7320: a limit is zero, or exceeds a cap, a headroom or a maximum
    /// (including the per-seller maximum and the open tabs of one line).
    OverLimit,
    /// -7321: a cycle length, grace period, cycle number, voucher time or
    /// configured time window is out of range.
    CycleOutOfRange,
    /// -7322: a lane number or lane count is out of range or not increasing.
    LaneOutOfRange,
    /// -7323: a lane's seq or charged total is below the recorded value.
    LaneRegressed,
    /// -7324: the close voucher's total is not the recomputed sum.
    TotalMismatch,
    /// -7325: the attached amount is not the amount due, or nothing is due.
    AmountMismatch,
    /// -7326: the default report comes before the settle window has passed.
    TooEarly,
    /// -7327: the vouchers prove no unsettled debt.
    NoDebt,
    /// -7328: the tab is not in a state that allows the operation.
    TabNotActive,
    /// -7329: the line is not active.
    LineNotActive,
    /// -7330: CCD was attached to an entrypoint that takes none.
    NonZeroAmount,
    /// -7331: forwarding CCD to the seller wallet failed.
    TransferFailed,
    /// -7332: the seller owner is the line owner.
    SameOwner,
    /// -7333: the line, tab, standing record or module does not exist.
    NotFound,
    /// -7334: an arithmetic overflow, or too many events in one call.
    Overflow,
    /// -7335: the seller's registry wallet differs from its snapshot.
    WalletChanged,
}

impl Error {
    /// The reject code of this error, as fixed by spec §3.10.
    pub const fn code(self) -> i32 {
        match self {
            Error::ParseParams => -7300,
            Error::Unauthorized => -7301,
            Error::WrongDomain => -7302,
            Error::Expired => -7303,
            Error::Replay => -7304,
            Error::RegistryChanged => -7305,
            Error::RegistryParse => -7306,
            Error::AgentNotActive => -7307,
            Error::NotAgentOwner => -7308,
            Error::NoAgentWallet => -7309,
            Error::KeyNotBound => -7310,
            Error::BadSignature => -7311,
            Error::UnknownAttestor => -7312,
            Error::PolicyIdp => -7313,
            Error::PolicyValidity => -7314,
            Error::PolicyAge => -7315,
            Error::Flagged => -7316,
            Error::UnknownSeller => -7317,
            Error::SellerPolicy => -7318,
            Error::DailyBudget => -7319,
            Error::OverLimit => -7320,
            Error::CycleOutOfRange => -7321,
            Error::LaneOutOfRange => -7322,
            Error::LaneRegressed => -7323,
            Error::TotalMismatch => -7324,
            Error::AmountMismatch => -7325,
            Error::TooEarly => -7326,
            Error::NoDebt => -7327,
            Error::TabNotActive => -7328,
            Error::LineNotActive => -7329,
            Error::NonZeroAmount => -7330,
            Error::TransferFailed => -7331,
            Error::SameOwner => -7332,
            Error::NotFound => -7333,
            Error::Overflow => -7334,
            Error::WalletChanged => -7335,
        }
    }

    /// All errors, in code order. Used by tests and tooling.
    pub const ALL: [Error; 36] = [
        Error::ParseParams,
        Error::Unauthorized,
        Error::WrongDomain,
        Error::Expired,
        Error::Replay,
        Error::RegistryChanged,
        Error::RegistryParse,
        Error::AgentNotActive,
        Error::NotAgentOwner,
        Error::NoAgentWallet,
        Error::KeyNotBound,
        Error::BadSignature,
        Error::UnknownAttestor,
        Error::PolicyIdp,
        Error::PolicyValidity,
        Error::PolicyAge,
        Error::Flagged,
        Error::UnknownSeller,
        Error::SellerPolicy,
        Error::DailyBudget,
        Error::OverLimit,
        Error::CycleOutOfRange,
        Error::LaneOutOfRange,
        Error::LaneRegressed,
        Error::TotalMismatch,
        Error::AmountMismatch,
        Error::TooEarly,
        Error::NoDebt,
        Error::TabNotActive,
        Error::LineNotActive,
        Error::NonZeroAmount,
        Error::TransferFailed,
        Error::SameOwner,
        Error::NotFound,
        Error::Overflow,
        Error::WalletChanged,
    ];

    /// Look an error up by its reject code.
    pub fn from_code(code: i32) -> Option<Error> {
        Error::ALL.iter().copied().find(|e| e.code() == code)
    }
}

impl From<Error> for Reject {
    #[inline(always)]
    fn from(e: Error) -> Self {
        Reject::new(e.code()).unwrap_or_default()
    }
}

impl From<ParseError> for Error {
    #[inline(always)]
    fn from(_: ParseError) -> Self {
        Error::ParseParams
    }
}

impl From<LogError> for Error {
    #[inline(always)]
    fn from(_: LogError) -> Self {
        Error::Overflow
    }
}

impl From<TransferError> for Error {
    #[inline(always)]
    fn from(_: TransferError) -> Self {
        Error::TransferFailed
    }
}

/// Result type of every `tab_bureau` entrypoint.
pub type BureauResult<T> = Result<T, Error>;
