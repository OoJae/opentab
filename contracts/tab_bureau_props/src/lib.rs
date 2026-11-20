//! # tab_bureau_props
//!
//! Test-only crate for `tab_bureau`. The tests live in `tests/`:
//!
//! - `tests/props.rs`: properties over seeded random sequences of bureau
//!   calls (see the crate README);
//! - `tests/transfer_failed.rs`: reject code -7331 `TransferFailed`.
//!
//! This library holds only the deterministic generator those tests draw from,
//! so that no random-testing crate is needed and every case can be replayed
//! from its seed.
#![forbid(unsafe_code)]

/// A deterministic pseudo-random generator (SplitMix64).
///
/// SplitMix64 passes BigCrush, has a 64-bit state and is the usual seeder of
/// the xoshiro family. That is plenty for choosing test inputs; it is not a
/// cryptographic generator.
#[derive(Clone, Debug)]
pub struct Rng {
    state: u64,
}

impl Rng {
    pub fn new(seed: u64) -> Self {
        Rng { state: seed }
    }

    /// The seed of case `index` of a run with base seed `base`: one SplitMix64
    /// step, so that neighbouring cases do not share streams.
    pub fn case_seed(base: u64, index: u64) -> u64 {
        Rng::new(base ^ index.wrapping_mul(0xD1B5_4A32_D192_ED03)).next_u64()
    }

    pub fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// Uniform in `0..n` (Lemire's multiply-shift with rejection). `n > 0`.
    pub fn below(&mut self, n: u64) -> u64 {
        assert!(n > 0, "below(0)");
        let threshold = n.wrapping_neg() % n;
        loop {
            let m = (self.next_u64() as u128) * (n as u128);
            if (m as u64) >= threshold {
                return (m >> 64) as u64;
            }
        }
    }

    /// Uniform in `lo..=hi`. `lo <= hi`.
    pub fn range(&mut self, lo: u64, hi: u64) -> u64 {
        assert!(lo <= hi, "range({lo}, {hi})");
        if lo == 0 && hi == u64::MAX {
            return self.next_u64();
        }
        lo + self.below(hi - lo + 1)
    }

    /// True with probability `num / den`.
    pub fn chance(&mut self, num: u64, den: u64) -> bool {
        self.below(den) < num
    }

    /// One element of a non-empty slice.
    pub fn pick<'a, T>(&mut self, items: &'a [T]) -> &'a T {
        &items[self.below(items.len() as u64) as usize]
    }

    /// An index chosen with the given (not all zero) weights.
    pub fn weighted(&mut self, weights: &[u64]) -> usize {
        let total: u64 = weights.iter().sum();
        let mut x = self.below(total);
        for (i, w) in weights.iter().enumerate() {
            if x < *w {
                return i;
            }
            x -= w;
        }
        unreachable!("weights sum to {total}")
    }

    /// A strictly increasing subset of `0..n` (possibly empty).
    pub fn subset(&mut self, n: u64) -> Vec<u64> {
        (0..n).filter(|_| self.chance(1, 2)).collect()
    }

    /// An amount in microCCD that favours the edges: zero, one, small and
    /// large realistic values, and values next to `u64::MAX`.
    pub fn edgy_amount(&mut self, typical_max: u64) -> u64 {
        match self.weighted(&[2, 2, 60, 20, 4, 4, 2]) {
            0 => 0,
            1 => 1,
            2 => self.range(1, typical_max.max(1)),
            3 => self.range(1, 1_000_000),
            4 => u64::MAX - self.below(1_000),
            5 => self.range(u64::MAX / 2 - 1_000, u64::MAX / 2 + 1_000),
            _ => u64::MAX,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splitmix64_reference_values() {
        // Seed 0: the first outputs of the reference SplitMix64.
        let mut r = Rng::new(0);
        assert_eq!(r.next_u64(), 0xE220_A839_7B1D_CDAF);
        assert_eq!(r.next_u64(), 0x6E78_9E6A_A1B9_65F4);
        assert_eq!(r.next_u64(), 0x06C4_5D18_8009_454F);
    }

    #[test]
    fn same_seed_same_stream() {
        let a: Vec<u64> = {
            let mut r = Rng::new(42);
            (0..100).map(|_| r.range(3, 17)).collect()
        };
        let b: Vec<u64> = {
            let mut r = Rng::new(42);
            (0..100).map(|_| r.range(3, 17)).collect()
        };
        assert_eq!(a, b);
        assert!(a.iter().all(|x| (3..=17).contains(x)));
        assert_ne!(Rng::case_seed(1, 0), Rng::case_seed(1, 1));
    }

    #[test]
    fn below_covers_its_range() {
        let mut r = Rng::new(7);
        let mut seen = [false; 5];
        for _ in 0..200 {
            seen[r.below(5) as usize] = true;
        }
        assert!(seen.iter().all(|s| *s));
        assert_eq!(r.range(9, 9), 9);
        let _ = r.range(0, u64::MAX);
    }

    #[test]
    fn subset_is_increasing() {
        let mut r = Rng::new(3);
        for _ in 0..50 {
            let s = r.subset(16);
            assert!(s.windows(2).all(|w| w[0] < w[1]));
            assert!(s.iter().all(|x| *x < 16));
        }
    }
}
