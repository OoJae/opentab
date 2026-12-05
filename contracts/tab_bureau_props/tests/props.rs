//! Properties of `tab_bureau` over seeded random call sequences.
//!
//! Each case builds a fresh test chain with the harness of
//! `contracts/tab_bureau/tests/common` (the live CIS-8004 and CIS-8 modules,
//! real keys, CIS-8 session keys) and a bureau with a random configuration:
//! three buyer agents of two owners, three seller agents (one owned by a buyer
//! owner), a stranger and the admin. It then runs a random sequence of
//! `registerSeller`, `openLine`, `openTab`, buyer vouchers (signed off chain),
//! `settleTab`, `reportDefault`, `closeTab`, `closeLine`, `raiseLimit`, the
//! admin's `resolveDefault` and `clearFlag`, and block-time advances. Amounts
//! (edges next to 0 and `u64::MAX` included), lanes, cycles, times and senders
//! are random; some calls are malformed, replayed, unauthorized or signed by
//! the wrong key on purpose. The choices are biased, still from the seed, so
//! that rare paths succeed often: the admin acts more while a tab is
//! Defaulted (resolveDefault), and while a seller has two open tabs on one
//! line, raiseLimit aims at the per-seller cap.
//!
//! After every call (successful or not) it checks:
//! - the instance balance is 0;
//! - a failed call is a bureau rejection (-7300..=-7335), never a trap or an
//!   out-of-energy, and `Overflow` (-7334) only where the inputs really sum
//!   past `u64::MAX`;
//! - settled totals never exceed acknowledged totals: each lane's settled
//!   cumulative is at most what the buyer's key signed for it, a tab's
//!   `settled_total` is the sum of its lanes and equals the CCD forwarded to
//!   its seller wallet, and `reported_total` is at most what the buyer's key
//!   signed and at most `settled_total + limit`;
//! - counters only go up (ids, settled and reported totals, lane seqs and
//!   cumulatives, limits, `defaults_total`, `on_time_cycles`, `tabs_today`
//!   within a day), immutable fields stay put, Closed is final;
//! - the sum of a line's open tab limits equals its `open_total` and never
//!   exceeds `line_limit`, and per seller never exceeds `per_seller_max`;
//! - `open_defaults` counts exactly the Defaulted tabs of a standing key (and
//!   of its linked owner key) and `open_limits` the reserved line limits;
//! - `check_spend` never answers Go for a tab whose standing key (or linked
//!   key) is flagged, and answers Go only for an open tab within its limit;
//! - an honest settlement or default report succeeds, and a replayed
//!   settlement, agreement, line terms or limit raise never does;
//! - a limit raise aimed at the per-seller cap is accepted exactly when it
//!   is within every bound, and refused with `OverLimit` otherwise;
//!   `resolveDefault` succeeds exactly for the admin on a Defaulted tab.
//!
//! The bureau under test is built from the same source with
//! `overflow-checks = true` (an unchecked overflow traps instead of
//! wrapping); set `TAB_BUREAU_WASM` to test another build.
//!
//! The expected outcomes come from the oracle in this file (cycles, the
//! report window and the provable cap, written from the spec), not from
//! `tab_bureau::rules`; `oracle_agrees_with_the_contract_rules` compares the
//! two on random inputs.
//!
//! Knobs (environment): `PROPS_CASES` (total cases, default 96),
//! `PROPS_STEPS` (calls per case, default 100), `PROPS_SEED` (base seed,
//! decimal or `0x` hex; the CI run uses the fixed default, and a scheduled
//! run can pass a new one each day, e.g. `PROPS_SEED=$(date -u +%Y%m%d)`),
//! `PROPS_CASE` (run only that case index), `PROPS_VERBOSE` (print every
//! call). A failing case prints its index, the base seed and its last calls.
#[path = "../../tab_bureau/tests/common/mod.rs"]
mod common;

use common::*;
use concordium_smart_contract_testing::ContractInvokeSuccess;
use concordium_std::{to_bytes, AccountAddress, Amount, ContractAddress, HashSha2256, PublicKeyEd25519, Serial};
use ed25519_dalek::SigningKey;
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    panic::{self, AssertUnwindSafe},
    path::PathBuf,
    process::Command,
    sync::OnceLock,
};
use tab_bureau::{messages::*, rules, types::nogo, *};
use tab_bureau_props::Rng;

const SHARDS: u64 = 8;
const DEFAULT_SEED: u64 = 0x07AB_B0E5_2026_1120;
const DEFAULT_CASES: u64 = 96;
const DEFAULT_STEPS: u64 = 100;
/// Never attach more than this (every test account holds 10 000 000 CCD).
const MAX_ATTACH: u64 = 100_000 * 1_000_000;

// ------------------------------------------------------------------ runner

struct Settings {
    seed: u64,
    cases: u64,
    steps: u64,
    only: Option<u64>,
}

fn env_u64(name: &str) -> Option<u64> {
    let v = std::env::var(name).ok()?;
    let v = v.trim();
    let parsed = match v.strip_prefix("0x") {
        Some(hex) => u64::from_str_radix(hex, 16),
        None => v.parse(),
    };
    Some(parsed.unwrap_or_else(|_| panic!("{name} must be a number, got {v:?}")))
}

fn settings() -> Settings {
    Settings {
        seed: env_u64("PROPS_SEED").unwrap_or(DEFAULT_SEED),
        cases: env_u64("PROPS_CASES").unwrap_or(DEFAULT_CASES),
        steps: env_u64("PROPS_STEPS").unwrap_or(DEFAULT_STEPS),
        only: env_u64("PROPS_CASE"),
    }
}

/// `tab_bureau.wasm` built with `overflow-checks = true` (once per test
/// binary), unless `TAB_BUREAU_WASM` names a module. The harness reads
/// `TAB_BUREAU_WASM`; this runs before the first `Env` is built.
fn use_overflow_checked_build() {
    static DONE: OnceLock<PathBuf> = OnceLock::new();
    DONE.get_or_init(|| {
        if let Ok(p) = std::env::var("TAB_BUREAU_WASM") {
            return PathBuf::from(p);
        }
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let workspace = manifest.parent().and_then(|p| p.parent()).expect("workspace root").to_path_buf();
        let target = workspace.join("target").join("overflow-checks");
        let status = Command::new(env!("CARGO"))
            .args(["build", "--target", "wasm32v1-none", "--release", "-p", "tab_bureau", "--target-dir"])
            .arg(&target)
            .args(["--config", "profile.release.overflow-checks=true"])
            .current_dir(&workspace)
            .status()
            .expect("run cargo build");
        assert!(status.success(), "building the overflow-checked tab_bureau.wasm failed");
        let wasm = target.join("wasm32v1-none").join("release").join("tab_bureau.wasm");
        std::env::set_var("TAB_BUREAU_WASM", &wasm);
        wasm
    });
}

