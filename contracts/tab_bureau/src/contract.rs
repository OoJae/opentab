//! The `tab_bureau` contract: state, `init`, entrypoints and views (spec §3).
//!
//! Every mutable entrypoint follows the same shape: reject attached CCD
//! (except `settleTab`), parse the parameter strictly, run the checks in the
//! order the spec lists them (all registry reads happen here, before any state
//! change), then apply the effects and log the events.

use crate::{
    errors::{BureauResult, Error},
    messages::*,
    registry::*,
    rules::*,
    sig::verify_session_sig,
    types::*,
};
use concordium_std::*;

/// Contract name on chain (`init_tab_bureau`, `tab_bureau.<entrypoint>`).
pub const CONTRACT_NAME: &str = "tab_bureau";

/// At most this many tabs are closed by one `closeLine` call, so the call
/// stays within the per-call event limit. Remaining tabs stay open and can be
/// closed with `closeTab`.
pub const MAX_TABS_CLOSED_PER_CALL: usize = 60;

/// Contract state (spec §3.3).
#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "S")]
pub struct State<S: HasStateApi = StateApi> {
    pub config: Config,
    pub sellers: StateMap<u64, Seller, S>,
    pub lines: StateMap<u64, Line, S>,
    pub tabs: StateMap<u64, Tab, S>,
    pub standing: StateMap<StandingKey, Standing, S>,
    /// Terms hashes already used by `openLine`.
    pub used_terms: StateSet<Hash32, S>,
    /// Agreement hashes already used by `openTab` (and `LimitV1` hashes used
    /// by `raiseLimit`; the domain tags keep the two apart).
    pub used_agreements: StateSet<Hash32, S>,
    pub next_line_id: u64,
    pub next_tab_id: u64,
    /// Per standing key: the seller owners whose acknowledged settlements
    /// earned it a ladder step since its last default (so `k` equals the
    /// list's length). Each seller owner steps a standing key at most once,
    /// whichever line the settlement is on. Cleared when `k` resets.
    pub steppers: StateMap<StandingKey, Vec<AccountAddress>, S>,
    /// The admin proposed by `setParams`, until it calls `acceptAdmin`.
    pub pending_admin: Option<AccountAddress>,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Parse the whole parameter as `T`; trailing bytes are a parse error.
fn parse_exact<T: Deserial, C: HasCommonData>(ctx: &C) -> BureauResult<T> {
    let mut cursor = ctx.parameter_cursor();
    let value = T::deserial(&mut cursor).map_err(|_| Error::ParseParams)?;
    let mut extra = [0u8; 1];
    match cursor.read(&mut extra) {
        Ok(0) => Ok(value),
        _ => Err(Error::ParseParams),
    }
}

/// Spec §3.1: every entrypoint except `settleTab` rejects attached CCD.
fn ensure_no_amount(amount: Amount) -> BureauResult<()> {
    if amount.micro_ccd == 0 {
        Ok(())
    } else {
        Err(Error::NonZeroAmount)
    }
}

fn require_admin(ctx: &ReceiveContext, config: &Config) -> BureauResult<()> {
    if ctx.sender() == Address::Account(config.admin) {
        Ok(())
    } else {
        Err(Error::Unauthorized)
    }
}

fn credentials<C: HasCommonData>(ctx: &C) -> impl Iterator<Item = CredentialFacts> {
    ctx.policies().map(|p| CredentialFacts {
        idp: p.identity_provider(),
        created_at: p.created_at().timestamp_millis(),
        valid_to: p.valid_to().timestamp_millis(),
    })
}

fn validate_config_params(max_lanes: u16, settle_window_ms: u64, flag_ttl_ms: u64) -> BureauResult<()> {
    if max_lanes == 0 || max_lanes > MAX_LANES_HARD {
        return Err(Error::LaneOutOfRange);
    }
    validate_windows(settle_window_ms, flag_ttl_ms)
}

fn validate_seller_policy(p: &SellerPolicy) -> BureauResult<()> {
    if p.min_cycle_ms == 0
        || p.min_cycle_ms > p.max_cycle_ms
        || p.min_buyer_tier > 2
        || p.admit_badge_invalid > 1
    {
        return Err(Error::SellerPolicy);
    }
    Ok(())
}

fn standing_of(state: &State, key: &StandingKey) -> Standing {
    state.standing.get(key).map(|s| s.clone()).unwrap_or_default()
}

/// The second standing key a line answers for. A T1/T2 line is keyed to a
/// document or company (`Subject`) but is also linked to its owner's own
/// account key, so a default under any tier blocks the same owner under
/// every tier: a T0 defaulter cannot escape by opening a T1 line, and a T1
/// default also flags the owner account. T0 lines have no linked key.
fn linked_key(line_key: &StandingKey, owner: &AccountAddress) -> Option<StandingKey> {
    match line_key {
        StandingKey::Subject(_) => Some(StandingKey::Account(*owner)),
        StandingKey::Account(_) => None,
    }
}

/// Whether the line's standing key or its linked owner-account key is flagged.
fn owner_flagged(state: &State, line_key: &StandingKey, owner: &AccountAddress, now: Timestamp) -> bool {
    standing_of(state, line_key).is_flagged(now)
        || linked_key(line_key, owner).map(|k| standing_of(state, &k).is_flagged(now)).unwrap_or(false)
}

/// Count a default against a standing key, or for more evidence on a tab that
/// is already Defaulted only renew it: `open_defaults` and `defaults_total`
/// rise once per default, the ladder resets, and the flag runs until at least
/// `flag_until_ms`.
fn record_default(state: &mut State, key: StandingKey, new_default: bool, flag_until_ms: u64) {
    let mut s = standing_of(state, &key);
    if new_default {
        s.open_defaults = s.open_defaults.saturating_add(1);
        s.defaults_total = s.defaults_total.saturating_add(1);
    }
    reset_ladder(state, &key, &mut s);
    s.flag_until = Timestamp::from_timestamp_millis(core::cmp::max(s.flag_until.timestamp_millis(), flag_until_ms));
    let _ = state.standing.insert(key, s);
}

/// One default on a line's tab is resolved (cure or admin review): lower
/// `open_defaults` on the line's standing key and on its linked key.
fn release_default(state: &mut State, line_key: &StandingKey, owner: &AccountAddress) {
    if let Some(mut s) = state.standing.get_mut(line_key) {
        s.open_defaults = s.open_defaults.saturating_sub(1);
    }
    if let Some(lk) = linked_key(line_key, owner) {
        if let Some(mut s) = state.standing.get_mut(&lk) {
            s.open_defaults = s.open_defaults.saturating_sub(1);
        }
    }
}

fn sub_amount(a: Amount, b: Amount) -> Amount {
    Amount::from_micro_ccd(a.micro_ccd.saturating_sub(b.micro_ccd))
}

/// Whether the buyer side may complete the close of an Active tab now (see
/// [`buyer_close_at`]): before that, a close by the buyer could shed a debt
/// the seller can still prove.
fn buyer_may_close(tab: &Tab, line: &Line, now: Timestamp) -> bool {
    match buyer_close_at(tab, line.valid_until) {
        Some(t) => now.timestamp_millis() >= t,
        None => false,
    }
}

/// The key that signs for the seller side of `tab` (`CloseAckV1`, `ReportV1`,
/// `LimitV1`): the seller's current pinned key while the seller record still
/// belongs to the tab's seller owner (so the seller can rotate keys), and the
/// key snapshotted at `openTab` once the seller agent has changed hands.
fn seller_key_for(state: &State, tab: &Tab) -> PublicKeyEd25519 {
    match state.sellers.get(&tab.seller_token) {
        Some(s) if s.owner == tab.seller_owner => s.session_key.session_ed25519().unwrap_or(tab.seller_key),
        _ => tab.seller_key,
    }
}

/// Sum of the limits of the line's open tabs with this seller (the same
/// seller owner or the same seller token), leaving out `except`. The line
/// holds at most [`MAX_OPEN_TABS_PER_LINE`] open tabs, so this stays cheap.
fn seller_exposure(state: &State, line: &Line, owner: &AccountAddress, token: u64, except: Option<u64>) -> u64 {
    let mut sum: u64 = 0;
    for id in line.open_tabs.iter() {
        if Some(*id) == except {
            continue;
        }
        if let Some(t) = state.tabs.get(id) {
            if t.seller_owner == *owner || t.seller_token == token {
                sum = sum.saturating_add(t.limit.micro_ccd);
            }
        }
    }
    sum
}

/// Reset the ladder of a standing key (on a default).
fn reset_ladder(state: &mut State, key: &StandingKey, standing: &mut Standing) {
    standing.k = 0;
    state.steppers.remove(key);
}

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------

/// `init_tab_bureau(Config)`.
#[init(contract = "tab_bureau", parameter = "Config", event = "Event", payable)]
fn init(ctx: &InitContext, state_builder: &mut StateBuilder, amount: Amount) -> Result<State, Error> {
    ensure_no_amount(amount)?;
    let config: Config = parse_exact(ctx)?;
    validate_config_params(config.max_lanes, config.settle_window_ms, config.flag_ttl_ms)?;
    Ok(State {
        config,
        sellers: state_builder.new_map(),
        lines: state_builder.new_map(),
        tabs: state_builder.new_map(),
        standing: state_builder.new_map(),
        used_terms: state_builder.new_set(),
        used_agreements: state_builder.new_set(),
        next_line_id: 0,
        next_tab_id: 0,
        steppers: state_builder.new_map(),
        pending_admin: None,
    })
}

// ---------------------------------------------------------------------------
// P0 entrypoints
// ---------------------------------------------------------------------------

/// `registerSeller(RegisterSellerParams)`, sent by the seller's owner.
#[receive(
    contract = "tab_bureau",
    name = "registerSeller",
    parameter = "RegisterSellerParams",
    mutable,
    enable_logger,
    crypto_primitives,
    payable
)]
fn register_seller(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    amount: Amount,
    logger: &mut Logger,
    crypto: &CryptoPrimitives,
) -> BureauResult<()> {
    ensure_no_amount(amount)?;
    let p: RegisterSellerParams = parse_exact(ctx)?;
    let now = ctx.metadata().slot_time();
    let sender = match ctx.sender() {
        Address::Account(a) => a,
        Address::Contract(_) => return Err(Error::NotAgentOwner),
    };
    let token = p.seller_token.0;

    let first = {
        let config = &host.state().config;
        check_module_refs(host, config)?;
        let agent = agent_of(host, config, token)?.ok_or(Error::AgentNotActive)?;
        if !agent.active {
            return Err(Error::AgentNotActive);
        }
        if agent.owner != sender {
            return Err(Error::NotAgentOwner);
        }
        let wallet = agent.wallet.ok_or(Error::NoAgentWallet)?;
        if p.session_key.session_ed25519().is_none() {
            return Err(Error::KeyNotBound);
        }
        let reg = owner_of_key(host, config, &p.session_key)?;
        if !key_valid_for(&reg, &sender) {
            return Err(Error::KeyNotBound);
        }
        let first = check_credentials(
            credentials(ctx),
            &config.allowed_idps,
            now.timestamp_millis(),
            0,
            now.timestamp_millis(),
        )?;
        validate_seller_policy(&p.policy)?;
        (first, wallet)
    };
    let (cred, wallet) = first;
    let policy_hash = crypto.hash_sha2_256(&to_bytes(&p.policy));

    let day = now.timestamp_millis() / DAY_MS;
    let state = host.state_mut();
    // Re-registering replaces the record but keeps today's new-tab count.
    let (prev_day, prev_count) = state
        .sellers
        .get(&token)
        .map(|s| (s.day, s.tabs_today))
        .unwrap_or((day, 0));
    let tabs_today = if prev_day == day {
        prev_count
    } else {
        0
    };
    let _ = state.sellers.insert(
        token,
        Seller {
            owner: sender,
            wallet,
            idp: cred.idp,
            created_at: Timestamp::from_timestamp_millis(cred.created_at),
            session_key: p.session_key,
            policy: p.policy,
            registered_at: now,
            day,
            tabs_today,
        },
    );
    logger.log(&Event::SellerRegistered {
        token_id: token,
        policy_hash,
    })?;
    Ok(())
}

