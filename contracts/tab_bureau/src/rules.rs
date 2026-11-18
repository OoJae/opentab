//! Pure rules of the bureau: credential policies (§3.5), the cap ladder
//! (§3.2), cycle arithmetic (§3.6) and the settlement lane rules (§2.6).
//! Everything here is host-independent so it can be unit-tested directly.

use crate::{errors::Error, types::*};
use concordium_std::*;

/// The facts of one credential that the policy check reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CredentialFacts {
    pub idp: u32,
    pub created_at: u64,
    pub valid_to: u64,
}

/// Spec §3.5: for **every** credential of the sender, the identity provider
/// is in `allowed_idps`, `valid_to > required_valid_to`, and the credential
/// was created at least `min_age_ms` before `now`.
///
/// Credentials are checked in order; for each credential the IdP, validity and
/// age are checked in that order and the first failure decides the error. A
/// sender with no credential at all is rejected with `PolicyIdp`.
///
/// Returns the facts of the first credential (snapshotted for sellers).
pub fn check_credentials<I: Iterator<Item = CredentialFacts>>(
    credentials: I,
    allowed_idps: &[u32],
    required_valid_to: u64,
    min_age_ms: u64,
    now: u64,
) -> Result<CredentialFacts, Error> {
    let mut first = None;
    for c in credentials {
        if !allowed_idps.contains(&c.idp) {
            return Err(Error::PolicyIdp);
        }
        if c.valid_to <= required_valid_to {
            return Err(Error::PolicyValidity);
        }
        if now.saturating_sub(c.created_at) < min_age_ms {
            return Err(Error::PolicyAge);
        }
        if first.is_none() {
            first = Some(c);
        }
    }
    first.ok_or(Error::PolicyIdp)
}

/// The cap of a standing key for a tier: `tier_base[tier] * 2^min(k, max_steps)`,
/// saturating at `u64::MAX` microCCD.
pub fn cap_for(config: &Config, tier: u8, k: u8) -> Option<Amount> {
    let base = *config.tier_base.get(tier as usize)?;
    let steps = core::cmp::min(k, config.max_steps) as u32;
    let mult = if steps >= 64 {
        u64::MAX
    } else {
        1u64 << steps
    };
    Some(Amount::from_micro_ccd(base.micro_ccd.saturating_mul(mult)))
}

/// `opened_at + n * cycle_ms` in milliseconds, `None` on overflow.
pub fn cycle_boundary(opened_at: Timestamp, n: u64, cycle_ms: u64) -> Option<u64> {
    n.checked_mul(cycle_ms)?.checked_add(opened_at.timestamp_millis())
}

/// End of cycle `cycle`: `opened_at + (cycle + 1) * cycle_ms`.
pub fn cycle_end(opened_at: Timestamp, cycle: u32, cycle_ms: u64) -> Option<u64> {
    cycle_boundary(opened_at, cycle as u64 + 1, cycle_ms)
}

/// The cycle that contains `now` (0 before or at `opened_at`).
pub fn current_cycle(opened_at: Timestamp, now: Timestamp, cycle_ms: u64) -> u64 {
    let elapsed = now.timestamp_millis().saturating_sub(opened_at.timestamp_millis());
    elapsed / core::cmp::max(cycle_ms, 1)
}

/// Spec §3.6 settleTab: whether a settlement at `now` is OnTime.
///
/// The spec's rule (`now <= end(cycle) + grace`) reads the cycle the buyer
/// names, so naming the current cycle would always be OnTime. Here OnTime is
/// decided from block time and the tab's own record instead:
/// - in cycle 0 nothing can be late yet;
/// - inside the grace period of the previous cycle (`now <= start of the
///   current cycle + grace_ms`) a settlement is OnTime;
/// - after it, a settlement is OnTime only if the tab already had an OnTime
///   settlement in the current cycle (one that came within the grace
///   period). The first settlement after a missed grace period is Late, and
///   so is every later one in that cycle.
///
/// An overflowing deadline is treated as "never late".
pub fn settlement_on_time(tab: &Tab, now: Timestamp) -> bool {
    let current = current_cycle(tab.opened_at, now, tab.cycle_ms);
    if current == 0 {
        return true;
    }
    let start = match cycle_boundary(tab.opened_at, current, tab.cycle_ms) {
        Some(s) => s,
        None => return true,
    };
    match start.checked_add(tab.grace_ms) {
        Some(deadline) if now.timestamp_millis() > deadline => {}
        _ => return true,
    }
    tab.last_on_time && tab.last_settled_at.map(|t| t.timestamp_millis() >= start).unwrap_or(false)
}

