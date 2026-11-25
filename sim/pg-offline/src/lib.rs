//! LOCAL SIMULATION of Concordium's identity disclosure by Privacy Guardians (anonymity
//! revokers in concordium_base), for the case where a DRP-1 pack reaches an Authority.
//!
//! Real disclosure needs an Authority, a court order and two of the network's three Privacy
//! Guardians, whose keys nobody else holds. This crate runs the same cryptography end to end on
//! parties it creates itself: three guardians, an identity provider, synthetic people. It never
//! connects to anything.

pub mod disclosure;
pub mod drp;
pub mod scene;
pub mod transcript;
pub mod world;

pub use transcript::LABEL;