/// `openLine(OpenLineParams)`, sent by the buyer agent's owner.
#[receive(
    contract = "tab_bureau",
    name = "openLine",
    parameter = "OpenLineParams",
    mutable,
    enable_logger,
    crypto_primitives,
    payable
)]
fn open_line(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    amount: Amount,
    logger: &mut Logger,
    crypto: &CryptoPrimitives,
) -> BureauResult<()> {
    ensure_no_amount(amount)?;
    let p: OpenLineParams = parse_exact(ctx)?;
    let now = ctx.metadata().slot_time();
    let self_address = ctx.self_address();
    let t = &p.terms;
    let a = &p.attestation;

    let (terms_hash, attestation_bytes, standing_key, standing, new_open_limits, buyer_wallet, is_ci) = {
        let state = host.state();
        let config = &state.config;
        if t.genesis != config.genesis || t.bureau != self_address {
            return Err(Error::WrongDomain);
        }
        if now >= t.expiry {
            return Err(Error::Expired);
        }
        let terms_hash = crypto.hash_sha2_256(&t.signing_bytes());
        if state.used_terms.contains(&terms_hash) {
            return Err(Error::Replay);
        }
        // The pinned key is a buyer session key of either scheme (ed25519,
        // or an EVM key in its compressed form).
        if crypto.hash_sha2_256(&to_bytes(&p.session_key)) != t.session_key_hash
            || p.session_key.buyer_session_key().is_none()
        {
            return Err(Error::KeyNotBound);
        }
        check_module_refs(host, config)?;
        let sender = match ctx.sender() {
            Address::Account(acc) => acc,
            Address::Contract(_) => return Err(Error::NotAgentOwner),
        };
        let agent = agent_of(host, config, t.buyer_token.0)?.ok_or(Error::AgentNotActive)?;
        if !agent.active {
            return Err(Error::AgentNotActive);
        }
        if agent.owner != sender || sender != t.owner {
            return Err(Error::NotAgentOwner);
        }
        let reg = owner_of_key(host, config, &p.session_key)?;
        if !key_valid_for(&reg, &sender) {
            return Err(Error::KeyNotBound);
        }
        if a.genesis != config.genesis || a.bureau != self_address {
            return Err(Error::WrongDomain);
        }
        if a.owner != t.owner || a.terms_hash != terms_hash {
            return Err(Error::BadSignature);
        }
        if a.tier > 2 || (a.tier > 0 && a.subject_key == ZERO_HASH) {
            return Err(Error::ParseParams);
        }
        let is_ci = config.ci_attestors.contains(&p.attestor_key);
        if !is_ci && !config.attestors.contains(&p.attestor_key) {
            return Err(Error::UnknownAttestor);
        }
        let attestation_bytes = a.signing_bytes();
        if !crypto.verify_ed25519_signature(p.attestor_key, p.attestation_sig, &attestation_bytes) {
            return Err(Error::BadSignature);
        }
        if now >= a.valid_until {
            return Err(Error::Expired);
        }
        check_credentials(
            credentials(ctx),
            &config.allowed_idps,
            t.valid_until.timestamp_millis(),
            config.min_identity_age_ms[a.tier as usize],
            now.timestamp_millis(),
        )?;
        let standing_key = if a.tier == 0 {
            StandingKey::Account(t.owner)
        } else {
            StandingKey::Subject(a.subject_key)
        };
        let standing = standing_of(state, &standing_key);
        if owner_flagged(state, &standing_key, &t.owner, now) {
            return Err(Error::Flagged);
        }
        if t.line_limit == Amount::zero() {
            return Err(Error::OverLimit);
        }
        let cap = cap_for(config, a.tier, standing.k).ok_or(Error::ParseParams)?;
        let new_open_limits = standing
            .open_limits
            .micro_ccd
            .checked_add(t.line_limit.micro_ccd)
            .ok_or(Error::OverLimit)?;
        if new_open_limits > cap.micro_ccd {
            return Err(Error::OverLimit);
        }
        (terms_hash, attestation_bytes, standing_key, standing, new_open_limits, agent.wallet, is_ci)
    };

    let attestation_hash = crypto.hash_sha2_256(&attestation_bytes);
    let commitment = crypto.hash_sha2_256(&line_commitment_preimage(&terms_hash, &attestation_hash));

    let state = host.state_mut();
    let line_id = state.next_line_id;
    state.next_line_id = line_id.checked_add(1).ok_or(Error::Overflow)?;
    let _ = state.lines.insert(
        line_id,
        Line {
            buyer_token: t.buyer_token.0,
            owner: t.owner,
            buyer_wallet,
            session_key: p.session_key.clone(),
            tier: a.tier,
            standing_key,
            line_limit: t.line_limit,
            per_seller_max: t.per_seller_max,
            max_cycle_ms: t.max_cycle_ms,
            valid_until: t.valid_until,
            open_total: Amount::zero(),
            ci: is_ci,
            status: LineStatus::Active,
            stepped_by: Vec::new(),
            open_tabs: Vec::new(),
            terms_hash,
            opened_at: now,
        },
    );
    let _ = state.used_terms.insert(terms_hash);
    let mut standing = standing;
    standing.open_limits = Amount::from_micro_ccd(new_open_limits);
    let _ = state.standing.insert(standing_key, standing);
    logger.log(&Event::LineOpened {
        line_id,
        commitment,
    })?;
    Ok(())
}

