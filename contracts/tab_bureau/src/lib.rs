//! # tab_bureau
//!
//! The OpenTab payment-standing bureau for ccd-tab/v1 on Concordium
//! (spec: `spec/ccd-tab-v1.md`).
//!
//! A verified owner opens one credit line per buyer agent (`openLine`); the
//! agent opens tabs with registered sellers (`openTab`) and pays each cycle in
//! one transaction (`settleTab`) that forwards the attached CCD to the seller's
//! snapshot `agentWallet`. A seller proves non-payment with the buyer's own
//! signed vouchers (`reportDefault`). The contract holds no CCD between
//! transactions.
//!
//! Modules:
//! - [`types`]: every wire type (messages, parameters, state records, events);
//! - [`messages`]: domain tags and the exact signing bytes of each message;
//! - [`errors`]: the -7300..-7335 reject codes;
//! - [`registry`]: strict CIS-8004 / CIS-8 reads and the displacement check;
//! - [`rules`]: pure policy, ladder, cycle and lane rules;
//! - [`sig`]: session signatures of either scheme (ed25519, or an EVM key's
//!   EIP-191 `personal_sign`), chosen by the line's pinned key;
//! - [`contract`]: state, `init`, entrypoints and views.
#![no_std]

extern crate alloc;

pub mod contract;
pub mod errors;
pub mod messages;
pub mod registry;
pub mod rules;
pub mod sig;
pub mod types;

pub use errors::Error;
pub use messages::SignedMessage;
pub use types::*;