/// Spec §3.6 reportDefault: the earliest time a default for `cycle` can be
/// reported, `opened_at + (cycle + 1) * cycle_ms + grace_ms + settle_window_ms`,
/// with the settle window snapshotted into the tab at `openTab`.
pub fn report_opens_at(tab: &Tab, cycle: u32) -> Option<u64> {
    cycle_end(tab.opened_at, cycle, tab.cycle_ms)?
        .checked_add(tab.grace_ms)?
        .checked_add(tab.settle_window_ms)
}

/// How long the seller may report the last cycle of a tab whose credit has
/// stopped, before the buyer side can complete its close: one cycle, and at
/// least the settle window. A seller's reporter has to run once per cycle
/// anyway; the buyer's limit stays reserved meanwhile.
pub fn report_window_ms(tab: &Tab) -> u64 {
    core::cmp::max(tab.settle_window_ms, tab.cycle_ms)
}

/// When the buyer side may complete the close of an Active tab, or `None`
/// if that time cannot be expressed (its cycle does not fit the `u32` that
/// reports carry, or the time does not fit a `u64`): the close then never
/// completes from the buyer side, and the seller can still close.
///
/// Credit stops at `t_stop`, the earlier of the line's `valid_until` and the
/// tab's `close_requested_at`. tab-gate may still serve calls for
/// [`CREDIT_STOP_SLACK_MS`] after that, and a cure (`cured_at`) restarts the
/// count, so the last cycle that may hold reportable debt is the one that
/// contains `max(t_stop + slack, cured_at)`. The seller can report that cycle
/// from [`report_opens_at`], and keeps [`report_window_ms`] to do so.
pub fn buyer_close_at(tab: &Tab, valid_until: Timestamp) -> Option<u64> {
    let t_stop = match tab.close_requested_at {
        Some(t) if t < valid_until => t,
        _ => valid_until,
    };
    let mut from = t_stop.timestamp_millis().saturating_add(CREDIT_STOP_SLACK_MS);
    if let Some(cured) = tab.cured_at {
        from = core::cmp::max(from, cured.timestamp_millis());
    }
    let c = u32::try_from(current_cycle(tab.opened_at, Timestamp::from_timestamp_millis(from), tab.cycle_ms)).ok()?;
    let at = report_opens_at(tab, c)?.checked_add(report_window_ms(tab))?;
    Some(core::cmp::max(at, from))
}

/// The most a default report can prove on a tab: everything settled plus
/// one full limit. tab-gate never lets the outstanding amount exceed the
/// limit (`check_spend` answers OverLimit), so honest reports stay below it,
/// and a leaked buyer key cannot prove more than the limits the owner
/// approved.
pub fn provable_cap(tab: &Tab) -> Amount {
    Amount::from_micro_ccd(tab.settled_total.micro_ccd.saturating_add(tab.limit.micro_ccd))
}

/// Bounds of the time windows in `Config` (checked by `init` and `setParams`).
pub fn validate_windows(settle_window_ms: u64, flag_ttl_ms: u64) -> Result<(), Error> {
    if !(MIN_SETTLE_WINDOW_MS..=MAX_SETTLE_WINDOW_MS).contains(&settle_window_ms)
        || !(MIN_FLAG_TTL_MS..=MAX_FLAG_TTL_MS).contains(&flag_ttl_ms)
    {
        return Err(Error::CycleOutOfRange);
    }
    Ok(())
}

/// Spec §2.6 / §3.6: apply a close voucher's lanes to the recorded lanes.
///
/// Lanes must be strictly increasing and `< max_lanes`; each stated lane's
/// `seq` and `charged_cumulative` must be at least the recorded values. Lanes
/// the close leaves out keep their recorded state. Returns the new lane
/// records and their total (`Σ max(recorded, stated)` over all lanes).
pub fn apply_close_lanes(
    recorded: &[LaneRecord],
    max_lanes: u16,
    stated: &[LaneState],
) -> Result<(Vec<LaneRecord>, Amount), Error> {
    let mut lanes: Vec<LaneRecord> = recorded.to_vec();
    let mut prev: Option<u16> = None;
    for s in stated {
        if let Some(p) = prev {
            if s.lane <= p {
                return Err(Error::LaneOutOfRange);
            }
        }
        prev = Some(s.lane);
        if s.lane >= max_lanes || (s.lane as usize) >= lanes.len() {
            return Err(Error::LaneOutOfRange);
        }
        let rec = &mut lanes[s.lane as usize];
        if s.seq < rec.seq || s.charged_cumulative < rec.charged_cumulative {
            return Err(Error::LaneRegressed);
        }
        rec.seq = s.seq;
        rec.charged_cumulative = s.charged_cumulative;
    }
    let mut total: u64 = 0;
    for l in lanes.iter() {
        total = total.checked_add(l.charged_cumulative.micro_ccd).ok_or(Error::Overflow)?;
    }
    Ok((lanes, Amount::from_micro_ccd(total)))
}