/// `openTab(OpenTabParams)`, sent by anyone.
#[receive(
    contract = "tab_bureau",
    name = "openTab",
    parameter = "OpenTabParams",
    mutable,
    enable_logger,
    crypto_primitives,
    payable
)]
fn open_tab(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    amount: Amount,
    logger: &mut Logger,
    crypto: &CryptoPrimitives,
) -> BureauResult<()> {
    ensure_no_amount(amount)?;
    let p: OpenTabParams = parse_exact(ctx)?;
    let now = ctx.metadata().slot_time();
    let self_address = ctx.self_address();
    let g = &p.agreement;
    let day = now.timestamp_millis() / DAY_MS;

    let (agreement_hash, seller, seller_key, used_today, settle_window_ms) = {
        let state = host.state();
        let config = &state.config;
        if g.genesis != config.genesis || g.bureau != self_address {
            return Err(Error::WrongDomain);
        }
        if now >= g.expiry {
            return Err(Error::Expired);
        }
        let agreement_bytes = g.signing_bytes();
        let agreement_hash = crypto.hash_sha2_256(&agreement_bytes);
        if state.used_agreements.contains(&agreement_hash) {
            return Err(Error::Replay);
        }
        let line = state.lines.get(&g.line_id).map(|l| l.clone()).ok_or(Error::NotFound)?;
        if line.status != LineStatus::Active {
            return Err(Error::LineNotActive);
        }
        if now >= line.valid_until {
            return Err(Error::Expired);
        }
        let standing = standing_of(state, &line.standing_key);
        if owner_flagged(state, &line.standing_key, &line.owner, now) {
            return Err(Error::Flagged);
        }
        let buyer_key = line.session_key.buyer_session_key().ok_or(Error::KeyNotBound)?;
        if !verify_session_sig(crypto, &buyer_key, &p.buyer_sig, &agreement_bytes) {
            return Err(Error::BadSignature);
        }
        let seller = state
            .sellers
            .get(&g.seller_token.0)
            .map(|s| s.clone())
            .ok_or(Error::UnknownSeller)?;
        check_module_refs(host, config)?;
        let seller_agent = agent_of(host, config, g.seller_token.0)?.ok_or(Error::AgentNotActive)?;
        if !seller_agent.active {
            return Err(Error::AgentNotActive);
        }
        let current_wallet = seller_agent.wallet.ok_or(Error::NoAgentWallet)?;
        if current_wallet != seller.wallet || g.seller_wallet != seller.wallet {
            return Err(Error::WalletChanged);
        }
        // A tab that pays the buyer's own accounts is self-dealing.
        if seller.owner == line.owner
            || seller_agent.owner == line.owner
            || Some(seller.owner) == line.buyer_wallet
            || seller.wallet == line.owner
            || Some(seller.wallet) == line.buyer_wallet
        {
            return Err(Error::SameOwner);
        }
        // The seller agent changed hands since it registered: the new owner
        // has to register it again first.
        if seller_agent.owner != seller.owner {
            return Err(Error::NotAgentOwner);
        }
        let seller_key = seller.session_key.session_ed25519().ok_or(Error::KeyNotBound)?;
        if !crypto.verify_ed25519_signature(seller_key, p.seller_sig, &agreement_bytes) {
            return Err(Error::BadSignature);
        }
        let buyer_agent = agent_of(host, config, line.buyer_token)?.ok_or(Error::AgentNotActive)?;
        if !buyer_agent.active {
            return Err(Error::AgentNotActive);
        }
        if buyer_agent.owner != line.owner {
            return Err(Error::NotAgentOwner);
        }
        // Both pinned session keys must still be bound to their owners in
        // CIS-8 (the displacement check): a revoked or displaced key opens
        // no new tabs.
        let buyer_reg = owner_of_key(host, config, &line.session_key)?;
        if !key_valid_for(&buyer_reg, &line.owner) {
            return Err(Error::KeyNotBound);
        }
        let seller_reg = owner_of_key(host, config, &seller.session_key)?;
        if !key_valid_for(&seller_reg, &seller.owner) {
            return Err(Error::KeyNotBound);
        }
        if g.max_lanes == 0 || g.max_lanes > config.max_lanes || g.max_lanes > MAX_LANES_HARD {
            return Err(Error::LaneOutOfRange);
        }
        let policy = &seller.policy;
        if g.cycle_ms < MIN_CYCLE_MS
            || g.cycle_ms > MAX_CYCLE_MS
            || g.cycle_ms < policy.min_cycle_ms
            || g.cycle_ms > policy.max_cycle_ms
            || g.cycle_ms > line.max_cycle_ms
            || g.grace_ms > g.cycle_ms
        {
            return Err(Error::CycleOutOfRange);
        }
        if line.tier < policy.min_buyer_tier || standing.k < policy.min_buyer_k {
            return Err(Error::SellerPolicy);
        }
        let used_today = if seller.day == day {
            seller.tabs_today
        } else {
            0
        };
        if used_today >= policy.max_new_tabs_per_day {
            return Err(Error::DailyBudget);
        }
        if g.limit == Amount::zero() || line.open_tabs.len() >= MAX_OPEN_TABS_PER_LINE {
            return Err(Error::OverLimit);
        }
        let headroom = line.line_limit.micro_ccd.saturating_sub(line.open_total.micro_ccd);
        let max_limit = core::cmp::min(
            core::cmp::min(policy.max_tab_limit.micro_ccd, line.per_seller_max.micro_ccd),
            headroom,
        );
        if g.limit.micro_ccd > max_limit {
            return Err(Error::OverLimit);
        }
        // per_seller_max bounds the owner's exposure to one seller across
        // all of that seller's open tabs on the line, not just this one.
        let exposure = seller_exposure(state, &line, &seller.owner, g.seller_token.0, None);
        if exposure.saturating_add(g.limit.micro_ccd) > line.per_seller_max.micro_ccd {
            return Err(Error::OverLimit);
        }
        (agreement_hash, seller, seller_key, used_today, config.settle_window_ms)
    };

    let state = host.state_mut();
    let tab_id = state.next_tab_id;
    state.next_tab_id = tab_id.checked_add(1).ok_or(Error::Overflow)?;
    let _ = state.tabs.insert(
        tab_id,
        Tab {
            line_id: g.line_id,
            seller_token: g.seller_token.0,
            seller_owner: seller.owner,
            seller_wallet: seller.wallet,
            seller_key,
            limit: g.limit,
            cycle_ms: g.cycle_ms,
            grace_ms: g.grace_ms,
            settle_window_ms,
            max_lanes: g.max_lanes,
            opened_at: now,
            lanes: vec![
                LaneRecord {
                    seq: 0,
                    charged_cumulative: Amount::zero(),
                };
                g.max_lanes as usize
            ],
            settled_total: Amount::zero(),
            last_settled_cycle: None,
            last_settled_at: None,
            last_acked: false,
            last_on_time: false,
            reported_total: Amount::zero(),
            status: TabStatus::Active,
            close_requested_at: None,
            cured_at: None,
            agreement_hash,
        },
    );
    {
        let mut line = state.lines.get_mut(&g.line_id).ok_or(Error::NotFound)?;
        line.open_total = Amount::from_micro_ccd(
            line.open_total.micro_ccd.checked_add(g.limit.micro_ccd).ok_or(Error::Overflow)?,
        );
        line.open_tabs.push(tab_id);
    }
    {
        let mut s = state.sellers.get_mut(&g.seller_token.0).ok_or(Error::UnknownSeller)?;
        s.day = day;
        s.tabs_today = used_today.saturating_add(1);
    }
    let _ = state.used_agreements.insert(agreement_hash);
    logger.log(&Event::TabOpened {
        tab_id,
        line_id: g.line_id,
        seller_token: g.seller_token.0,
    })?;
    Ok(())
}

