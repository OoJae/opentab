//! Reject code -7331 `TransferFailed`.
//!
//! `settleTab` forwards the attached CCD to the tab's snapshot seller wallet
//! with `invoke_transfer`; a failed transfer maps to `TransferFailed`
//! (`impl From<TransferError> for Error` in `src/errors.rs`). On a real chain
//! that transfer cannot fail: CIS-8004 only accepts a wallet whose account
//! signed the wallet proof, accounts are never deleted, and the bureau
//! forwards exactly the amount it was just given (so `AmountTooLarge` cannot
//! happen either). The testing library fails an account transfer only when
//! the account does not exist, so the test removes the seller wallet's
//! account from the test chain between `openTab` and `settleTab`. That is a
//! TEST-ONLY state; it exercises the error path, not a reachable chain state.
#[path = "../../tab_bureau/tests/common/mod.rs"]
mod common;

use common::*;
use concordium_std::{AccountAddress, Amount, Reject, TransferError};
use tab_bureau::*;

/// Remove an account from the test chain (no such operation exists on chain).
fn remove_account(env: &mut Env, addr: AccountAddress) {
    let before = env.chain.accounts.len();
    env.chain.accounts.retain(|k, _| {
        let a: &AccountAddress = k.as_ref();
        a.0[..29] != addr.0[..29]
    });
    assert_eq!(env.chain.accounts.len(), before - 1, "exactly one account removed");
    assert!(!env.chain.account_exists(addr));
}

#[test]
fn transfer_errors_map_to_7331() {
    for e in [TransferError::MissingAccount, TransferError::AmountTooLarge] {
        assert_eq!(Error::from(e), Error::TransferFailed);
    }
    assert_eq!(Error::TransferFailed.code(), -7331);
    assert_eq!(Reject::from(Error::TransferFailed).error_code.get(), -7331);
}

#[test]
fn settle_rejects_with_7331_when_the_seller_wallet_transfer_fails() {
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let tab_id = w.open_tab(ccd(100), 2);
    let before = w.env.tab(tab_id);
    let key = StandingKey::Account(b.owner.addr);
    let standing_before = w.env.standing(key);

    remove_account(&mut w.env, s.wallet.addr);

    // A settlement that passes every check of settleTab: the buyer's close
    // for 7 CCD on lane 0, acknowledged by the seller, exactly 7 CCD attached.
    let close = w.env.close_voucher(tab_id, 0, vec![lane(0, 3, ccd(7))], ccd(7));
    let params = w.env.settle_params(&b, close, Some(&s.session));
    let payer = b.wallet.addr;
    let payer_before = w.env.chain.account_balance(payer).expect("payer").total;
    let res = w.env.settle(payer, &params, ccd(7));
    let fee = match &res {
        Err(e) => e.transaction_fee,
        Ok(_) => panic!("settleTab succeeded without a payee"),
    };
    expect_err(res, Error::TransferFailed);

    // A rejection rolls everything back: the tab, the standing record and the
    // balances are as before; the payer only paid the transaction fee.
    assert_eq!(w.env.tab(tab_id), before);
    assert_eq!(w.env.standing(key), standing_before);
    assert_eq!(w.env.chain.contract_balance(w.env.bureau), Some(Amount::zero()));
    assert_eq!(w.env.chain.account_balance(payer).expect("payer").total, payer_before - fee);

    // With the wallet back, the same parameter settles and pays it.
    create_account(&mut w.env.chain, &s.wallet, Identity::default_for_tests());
    let wallet_before = w.env.chain.account_balance(s.wallet.addr).expect("wallet").total;
    let ok = w.env.settle(payer, &params, ccd(7)).expect("settleTab with the wallet present");
    let transfers: Vec<_> = ok.account_transfers().collect();
    assert_eq!(transfers, vec![(w.env.bureau, ccd(7), s.wallet.addr)]);
    assert_eq!(w.env.chain.account_balance(s.wallet.addr).expect("wallet").total, wallet_before + ccd(7));
    assert_eq!(w.env.tab(tab_id).settled_total, ccd(7));
}

#[test]
fn a_failed_cure_leaves_the_default_in_place() {
    // A Defaulted tab whose cure cannot be paid out stays Defaulted, and its
    // owner stays flagged: the cure and the payment are one step.
    let mut w = World::new();
    let (b, s) = (w.buyer.clone(), w.seller.clone());
    let tab_id = w.open_tab(ccd(100), 1);
    let v = w.env.voucher(&b, tab_id, 0, 2, ccd(9), w.env.now());
    w.env.advance(HOUR + 20 * MINUTE);
    let report = w.env.report_params(tab_id, 0, vec![v], None);
    w.env.report(s.owner.addr, &report).expect("reportDefault");
    let key = StandingKey::Account(b.owner.addr);
    assert_eq!(w.env.standing(key).open_defaults, 1);

    remove_account(&mut w.env, s.wallet.addr);
    let close = w.env.close_voucher(tab_id, 1, vec![lane(0, 2, ccd(9))], ccd(9));
    let params = w.env.settle_params(&b, close, None);
    expect_err(w.env.settle(b.wallet.addr, &params, ccd(9)), Error::TransferFailed);
    let t = w.env.tab(tab_id);
    assert_eq!(t.status, TabStatus::Defaulted);
    assert_eq!(t.settled_total, Amount::zero());
    assert_eq!(w.env.standing(key).open_defaults, 1);
    assert_ne!(w.env.check_spend(tab_id, ccd(1)), SpendDecision::Go);
}