/// Spec §3.6 reportDefault: the lane total the buyer's own vouchers prove.
///
/// For every lane, the larger of the recorded `charged_cumulative` and the
/// voucher's `acked_cumulative` (when a voucher for that lane is given).
/// `debt = proven_total - settled_total`. Lanes must be strictly increasing
/// and `< max_lanes`; at most 16 vouchers.
pub fn proven_total(recorded: &[LaneRecord], max_lanes: u16, vouchers: &[SignedVoucher]) -> Result<Amount, Error> {
    if vouchers.len() > MAX_LANES_HARD as usize {
        return Err(Error::LaneOutOfRange);
    }
    let mut per_lane: Vec<u64> = recorded.iter().map(|l| l.charged_cumulative.micro_ccd).collect();
    let mut prev: Option<u16> = None;
    for sv in vouchers {
        let lane = sv.voucher.lane;
        if let Some(p) = prev {
            if lane <= p {
                return Err(Error::LaneOutOfRange);
            }
        }
        prev = Some(lane);
        if lane >= max_lanes || (lane as usize) >= per_lane.len() {
            return Err(Error::LaneOutOfRange);
        }
        let slot = &mut per_lane[lane as usize];
        *slot = core::cmp::max(*slot, sv.voucher.acked_cumulative.micro_ccd);
    }
    let mut total: u64 = 0;
    for x in per_lane {
        total = total.checked_add(x).ok_or(Error::Overflow)?;
    }
    Ok(Amount::from_micro_ccd(total))
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;

    fn cfg() -> Config {
        Config {
            genesis: ZERO_HASH,
            cis8004: ContractAddress::new(1, 0),
            cis8004_module: ZERO_HASH,
            cis8: ContractAddress::new(2, 0),
            cis8_module: ZERO_HASH,
            admin: AccountAddress([0; 32]),
            allowed_idps: std::vec![0, 3],
            attestors: std::vec![],
            ci_attestors: std::vec![],
            tier_base: [Amount::from_ccd(500), Amount::from_ccd(2000), Amount::from_ccd(5000)],
            max_steps: 7,
            min_step: Amount::from_ccd(100),
            max_lanes: 16,
            settle_window_ms: 600_000,
            flag_ttl_ms: 86_400_000,
            min_identity_age_ms: [0, 1000, 2000],
        }
    }

    fn cred(idp: u32, created_at: u64, valid_to: u64) -> CredentialFacts {
        CredentialFacts {
            idp,
            created_at,
            valid_to,
        }
    }

    #[test]
    fn every_credential_is_checked() {
        let c = cfg();
        let ok = cred(0, 0, 10_000);
        assert_eq!(check_credentials([ok].into_iter(), &c.allowed_idps, 5000, 0, 100), Ok(ok));
        // second credential has a bad IdP
        assert_eq!(
            check_credentials([ok, cred(9, 0, 10_000)].into_iter(), &c.allowed_idps, 5000, 0, 100),
            Err(Error::PolicyIdp)
        );
        // second credential expires too early
        assert_eq!(
            check_credentials([ok, cred(3, 0, 5000)].into_iter(), &c.allowed_idps, 5000, 0, 100),
            Err(Error::PolicyValidity)
        );
        // second credential is too young
        assert_eq!(
            check_credentials([ok, cred(3, 95, 10_000)].into_iter(), &c.allowed_idps, 5000, 10, 100),
            Err(Error::PolicyAge)
        );
        // first credential is returned
        assert_eq!(
            check_credentials([ok, cred(3, 1, 10_000)].into_iter(), &c.allowed_idps, 5000, 10, 100),
            Ok(ok)
        );
        // no credentials at all
        assert_eq!(check_credentials(core::iter::empty(), &c.allowed_idps, 0, 0, 0), Err(Error::PolicyIdp));
    }

    #[test]
    fn cap_ladder() {
        let c = cfg();
        assert_eq!(cap_for(&c, 0, 0), Some(Amount::from_ccd(500)));
        assert_eq!(cap_for(&c, 0, 3), Some(Amount::from_ccd(4000)));
        assert_eq!(cap_for(&c, 1, 7), Some(Amount::from_ccd(2000 * 128)));
        assert_eq!(cap_for(&c, 1, 200), Some(Amount::from_ccd(2000 * 128)));
        assert_eq!(cap_for(&c, 3, 0), None);
        let mut big = cfg();
        big.max_steps = 255;
        assert_eq!(cap_for(&big, 2, 255), Some(Amount::from_micro_ccd(u64::MAX)));
    }

    fn tab(max_lanes: u16) -> Tab {
        Tab {
            line_id: 0,
            seller_token: 1,
            seller_owner: AccountAddress([1; 32]),
            seller_wallet: AccountAddress([2; 32]),
            seller_key: PublicKeyEd25519([3; 32]),
            limit: Amount::from_ccd(10),
            cycle_ms: 1000,
            grace_ms: 100,
            settle_window_ms: 50,
            max_lanes,
            opened_at: Timestamp::from_timestamp_millis(10_000),
            lanes: std::vec![LaneRecord { seq: 0, charged_cumulative: Amount::zero() }; max_lanes as usize],
            settled_total: Amount::zero(),
            last_settled_cycle: None,
            last_settled_at: None,
            last_acked: false,
            last_on_time: false,
            reported_total: Amount::zero(),
            status: TabStatus::Active,
            close_requested_at: None,
            cured_at: None,
            agreement_hash: ZERO_HASH,
        }
    }

    fn at(ms: u64) -> Timestamp {
        Timestamp::from_timestamp_millis(ms)
    }

    fn ls(lane: u16, seq: u64, cc: u64) -> LaneState {
        LaneState {
            lane,
            seq,
            charged_cumulative: Amount::from_micro_ccd(cc),
            last_receipt_hash: ZERO_HASH,
        }
    }

    #[test]
    fn cycle_math() {
        let t = tab(1);
        assert_eq!(cycle_end(t.opened_at, 0, t.cycle_ms), Some(11_000));
        assert_eq!(report_opens_at(&t, 0), Some(11_150));
        assert_eq!(current_cycle(t.opened_at, at(10_999), t.cycle_ms), 0);
        assert_eq!(current_cycle(t.opened_at, at(11_000), t.cycle_ms), 1);
        assert_eq!(current_cycle(t.opened_at, at(5), t.cycle_ms), 0);
        // An overflowing deadline is never late, and never opens for reports.
        let mut huge = tab(1);
        huge.cycle_ms = u64::MAX / 2;
        assert_eq!(cycle_end(huge.opened_at, 3, huge.cycle_ms), None);
        assert_eq!(report_opens_at(&huge, 3), None);
        assert!(!settlement_on_time(&huge, at(u64::MAX)));
        huge.grace_ms = u64::MAX;
        assert!(settlement_on_time(&huge, at(u64::MAX)));
    }

    #[test]
    fn on_time_follows_block_time_not_the_named_cycle() {
        let mut t = tab(1);
        // Cycle 0 (10_000..11_000): always on time.
        assert!(settlement_on_time(&t, at(10_500)));
        // Cycle 1 starts at 11_000; its grace for cycle 0 ends at 11_100.
        assert!(settlement_on_time(&t, at(11_100)));
        // Past the grace with no settlement since the cycle started: Late.
        assert!(!settlement_on_time(&t, at(11_101)));
        // A settlement inside the grace (on time) keeps the rest of the cycle on time.
        t.last_settled_at = Some(at(11_050));
        t.last_on_time = true;
        assert!(settlement_on_time(&t, at(11_900)));
        // A late settlement taints the rest of the cycle.
        t.last_settled_at = Some(at(11_500));
        t.last_on_time = false;
        assert!(!settlement_on_time(&t, at(11_600)));
        // An on-time settlement from the previous cycle does not cover this one.
        t.last_settled_at = Some(at(10_900));
        t.last_on_time = true;
        assert!(!settlement_on_time(&t, at(11_200)));
        // The next cycle's grace starts afresh.
        assert!(settlement_on_time(&t, at(12_050)));
    }

    #[test]
    fn buyer_close_time() {
        let mut t = tab(1);
        t.cycle_ms = 100_000;
        t.grace_ms = 10_000;
        t.settle_window_ms = 5_000;
        // opened at 10_000; cycle 0 = 10_000..110_000.
        let until = at(10_000_000);
        // Close requested at 20_000 (cycle 0): report of cycle 0 opens at
        // 110_000 + 10_000 + 5_000 = 125_000; one cycle (100_000) to report.
        t.close_requested_at = Some(at(20_000));
        assert_eq!(buyer_close_at(&t, until), Some(225_000));
        // A request less than the slack before the cycle ends counts in cycle 1.
        t.close_requested_at = Some(at(110_000 - CREDIT_STOP_SLACK_MS + 1));
        assert_eq!(buyer_close_at(&t, until), Some(325_000));
        // A cure restarts the window from the cycle of the cure.
        t.close_requested_at = Some(at(20_000));
        t.cured_at = Some(at(330_000));
        assert_eq!(buyer_close_at(&t, until), Some(525_000));
        // The window is at least the settle window.
        t.cured_at = None;
        t.settle_window_ms = 200_000;
        assert_eq!(report_window_ms(&t), 200_000);
        assert_eq!(buyer_close_at(&t, until), Some(110_000 + 10_000 + 200_000 + 200_000));
        // Without a request the line's expiry stops credit; overflow never closes.
        t.close_requested_at = None;
        t.settle_window_ms = 5_000;
        assert_eq!(buyer_close_at(&t, at(20_000)), Some(225_000));
        assert_eq!(buyer_close_at(&t, at(u64::MAX)), None);
    }

    #[test]
    fn debt_cap_and_window_bounds() {
        let mut t = tab(1);
        t.settled_total = Amount::from_ccd(5);
        assert_eq!(provable_cap(&t), Amount::from_ccd(15));
        t.settled_total = Amount::from_micro_ccd(u64::MAX - 1);
        assert_eq!(provable_cap(&t), Amount::from_micro_ccd(u64::MAX));
        assert_eq!(validate_windows(MIN_SETTLE_WINDOW_MS, MIN_FLAG_TTL_MS), Ok(()));
        assert_eq!(validate_windows(MAX_SETTLE_WINDOW_MS, MAX_FLAG_TTL_MS), Ok(()));
        assert_eq!(validate_windows(MIN_SETTLE_WINDOW_MS - 1, DAY_MS), Err(Error::CycleOutOfRange));
        assert_eq!(validate_windows(MAX_SETTLE_WINDOW_MS + 1, DAY_MS), Err(Error::CycleOutOfRange));
        assert_eq!(validate_windows(600_000, MIN_FLAG_TTL_MS - 1), Err(Error::CycleOutOfRange));
        assert_eq!(validate_windows(600_000, MAX_FLAG_TTL_MS + 1), Err(Error::CycleOutOfRange));
    }

    #[test]
    fn close_lanes_rules() {
        let t = tab(16);
        let (lanes, total) = apply_close_lanes(&t.lanes, 16, &[ls(0, 2, 5), ls(15, 1, 7)]).unwrap();
        assert_eq!(total, Amount::from_micro_ccd(12));
        assert_eq!(lanes[15].seq, 1);
        // left-out lanes keep their state
        let (lanes2, total2) = apply_close_lanes(&lanes, 16, &[ls(3, 1, 1)]).unwrap();
        assert_eq!(total2, Amount::from_micro_ccd(13));
        assert_eq!(lanes2[0].charged_cumulative, Amount::from_micro_ccd(5));
        assert_eq!(apply_close_lanes(&lanes, 16, &[ls(16, 1, 1)]), Err(Error::LaneOutOfRange));
        assert_eq!(apply_close_lanes(&lanes, 16, &[ls(2, 1, 1), ls(2, 2, 2)]), Err(Error::LaneOutOfRange));
        assert_eq!(apply_close_lanes(&lanes, 16, &[ls(3, 1, 1), ls(2, 2, 2)]), Err(Error::LaneOutOfRange));
        assert_eq!(apply_close_lanes(&lanes, 16, &[ls(0, 1, 9)]), Err(Error::LaneRegressed));
        assert_eq!(apply_close_lanes(&lanes, 16, &[ls(0, 3, 4)]), Err(Error::LaneRegressed));
        assert_eq!(
            apply_close_lanes(&lanes, 16, &[ls(1, 1, u64::MAX)]),
            Err(Error::Overflow)
        );
        let small = tab(2);
        assert_eq!(apply_close_lanes(&small.lanes, 2, &[ls(2, 1, 1)]), Err(Error::LaneOutOfRange));
    }
}