/// `settleTab(SettleTabParams)`, payable: forwards exactly the attached amount
/// to the tab's seller wallet snapshot in the same transaction.
#[receive(
    contract = "tab_bureau",
    name = "settleTab",
    parameter = "SettleTabParams",
    mutable,
    enable_logger,
    crypto_primitives,
    payable
)]
fn settle_tab(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    amount: Amount,
    logger: &mut Logger,
    crypto: &CryptoPrimitives,
) -> BureauResult<()> {
    let p: SettleTabParams = parse_exact(ctx)?;
    let now = ctx.metadata().slot_time();
    let self_address = ctx.self_address();
    let c = &p.close;
    let tab_id = c.tab_id;

    let (tab, line, new_lanes, new_total, on_time, acked, stepped, cured, standing, first_in_cycle) = {
        let state = host.state();
        let config = &state.config;
        if c.genesis != config.genesis || c.bureau != self_address {
            return Err(Error::WrongDomain);
        }
        let tab = state.tabs.get(&tab_id).map(|t| t.clone()).ok_or(Error::NotFound)?;
        if tab.status == TabStatus::Closed {
            return Err(Error::TabNotActive);
        }
        let line = state.lines.get(&tab.line_id).map(|l| l.clone()).ok_or(Error::NotFound)?;
        let buyer_key = line.session_key.buyer_session_key().ok_or(Error::KeyNotBound)?;
        let close_bytes = c.signing_bytes();
        if !verify_session_sig(crypto, &buyer_key, &p.buyer_sig, &close_bytes) {
            return Err(Error::BadSignature);
        }
        let (new_lanes, new_total) = apply_close_lanes(&tab.lanes, tab.max_lanes, &c.lanes)?;
        if c.total != new_total {
            return Err(Error::TotalMismatch);
        }
        let due = new_total
            .micro_ccd
            .checked_sub(tab.settled_total.micro_ccd)
            .ok_or(Error::TotalMismatch)?;
        if due == 0 || amount.micro_ccd != due {
            return Err(Error::AmountMismatch);
        }
        // The close names the cycle it settles: the current one or the one
        // before it, and never one before the last settlement's.
        let current = current_cycle(tab.opened_at, now, tab.cycle_ms);
        let named = c.cycle as u64;
        if named > current || named.saturating_add(1) < current || c.cycle < tab.last_settled_cycle.unwrap_or(0) {
            return Err(Error::CycleOutOfRange);
        }
        // OnTime comes from block time and the tab's record, not from the
        // cycle the buyer names (see `settlement_on_time`).
        let on_time = settlement_on_time(&tab, now);
        let first_in_cycle = tab
            .last_settled_at
            .map(|t| current_cycle(tab.opened_at, t, tab.cycle_ms) < current)
            .unwrap_or(true);
        let acked = match p.ack_sig {
            Some(sig) => {
                let close_hash = crypto.hash_sha2_256(&close_bytes);
                let ack = ack_for_close(c, close_hash);
                crypto.verify_ed25519_signature(seller_key_for(state, &tab), sig, &ack.signing_bytes())
            }
            None => false,
        };
        let standing = standing_of(state, &line.standing_key);
        let linked_clean = linked_key(&line.standing_key, &line.owner)
            .map(|k| {
                let s = standing_of(state, &k);
                s.open_defaults == 0 && !s.is_flagged(now)
            })
            .unwrap_or(true);
        // A ladder step: an OnTime, seller-acknowledged settlement of at least
        // min_step and at most the tab limit, while the standing key has no
        // open default, from a seller owner that has not yet stepped this
        // standing key (on any of its lines) and is not paid with the buyer's
        // own accounts.
        let stepped = on_time
            && acked
            && amount >= config.min_step
            && amount <= tab.limit
            && standing.open_defaults == 0
            && !standing.is_flagged(now)
            && linked_clean
            && standing.k < u8::MAX
            && tab.seller_owner != line.owner
            && tab.seller_wallet != line.owner
            && Some(tab.seller_wallet) != line.buyer_wallet
            && !state
                .steppers
                .get(&line.standing_key)
                .map(|v| v.contains(&tab.seller_owner))
                .unwrap_or(false);
        let cured = tab.status == TabStatus::Defaulted && new_total >= tab.reported_total;
        (tab, line, new_lanes, new_total, on_time, acked, stepped, cured, standing, first_in_cycle)
    };

    // Effects: record the lanes and the settled total, then forward the CCD.
    let state = host.state_mut();
    {
        let mut t = state.tabs.get_mut(&tab_id).ok_or(Error::NotFound)?;
        t.lanes = new_lanes;
        t.settled_total = new_total;
        t.last_settled_cycle = Some(c.cycle);
        t.last_settled_at = Some(now);
        t.last_acked = acked;
        t.last_on_time = on_time;
        if cured {
            t.status = TabStatus::Active;
            t.cured_at = Some(now);
        }
    }
    let mut standing = standing;
    // Count each (tab, block-time cycle) once: its first settlement, if that
    // one is OnTime and acknowledged by the seller.
    if on_time && acked && first_in_cycle {
        standing.on_time_cycles = standing.on_time_cycles.saturating_add(1);
    }
    if stepped {
        standing.k = standing.k.saturating_add(1);
        let mut steppers = state.steppers.get(&line.standing_key).map(|v| v.clone()).unwrap_or_default();
        steppers.push(tab.seller_owner);
        let _ = state.steppers.insert(line.standing_key, steppers);
        let mut l = state.lines.get_mut(&tab.line_id).ok_or(Error::NotFound)?;
        if l.stepped_by.len() < MAX_STEPPERS && !l.stepped_by.contains(&tab.seller_owner) {
            l.stepped_by.push(tab.seller_owner);
        }
    }
    let k = standing.k;
    let _ = state.standing.insert(line.standing_key, standing);
    if cured {
        release_default(state, &line.standing_key, &line.owner);
    }

    host.invoke_transfer(&tab.seller_wallet, amount)?;

    logger.log(&Event::TabSettled {
        tab_id,
        cycle: c.cycle,
        on_time: on_time as u8,
        acked: acked as u8,
    })?;
    if cured {
        logger.log(&Event::DefaultCured {
            tab_id,
        })?;
    }
    if stepped {
        logger.log(&Event::CapStepped {
            line_id: tab.line_id,
            k,
        })?;
    }
    Ok(())
}