thread_local! {
    static LOG: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

fn log(line: String) {
    LOG.with(|l| l.borrow_mut().push(line));
}

type Stats = BTreeMap<String, u64>;

fn run_shard(shard: u64) {
    use_overflow_checked_build();
    let s = settings();
    let mut stats = Stats::new();
    let mut ran = 0;
    for case in (0..s.cases).filter(|c| c % SHARDS == shard) {
        if s.only.is_some_and(|o| o != case) {
            continue;
        }
        LOG.with(|l| l.borrow_mut().clear());
        let seed = Rng::case_seed(s.seed, case);
        let res = panic::catch_unwind(AssertUnwindSafe(|| run_case(seed, s.steps)));
        if std::env::var("PROPS_VERBOSE").is_ok() {
            LOG.with(|l| println!("case {case}:\n{}", l.borrow().join("\n")));
        }
        match res {
            Ok(case_stats) => {
                for (k, v) in case_stats {
                    *stats.entry(k).or_default() += v;
                }
            }
            Err(e) => {
                let tail = LOG.with(|l| {
                    let l = l.borrow();
                    let from = l.len().saturating_sub(40);
                    l[from..].join("\n")
                });
                eprintln!(
                    "\ntab_bureau_props: case {case} failed. Replay with PROPS_SEED={:#x} PROPS_CASE={case} PROPS_STEPS={}\nlast calls:\n{tail}\n",
                    s.seed, s.steps
                );
                panic::resume_unwind(e);
            }
        }
        ran += 1;
    }
    println!("shard {shard}: {ran} cases");
    for (k, v) in &stats {
        println!("  {k}: {v}");
    }
    // The generator must reach the interesting states, or the properties
    // above say little. Checked when the shard ran enough cases.
    if ran >= 10 {
        for key in [
            "ok:registerSeller",
            "ok:openLine",
            "ok:openTab",
            "ok:settleTab",
            "ok:reportDefault",
            "ok:closeTab",
            "spend:go",
            "spend:flagged",
        ] {
            assert!(stats.get(key).copied().unwrap_or(0) > 0, "shard {shard} never reached {key}");
        }
        // These come only a few times per shard (the biased paths, and cures,
        // which the admin's resolveDefault makes rarer), so a shard of another
        // seed can miss one. The default seed (the CI run) must reach them in
        // every shard; other seeds only count them.
        if s.seed == DEFAULT_SEED {
            for key in ["cure", "ok:resolveDefault", "raise:at cap ok", "raise:per-seller cap refused"] {
                assert!(stats.get(key).copied().unwrap_or(0) > 0, "shard {shard} never reached {key} with the default seed");
            }
        }
    }
}

macro_rules! shards {
    ($($name:ident = $i:expr),* $(,)?) => {
        $( #[test] fn $name() { run_shard($i) } )*
    };
}

shards!(props_0 = 0, props_1 = 1, props_2 = 2, props_3 = 3, props_4 = 4, props_5 = 5, props_6 = 6, props_7 = 7);

// ------------------------------------------------------------------ oracle

/// The rules the properties check against, written here from the spec's text
/// (spec/ccd-tab-v1.md §2.4, §3.7) in `u128` arithmetic, not taken from
/// `tab_bureau::rules`: a mistake in the contract's own rule functions would
/// otherwise be repeated by the oracle and pass unnoticed.
/// `oracle_agrees_with_the_contract_rules` compares the two on random inputs.
mod oracle {
    /// The cycle containing `now`: cycles are `[opened_at + c * cycle_ms,
    /// opened_at + (c + 1) * cycle_ms)`, and a time before the opening counts
    /// as cycle 0.
    pub fn current_cycle(opened_at: u64, now: u64, cycle_ms: u64) -> u64 {
        if now <= opened_at || cycle_ms == 0 {
            return 0;
        }
        (now - opened_at) / cycle_ms
    }

    fn fits(x: u128) -> Option<u64> {
        u64::try_from(x).ok()
    }

    /// `end(c) = opened_at + (c + 1) * cycle_ms`, `None` past `u64::MAX`.
    pub fn cycle_end(opened_at: u64, cycle: u32, cycle_ms: u64) -> Option<u64> {
        fits(opened_at as u128 + (cycle as u128 + 1) * cycle_ms as u128)
    }

    /// Reports of cycle `c` open at `end(c) + grace_ms + settle_window_ms`.
    pub fn report_opens_at(opened_at: u64, cycle: u32, cycle_ms: u64, grace_ms: u64, settle_window_ms: u64) -> Option<u64> {
        let end = cycle_end(opened_at, cycle, cycle_ms)? as u128;
        fits(end + grace_ms as u128 + settle_window_ms as u128)
    }

    /// No report proves more than `settled_total + limit` (saturating at `u64::MAX`).
    pub fn provable_cap(settled_total: u64, limit: u64) -> u128 {
        (settled_total as u128 + limit as u128).min(u64::MAX as u128)
    }
}

#[test]
fn oracle_agrees_with_the_contract_rules() {
    // Differential check on random inputs, edges near 0 and u64::MAX included,
    // from the run's base seed.
    let mut r = Rng::new(settings().seed ^ 0x0EAC1E);
    let pick = |r: &mut Rng| -> u64 {
        match r.below(4) {
            0 => r.below(1_000),
            1 => u64::MAX - r.below(1_000),
            2 => r.next_u64() >> r.below(64),
            _ => r.next_u64(),
        }
    };
    for _ in 0..20_000 {
        let (opened, now, cycle_ms, grace, window) = (pick(&mut r), pick(&mut r), pick(&mut r).max(1), pick(&mut r), pick(&mut r));
        let cycle = (pick(&mut r) % (u32::MAX as u64 + 1)) as u32;
        assert_eq!(
            oracle::current_cycle(opened, now, cycle_ms),
            rules::current_cycle(ts(opened), ts(now), cycle_ms),
            "current_cycle({opened}, {now}, {cycle_ms})"
        );
        assert_eq!(oracle::cycle_end(opened, cycle, cycle_ms), rules::cycle_end(ts(opened), cycle, cycle_ms), "cycle_end");
        let tab = Tab {
            line_id: 0,
            seller_token: 0,
            seller_owner: AccountAddress([0; 32]),
            seller_wallet: AccountAddress([0; 32]),
            seller_key: PublicKeyEd25519([0; 32]),
            limit: amt(pick(&mut r)),
            cycle_ms,
            grace_ms: grace,
            settle_window_ms: window,
            max_lanes: 1,
            opened_at: ts(opened),
            lanes: vec![],
            settled_total: amt(pick(&mut r)),
            last_settled_cycle: None,
            last_settled_at: None,
            last_acked: false,
            last_on_time: false,
            reported_total: Amount::zero(),
            status: TabStatus::Active,
            close_requested_at: None,
            cured_at: None,
            agreement_hash: ZERO_HASH,
        };
        assert_eq!(
            oracle::report_opens_at(opened, cycle, cycle_ms, grace, window),
            rules::report_opens_at(&tab, cycle),
            "report_opens_at"
        );
        assert_eq!(
            oracle::provable_cap(tab.settled_total.micro_ccd, tab.limit.micro_ccd),
            rules::provable_cap(&tab).micro_ccd as u128,
            "provable_cap"
        );
    }
}

fn run_case(seed: u64, steps: u64) -> Stats {
    let mut c = Case::new(seed);
    log(format!("seed {seed:#x}; config {:?}", c.config));
    for step in 0..steps {
        c.step = step;
        c.random_action();
        c.check();
    }
    c.stats
}

// ------------------------------------------------------------------- model

/// What the buyer side of a tab did off chain.
struct TabM {
    buyer: usize,
    max_lanes: u16,
    /// Per lane: the cumulative usage the buyer acknowledged in its vouchers.
    usage: Vec<u64>,
    seq: Vec<u64>,
    /// Per lane: every voucher the buyer signed, in order.
    history: Vec<Vec<SignedVoucher>>,
    /// Per lane: the largest `charged_cumulative` the buyer's key signed in
    /// a close voucher, and the largest `acked_cumulative` in a voucher.
    close_signed: Vec<u64>,
    voucher_signed: Vec<u64>,
    /// CCD forwarded to the seller wallet by successful settlements.
    paid: u128,
    /// A buyer that rarely settles this tab (so that defaults happen).
    deadbeat: bool,
}

#[derive(Clone, Default)]
struct Snap {
    lines: Vec<Line>,
    tabs: Vec<Tab>,
    standing: BTreeMap<StandingKey, Standing>,
    sellers: Vec<Option<Seller>>,
}

struct Case {
    env: Env,
    rng: Rng,
    config: Config,
    step: u64,
    buyers: Vec<Buyer>,
    sellers: Vec<SellerParty>,
    stranger: Party,
    subjects: Vec<HashSha2256>,
    unknown_attestor: SigningKey,
    rogue: SigningKey,
    /// Buyer index of each line, by line id.
    lines: Vec<usize>,
    tabs: Vec<TabM>,
    ok_lines: Vec<(AccountAddress, OpenLineParams)>,
    ok_tabs: Vec<(AccountAddress, OpenTabParams)>,
    ok_settles: Vec<(AccountAddress, SettleTabParams, Amount)>,
    ok_raises: Vec<(AccountAddress, RaiseLimitParams)>,
    nonce: u64,
    prev: Snap,
    stats: Stats,
}

fn amt(micro: u64) -> Amount {
    Amount::from_micro_ccd(micro)
}

fn linked(line: &Line) -> Option<StandingKey> {
    match line.standing_key {
        StandingKey::Subject(_) => Some(StandingKey::Account(line.owner)),
        StandingKey::Account(_) => None,
    }
}

fn err_name(code: i32) -> String {
    match Error::from_code(code) {
        Some(e) => format!("{e:?}"),
        None => format!("code {code}"),
    }
}

impl Case {
    fn new(seed: u64) -> Self {
        let mut rng = Rng::new(seed);
        let mut env = Env::without_bureau();
        let config = random_config(&env, &mut rng);
        env.bureau = env.init_bureau(&config).expect("init tab_bureau");

        let b0 = env.new_buyer("b0");
        let b1 = env.new_buyer("b1");
        // A second agent of b0's owner, with its own session key.
        let b0x = {
            let token = env.register_agent(&b0.owner);
            env.set_agent_wallet(token, &b0.owner, &b0.wallet).expect("wallet of b0's second agent");
            let session = signing_key("session:b0-second");
            let session_id = env.bind_session_key(&b0.owner, &session);
            Buyer {
                token,
                session,
                session_id,
                ..b0.clone()
            }
        };
        let s0 = env.new_seller_party("s0");
        let s1 = env.new_seller_party("s1");
        // A seller agent owned by b0's owner: tabs with b0's lines are
        // self-dealing (SameOwner), tabs with b1's lines are not.
        let s2 = {
            let owner = b0.owner.clone();
            let wallet = env.party("s2-wallet");
            let token = env.register_agent(&owner);
            env.set_agent_wallet(token, &owner, &wallet).expect("wallet of s2");
            let session = signing_key("session:s2");
            let session_id = env.bind_session_key(&owner, &session);
            SellerParty {
                owner,
                wallet,
                token,
                session,
                session_id,
            }
        };
        let stranger = env.party("stranger");
        let mut c = Case {
            env,
            rng,
            config,
            step: 0,
            buyers: vec![b0, b1, b0x],
            sellers: vec![s0, s1, s2],
            stranger,
            subjects: vec![h(b"subject: document A"), h(b"subject: document B")],
            unknown_attestor: signing_key("attestor:unknown"),
            rogue: signing_key("rogue"),
            lines: Vec::new(),
            tabs: Vec::new(),
            ok_lines: Vec::new(),
            ok_tabs: Vec::new(),
            ok_settles: Vec::new(),
            ok_raises: Vec::new(),
            nonce: 0,
            prev: Snap::default(),
            stats: Stats::new(),
        };
        c.prev = c.snapshot();
        c
    }

    fn count(&mut self, key: impl Into<String>) {
        *self.stats.entry(key.into()).or_default() += 1;
    }

    fn now(&self) -> u64 {
        self.env.now()
    }

    fn actor(&mut self) -> AccountAddress {
        let mut all = vec![self.stranger.addr, self.env.admin.addr];
        for b in &self.buyers {
            all.push(b.owner.addr);
            all.push(b.wallet.addr);
        }
        for s in &self.sellers {
            all.push(s.owner.addr);
            all.push(s.wallet.addr);
        }
        *self.rng.pick(&all)
    }

    /// The signing key behind a public key the case knows.
    fn key_for(&self, pk: &PublicKeyEd25519) -> SigningKey {
        let mut keys: Vec<&SigningKey> = self.buyers.iter().map(|b| &b.session).collect();
        keys.extend(self.sellers.iter().map(|s| &s.session));
        keys.push(&self.rogue);
        keys.into_iter()
            .find(|k| k.verifying_key().to_bytes() == pk.0)
            .cloned()
            .unwrap_or_else(|| panic!("unknown key {pk:?}"))
    }

    /// The key that signs for the seller side of `tab` (the contract's
    /// `seller_key_for`).
    fn seller_signer(&self, tab: &Tab) -> SigningKey {
        let pk = match self.env.seller(tab.seller_token) {
            Some(s) if s.owner == tab.seller_owner => s.session_key.session_ed25519().unwrap_or(tab.seller_key),
            _ => tab.seller_key,
        };
        self.key_for(&pk)
    }

    fn line_view(&self, id: u64) -> Option<Line> {
        self.env.bureau_view("lineOf", &id)
    }

    fn tab_view(&self, id: u64) -> Option<Tab> {
        self.env.bureau_view("tabOf", &id)
    }

    /// Call the bureau. Checks the balance and that a failure is a bureau
    /// rejection; `Overflow` only where `overflow_possible`.
    fn call<P: Serial>(
        &mut self,
        what: &str,
        sender: AccountAddress,
        entrypoint: &str,
        param: &P,
        amount: Amount,
        overflow_possible: bool,
    ) -> Result<ContractInvokeSuccess, i32> {
        // `bureau_call` asserts the balance after every call, too.
        let res = self.env.bureau_call(sender, entrypoint, param, amount);
        assert_eq!(self.env.chain.contract_balance(self.env.bureau), Some(Amount::zero()), "balance after {what}");
        let out = match res {
            Ok(ok) => {
                assert_eq!(ok.new_balance, Amount::zero(), "new_balance after {what}");
                Ok(ok)
            }
            Err(e) => match e.reject_code() {
                Some(code) if (-7335..=-7300).contains(&code) => Err(code),
                _ => panic!("{what}: {entrypoint} failed without a bureau reject code: {:?}", e.kind),
            },
        };
        let outcome = match &out {
            Ok(_) => "ok".to_string(),
            Err(code) => err_name(*code),
        };
        log(format!("#{} t={} {what} by {sender:?} amount={} -> {outcome}", self.step, self.now(), amount.micro_ccd));
        match &out {
            Ok(_) => self.count(format!("ok:{entrypoint}")),
            Err(code) => {
                self.count(format!("reject:{entrypoint}:{}", err_name(*code)));
                assert!(
                    *code != Error::Overflow.code() || overflow_possible,
                    "{what}: Overflow (-7334) although no input sums past u64::MAX"
                );
            }
        }
        out
    }

    // ---------------------------------------------------------- actions

    /// Tabs that are not Closed (at the last check).
    fn open_tabs(&self) -> Vec<u64> {
        (0..self.prev.tabs.len()).filter(|i| self.prev.tabs[*i].status != TabStatus::Closed).map(|i| i as u64).collect()
    }

    /// Open tabs on which the buyer signed more than is settled.
    fn tabs_in_debt(&self) -> Vec<u64> {
        self.open_tabs()
            .into_iter()
            .filter(|t| {
                let tab = &self.prev.tabs[*t as usize];
                let used: u128 = self.tabs[*t as usize].usage.iter().map(|u| *u as u128).sum();
                used > tab.settled_total.micro_ccd as u128
            })
            .collect()
    }

    /// A tab id for settleTab or reportDefault: mostly one in debt,
    /// sometimes any, rarely one that does not exist.
    fn pick_tab(&mut self, settling: bool) -> u64 {
        let mut in_debt = self.tabs_in_debt();
        if settling && self.rng.chance(4, 5) {
            in_debt.retain(|t| !self.tabs[*t as usize].deadbeat);
        }
        let open = self.open_tabs();
        if self.rng.chance(1, 40) {
            self.tabs.len() as u64 + 3
        } else if !in_debt.is_empty() && self.rng.chance(3, 4) {
            *self.rng.pick(&in_debt)
        } else if !open.is_empty() && self.rng.chance(2, 3) {
            *self.rng.pick(&open)
        } else {
            self.rng.below(self.tabs.len() as u64)
        }
    }

    fn random_action(&mut self) {
        let now = self.now();
        let registered = self.registered_sellers().len();
        let active_lines = self
            .prev
            .lines
            .iter()
            .filter(|l| l.status == LineStatus::Active && now < l.valid_until.timestamp_millis())
            .count();
        let open_tabs = self.open_tabs().len();
        let any_tab = !self.tabs.is_empty();
        // While a tab is Defaulted the admin acts more often, so that
        // resolveDefault succeeds in every shard of the default run (without
        // this bias it succeeded twice in the 96 default cases).
        let defaulted = self.prev.tabs.iter().any(|t| t.status == TabStatus::Defaulted);
        // Likewise raiseLimit while a seller has two open tabs on one line,
        // so that the per-seller sum decides some raises.
        let siblings = self.prev.lines.iter().any(|l| {
            let mut tokens: Vec<u64> = l.open_tabs.iter().filter_map(|t| self.prev.tabs.get(*t as usize)).map(|t| t.seller_token).collect();
            tokens.sort_unstable();
            tokens.windows(2).any(|w| w[0] == w[1])
        });
        let w = |cond: bool, x: u64| if cond { x } else { 0 };
        let weights = [
            if registered == 0 { 30 } else { 4 },                                   // registerSeller
            match active_lines { 0 => 30, 1 => 10, _ => 4 },                        // openLine
            match open_tabs { 0 => 30, 1 | 2 => 14, _ => 7 },                       // openTab
            w(any_tab, 18),                                                         // vouchers
            w(any_tab, 16),                                                         // settleTab
            w(any_tab, 12),                                                         // reportDefault
            w(any_tab, 3),                                                          // closeTab
            w(!self.lines.is_empty(), 1),                                           // closeLine
            w(any_tab, if siblings { 12 } else { 3 }),                              // raiseLimit
            if defaulted { 10 } else { 2 },                                         // admin
            14,                                                                     // time
        ];
        match self.rng.weighted(&weights) {
            0 => self.register_seller(),
            1 => self.open_line(),
            2 => self.open_tab(),
            3 => self.vouchers(),
            4 => self.settle(),
            5 => self.report(),
            6 => self.close_tab(),
            7 => self.close_line(),
            8 => self.raise_limit(),
            9 => self.admin(),
            _ => self.advance(),
        }
    }

    fn advance(&mut self) {
        let ms = match self.rng.weighted(&[40, 35, 20, 5]) {
            0 => self.rng.range(1_000, 5 * MINUTE),
            1 => self.rng.range(5 * MINUTE, 2 * HOUR),
            2 => self.rng.range(2 * HOUR, 30 * HOUR),
            _ => self.rng.range(30 * HOUR, 8 * DAY),
        };
        self.env.advance(ms);
        log(format!("#{} advance {ms} ms -> t={}", self.step, self.now()));
        self.count("advance");
    }

    fn policy(&mut self) -> SellerPolicy {
        let r = &mut self.rng;
        let mut p = SellerPolicy {
            max_tab_limit: amt(match r.weighted(&[70, 15, 10, 5]) {
                0 => r.range(20_000_000, 500_000_000),
                1 => r.range(1, 20_000_000),
                2 => r.edgy_amount(500_000_000),
                _ => u64::MAX,
            }),
            min_buyer_tier: *r.pick(&[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2]),
            min_buyer_k: if r.chance(19, 20) { 0 } else { r.range(1, 3) as u8 },
            min_cycle_ms: *r.pick(&[MINUTE, MINUTE, 5 * MINUTE, 10 * MINUTE, HOUR]),
            max_cycle_ms: *r.pick(&[HOUR, DAY, DAY, 7 * DAY, 7 * DAY]),
            max_new_tabs_per_day: match r.weighted(&[3, 12, 85]) {
                0 => 0,
                1 => r.range(1, 3) as u32,
                _ => r.range(10, 40) as u32,
            },
            price_schedule_hash: h(b"prices"),
            admit_badge_invalid: r.range(0, 1) as u8,
        };
        // Sometimes a policy the bureau must refuse (SellerPolicy).
        if r.chance(2, 25) {
            match r.below(4) {
                0 => p.min_cycle_ms = 0,
                1 => p.max_cycle_ms = p.min_cycle_ms - 1,
                2 => p.min_buyer_tier = 3,
                _ => p.admit_badge_invalid = 2,
            }
        }
        p
    }

    /// Indexes of the sellers registered at the last check.
    fn registered_sellers(&self) -> Vec<usize> {
        (0..self.sellers.len()).filter(|i| self.prev.sellers.get(*i).is_some_and(|s| s.is_some())).collect()
    }

    fn register_seller(&mut self) {
        let unregistered: Vec<usize> =
            (0..self.sellers.len()).filter(|i| self.prev.sellers.get(*i).is_some_and(|s| s.is_none())).collect();
        let si = if !unregistered.is_empty() && self.rng.chance(7, 10) {
            *self.rng.pick(&unregistered)
        } else {
            self.rng.below(self.sellers.len() as u64) as usize
        };
        let s = self.sellers[si].clone();
        let sender = if self.rng.chance(9, 10) { s.owner.addr } else { self.actor() };
        // Sometimes another key (bound to b0's owner, so only s2 may pin it).
        let session_key = if self.rng.chance(19, 20) { s.session_id.clone() } else { self.buyers[0].session_id.clone() };
        let policy = self.policy();
        let p = RegisterSellerParams {
            seller_token: AgentTokenId(s.token),
            session_key,
            policy,
        };
        if let Ok(ok) = self.call(&format!("registerSeller s{si}"), sender, "registerSeller", &p, Amount::zero(), false) {
            match bureau_events(&ok, self.env.bureau).as_slice() {
                [Event::SellerRegistered { token_id, .. }] => assert_eq!(*token_id, s.token),
                other => panic!("registerSeller events {other:?}"),
            }
        }
    }

    fn open_line(&mut self) {
        if !self.ok_lines.is_empty() && self.rng.chance(1, 16) {
            let (sender, p) = self.rng.pick(&self.ok_lines).clone();
            match self.call("openLine (replayed terms)", sender, "openLine", &p, Amount::zero(), false) {
                Ok(_) => panic!("replayed line terms opened a second line"),
                Err(code) => assert!(
                    code == Error::Replay.code() || code == Error::Expired.code(),
                    "replayed terms: {}",
                    err_name(code)
                ),
            }
            return;
        }
        let bi = self.rng.below(self.buyers.len() as u64) as usize;
        let b = self.buyers[bi].clone();
        let now = self.now();
        let sender = if self.rng.chance(9, 10) { b.owner.addr } else { self.actor() };
        self.nonce += 1;
        let r = &mut self.rng;
        let line_limit = match r.weighted(&[70, 8, 12, 10]) {
            0 => r.range(1_000_000, 300_000_000),
            1 => 0,
            2 => r.range(1, 1_000_000),
            _ => r.edgy_amount(300_000_000),
        };
        let per_seller_max = match r.weighted(&[60, 25, 15]) {
            0 => r.range(1, line_limit.max(1)),
            1 => line_limit,
            _ => r.edgy_amount(600_000_000),
        };
        let terms = LineTerms {
            genesis: HashSha2256(GENESIS),
            bureau: self.env.bureau,
            buyer_token: AgentTokenId(b.token),
            owner: b.owner.addr,
            session_key_hash: h(&to_bytes(&b.session_id)),
            line_limit: amt(line_limit),
            per_seller_max: amt(per_seller_max),
            max_cycle_ms: *r.pick(&[10 * MINUTE, HOUR, HOUR, DAY, DAY, DAY, DAY, 7 * DAY, 7 * DAY, 7 * DAY]),
            valid_until: ts(now
                + match r.weighted(&[8, 8, 14, 70]) {
                    0 => 30 * MINUTE,
                    1 => 3 * HOUR,
                    2 => DAY,
                    _ => r.range(10 * DAY, 40 * DAY),
                }),
            nonce: self.nonce,
            expiry: ts(if r.chance(1, 25) { now } else { now + HOUR }),
        };
        let tier: u8 = *r.pick(&[0, 0, 0, 0, 0, 0, 0, 1, 1, 2]);
        let subject = if tier == 0 || r.chance(1, 25) { ZERO_HASH } else { *r.pick(&self.subjects) };
        let expired_attestation = r.chance(1, 25);
        let attestor = match r.weighted(&[88, 6, 6]) {
            0 => self.env.attestor.clone(),
            1 => self.env.ci_attestor.clone(),
            _ => self.unknown_attestor.clone(),
        };
        let bad_sig = self.rng.chance(1, 25);
        let mut att = self.env.attestation(&terms, tier, subject);
        if expired_attestation {
            att.valid_until = ts(now);
        }
        let mut p = self.env.open_line_params(&b, terms, att, &attestor);
        if bad_sig {
            p.attestation_sig = sign(&self.rogue, &p.attestation.signing_bytes());
        }
        let what = format!("openLine b{bi} tier {tier} limit {line_limit} per_seller {per_seller_max}");
        if let Ok(ok) = self.call(&what, sender, "openLine", &p, Amount::zero(), false) {
            match bureau_events(&ok, self.env.bureau).as_slice() {
                [Event::LineOpened { line_id, .. }] => assert_eq!(*line_id, self.lines.len() as u64, "line ids count up"),
                other => panic!("openLine events {other:?}"),
            }
            self.lines.push(bi);
            self.ok_lines.push((sender, p));
        }
    }

    fn open_tab(&mut self) {
        if self.lines.is_empty() {
            return self.open_line();
        }
        if !self.ok_tabs.is_empty() && self.rng.chance(1, 16) {
            let (sender, p) = self.rng.pick(&self.ok_tabs).clone();
            match self.call("openTab (replayed agreement)", sender, "openTab", &p, Amount::zero(), false) {
                Ok(_) => panic!("a replayed agreement opened a second tab"),
                Err(code) => assert!(
                    code == Error::Replay.code() || code == Error::Expired.code(),
                    "replayed agreement: {}",
                    err_name(code)
                ),
            }
            return;
        }
        let now = self.now();
        // Mostly a line that can still take tabs and a registered seller.
        let usable: Vec<u64> = self
            .prev
            .lines
            .iter()
            .enumerate()
            .filter(|(_, l)| l.status == LineStatus::Active && now < l.valid_until.timestamp_millis())
            .map(|(i, _)| i as u64)
            .collect();
        let line_id = if self.rng.chance(1, 30) {
            self.lines.len() as u64 + 5
        } else if !usable.is_empty() && self.rng.chance(17, 20) {
            *self.rng.pick(&usable)
        } else {
            self.rng.below(self.lines.len() as u64)
        };
        let bi = self.lines.get(line_id as usize).copied().unwrap_or(0);
        let registered = self.registered_sellers();
        let mut si = if !registered.is_empty() && self.rng.chance(17, 20) {
            *self.rng.pick(&registered)
        } else {
            self.rng.below(self.sellers.len() as u64) as usize
        };
        // s2 is owned by b0's owner; most of its tabs are refused (SameOwner).
        if si == 2 && bi != 1 && self.rng.chance(2, 3) {
            si = self.rng.below(2) as usize;
        }
        // Sometimes a second tab with a seller that already has an open tab
        // on this line, within the seller's remaining per_seller_max, so that
        // raiseLimit meets the sum over a seller's tabs.
        let sibling_sellers: Vec<usize> = match self.prev.lines.get(line_id as usize) {
            Some(l) => (0..self.sellers.len())
                .filter(|i| {
                    let s = &self.sellers[*i];
                    l.open_tabs.iter().any(|t| self.prev.tabs.get(*t as usize).is_some_and(|t| t.seller_token == s.token))
                })
                .collect(),
            None => Vec::new(),
        };
        let sibling = !sibling_sellers.is_empty() && self.rng.chance(1, 2);
        if sibling {
            si = *self.rng.pick(&sibling_sellers);
        }
        let s = self.sellers[si].clone();
        let line = self.line_view(line_id);
        // What the seller's other open tabs on this line leave of per_seller_max.
        let seller_room = match &line {
            Some(l) => l.per_seller_max.micro_ccd.saturating_sub(self.exposure(l, &s.owner.addr, s.token, u64::MAX)),
            None => 0,
        };
        let policy = self.env.seller(s.token).map(|x| x.policy);
        // The largest limit and the cycle range this line and seller admit.
        let (fit, min_cycle, max_cycle) = match (&line, &policy) {
            (Some(l), Some(p)) => (
                p.max_tab_limit
                    .micro_ccd
                    .min(l.per_seller_max.micro_ccd)
                    .min(l.line_limit.micro_ccd.saturating_sub(l.open_total.micro_ccd)),
                p.min_cycle_ms.max(MIN_CYCLE_MS),
                p.max_cycle_ms.min(l.max_cycle_ms).min(MAX_CYCLE_MS),
            ),
            _ => (100_000_000, MINUTE, DAY),
        };
        let line_limit = line.as_ref().map(|l| l.line_limit.micro_ccd).unwrap_or(100_000_000);
        let config_lanes = if self.rng.chance(1, 10) { 16 } else { self.config.max_lanes };
        self.nonce += 1;
        let r = &mut self.rng;
        let limit = match r.weighted(&[45, 20, 10, 8, 7, 5, 5]) {
            // A tab next to the seller's other tab on this line. Half of the
            // time at most half of what the seller's tabs leave, so a raise
            // can still pass the cap; otherwise most of it, so that raising
            // the other tab meets the per-seller sum before its own bounds.
            _ if sibling && r.chance(4, 5) => {
                let room = fit.min(seller_room).max(1);
                if r.chance(1, 2) {
                    r.range(1, (room / 2).max(1))
                } else {
                    r.range((room / 2).max(1), room)
                }
            }
            0 if fit > 0 => r.range(fit.min(1_000_000), fit.min(100_000_000)),
            1 => r.range(1_000_000, 100_000_000),
            2 => r.range(1, 1_000_000),
            3 => r.range(line_limit / 2, line_limit),
            4 => r.edgy_amount(100_000_000),
            5 => 0,
            _ => r.range(100_000_000, 600_000_000),
        };
        let candidates: Vec<u64> = [MINUTE, 5 * MINUTE, 15 * MINUTE, HOUR, 6 * HOUR, DAY, 7 * DAY]
            .into_iter()
            .filter(|c| (min_cycle..=max_cycle).contains(c))
            .collect();
        let cycle_ms = if !candidates.is_empty() && r.chance(17, 20) {
            *r.pick(&candidates)
        } else {
            *r.pick(&[MINUTE, 5 * MINUTE, HOUR, 6 * HOUR, DAY, 30_000, 400 * DAY])
        };
        let grace_ms = if r.chance(1, 25) { cycle_ms + 1 } else { r.range(0, cycle_ms / 2) };
        let max_lanes: u16 = if r.chance(1, 30) { *r.pick(&[0, 17]) } else { r.range(1, config_lanes as u64) as u16 };
        let seller_wallet = if r.chance(1, 25) { self.stranger.addr } else { s.wallet.addr };
        let expiry = ts(if r.chance(1, 25) { now } else { now + 10 * MINUTE });
        let wrong_buyer = r.chance(1, 30);
        let wrong_seller = r.chance(1, 30);
        let ag = TabAgreement {
            genesis: HashSha2256(GENESIS),
            bureau: self.env.bureau,
            line_id,
            seller_token: AgentTokenId(s.token),
            seller_wallet,
            limit: amt(limit),
            cycle_ms,
            grace_ms,
            max_lanes,
            price_schedule_hash: h(b"prices"),
            terms_hash: h(b"seller terms"),
            handshake_hash: h(&self.nonce.to_le_bytes()),
            nonce: self.nonce,
            expiry,
        };
        let bytes = ag.signing_bytes();
        let buyer_key = if wrong_buyer { &self.buyers[(bi + 1) % self.buyers.len()].session } else { &self.buyers[bi].session };
        let seller_key = if wrong_seller { &self.rogue } else { &s.session };
        let p = OpenTabParams {
            buyer_sig: sign(buyer_key, &bytes),
            seller_sig: sign(seller_key, &bytes),
            agreement: ag,
        };
        let sender = if self.rng.chance(7, 10) { self.buyers[bi].wallet.addr } else { self.actor() };
        let what = format!("openTab line {line_id} s{si} limit {limit} cycle {cycle_ms} lanes {max_lanes}");
        if let Ok(ok) = self.call(&what, sender, "openTab", &p, Amount::zero(), false) {
            match bureau_events(&ok, self.env.bureau).as_slice() {
                [Event::TabOpened { tab_id, line_id: l, seller_token }] => {
                    assert_eq!(*tab_id, self.tabs.len() as u64, "tab ids count up");
                    assert_eq!((*l, *seller_token), (line_id, s.token));
                }
                other => panic!("openTab events {other:?}"),
            }
            let n = max_lanes as usize;
            self.tabs.push(TabM {
                buyer: bi,
                max_lanes,
                usage: vec![0; n],
                seq: vec![0; n],
                history: vec![Vec::new(); n],
                close_signed: vec![0; n],
                voucher_signed: vec![0; n],
                paid: 0,
                deadbeat: self.rng.chance(1, 3),
            });
            self.ok_tabs.push((sender, p));
        }
    }

    /// The buyer pays calls with vouchers (off chain). In honest mode it asks
    /// `check_spend` first, as tab-gate does, and stops at a NoGo.
    fn vouchers(&mut self) {
        let active: Vec<u64> = self.open_tabs().into_iter().filter(|t| self.prev.tabs[*t as usize].status == TabStatus::Active).collect();
        let t = if !active.is_empty() && self.rng.chance(17, 20) {
            *self.rng.pick(&active)
        } else {
            self.rng.below(self.tabs.len() as u64)
        };
        let tab = self.tab_view(t).expect("tab");
        let honest = self.rng.chance(7, 10);
        let n = self.rng.range(1, 3);
        for _ in 0..n {
            let tm = &self.tabs[t as usize];
            let lane = self.rng.below(tm.max_lanes as u64) as usize;
            let limit = tab.limit.micro_ccd;
            let r = &mut self.rng;
            let inc = match r.weighted(&[60, 25, 10, 5]) {
                0 => r.range(1, limit / 10 + 1),
                1 => r.range(1, limit.max(1)),
                2 => r.range(1, 1_000),
                _ => r.edgy_amount(10_000_000),
            };
            let new_usage = tm.usage[lane].saturating_add(inc);
            if honest {
                let mut after: u64 = 0;
                for (i, u) in tm.usage.iter().enumerate() {
                    let u = if i == lane { new_usage } else { *u };
                    after = after.saturating_add(u.max(tab.lanes[i].charged_cumulative.micro_ccd));
                }
                if self.spend(t, after) != SpendDecision::Go {
                    log(format!("#{} vouchers tab {t}: NoGo at {after}, call not served", self.step));
                    self.count("vouchers:refused");
                    break;
                }
            }
            let now = self.now();
            let tm = &mut self.tabs[t as usize];
            tm.usage[lane] = new_usage;
            tm.seq[lane] += 1;
            let seq = tm.seq[lane];
            let voucher = Voucher {
                genesis: HashSha2256(GENESIS),
                bureau: self.env.bureau,
                tab_id: t,
                lane: lane as u16,
                seq,
                acked_cumulative: amt(new_usage),
                max_price: ccd(1),
                request_hash: h(format!("call {t}/{lane}/{seq}").as_bytes()),
                prev_receipt_hash: if seq == 1 { ZERO_HASH } else { h(&seq.to_le_bytes()) },
                issued_at: ts(now),
            };
            let sig = sign(&self.buyers[tm.buyer].session, &voucher.signing_bytes());
            tm.history[lane].push(SignedVoucher { voucher, sig });
            tm.voucher_signed[lane] = tm.voucher_signed[lane].max(new_usage);
            log(format!("#{} voucher tab {t} lane {lane} seq {seq} acked {new_usage}", self.step));
            self.count("voucher");
        }
    }

    fn settle(&mut self) {
        if !self.ok_settles.is_empty() && self.rng.chance(1, 12) {
            let (sender, p, amount) = self.rng.pick(&self.ok_settles).clone();
            if self.call("settleTab (replayed)", sender, "settleTab", &p, amount, false).is_ok() {
                panic!("a replayed settlement was accepted");
            }
            return;
        }
        let t = self.pick_tab(true);
        let Some(tab) = self.tab_view(t) else {
            let close = self.env.close_voucher(t, 0, vec![lane(0, 1, ccd(1))], ccd(1));
            let p = self.env.settle_params(&self.buyers[0], close, None);
            let sender = self.buyers[0].wallet.addr;
            let r = self.call("settleTab (no such tab)", sender, "settleTab", &p, ccd(1), false);
            assert_eq!(r.err(), Some(Error::NotFound.code()));
            return;
        };
        let now = self.now();
        let current = oracle::current_cycle(tab.opened_at.timestamp_millis(), now, tab.cycle_ms);
        let tm = &self.tabs[t as usize];
        let bi = tm.buyer;
        let mut lanes: Vec<LaneState> = Vec::new();
        for l in 0..tm.max_lanes as usize {
            let rec = tab.lanes[l];
            let charged = tm.usage[l].max(rec.charged_cumulative.micro_ccd);
            let seq = tm.seq[l].max(rec.seq);
            if charged > rec.charged_cumulative.micro_ccd || seq > rec.seq || self.rng.chance(1, 8) {
                lanes.push(lane(l as u16, seq, amt(charged)));
            }
        }
        let mut cycle: u64 = if current >= 1 && self.rng.chance(1, 6) { current - 1 } else { current };
        let mut signer = self.buyers[bi].session.clone();
        let mut bureau = self.env.bureau;
        let mut total_delta: i64 = 0;
        let mut amount_mode = 0;
        let mut mutation = "none";
        if self.rng.chance(35, 100) {
            match self.rng.below(9) {
                0 => {
                    mutation = "regress";
                    let used: Vec<usize> =
                        (0..tab.lanes.len()).filter(|l| tab.lanes[*l].charged_cumulative.micro_ccd > 0).collect();
                    if let Some(&l) = used.first() {
                        let rec = tab.lanes[l];
                        lanes.retain(|s| s.lane as usize != l);
                        lanes.push(lane(l as u16, rec.seq, amt(rec.charged_cumulative.micro_ccd - 1)));
                        lanes.sort_by_key(|s| s.lane);
                    }
                }
                1 => {
                    mutation = "lane order";
                    if let Some(first) = lanes.first().cloned() {
                        lanes.push(first);
                    }
                }
                2 => {
                    mutation = "lane out of range";
                    let l = tab.max_lanes + self.rng.below(3) as u16;
                    lanes.push(lane(l, 1, ccd(1)));
                }
                3 => {
                    mutation = "total";
                    total_delta = if self.rng.chance(1, 2) { 1 } else { -1 };
                }
                4 => {
                    mutation = "amount";
                    amount_mode = 1 + self.rng.below(3);
                }
                5 => {
                    mutation = "cycle";
                    cycle = *self.rng.pick(&[current + 1, current.saturating_sub(2), u32::MAX as u64]);
                }
                6 => {
                    mutation = "signer";
                    signer = if self.rng.chance(1, 2) {
                        self.rogue.clone()
                    } else {
                        self.buyers[(bi + 1) % self.buyers.len()].session.clone()
                    };
                }
                7 => {
                    mutation = "huge";
                    let l = self.rng.below(tab.max_lanes as u64) as u16;
                    lanes.retain(|s| s.lane != l);
                    let big = self.rng.edgy_amount(u64::MAX).max(u64::MAX / 2);
                    lanes.push(lane(l, 1 << 40, amt(big)));
                    lanes.sort_by_key(|s| s.lane);
                }
                _ => {
                    mutation = "domain";
                    bureau = ContractAddress::new(self.env.bureau.index + 1, 0);
                }
            }
        }
        // A regressed lane comes with one of two totals. On odd steps it is the total of the
        // recorded lanes (the regression is ignored), so TotalMismatch would refuse the close too.
        // On even steps it is the total of the lanes as stated, regressed lane included, so only
        // the LaneRegressed check stands between the close and a lane that goes back. Chosen by the
        // step, not drawn from the generator, so every random sequence stays the same.
        let stated_total = mutation == "regress" && self.step % 2 == 0;
        // The lane total after the close, as the contract recomputes it.
        let mut after: Vec<u64> = tab.lanes.iter().map(|l| l.charged_cumulative.micro_ccd).collect();
        for s in &lanes {
            if let Some(slot) = after.get_mut(s.lane as usize) {
                *slot = if stated_total { s.charged_cumulative.micro_ccd } else { (*slot).max(s.charged_cumulative.micro_ccd) };
            }
        }
        let sum: u128 = after.iter().map(|x| *x as u128).sum();
        let overflow = sum > u64::MAX as u128;
        let total = (sum.min(u64::MAX as u128) as u64).saturating_add_signed(total_delta);
        let cycle32 = cycle.min(u32::MAX as u64) as u32;
        let close = CloseVoucher {
            genesis: HashSha2256(GENESIS),
            bureau,
            tab_id: t,
            cycle: cycle32,
            lanes,
            total: amt(total),
            issued_at: ts(now),
        };
        let bytes = close.signing_bytes();
        let ack_key = match self.rng.weighted(&[70, 15, 15]) {
            0 => Some(self.seller_signer(&tab)),
            1 => None,
            _ => Some(self.rogue.clone()),
        };
        let ack_sig = ack_key.map(|k| sign(&k, &ack_for_close(&close, h(&bytes)).signing_bytes()));
        let due = total.saturating_sub(tab.settled_total.micro_ccd);
        let amount = match amount_mode {
            1 => due.saturating_add(1),
            2 => due.saturating_sub(1),
            3 => 0,
            _ => due,
        }
        .min(MAX_ATTACH);
        let buyer_signed = signer.verifying_key() == self.buyers[bi].session.verifying_key();
        if buyer_signed {
            let tm = &mut self.tabs[t as usize];
            for s in &close.lanes {
                if let Some(slot) = tm.close_signed.get_mut(s.lane as usize) {
                    *slot = (*slot).max(s.charged_cumulative.micro_ccd);
                }
            }
        }
        let p = SettleTabParams {
            buyer_sig: sign(&signer, &bytes),
            ack_sig,
            close,
        };
        let sender = match self.rng.weighted(&[80, 10, 10]) {
            0 => self.buyers[bi].wallet.addr,
            1 => self.buyers[bi].owner.addr,
            _ => self.actor(),
        };
        let cycle_ok = cycle <= current && cycle + 1 >= current && cycle32 >= tab.last_settled_cycle.unwrap_or(0);
        let honest = mutation == "none" && !overflow && tab.status != TabStatus::Closed && due > 0 && amount == due && cycle_ok;
        let what = format!("settleTab tab {t} ({:?}) cycle {cycle32}/{current} total {total} due {due} [{mutation}]", tab.status);
        let res = self.call(&what, sender, "settleTab", &p, amt(amount), overflow);
        if honest {
            assert!(res.is_ok(), "an honest settlement was refused: {what}");
        }
        if let Ok(ok) = res {
            let transfers: Vec<_> = ok.account_transfers().collect();
            assert_eq!(transfers, vec![(self.env.bureau, amt(amount), tab.seller_wallet)], "settleTab forwards the amount to the snapshot wallet");
            let events = bureau_events(&ok, self.env.bureau);
            assert!(matches!(events.first(), Some(Event::TabSettled { tab_id, cycle: c, .. }) if *tab_id == t && *c == cycle32));
            let after_tab = self.tab_view(t).expect("tab");
            assert_eq!(after_tab.settled_total, amt(total), "settled total is the close's total");
            let cured = events.iter().any(|e| matches!(e, Event::DefaultCured { .. }));
            let should_cure = tab.status == TabStatus::Defaulted && total >= tab.reported_total.micro_ccd;
            assert_eq!(cured, should_cure, "a settlement cures exactly when it covers the reported total");
            if cured {
                self.count("cure");
            }
            if events.iter().any(|e| matches!(e, Event::CapStepped { .. })) {
                self.count("ladder step");
            }
            self.tabs[t as usize].paid += amount as u128;
            self.ok_settles.push((sender, p, amt(amount)));
        }
    }

    fn report(&mut self) {
        let t = self.pick_tab(false);
        let Some(tab) = self.tab_view(t) else {
            let p = ReportDefaultParams {
                tab_id: t,
                cycle: 0,
                vouchers: Vec::new(),
                report_sig: None,
            };
            let sender = self.sellers[0].owner.addr;
            let r = self.call("reportDefault (no such tab)", sender, "reportDefault", &p, Amount::zero(), false);
            assert_eq!(r.err(), Some(Error::NotFound.code()));
            return;
        };
        let now = self.now();
        let current = oracle::current_cycle(tab.opened_at.timestamp_millis(), now, tab.cycle_ms);
        let r = &mut self.rng;
        // The last cycle whose report window has opened, if any.
        let base = tab.opened_at.timestamp_millis().saturating_add(tab.grace_ms).saturating_add(tab.settle_window_ms);
        let ready = (now.saturating_sub(base) / tab.cycle_ms).checked_sub(1).filter(|_| now >= base);
        let cycle: u64 = match r.weighted(&[55, 12, 5, 15, 6, 5, 2]) {
            0 => ready.unwrap_or(current.saturating_sub(1)),
            1 => current.saturating_sub(1),
            2 => current,
            3 => r.below(current + 1),
            4 => current + r.range(1, 5),
            5 => 0,
            _ => u32::MAX as u64,
        };
        let cycle32 = cycle.min(u32::MAX as u64) as u32;
        let cycle_end = oracle::cycle_end(tab.opened_at.timestamp_millis(), cycle32, tab.cycle_ms);
        let tm = &self.tabs[t as usize];
        let mut vouchers: Vec<SignedVoucher> = Vec::new();
        for l in 0..tm.max_lanes as usize {
            if tm.history[l].is_empty() || !self.rng.chance(3, 4) {
                continue;
            }
            let latest_in_cycle = tm.history[l]
                .iter()
                .rev()
                .find(|v| cycle_end.is_some_and(|e| v.voucher.issued_at.timestamp_millis() <= e));
            let pick = if self.rng.chance(9, 10) { latest_in_cycle } else { tm.history[l].last() };
            if let Some(v) = pick {
                vouchers.push(v.clone());
            }
        }
        let mut mutation = "none";
        if self.rng.chance(1, 5) {
            match self.rng.below(5) {
                0 if vouchers.len() >= 2 => {
                    mutation = "order";
                    vouchers.reverse();
                }
                1 if !vouchers.is_empty() => {
                    mutation = "duplicate";
                    vouchers.push(vouchers[0].clone());
                }
                2 => {
                    // A voucher of another tab of any line.
                    let other: Option<SignedVoucher> = self
                        .tabs
                        .iter()
                        .enumerate()
                        .filter(|(i, _)| *i as u64 != t)
                        .flat_map(|(_, m)| m.history.iter().flatten())
                        .last()
                        .cloned();
                    if let Some(v) = other {
                        mutation = "foreign voucher";
                        vouchers = vec![v];
                    }
                }
                3 if !vouchers.is_empty() => {
                    mutation = "forged";
                    let mut v = vouchers[0].clone();
                    v.voucher.acked_cumulative = amt(v.voucher.acked_cumulative.micro_ccd.saturating_add(1_000_000));
                    v.sig = sign(&self.rogue, &v.voucher.signing_bytes());
                    vouchers[0] = v;
                }
                _ => {
                    mutation = "lane out of range";
                    let v = Voucher {
                        genesis: HashSha2256(GENESIS),
                        bureau: self.env.bureau,
                        tab_id: t,
                        lane: tab.max_lanes,
                        seq: 1,
                        acked_cumulative: ccd(1),
                        max_price: ccd(1),
                        request_hash: ZERO_HASH,
                        prev_receipt_hash: ZERO_HASH,
                        issued_at: tab.opened_at,
                    };
                    let key = &self.buyers[self.tabs[t as usize].buyer].session;
                    let sig = sign(key, &v.signing_bytes());
                    vouchers.retain(|x| x.voucher.lane < tab.max_lanes);
                    vouchers.push(SignedVoucher { voucher: v, sig });
                }
            }
        }
        let evidence = vouchers_bytes(&vouchers);
        let seller_key = self.seller_signer(&tab);
        let relay_sig = |key: &SigningKey| {
            cycle_end.map(|end| {
                let rep = report_for(HashSha2256(GENESIS), self.env.bureau, t, cycle32, h(&evidence), ts(end));
                sign(key, &rep.signing_bytes())
            })
        };
        let (sender, report_sig, authorized) = match self.rng.weighted(&[40, 25, 20, 10, 5]) {
            0 => (tab.seller_owner, None, true),
            1 => (tab.seller_wallet, None, true),
            2 => (self.stranger.addr, relay_sig(&seller_key), cycle_end.is_some()),
            3 => (self.stranger.addr, None, false),
            _ => (self.stranger.addr, relay_sig(&self.rogue), false),
        };
        // What the evidence proves, as the contract computes it.
        let mut per_lane: Vec<u64> = tab.lanes.iter().map(|l| l.charged_cumulative.micro_ccd).collect();
        for v in &vouchers {
            if let Some(slot) = per_lane.get_mut(v.voucher.lane as usize) {
                *slot = (*slot).max(v.voucher.acked_cumulative.micro_ccd);
            }
        }
        let proven128: u128 = per_lane.iter().map(|x| *x as u128).sum();
        let overflow = proven128 > u64::MAX as u128;
        let cap = oracle::provable_cap(tab.settled_total.micro_ccd, tab.limit.micro_ccd);
        let proven = proven128.min(cap) as u64;
        let in_window = vouchers.iter().all(|v| {
            cycle_end.is_some_and(|e| v.voucher.issued_at.timestamp_millis() <= e) && v.voucher.issued_at >= tab.opened_at
        });
        let opens = oracle::report_opens_at(tab.opened_at.timestamp_millis(), cycle32, tab.cycle_ms, tab.grace_ms, tab.settle_window_ms)
            .is_some_and(|o| now >= o);
        let valid = mutation == "none" && authorized && tab.status != TabStatus::Closed && opens && in_window && !overflow;
        let p = ReportDefaultParams {
            tab_id: t,
            cycle: cycle32,
            vouchers,
            report_sig,
        };
        let what = format!(
            "reportDefault tab {t} ({:?}) cycle {cycle32}/{current} proven {proven} settled {} reported {} [{mutation}]",
            tab.status, tab.settled_total.micro_ccd, tab.reported_total.micro_ccd
        );
        let res = self.call(&what, sender, "reportDefault", &p, Amount::zero(), overflow);
        if valid {
            let debt = proven > tab.settled_total.micro_ccd && proven > tab.reported_total.micro_ccd;
            match (&res, debt) {
                (Ok(_), true) => {}
                (Err(code), false) => assert_eq!(*code, Error::NoDebt.code(), "{what}"),
                (r, _) => panic!("{what}: valid report, debt {debt}, got {:?}", r.as_ref().err().map(|c| err_name(*c))),
            }
        }
        if let Ok(ok) = res {
            match bureau_events(&ok, self.env.bureau).as_slice() {
                [Event::DefaultReported { tab_id, evidence_hash }] => {
                    assert_eq!(*tab_id, t);
                    assert_eq!(*evidence_hash, h(&evidence));
                }
                other => panic!("reportDefault events {other:?}"),
            }
            let after = self.tab_view(t).expect("tab");
            assert_eq!(after.status, TabStatus::Defaulted);
            assert_eq!(after.reported_total, amt(proven), "reported total is the proven total");
            let line = self.line_view(after.line_id).expect("line");
            let flag_until = now + self.config.flag_ttl_ms;
            for key in std::iter::once(line.standing_key).chain(linked(&line)) {
                let s = self.env.standing(key);
                assert!(s.open_defaults >= 1 && s.k == 0, "{key:?} after a default: {s:?}");
                assert!(s.flag_until.timestamp_millis() >= flag_until, "{key:?} flagged for flag_ttl");
                assert!(s.is_flagged(ts(now)));
            }
            self.count(if tab.status == TabStatus::Active { "default" } else { "default (more evidence)" });
        }
    }

    fn close_tab(&mut self) {
        let t = self.rng.below(self.tabs.len() as u64);
        let tab = self.tab_view(t).expect("tab");
        let line = self.line_view(tab.line_id).expect("line");
        let sender = match self.rng.weighted(&[25, 25, 20, 15, 15]) {
            0 => line.owner,
            1 => line.buyer_wallet.unwrap_or(line.owner),
            2 => tab.seller_owner,
            3 => tab.seller_wallet,
            _ => self.stranger.addr,
        };
        let res = self.call(&format!("closeTab {t} ({:?})", tab.status), sender, "closeTab", &t, Amount::zero(), false);
        if sender == self.stranger.addr && tab.status == TabStatus::Active {
            assert_eq!(res.as_ref().err(), Some(&Error::Unauthorized.code()));
        }
        if let Ok(ok) = res {
            let events = bureau_events(&ok, self.env.bureau);
            let after = self.tab_view(t).expect("tab");
            if events.is_empty() {
                assert!(after.status == TabStatus::Active && after.close_requested_at.is_some());
                self.count("close requested");
            } else {
                assert_eq!(events, vec![Event::TabClosed { tab_id: t }]);
                assert_eq!(after.status, TabStatus::Closed);
            }
        }
    }

    fn close_line(&mut self) {
        let l = self.rng.below(self.lines.len() as u64);
        let owner = self.buyers[self.lines[l as usize]].owner.addr;
        let sender = if self.rng.chance(17, 20) { owner } else { self.actor() };
        if let Ok(ok) = self.call(&format!("closeLine {l}"), sender, "closeLine", &l, Amount::zero(), false) {
            let events = bureau_events(&ok, self.env.bureau);
            assert_eq!(events.last(), Some(&Event::LineClosed { line_id: l }));
            assert_eq!(self.line_view(l).expect("line").status, LineStatus::Closed);
        }
    }

    fn raise_limit(&mut self) {
        if !self.ok_raises.is_empty() && self.rng.chance(1, 10) {
            let (sender, p) = self.rng.pick(&self.ok_raises).clone();
            match self.call("raiseLimit (replayed)", sender, "raiseLimit", &p, Amount::zero(), false) {
                Ok(_) => panic!("a replayed LimitV1 was accepted"),
                Err(code) => assert!(code == Error::Replay.code() || code == Error::Expired.code(), "{}", err_name(code)),
            }
            return;
        }
        let raisable = self.raisable_tabs();
        if !raisable.is_empty() && self.rng.chance(1, 2) {
            return self.raise_at_cap(&raisable);
        }
        let t = self.rng.below(self.tabs.len() as u64);
        let tab = self.tab_view(t).expect("tab");
        let now = self.now();
        self.nonce += 1;
        let r = &mut self.rng;
        let new_limit = match r.weighted(&[70, 15, 15]) {
            0 => tab.limit.micro_ccd.saturating_add(r.range(1, 50_000_000)),
            1 => r.edgy_amount(600_000_000),
            _ => tab.limit.micro_ccd,
        };
        let m = LimitRaise {
            genesis: HashSha2256(GENESIS),
            bureau: self.env.bureau,
            tab_id: t,
            new_limit: amt(new_limit),
            nonce: self.nonce,
            expiry: ts(if r.chance(1, 25) { now } else { now + 10 * MINUTE }),
        };
        let key = if self.rng.chance(9, 10) { self.seller_signer(&tab) } else { self.rogue.clone() };
        let p = RaiseLimitParams {
            tab_id: t,
            seller_sig: sign(&key, &m.signing_bytes()),
            limit: m,
        };
        let sender = self.actor();
        let what = format!("raiseLimit tab {t} {} -> {new_limit}", tab.limit.micro_ccd);
        if self.call(&what, sender, "raiseLimit", &p, Amount::zero(), false).is_ok() {
            assert_eq!(self.tab_view(t).expect("tab").limit, amt(new_limit));
            self.ok_raises.push((sender, p));
        }
    }

    /// Tabs that only their limits can stop from being raised: Active with no
    /// close request, on an Active, unexpired line whose standing keys are
    /// not flagged, and with the seller that opened them still registered
    /// under the same owner with an ed25519 session key.
    fn raisable_tabs(&self) -> Vec<u64> {
        let now = ts(self.now());
        (0..self.prev.tabs.len() as u64)
            .filter(|t| {
                let tab = &self.prev.tabs[*t as usize];
                let Some(line) = self.prev.lines.get(tab.line_id as usize) else {
                    return false;
                };
                tab.status == TabStatus::Active
                    && tab.close_requested_at.is_none()
                    && line.status == LineStatus::Active
                    && now < line.valid_until
                    && !std::iter::once(line.standing_key).chain(linked(line)).any(|k| self.env.standing(k).is_flagged(now))
                    && self
                        .env
                        .seller(tab.seller_token)
                        .is_some_and(|s| s.owner == tab.seller_owner && s.session_key.session_ed25519().is_some())
            })
            .collect()
    }

    /// The limits of the line's other open tabs that count against the same
    /// seller (same owner or same token), as the contract's
    /// `seller_exposure` sums them.
    fn exposure(&self, line: &Line, owner: &AccountAddress, token: u64, except: u64) -> u64 {
        line.open_tabs
            .iter()
            .filter(|id| **id != except)
            .filter_map(|id| self.prev.tabs.get(*id as usize))
            .filter(|t| t.seller_owner == *owner || t.seller_token == token)
            .fold(0u64, |sum, t| sum.saturating_add(t.limit.micro_ccd))
    }

    /// A valid `LimitV1` aimed at the per-seller cap: exactly at it, one
    /// microCCD past it, or as high as the tab's other bounds allow. Mostly
    /// on a tab whose seller has another open tab on the same line, so that
    /// the sum over the seller's tabs decides. The outcome is predicted
    /// exactly: accepted within every bound, `OverLimit` otherwise.
    fn raise_at_cap(&mut self, raisable: &[u64]) {
        // Per tab: the other tabs' exposure, what it leaves of per_seller_max
        // and the tab's own bounds (seller policy, per_seller_max, headroom).
        let bounds = |c: &Self, t: u64| -> (u64, u64, u64) {
            let tab = &c.prev.tabs[t as usize];
            let line = &c.prev.lines[tab.line_id as usize];
            let policy = c.env.seller(tab.seller_token).expect("a raisable tab's seller is registered").policy;
            let exposure = c.exposure(line, &tab.seller_owner, tab.seller_token, t);
            let others = line.open_total.micro_ccd.saturating_sub(tab.limit.micro_ccd);
            let cap = policy
                .max_tab_limit
                .micro_ccd
                .min(line.per_seller_max.micro_ccd)
                .min(line.line_limit.micro_ccd.saturating_sub(others));
            (exposure, line.per_seller_max.micro_ccd.saturating_sub(exposure), cap)
        };
        // Mostly a tab whose own bounds reach past what its seller's other
        // tabs leave, so that only the per-seller sum can refuse the raise.
        let mut binding = Vec::new();
        let mut with_sibling = Vec::new();
        for t in raisable.iter().copied() {
            let (exposure, room, cap) = bounds(self, t);
            if exposure > 0 {
                with_sibling.push(t);
                if cap > room {
                    binding.push(t);
                }
            }
        }
        let t = if !binding.is_empty() && self.rng.chance(3, 4) {
            *self.rng.pick(&binding)
        } else if !with_sibling.is_empty() && self.rng.chance(1, 2) {
            *self.rng.pick(&with_sibling)
        } else {
            *self.rng.pick(raisable)
        };
        let tab = self.prev.tabs[t as usize].clone();
        let per_seller = self.prev.lines[tab.line_id as usize].per_seller_max.micro_ccd;
        let (exposure, room, cap) = bounds(self, t);
        let new_limit = match self.rng.weighted(&[35, 30, 35]) {
            0 => room,
            1 => room.saturating_add(1),
            _ => cap,
        };
        let within_own = new_limit > tab.limit.micro_ccd && new_limit <= cap;
        let within_seller = exposure.saturating_add(new_limit) <= per_seller;
        self.nonce += 1;
        let m = LimitRaise {
            genesis: HashSha2256(GENESIS),
            bureau: self.env.bureau,
            tab_id: t,
            new_limit: amt(new_limit),
            nonce: self.nonce,
            expiry: ts(self.now() + 10 * MINUTE),
        };
        let p = RaiseLimitParams {
            tab_id: t,
            seller_sig: sign(&self.seller_signer(&tab), &m.signing_bytes()),
            limit: m,
        };
        let sender = self.actor();
        let what = format!(
            "raiseLimit at cap: tab {t} {} -> {new_limit} (seller's other tabs {exposure}, per_seller {per_seller}, own cap {cap})",
            tab.limit.micro_ccd
        );
        match self.call(&what, sender, "raiseLimit", &p, Amount::zero(), false) {
            Ok(_) => {
                assert!(within_own && within_seller, "{what}: accepted past a bound");
                assert_eq!(self.tab_view(t).expect("tab").limit, amt(new_limit));
                self.count("raise:at cap ok");
                self.ok_raises.push((sender, p));
            }
            Err(code) => {
                assert!(!(within_own && within_seller), "{what}: refused with {} within every bound", err_name(code));
                assert_eq!(code, Error::OverLimit.code(), "{what}: {}", err_name(code));
                if within_own {
                    // Only the sum over the seller's tabs refused it.
                    self.count("raise:per-seller cap refused");
                }
            }
        }
    }

    fn admin(&mut self) {
        let sender = if self.rng.chance(9, 10) { self.env.admin.addr } else { self.actor() };
        let defaulted: Vec<u64> = self
            .prev
            .tabs
            .iter()
            .enumerate()
            .filter(|(_, t)| t.status == TabStatus::Defaulted)
            .map(|(i, _)| i as u64)
            .collect();
        let resolve = if defaulted.is_empty() { self.rng.chance(1, 2) } else { self.rng.chance(4, 5) };
        if resolve && !self.tabs.is_empty() {
            // Mostly the tabs of buyers that rarely settle, so that the other
            // defaults are still cured by settlements.
            let deadbeats: Vec<u64> = defaulted.iter().copied().filter(|t| self.tabs[*t as usize].deadbeat).collect();
            let tab_id = if !deadbeats.is_empty() && self.rng.chance(3, 4) {
                *self.rng.pick(&deadbeats)
            } else if !defaulted.is_empty() && self.rng.chance(4, 5) {
                *self.rng.pick(&defaulted)
            } else {
                self.rng.below(self.tabs.len() as u64)
            };
            let p = ResolveDefaultParams {
                tab_id,
                evidence_hash: h(b"reviewed"),
            };
            let res = self.call(&format!("resolveDefault {tab_id}"), sender, "resolveDefault", &p, Amount::zero(), false);
            // Only the admin resolves, and only a Defaulted tab.
            let expected = if sender != self.env.admin.addr {
                Err(Error::Unauthorized.code())
            } else if self.prev.tabs[tab_id as usize].status != TabStatus::Defaulted {
                Err(Error::TabNotActive.code())
            } else {
                Ok(())
            };
            assert_eq!(res.as_ref().map(|_| ()).map_err(|c| *c), expected, "resolveDefault {tab_id} by {sender:?}");
            if res.is_ok() {
                assert_eq!(self.tab_view(tab_id).expect("tab").status, TabStatus::Active);
            }
        } else {
            let keys = self.standing_keys();
            let key = *self.rng.pick(&keys);
            let p = ClearFlagParams {
                key,
                evidence_hash: h(b"reviewed"),
            };
            if self.call(&format!("clearFlag {key:?}"), sender, "clearFlag", &p, Amount::zero(), false).is_ok() {
                assert!(!self.env.standing(key).is_flagged(ts(self.now())));
            }
        }
    }

    // ------------------------------------------------------- properties

    fn standing_keys(&self) -> Vec<StandingKey> {
        let mut keys: BTreeSet<StandingKey> = self.buyers.iter().map(|b| StandingKey::Account(b.owner.addr)).collect();
        keys.extend(self.subjects.iter().map(|s| StandingKey::Subject(*s)));
        keys.into_iter().collect()
    }

    fn snapshot(&self) -> Snap {
        Snap {
            lines: (0..self.lines.len() as u64).map(|i| self.line_view(i).expect("line")).collect(),
            tabs: (0..self.tabs.len() as u64).map(|i| self.tab_view(i).expect("tab")).collect(),
            standing: self.standing_keys().into_iter().map(|k| (k, self.env.standing(k))).collect(),
            sellers: self.sellers.iter().map(|s| self.env.seller(s.token)).collect(),
        }
    }

    /// `check_spend(tab, amount_after)` and the properties of its answer.
    fn spend(&mut self, t: u64, amount_after: u64) -> SpendDecision {
        let now = ts(self.now());
        let tab = self.tab_view(t).expect("tab");
        let line = self.line_view(tab.line_id).expect("line");
        let flagged = std::iter::once(line.standing_key).chain(linked(&line)).any(|k| self.env.standing(k).is_flagged(now));
        self.spend_with(t, amount_after, &tab, &line, flagged)
    }

    /// The properties of a `check_spend` answer, given the tab, its line and
    /// whether either standing key of the line is flagged now.
    fn spend_with(&mut self, t: u64, amount_after: u64, tab: &Tab, line: &Line, flagged: bool) -> SpendDecision {
        let d = self.env.check_spend(t, amt(amount_after));
        let now = ts(self.now());
        if flagged {
            assert_ne!(d, SpendDecision::Go, "check_spend answered Go for tab {t} of a flagged standing key");
            self.count("spend:flagged");
        }
        if tab.status == TabStatus::Defaulted {
            assert_eq!(d, SpendDecision::NoGo(nogo::TAB_NOT_ACTIVE), "a Defaulted tab takes no credit");
        }
        if d == SpendDecision::Go {
            assert!(tab.status == TabStatus::Active && tab.close_requested_at.is_none(), "Go for tab {t} that takes no credit");
            assert!(line.status == LineStatus::Active && now < line.valid_until, "Go for tab {t} on a closed or expired line");
            assert!(
                amount_after.saturating_sub(tab.settled_total.micro_ccd) <= tab.limit.micro_ccd,
                "Go for tab {t} past its limit"
            );
            self.count("spend:go");
        }
        d
    }

    fn check(&mut self) {
        let cur = self.snapshot();
        let prev = std::mem::take(&mut self.prev);

        // Lines: open tabs and limits.
        for (id, l) in cur.lines.iter().enumerate() {
            let id = id as u64;
            let mut seen = BTreeSet::new();
            for t in &l.open_tabs {
                assert!(seen.insert(*t), "line {id} lists tab {t} twice");
                assert_eq!(cur.tabs[*t as usize].line_id, id, "line {id} lists tab {t} of another line");
            }
            let expected: BTreeSet<u64> = cur
                .tabs
                .iter()
                .enumerate()
                .filter(|(_, t)| t.line_id == id && t.status != TabStatus::Closed)
                .map(|(i, _)| i as u64)
                .collect();
            assert_eq!(seen, expected, "line {id}: open_tabs are its tabs that are not Closed");
            assert!(l.open_tabs.len() <= MAX_OPEN_TABS_PER_LINE);
            let sum: u128 = l.open_tabs.iter().map(|t| cur.tabs[*t as usize].limit.micro_ccd as u128).sum();
            assert_eq!(sum, l.open_total.micro_ccd as u128, "line {id}: open_total is the sum of its open tab limits");
            assert!(l.open_total <= l.line_limit, "line {id}: open tab limits exceed the line");
            let mut by_token: BTreeMap<u64, u128> = BTreeMap::new();
            let mut by_owner: BTreeMap<AccountAddress, u128> = BTreeMap::new();
            for t in &l.open_tabs {
                let tab = &cur.tabs[*t as usize];
                *by_token.entry(tab.seller_token).or_default() += tab.limit.micro_ccd as u128;
                *by_owner.entry(tab.seller_owner).or_default() += tab.limit.micro_ccd as u128;
            }
            for v in by_token.values().chain(by_owner.values()) {
                assert!(*v <= l.per_seller_max.micro_ccd as u128, "line {id}: one seller's open limits exceed per_seller_max");
            }
        }

        // Tabs: settled and reported totals against what the buyer signed.
        for (id, t) in cur.tabs.iter().enumerate() {
            let m = &self.tabs[id];
            assert_eq!(t.lanes.len(), t.max_lanes as usize);
            assert_eq!(t.max_lanes, m.max_lanes);
            let lanes: u128 = t.lanes.iter().map(|l| l.charged_cumulative.micro_ccd as u128).sum();
            assert_eq!(lanes, t.settled_total.micro_ccd as u128, "tab {id}: settled_total is the sum of its lanes");
            for (l, rec) in t.lanes.iter().enumerate() {
                assert!(
                    rec.charged_cumulative.micro_ccd <= m.close_signed[l],
                    "tab {id} lane {l}: settled {} but the buyer signed at most {}",
                    rec.charged_cumulative.micro_ccd,
                    m.close_signed[l]
                );
            }
            let acknowledged: u128 = m.close_signed.iter().map(|x| *x as u128).sum();
            assert!(t.settled_total.micro_ccd as u128 <= acknowledged, "tab {id}: settled more than acknowledged");
            assert_eq!(m.paid, t.settled_total.micro_ccd as u128, "tab {id}: CCD forwarded equals settled_total");
            let provable: u128 =
                m.close_signed.iter().zip(&m.voucher_signed).map(|(c, v)| (*c).max(*v) as u128).sum();
            assert!(t.reported_total.micro_ccd as u128 <= provable, "tab {id}: reported more than the buyer signed");
            assert!(
                t.reported_total.micro_ccd as u128 <= t.settled_total.micro_ccd as u128 + t.limit.micro_ccd as u128,
                "tab {id}: reported more than settled + limit"
            );
            if t.status == TabStatus::Defaulted {
                assert!(t.settled_total < t.reported_total, "tab {id}: Defaulted although settled covers reported");
            }
        }

        // Standing: open defaults and reserved limits.
        let now = ts(self.now());
        for (key, s) in &cur.standing {
            let defaulted = cur
                .tabs
                .iter()
                .filter(|t| t.status == TabStatus::Defaulted)
                .filter(|t| {
                    let line = &cur.lines[t.line_id as usize];
                    line.standing_key == *key || linked(line) == Some(*key)
                })
                .count();
            assert_eq!(s.open_defaults as usize, defaulted, "{key:?}: open_defaults counts its Defaulted tabs");
            let reserved: u128 = cur
                .lines
                .iter()
                .filter(|l| l.standing_key == *key)
                .map(|l| match l.status {
                    LineStatus::Active => l.line_limit.micro_ccd as u128,
                    LineStatus::Closed => l.open_total.micro_ccd as u128,
                })
                .sum();
            assert_eq!(s.open_limits.micro_ccd as u128, reserved, "{key:?}: open_limits are the reserved line limits");
            if s.is_flagged(now) {
                self.count("flagged key");
            }
        }

        // Counters only go up; fixed fields stay fixed; Closed is final.
        for (id, (a, b)) in prev.lines.iter().zip(&cur.lines).enumerate() {
            assert_eq!(
                (a.buyer_token, a.owner, a.buyer_wallet, &a.session_key, a.tier, a.standing_key, a.line_limit),
                (b.buyer_token, b.owner, b.buyer_wallet, &b.session_key, b.tier, b.standing_key, b.line_limit),
                "line {id}: fixed fields changed"
            );
            assert_eq!(
                (a.per_seller_max, a.max_cycle_ms, a.valid_until, a.ci, a.terms_hash, a.opened_at),
                (b.per_seller_max, b.max_cycle_ms, b.valid_until, b.ci, b.terms_hash, b.opened_at),
                "line {id}: fixed fields changed"
            );
            assert!(a.status == LineStatus::Active || b.status == LineStatus::Closed, "line {id} reopened");
            assert!(b.stepped_by.starts_with(&a.stepped_by), "line {id}: stepped_by only grows");
        }
        for (id, (a, b)) in prev.tabs.iter().zip(&cur.tabs).enumerate() {
            assert_eq!(
                (a.line_id, a.seller_token, a.seller_owner, a.seller_wallet, a.seller_key, a.cycle_ms, a.grace_ms),
                (b.line_id, b.seller_token, b.seller_owner, b.seller_wallet, b.seller_key, b.cycle_ms, b.grace_ms),
                "tab {id}: fixed fields changed"
            );
            assert_eq!(
                (a.settle_window_ms, a.max_lanes, a.opened_at, a.agreement_hash),
                (b.settle_window_ms, b.max_lanes, b.opened_at, b.agreement_hash),
                "tab {id}: fixed fields changed"
            );
            assert!(b.limit >= a.limit, "tab {id}: limit went down");
            assert!(b.settled_total >= a.settled_total, "tab {id}: settled_total went down");
            assert!(b.reported_total >= a.reported_total, "tab {id}: reported_total went down");
            for (x, y) in a.lanes.iter().zip(&b.lanes) {
                assert!(y.seq >= x.seq && y.charged_cumulative >= x.charged_cumulative, "tab {id}: a lane went back");
            }
            assert!(a.last_settled_cycle <= b.last_settled_cycle, "tab {id}: last_settled_cycle went back");
            assert!(a.last_settled_at <= b.last_settled_at, "tab {id}: last_settled_at went back");
            assert!(a.cured_at <= b.cured_at, "tab {id}: cured_at went back");
            assert!(a.close_requested_at.is_none() || a.close_requested_at == b.close_requested_at, "tab {id}: close request changed");
            assert!(a.status != TabStatus::Closed || b.status == TabStatus::Closed, "tab {id} reopened");
        }
        for (key, a) in &prev.standing {
            let b = &cur.standing[key];
            assert!(b.defaults_total >= a.defaults_total, "{key:?}: defaults_total went down");
            assert!(b.on_time_cycles >= a.on_time_cycles, "{key:?}: on_time_cycles went down");
        }
        for (i, (a, b)) in prev.sellers.iter().zip(&cur.sellers).enumerate() {
            if let (Some(a), Some(b)) = (a, b) {
                assert!(b.day >= a.day && b.registered_at >= a.registered_at, "seller {i} went back in time");
                if a.day == b.day {
                    assert!(b.tabs_today >= a.tabs_today, "seller {i}: tabs_today went down within a day");
                }
                assert_eq!(a.owner, b.owner);
            }
            assert!(a.is_none() || b.is_some(), "seller {i} vanished");
        }

        // check_spend at a random cumulative amount: for every tab that should
        // answer NoGo before the registry reads (not Active, close requested,
        // line closed or expired, standing key flagged), and for up to three
        // other tabs (each of those answers costs three registry calls).
        let mut others = Vec::new();
        for t in 0..cur.tabs.len() as u64 {
            let tab = &cur.tabs[t as usize];
            let line = &cur.lines[tab.line_id as usize];
            let flagged = std::iter::once(line.standing_key).chain(linked(line)).any(|k| cur.standing[&k].is_flagged(now));
            let early = flagged
                || tab.status != TabStatus::Active
                || tab.close_requested_at.is_some()
                || line.status != LineStatus::Active
                || now >= line.valid_until;
            if !early {
                others.push(t);
                continue;
            }
            let after = tab
                .settled_total
                .micro_ccd
                .saturating_add(self.rng.range(0, tab.limit.micro_ccd.saturating_mul(3) / 2));
            let d = self.spend_with(t, after, tab, line, flagged);
            assert_ne!(d, SpendDecision::Go, "tab {t} takes no credit, but check_spend answered Go");
        }
        while !others.is_empty() && others.len() > 3 {
            let i = self.rng.below(others.len() as u64) as usize;
            others.swap_remove(i);
        }
        for t in others {
            let tab = &cur.tabs[t as usize];
            let line = &cur.lines[tab.line_id as usize];
            let after = tab
                .settled_total
                .micro_ccd
                .saturating_add(self.rng.range(0, tab.limit.micro_ccd.saturating_mul(3) / 2));
            self.spend_with(t, after, tab, line, false);
        }
        self.prev = cur;
    }
}

fn random_config(env: &Env, rng: &mut Rng) -> Config {
    let mut c = test_config(env);
    for base in c.tier_base.iter_mut() {
        *base = amt(match rng.weighted(&[80, 10, 10]) {
            0 => rng.range(50_000_000, 5_000_000_000),
            1 => rng.range(1, 50_000_000),
            _ => rng.edgy_amount(5_000_000_000),
        });
    }
    c.max_steps = rng.range(0, 8) as u8;
    c.min_step = amt(rng.range(1, 150_000_000));
    c.max_lanes = if rng.chance(7, 10) { 16 } else { rng.range(1, 16) as u16 };
    c.settle_window_ms = rng.range(MIN_SETTLE_WINDOW_MS, 2 * HOUR);
    c.flag_ttl_ms = rng.range(MIN_FLAG_TTL_MS, 3 * DAY);
    c
}
