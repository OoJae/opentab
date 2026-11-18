//! 16-lane edge cases for settleTab and reportDefault.
mod common;
use common::*;
use concordium_std::Amount;
use tab_bureau::*;

#[test]
fn settle_all_sixteen_lanes() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let tab_id = w.open_tab(ccd(200), 16);
    let lanes: Vec<LaneState> = (0..16u16).map(|l| lane(l, l as u64 + 1, ccd(l as u64 + 1))).collect();
    let total: u64 = (1..=16).sum();
    let close = w.env.close_voucher(tab_id, 0, lanes, ccd(total));
    let p = w.env.settle_params(&b, close, None);
    w.env.settle(b.wallet.addr, &p, ccd(total)).expect("16-lane settle");
    let tab = w.env.tab(tab_id);
    for l in 0..16usize {
        assert_eq!(tab.lanes[l], LaneRecord { seq: l as u64 + 1, charged_cumulative: ccd(l as u64 + 1) });
    }
    assert_eq!(tab.settled_total, ccd(total));
}

#[test]
fn lane_ordering_and_bounds() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let tab_id = w.open_tab(ccd(200), 16);
    let cases: Vec<(Vec<LaneState>, Error)> = vec![
        // lane 16 does not exist on a 16-lane tab
        (vec![lane(16, 1, ccd(1))], Error::LaneOutOfRange),
        (vec![lane(15, 1, ccd(1)), lane(16, 1, ccd(1))], Error::LaneOutOfRange),
        // duplicates
        (vec![lane(3, 1, ccd(1)), lane(3, 2, ccd(2))], Error::LaneOutOfRange),
        // decreasing
        (vec![lane(5, 1, ccd(1)), lane(4, 1, ccd(1))], Error::LaneOutOfRange),
        // u16::MAX
        (vec![lane(u16::MAX, 1, ccd(1))], Error::LaneOutOfRange),
    ];
    for (lanes, err) in cases {
        let total = lanes.iter().map(|l| l.charged_cumulative.micro_ccd).sum::<u64>();
        let close = w.env.close_voucher(tab_id, 0, lanes, Amount::from_micro_ccd(total));
        let p = w.env.settle_params(&b, close, None);
        expect_err(w.env.settle(b.wallet.addr, &p, Amount::from_micro_ccd(total)), err);
    }
    // 17 lane states (one too many) cannot be strictly increasing below 16.
    let lanes: Vec<LaneState> = (0..17u16).map(|l| lane(l, 1, ccd(1))).collect();
    let close = w.env.close_voucher(tab_id, 0, lanes, ccd(17));
    let p = w.env.settle_params(&b, close, None);
    expect_err(w.env.settle(b.wallet.addr, &p, ccd(17)), Error::LaneOutOfRange);
}

#[test]
fn single_lane_tab() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let tab_id = w.open_tab(ccd(10), 1);
    let close = w.env.close_voucher(tab_id, 0, vec![lane(1, 1, ccd(1))], ccd(1));
    let p = w.env.settle_params(&b, close, None);
    expect_err(w.env.settle(b.wallet.addr, &p, ccd(1)), Error::LaneOutOfRange);
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 1, ccd(1))], ccd(1));
    let p = w.env.settle_params(&b, close, None);
    w.env.settle(b.wallet.addr, &p, ccd(1)).expect("lane 0");
}

#[test]
fn config_max_lanes_bounds_new_tabs() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    let mut sp = SetParamsParams {
        tier_base: [ccd(500), ccd(2000), ccd(5000)],
        max_steps: 7,
        min_step: ccd(100),
        max_lanes: 4,
        settle_window_ms: 10 * MINUTE,
        flag_ttl_ms: DAY,
        min_identity_age_ms: [0, 0, 0],
        admin: w.env.admin.addr,
    };
    w.env.admin_call("setParams", &sp).unwrap();
    let ag = w.env.agreement(w.line_id, &s, ccd(10), 5, 1);
    let p = w.env.open_tab_params(&b, &s, ag);
    expect_err(w.env.open_tab_with(b.wallet.addr, &p), Error::LaneOutOfRange);
    w.open_tab(ccd(10), 4);
    sp.max_lanes = 16;
    w.env.admin_call("setParams", &sp).unwrap();
    w.open_tab(ccd(10), 16);
}

#[test]
fn report_with_sixteen_vouchers() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    let tab_id = w.open_tab(ccd(190), 16);
    let t = w.env.now() + 30 * MINUTE;
    let vouchers: Vec<SignedVoucher> = (0..16u16).map(|l| w.env.voucher(&b, tab_id, l, 3, ccd(2), t)).collect();
    w.env.advance(HOUR + 20 * MINUTE);
    // 17 vouchers: refused before any signature check.
    let mut seventeen = vouchers.clone();
    seventeen.push(w.env.voucher(&b, tab_id, 0, 4, ccd(3), t));
    let r = w.env.report_params(tab_id, 0, seventeen, None);
    expect_err(w.env.report(s.owner.addr, &r), Error::LaneOutOfRange);
    // Out-of-order lanes.
    let mut unordered = vouchers.clone();
    unordered.swap(3, 4);
    let r = w.env.report_params(tab_id, 0, unordered, None);
    expect_err(w.env.report(s.owner.addr, &r), Error::LaneOutOfRange);
    // A lane beyond max_lanes on a smaller tab.
    let small = w.open_tab(ccd(10), 2);
    let bad = vec![w.env.voucher(&b, small, 2, 2, ccd(1), w.env.now())];
    w.env.advance(2 * HOUR);
    let r = w.env.report_params(small, 0, bad, None);
    expect_err(w.env.report(s.owner.addr, &r), Error::LaneOutOfRange);
    // All 16 lanes: 16 signatures verified, debt = 32 CCD.
    let r = w.env.report_params(tab_id, 0, vouchers, None);
    w.env.report(s.owner.addr, &r).expect("16-voucher report");
    assert_eq!(w.env.tab(tab_id).reported_total, ccd(32));
}

#[test]
fn report_uses_recorded_lanes_for_lanes_without_vouchers() {
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    let tab_id = w.open_tab(ccd(200), 4);
    // Lanes 0 and 1 settled at 50 + 40 = 90.
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 5, ccd(50)), lane(1, 4, ccd(40))], ccd(90));
    let p = w.env.settle_params(&b, close, None);
    w.env.settle(b.wallet.addr, &p, ccd(90)).unwrap();
    // A stale voucher on lane 0 (acked 45 < recorded 50) proves nothing more.
    let stale = w.env.voucher(&b, tab_id, 0, 4, ccd(45), w.env.now());
    // Lane 2 shows 7 unsettled CCD.
    let fresh = w.env.voucher(&b, tab_id, 2, 3, ccd(7), w.env.now());
    w.env.advance(HOUR + 20 * MINUTE);
    let r = w.env.report_params(tab_id, 0, vec![stale.clone()], None);
    expect_err(w.env.report(s.owner.addr, &r), Error::NoDebt);
    let r = w.env.report_params(tab_id, 0, vec![stale, fresh], None);
    w.env.report(s.owner.addr, &r).expect("report");
    assert_eq!(w.env.tab(tab_id).reported_total, ccd(97));
}