/// `reportDefault(ReportDefaultParams)`, sent by the seller's owner or
/// wallet, or by any relay with a `ReportV1` signature.
#[receive(
    contract = "tab_bureau",
    name = "reportDefault",
    parameter = "ReportDefaultParams",
    mutable,
    enable_logger,
    crypto_primitives,
    payable
)]
fn report_default(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    amount: Amount,
    logger: &mut Logger,
    crypto: &CryptoPrimitives,
) -> BureauResult<()> {
    ensure_no_amount(amount)?;
    let p: ReportDefaultParams = parse_exact(ctx)?;
    if p.vouchers.len() > MAX_LANES_HARD as usize {
        return Err(Error::LaneOutOfRange);
    }
    let now = ctx.metadata().slot_time();
    let self_address = ctx.self_address();

    let (tab, standing_key, owner, proven, evidence_hash) = {
        let state = host.state();
        let config = &state.config;
        let tab = state.tabs.get(&p.tab_id).map(|t| t.clone()).ok_or(Error::NotFound)?;
        // Active and Defaulted tabs take reports: on a Defaulted tab a report
        // adds evidence of later debt (for example a later cycle) to the one
        // already reported, so a small early default cannot hide it.
        if tab.status == TabStatus::Closed {
            return Err(Error::TabNotActive);
        }
        let opens_at = report_opens_at(&tab, p.cycle).ok_or(Error::TooEarly)?;
        if now.timestamp_millis() < opens_at {
            return Err(Error::TooEarly);
        }
        let cycle_end_ms = cycle_end(tab.opened_at, p.cycle, tab.cycle_ms).ok_or(Error::TooEarly)?;
        let evidence_hash = crypto.hash_sha2_256(&vouchers_bytes(&p.vouchers));
        // Only the tab's own seller side (its snapshots) may report directly;
        // a later owner of the seller agent may not.
        let seller_side = match ctx.sender() {
            Address::Account(acc) => acc == tab.seller_owner || acc == tab.seller_wallet,
            Address::Contract(_) => false,
        };
        if !seller_side {
            let sig = p.report_sig.ok_or(Error::Unauthorized)?;
            let seller_key = seller_key_for(state, &tab);
            let report = report_for(
                config.genesis,
                self_address,
                p.tab_id,
                p.cycle,
                evidence_hash,
                Timestamp::from_timestamp_millis(cycle_end_ms),
            );
            if !crypto.verify_ed25519_signature(seller_key, sig, &report.signing_bytes()) {
                return Err(Error::BadSignature);
            }
        }
        let line = state.lines.get(&tab.line_id).map(|l| l.clone()).ok_or(Error::NotFound)?;
        let buyer_key = line.session_key.buyer_session_key().ok_or(Error::KeyNotBound)?;
        let mut prev_lane: Option<u16> = None;
        for sv in p.vouchers.iter() {
            let v = &sv.voucher;
            if v.genesis != config.genesis || v.bureau != self_address || v.tab_id != p.tab_id {
                return Err(Error::WrongDomain);
            }
            // A voucher counts for the cycles from the tab's opening to the
            // end of the reported cycle.
            if v.issued_at.timestamp_millis() > cycle_end_ms || v.issued_at < tab.opened_at {
                return Err(Error::CycleOutOfRange);
            }
            if prev_lane.map(|l| v.lane <= l).unwrap_or(false) || v.lane >= tab.max_lanes {
                return Err(Error::LaneOutOfRange);
            }
            prev_lane = Some(v.lane);
            if !verify_session_sig(crypto, &buyer_key, &sv.sig, &v.signing_bytes()) {
                return Err(Error::BadSignature);
            }
        }
        // No more than everything settled plus one full limit can be owed.
        let proven = core::cmp::min(proven_total(&tab.lanes, tab.max_lanes, &p.vouchers)?, provable_cap(&tab));
        // The evidence must prove more than is settled, and more than any
        // earlier report on this tab already proved.
        if proven <= tab.settled_total || proven <= tab.reported_total {
            return Err(Error::NoDebt);
        }
        (tab, line.standing_key, line.owner, proven, evidence_hash)
    };

    let flag_ttl_ms = host.state().config.flag_ttl_ms;
    let state = host.state_mut();
    {
        let mut t = state.tabs.get_mut(&p.tab_id).ok_or(Error::NotFound)?;
        t.status = TabStatus::Defaulted;
        t.reported_total = proven;
    }
    // A new default counts once; more evidence on an already Defaulted tab
    // raises the debt and renews the flag without counting another default.
    // Both the line's standing key and its linked owner-account key carry it.
    let new_default = tab.status == TabStatus::Active;
    let flag_until = now.timestamp_millis().saturating_add(flag_ttl_ms);
    record_default(state, standing_key, new_default, flag_until);
    if let Some(lk) = linked_key(&standing_key, &owner) {
        record_default(state, lk, new_default, flag_until);
    }
    logger.log(&Event::DefaultReported {
        tab_id: p.tab_id,
        evidence_hash,
    })?;
    Ok(())
}

// ---------------------------------------------------------------------------
// P1 entrypoints
// ---------------------------------------------------------------------------

/// Close an Active tab in state: release its limit from the line (and from
/// the standing key when the line is already Closed).
fn close_tab_in_state(state: &mut State, tab_id: u64) -> BureauResult<()> {
    let (line_id, limit) = {
        let mut t = state.tabs.get_mut(&tab_id).ok_or(Error::NotFound)?;
        t.status = TabStatus::Closed;
        (t.line_id, t.limit)
    };
    let (line_closed, standing_key) = {
        let mut l = state.lines.get_mut(&line_id).ok_or(Error::NotFound)?;
        l.open_total = sub_amount(l.open_total, limit);
        l.open_tabs.retain(|id| *id != tab_id);
        (l.status == LineStatus::Closed, l.standing_key)
    };
    if line_closed {
        if let Some(mut s) = state.standing.get_mut(&standing_key) {
            s.open_limits = sub_amount(s.open_limits, limit);
        }
    }
    Ok(())
}

/// `closeTab(tab_id: u64)`.
///
/// - Seller owner or seller wallet: closes an Active tab at once (the seller
///   gives up further claims on it).
/// - Buyer owner or buyer wallet: the first call stops new credit
///   (`close_requested_at = now`, no event); once the seller has had a full
///   report window (see [`buyer_close_at`]), a call completes the close.
///   Calling again before that is `TooEarly`.
#[receive(contract = "tab_bureau", name = "closeTab", parameter = "u64", mutable, enable_logger, payable)]
fn close_tab(ctx: &ReceiveContext, host: &mut Host<State>, amount: Amount, logger: &mut Logger) -> BureauResult<()> {
    ensure_no_amount(amount)?;
    let tab_id: u64 = parse_exact(ctx)?;
    let now = ctx.metadata().slot_time();
    {
        let state = host.state();
        let tab = state.tabs.get(&tab_id).map(|t| t.clone()).ok_or(Error::NotFound)?;
        if tab.status != TabStatus::Active {
            return Err(Error::TabNotActive);
        }
        let line = state.lines.get(&tab.line_id).map(|l| l.clone()).ok_or(Error::NotFound)?;
        let sender = match ctx.sender() {
            Address::Account(acc) => acc,
            Address::Contract(_) => return Err(Error::Unauthorized),
        };
        // The seller side is the tab's own snapshot: a later owner of the
        // seller agent cannot give up the previous owner's receivables.
        let seller_side = sender == tab.seller_owner || sender == tab.seller_wallet;
        let buyer_side = sender == line.owner || line.buyer_wallet == Some(sender);
        if !seller_side {
            if !buyer_side {
                return Err(Error::Unauthorized);
            }
            if !buyer_may_close(&tab, &line, now) {
                if tab.close_requested_at.is_some() {
                    return Err(Error::TooEarly);
                }
                // First step: stop new credit now; the close completes later.
                let mut t = host.state_mut().tabs.get_mut(&tab_id).ok_or(Error::NotFound)?;
                t.close_requested_at = Some(now);
                return Ok(());
            }
        }
    }
    close_tab_in_state(host.state_mut(), tab_id)?;
    logger.log(&Event::TabClosed {
        tab_id,
    })?;
    Ok(())
}

/// `closeLine(line_id: u64)` by the owner: marks the line Closed, closes the
/// tabs whose buyer-side close is due (up to [`MAX_TABS_CLOSED_PER_CALL`]),
/// stops new credit on the others and releases the rest of the line's cap.
/// The remaining tabs keep their limits reserved until they close.
#[receive(contract = "tab_bureau", name = "closeLine", parameter = "u64", mutable, enable_logger, payable)]
fn close_line(ctx: &ReceiveContext, host: &mut Host<State>, amount: Amount, logger: &mut Logger) -> BureauResult<()> {
    ensure_no_amount(amount)?;
    let line_id: u64 = parse_exact(ctx)?;
    let now = ctx.metadata().slot_time();
    let (to_close, to_stop): (Vec<u64>, Vec<u64>) = {
        let state = host.state();
        let line = state.lines.get(&line_id).map(|l| l.clone()).ok_or(Error::NotFound)?;
        if ctx.sender() != Address::Account(line.owner) {
            return Err(Error::Unauthorized);
        }
        if line.status != LineStatus::Active {
            return Err(Error::LineNotActive);
        }
        let mut close = Vec::new();
        let mut stop = Vec::new();
        for tab_id in line.open_tabs.iter() {
            if let Some(tab) = state.tabs.get(tab_id) {
                if tab.status == TabStatus::Active
                    && close.len() < MAX_TABS_CLOSED_PER_CALL
                    && buyer_may_close(&tab, &line, now)
                {
                    close.push(*tab_id);
                } else if tab.close_requested_at.is_none() {
                    stop.push(*tab_id);
                }
            }
        }
        (close, stop)
    };
    let state = host.state_mut();
    for tab_id in to_close.iter() {
        close_tab_in_state(state, *tab_id)?;
    }
    for tab_id in to_stop.iter() {
        if let Some(mut t) = state.tabs.get_mut(tab_id) {
            t.close_requested_at = Some(now);
        }
    }
    let (standing_key, release) = {
        let mut l = state.lines.get_mut(&line_id).ok_or(Error::NotFound)?;
        l.status = LineStatus::Closed;
        (l.standing_key, sub_amount(l.line_limit, l.open_total))
    };
    if let Some(mut s) = state.standing.get_mut(&standing_key) {
        s.open_limits = sub_amount(s.open_limits, release);
    }
    for tab_id in to_close {
        logger.log(&Event::TabClosed {
            tab_id,
        })?;
    }
    logger.log(&Event::LineClosed {
        line_id,
    })?;
    Ok(())
}

/// `clearFlag(StandingKey, evidence_hash)` by the admin after human review:
/// the flag expires now (`flag_until = now`, so `pruneExpired` can still
/// remove the default record once nothing is open). A Defaulted tab stays
/// Defaulted; `resolveDefault` returns one to Active.
#[receive(
    contract = "tab_bureau",
    name = "clearFlag",
    parameter = "ClearFlagParams",
    mutable,
    enable_logger,
    payable
)]
fn clear_flag(ctx: &ReceiveContext, host: &mut Host<State>, amount: Amount, logger: &mut Logger) -> BureauResult<()> {
    ensure_no_amount(amount)?;
    let p: ClearFlagParams = parse_exact(ctx)?;
    require_admin(ctx, &host.state().config)?;
    let now = ctx.metadata().slot_time();
    {
        let mut s = host.state_mut().standing.get_mut(&p.key).ok_or(Error::NotFound)?;
        s.flag_until = now;
    }
    logger.log(&Event::FlagCleared {
        evidence_hash: p.evidence_hash,
    })?;
    Ok(())
}

/// `resolveDefault(tab_id, evidence_hash)` by the admin after human review
/// (not in the spec): a Defaulted tab becomes Active again without payment
/// and its standing key's `open_defaults` drops by one. `reported_total` is
/// kept, so the same evidence cannot be reported again; the buyer-side close
/// window restarts as after a cure. Logs `DefaultCured` and `FlagCleared`.
#[receive(
    contract = "tab_bureau",
    name = "resolveDefault",
    parameter = "ResolveDefaultParams",
    mutable,
    enable_logger,
    payable
)]
fn resolve_default(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    amount: Amount,
    logger: &mut Logger,
) -> BureauResult<()> {
    ensure_no_amount(amount)?;
    let p: ResolveDefaultParams = parse_exact(ctx)?;
    require_admin(ctx, &host.state().config)?;
    let now = ctx.metadata().slot_time();
    let state = host.state_mut();
    let line_id = {
        let mut t = state.tabs.get_mut(&p.tab_id).ok_or(Error::NotFound)?;
        if t.status != TabStatus::Defaulted {
            return Err(Error::TabNotActive);
        }
        t.status = TabStatus::Active;
        t.cured_at = Some(now);
        t.line_id
    };
    let (standing_key, owner) = state.lines.get(&line_id).map(|l| (l.standing_key, l.owner)).ok_or(Error::NotFound)?;
    release_default(state, &standing_key, &owner);
    logger.log(&Event::DefaultCured {
        tab_id: p.tab_id,
    })?;
    logger.log(&Event::FlagCleared {
        evidence_hash: p.evidence_hash,
    })?;
    Ok(())
}

/// `pruneExpired(Vec<StandingKey>)` by anyone: expires the default record of
/// standing keys with nothing open (`open_limits == 0`, `open_defaults == 0`)
/// whose flag was set and has expired. A key that has earned ladder steps or
/// on-time cycles keeps them: only its default fields (`flag_until`,
/// `defaults_total`) are zeroed. Any other such record is deleted. Other keys
/// are skipped.
#[receive(contract = "tab_bureau", name = "pruneExpired", parameter = "PruneParams", mutable, payable)]
fn prune_expired(ctx: &ReceiveContext, host: &mut Host<State>, amount: Amount) -> BureauResult<()> {
    ensure_no_amount(amount)?;
    let p: PruneParams = parse_exact(ctx)?;
    let now = ctx.metadata().slot_time();
    let state = host.state_mut();
    for key in p.keys.iter() {
        let (prunable, keep_positive) = match state.standing.get(key) {
            Some(s) => (
                s.open_limits == Amount::zero()
                    && s.open_defaults == 0
                    && s.flag_until.timestamp_millis() != 0
                    && now >= s.flag_until,
                s.k > 0 || s.on_time_cycles > 0,
            ),
            None => (false, false),
        };
        if !prunable {
            continue;
        }
        if keep_positive {
            if let Some(mut s) = state.standing.get_mut(key) {
                s.flag_until = Timestamp::from_timestamp_millis(0);
                s.defaults_total = 0;
            }
        } else {
            let _ = state.standing.remove_and_get(key);
            state.steppers.remove(key);
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// P2 entrypoint
// ---------------------------------------------------------------------------

/// `raiseLimit(tab_id, LimitV1 body, seller_sig)`: the seller raises a tab
/// limit within the line's headroom.
#[receive(
    contract = "tab_bureau",
    name = "raiseLimit",
    parameter = "RaiseLimitParams",
    mutable,
    crypto_primitives,
    payable
)]
fn raise_limit(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    amount: Amount,
    crypto: &CryptoPrimitives,
) -> BureauResult<()> {
    ensure_no_amount(amount)?;
    let p: RaiseLimitParams = parse_exact(ctx)?;
    let now = ctx.metadata().slot_time();
    let self_address = ctx.self_address();
    let m = &p.limit;
    let (hash, tab) = {
        let state = host.state();
        let config = &state.config;
        if m.genesis != config.genesis || m.bureau != self_address || m.tab_id != p.tab_id {
            return Err(Error::WrongDomain);
        }
        if now >= m.expiry {
            return Err(Error::Expired);
        }
        let bytes = m.signing_bytes();
        let hash = crypto.hash_sha2_256(&bytes);
        if state.used_agreements.contains(&hash) {
            return Err(Error::Replay);
        }
        let tab = state.tabs.get(&p.tab_id).map(|t| t.clone()).ok_or(Error::NotFound)?;
        if tab.status != TabStatus::Active || tab.close_requested_at.is_some() {
            return Err(Error::TabNotActive);
        }
        let line = state.lines.get(&tab.line_id).map(|l| l.clone()).ok_or(Error::NotFound)?;
        if line.status != LineStatus::Active {
            return Err(Error::LineNotActive);
        }
        if now >= line.valid_until {
            return Err(Error::Expired);
        }
        if owner_flagged(state, &line.standing_key, &line.owner, now) {
            return Err(Error::Flagged);
        }
        // Only the seller that opened the tab may raise it, under its current
        // registration (whose policy caps the limit).
        let seller = state
            .sellers
            .get(&tab.seller_token)
            .map(|s| s.clone())
            .filter(|s| s.owner == tab.seller_owner)
            .ok_or(Error::UnknownSeller)?;
        let seller_key = seller.session_key.session_ed25519().ok_or(Error::KeyNotBound)?;
        if !crypto.verify_ed25519_signature(seller_key, p.seller_sig, &bytes) {
            return Err(Error::BadSignature);
        }
        if m.new_limit <= tab.limit {
            return Err(Error::OverLimit);
        }
        let others = line.open_total.micro_ccd.saturating_sub(tab.limit.micro_ccd);
        let headroom = line.line_limit.micro_ccd.saturating_sub(others);
        let max_limit = core::cmp::min(
            core::cmp::min(seller.policy.max_tab_limit.micro_ccd, line.per_seller_max.micro_ccd),
            headroom,
        );
        if m.new_limit.micro_ccd > max_limit {
            return Err(Error::OverLimit);
        }
        let exposure = seller_exposure(state, &line, &tab.seller_owner, tab.seller_token, Some(p.tab_id));
        if exposure.saturating_add(m.new_limit.micro_ccd) > line.per_seller_max.micro_ccd {
            return Err(Error::OverLimit);
        }
        (hash, tab)
    };
    let raise = m.new_limit.micro_ccd - tab.limit.micro_ccd;
    let state = host.state_mut();
    {
        let mut t = state.tabs.get_mut(&p.tab_id).ok_or(Error::NotFound)?;
        t.limit = m.new_limit;
    }
    {
        let mut l = state.lines.get_mut(&tab.line_id).ok_or(Error::NotFound)?;
        l.open_total =
            Amount::from_micro_ccd(l.open_total.micro_ccd.checked_add(raise).ok_or(Error::Overflow)?);
    }
    let _ = state.used_agreements.insert(hash);
    Ok(())
}

// ---------------------------------------------------------------------------
// Admin entrypoints
// ---------------------------------------------------------------------------

/// `setParams(SetParamsParams)` by the admin. The windows apply to tabs
/// opened from then on (open tabs keep their snapshot). An `admin` other
/// than the current one is only proposed (`acceptAdmin` completes the
/// transfer); naming the current admin withdraws a pending proposal.
#[receive(
    contract = "tab_bureau",
    name = "setParams",
    parameter = "SetParamsParams",
    mutable,
    enable_logger,
    payable
)]
fn set_params(ctx: &ReceiveContext, host: &mut Host<State>, amount: Amount, logger: &mut Logger) -> BureauResult<()> {
    ensure_no_amount(amount)?;
    let p: SetParamsParams = parse_exact(ctx)?;
    require_admin(ctx, &host.state().config)?;
    validate_config_params(p.max_lanes, p.settle_window_ms, p.flag_ttl_ms)?;
    let state = host.state_mut();
    state.pending_admin = if p.admin == state.config.admin {
        None
    } else {
        Some(p.admin)
    };
    let c = &mut state.config;
    c.tier_base = p.tier_base;
    c.max_steps = p.max_steps;
    c.min_step = p.min_step;
    c.max_lanes = p.max_lanes;
    c.settle_window_ms = p.settle_window_ms;
    c.flag_ttl_ms = p.flag_ttl_ms;
    c.min_identity_age_ms = p.min_identity_age_ms;
    logger.log(&Event::ParamsChanged {
        what: params_changed::SET_PARAMS,
    })?;
    Ok(())
}

/// `acceptAdmin()` by the admin that `setParams` proposed (not in the spec):
/// completes the two-step admin transfer, so a mistyped address cannot lock
/// the admin functions.
#[receive(contract = "tab_bureau", name = "acceptAdmin", mutable, enable_logger, payable)]
fn accept_admin(ctx: &ReceiveContext, host: &mut Host<State>, amount: Amount, logger: &mut Logger) -> BureauResult<()> {
    ensure_no_amount(amount)?;
    let () = parse_exact(ctx)?;
    let state = host.state_mut();
    let pending = state.pending_admin.ok_or(Error::Unauthorized)?;
    if ctx.sender() != Address::Account(pending) {
        return Err(Error::Unauthorized);
    }
    state.config.admin = pending;
    state.pending_admin = None;
    logger.log(&Event::ParamsChanged {
        what: params_changed::ACCEPT_ADMIN,
    })?;
    Ok(())
}

/// `setAllowLists(SetAllowListsParams)` by the admin.
#[receive(
    contract = "tab_bureau",
    name = "setAllowLists",
    parameter = "SetAllowListsParams",
    mutable,
    enable_logger,
    payable
)]
fn set_allow_lists(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    amount: Amount,
    logger: &mut Logger,
) -> BureauResult<()> {
    ensure_no_amount(amount)?;
    let p: SetAllowListsParams = parse_exact(ctx)?;
    require_admin(ctx, &host.state().config)?;
    let c = &mut host.state_mut().config;
    c.allowed_idps = p.allowed_idps;
    c.attestors = p.attestors;
    c.ci_attestors = p.ci_attestors;
    logger.log(&Event::ParamsChanged {
        what: params_changed::SET_ALLOW_LISTS,
    })?;
    Ok(())
}

/// `repinRegistry(cis8004_module, cis8_module)` by the admin.
#[receive(
    contract = "tab_bureau",
    name = "repinRegistry",
    parameter = "RepinParams",
    mutable,
    enable_logger,
    payable
)]
fn repin_registry(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    amount: Amount,
    logger: &mut Logger,
) -> BureauResult<()> {
    ensure_no_amount(amount)?;
    let p: RepinParams = parse_exact(ctx)?;
    require_admin(ctx, &host.state().config)?;
    let c = &mut host.state_mut().config;
    c.cis8004_module = p.cis8004_module;
    c.cis8_module = p.cis8_module;
    logger.log(&Event::ParamsChanged {
        what: params_changed::REPIN_REGISTRY,
    })?;
    Ok(())
}

/// `upgrade(UpgradeParams)` by the admin: switch this instance to another
/// module and optionally call a migration entrypoint on itself.
///
/// It reads only the [`Config`] prefix of the root state entry (`Config` is
/// the first field of [`State`]), not the whole `State`: a module whose
/// `State` no longer matches the stored bytes can still be upgraded away
/// from, as long as `Config` keeps its layout.
#[receive(
    contract = "tab_bureau",
    name = "upgrade",
    parameter = "UpgradeParams",
    low_level,
    enable_logger,
    payable
)]
fn upgrade(ctx: &ReceiveContext, host: &mut LowLevelHost, amount: Amount, logger: &mut Logger) -> BureauResult<()> {
    ensure_no_amount(amount)?;
    let p: UpgradeParams = parse_exact(ctx)?;
    let config = {
        let mut root = host.state().lookup_entry(&[]).ok_or(Error::ParseParams)?;
        Config::deserial(&mut root).map_err(|_| Error::ParseParams)?
    };
    require_admin(ctx, &config)?;
    logger.log(&Event::ParamsChanged {
        what: params_changed::UPGRADE,
    })?;
    host.upgrade(p.module).map_err(|e| match e {
        UpgradeError::MissingModule | UpgradeError::MissingContract => Error::NotFound,
        UpgradeError::UnsupportedModuleVersion => Error::ParseParams,
    })?;
    if let Some((entrypoint, parameter)) = p.migrate {
        host.invoke_contract_raw(
            &ctx.self_address(),
            parameter.as_parameter(),
            entrypoint.as_entrypoint_name(),
            Amount::zero(),
        )
        .map_err(|_| Error::NotFound)?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Views (spec §3.8)
// ---------------------------------------------------------------------------

/// `check_spend(tab_id, amount_after) -> SpendDecision`. Re-reads `agentOf`
/// for both agents and `ownerOfKey` for the buyer key live.
#[receive(
    contract = "tab_bureau",
    name = "check_spend",
    parameter = "CheckSpendParams",
    return_value = "SpendDecision",
    payable
)]
fn check_spend(ctx: &ReceiveContext, host: &Host<State>, amount: Amount) -> BureauResult<SpendDecision> {
    ensure_no_amount(amount)?;
    let p: CheckSpendParams = parse_exact(ctx)?;
    let now = ctx.metadata().slot_time();
    Ok(match spend_decision(host, &p, now) {
        Ok(()) => SpendDecision::Go,
        Err(reason) => SpendDecision::NoGo(reason),
    })
}

fn spend_decision(host: &Host<State>, p: &CheckSpendParams, now: Timestamp) -> Result<(), u8> {
    let state = host.state();
    let config = &state.config;
    let tab = match state.tabs.get(&p.tab_id) {
        Some(t) if t.status == TabStatus::Active && t.close_requested_at.is_none() => t.clone(),
        _ => return Err(nogo::TAB_NOT_ACTIVE),
    };
    let line = match state.lines.get(&tab.line_id) {
        Some(l) if l.status == LineStatus::Active => l.clone(),
        _ => return Err(nogo::LINE_NOT_ACTIVE),
    };
    if now >= line.valid_until {
        return Err(nogo::LINE_EXPIRED);
    }
    if owner_flagged(state, &line.standing_key, &line.owner, now) {
        return Err(nogo::OWNER_DEFAULTED);
    }
    if check_module_refs(host, config).is_err() {
        return Err(nogo::REGISTRY_CHANGED);
    }
    match agent_of(host, config, line.buyer_token) {
        Ok(Some(a)) if a.active => {
            if a.owner != line.owner {
                return Err(nogo::OWNER_CHANGED);
            }
        }
        Ok(_) => return Err(nogo::AGENT_REVOKED),
        Err(_) => return Err(nogo::REGISTRY_CHANGED),
    }
    match owner_of_key(host, config, &line.session_key) {
        Ok(reg) => {
            if !key_valid_for(&reg, &line.owner) {
                return Err(nogo::KEY_REVOKED_OR_DISPLACED);
            }
        }
        Err(_) => return Err(nogo::REGISTRY_CHANGED),
    }
    match agent_of(host, config, tab.seller_token) {
        Ok(Some(a)) if a.active => {}
        Ok(_) => return Err(nogo::SELLER_NOT_ACTIVE),
        Err(_) => return Err(nogo::REGISTRY_CHANGED),
    }
    let outstanding = p.amount_after.micro_ccd.saturating_sub(tab.settled_total.micro_ccd);
    if outstanding > tab.limit.micro_ccd {
        return Err(nogo::OVER_LIMIT);
    }
    // No PastDue (reason 10) here. Whether a finished cycle still has
    // unsettled receipts past its grace period depends on when each call was
    // served, which only the seller's receipts show: the contract sees one
    // cumulative total and cannot tell debt from a finished cycle from usage
    // in the current one. A time-only rule froze every tab that sat idle for
    // a cycle (its next call looked overdue, and settleTab cannot clear a
    // zero amount due), so tab-gate applies PastDue off-chain from receipts.
    Ok(())
}

/// `lineOf(line_id: u64) -> Option<Line>`.
#[receive(contract = "tab_bureau", name = "lineOf", parameter = "u64", return_value = "Option<Line>", payable)]
fn line_of(ctx: &ReceiveContext, host: &Host<State>, amount: Amount) -> BureauResult<Option<Line>> {
    ensure_no_amount(amount)?;
    let id: u64 = parse_exact(ctx)?;
    Ok(host.state().lines.get(&id).map(|l| l.clone()))
}

/// `tabOf(tab_id: u64) -> Option<Tab>`.
#[receive(contract = "tab_bureau", name = "tabOf", parameter = "u64", return_value = "Option<Tab>", payable)]
fn tab_of(ctx: &ReceiveContext, host: &Host<State>, amount: Amount) -> BureauResult<Option<Tab>> {
    ensure_no_amount(amount)?;
    let id: u64 = parse_exact(ctx)?;
    Ok(host.state().tabs.get(&id).map(|t| t.clone()))
}

/// `sellerOf(token_id: u64) -> Option<Seller>`.
#[receive(contract = "tab_bureau", name = "sellerOf", parameter = "u64", return_value = "Option<Seller>", payable)]
fn seller_of(ctx: &ReceiveContext, host: &Host<State>, amount: Amount) -> BureauResult<Option<Seller>> {
    ensure_no_amount(amount)?;
    let id: u64 = parse_exact(ctx)?;
    Ok(host.state().sellers.get(&id).map(|s| s.clone()))
}

/// `standingOf(StandingKey) -> Standing` (all zero for unknown keys).
#[receive(
    contract = "tab_bureau",
    name = "standingOf",
    parameter = "StandingKey",
    return_value = "Standing",
    payable
)]
fn standing_of_view(ctx: &ReceiveContext, host: &Host<State>, amount: Amount) -> BureauResult<Standing> {
    ensure_no_amount(amount)?;
    let key: StandingKey = parse_exact(ctx)?;
    Ok(standing_of(host.state(), &key))
}

/// `capOf(StandingKey, tier: u8) -> Amount`: `tier_base[tier] * 2^min(k, max_steps)`.
#[receive(contract = "tab_bureau", name = "capOf", parameter = "CapOfParams", return_value = "Amount", payable)]
fn cap_of(ctx: &ReceiveContext, host: &Host<State>, amount: Amount) -> BureauResult<Amount> {
    ensure_no_amount(amount)?;
    let p: CapOfParams = parse_exact(ctx)?;
    let state = host.state();
    let k = standing_of(state, &p.key).k;
    cap_for(&state.config, p.tier, k).ok_or(Error::ParseParams)
}

/// `config() -> Config`.
#[receive(contract = "tab_bureau", name = "config", return_value = "Config", payable)]
fn config_view(_ctx: &ReceiveContext, host: &Host<State>, amount: Amount) -> BureauResult<Config> {
    ensure_no_amount(amount)?;
    Ok(host.state().config.clone())
}
