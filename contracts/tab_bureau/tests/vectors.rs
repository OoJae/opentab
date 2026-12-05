//! Golden vectors for every signed message of spec §2.
//!
//! Writes `spec/vectors/<Message>.json` (relative to the repository root):
//! a JSON array with two cases per message, each
//! `{ "name", "fields", "bytes", "hash", "signer_seed", "public_key", "signature" }`.
//!
//! Field encodings (also in `spec/vectors/README.md`):
//! - integers (`u8`, `u16`, `u32`, `u64`), `Amount` (microCCD) and
//!   `Timestamp` (ms since the Unix epoch): decimal strings;
//! - `Hash` and `AccountAddress`: 64-char lowercase hex of the 32 raw bytes;
//! - `ContractAddress`: `{ "index": "<u64>", "subindex": "<u64>" }`;
//! - `AgentTokenId`: the token id as a decimal `u64` string (wire form
//!   `0x08 ‖ u64`);
//! - `CloseVoucherV1.lanes`: an array of `LaneState` objects, with
//!   `lane_count` given explicitly.
//!
//! `bytes` is the full signed message (domain tag included), `hash` is its
//! SHA-256, `signature` is ed25519 over `bytes` by the key whose 32-byte seed
//! is `signer_seed`. The seeds are TEST-ONLY. Output is deterministic:
//! running the test twice yields byte-identical files.
//!
//! Every case signed by a buyer session key (`signer` `buyer-session-*`) also
//! carries `"evm"`: the same `bytes` signed by the TEST-ONLY EVM session key
//! (spec §2.0), `{ "secret", "public_key_compressed", "address",
//! "eip191_digest", "signature" }`, where `secret` is
//! `keccak256("opentab TEST-ONLY seed: evm session key")`, `address` is EIP-55,
//! `eip191_digest` is `keccak256("\x19Ethereum Signed Message:\n" ‖
//! decimal(len(bytes)) ‖ bytes)` and `signature` is the 64-byte `r‖s` (low S,
//! RFC 6979) over it. `hash` stays SHA-256 of `bytes` whatever the key.
//!
//! Also writes `spec/vectors/contract-types.json`: `{ "name", "type", "fields",
//! "bytes" }` for the `init` parameter, every entrypoint parameter, every view
//! return value, every event and every reject code, with `bytes` =
//! `to_bytes(value)` of the contract's own type. `packages/codec` checks each
//! entry against its public encoders and decoders. Beyond the encodings listed
//! in `spec/vectors/README.md`:
//! - `UpgradeParams.migrate` is `null` or `{ "entrypoint", "parameter" }`
//!   (`OwnedEntrypointName` and `OwnedParameter`, both `u16`-length);
//! - type `RejectCode`: `fields` = `{ "variant": <Error name>, "code": "<i32>" }`,
//!   `bytes` = the code as a little-endian `i32` (spec §3.10);
//! - extra keys: `reason_name` on every `SpendDecision` NoGo entry (the spec
//!   §3.8 name of the reason) and `what_name` on the `ParamsChanged` events
//!   (the admin entrypoint of that `what`).
mod common;
use common::{evm::*, *};
use concordium_std::{to_bytes, AccountAddress, Amount, ContractAddress, HashSha2256, Timestamp};
use ed25519_dalek::{Signer as _, SigningKey, Verifier};
use std::path::PathBuf;
use tab_bureau::{messages::*, *};

/// A minimal ordered JSON value, so the output does not depend on map order.
enum J {
    S(String),
    O(Vec<(&'static str, J)>),
    A(Vec<J>),
    Null,
    B(bool),
}

fn write_json(v: &J, indent: usize, out: &mut String) {
    let pad = "  ".repeat(indent);
    let pad_in = "  ".repeat(indent + 1);
    match v {
        J::Null => out.push_str("null"),
        J::B(b) => out.push_str(if *b { "true" } else { "false" }),
        J::S(s) => {
            out.push('"');
            for c in s.chars() {
                match c {
                    '"' => out.push_str("\\\""),
                    '\\' => out.push_str("\\\\"),
                    '\n' => out.push_str("\\n"),
                    c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
                    c => out.push(c),
                }
            }
            out.push('"');
        }
        J::O(fields) => {
            if fields.is_empty() {
                out.push_str("{}");
                return;
            }
            out.push_str("{\n");
            for (i, (k, val)) in fields.iter().enumerate() {
                out.push_str(&pad_in);
                out.push('"');
                out.push_str(k);
                out.push_str("\": ");
                write_json(val, indent + 1, out);
                if i + 1 < fields.len() {
                    out.push(',');
                }
                out.push('\n');
            }
            out.push_str(&pad);
            out.push('}');
        }
        J::A(items) => {
            if items.is_empty() {
                out.push_str("[]");
                return;
            }
            out.push_str("[\n");
            for (i, val) in items.iter().enumerate() {
                out.push_str(&pad_in);
                write_json(val, indent + 1, out);
                if i + 1 < items.len() {
                    out.push(',');
                }
                out.push('\n');
            }
            out.push_str(&pad);
            out.push(']');
        }
    }
}

fn dec(x: impl ToString) -> J {
    J::S(x.to_string())
}
fn hx(b: &[u8]) -> J {
    J::S(hex::encode(b))
}
fn hash_j(x: &HashSha2256) -> J {
    hx(&x.0)
}
fn acc_j(x: &AccountAddress) -> J {
    hx(&x.0)
}
fn amt_j(x: &Amount) -> J {
    dec(x.micro_ccd)
}
fn ts_j(x: &Timestamp) -> J {
    dec(x.timestamp_millis())
}
fn ca_j(x: &ContractAddress) -> J {
    J::O(vec![("index", dec(x.index)), ("subindex", dec(x.subindex))])
}
fn tok_j(x: &AgentTokenId) -> J {
    dec(x.0)
}

trait Fields {
    fn fields(&self) -> J;
}

impl Fields for LineTerms {
    fn fields(&self) -> J {
        J::O(vec![
            ("genesis", hash_j(&self.genesis)),
            ("bureau", ca_j(&self.bureau)),
            ("buyer_token", tok_j(&self.buyer_token)),
            ("owner", acc_j(&self.owner)),
            ("session_key_hash", hash_j(&self.session_key_hash)),
            ("line_limit", amt_j(&self.line_limit)),
            ("per_seller_max", amt_j(&self.per_seller_max)),
            ("max_cycle_ms", dec(self.max_cycle_ms)),
            ("valid_until", ts_j(&self.valid_until)),
            ("nonce", dec(self.nonce)),
            ("expiry", ts_j(&self.expiry)),
        ])
    }
}

impl Fields for ConsentAttestation {
    fn fields(&self) -> J {
        J::O(vec![
            ("genesis", hash_j(&self.genesis)),
            ("bureau", ca_j(&self.bureau)),
            ("owner", acc_j(&self.owner)),
            ("terms_hash", hash_j(&self.terms_hash)),
            ("vra_tx", hash_j(&self.vra_tx)),
            ("vaa_tx", hash_j(&self.vaa_tx)),
            ("statements_hash", hash_j(&self.statements_hash)),
            ("tier", dec(self.tier)),
            ("subject_key", hash_j(&self.subject_key)),
            ("valid_until", ts_j(&self.valid_until)),
        ])
    }
}

impl Fields for TabAgreement {
    fn fields(&self) -> J {
        J::O(vec![
            ("genesis", hash_j(&self.genesis)),
            ("bureau", ca_j(&self.bureau)),
            ("line_id", dec(self.line_id)),
            ("seller_token", tok_j(&self.seller_token)),
            ("seller_wallet", acc_j(&self.seller_wallet)),
            ("limit", amt_j(&self.limit)),
            ("cycle_ms", dec(self.cycle_ms)),
            ("grace_ms", dec(self.grace_ms)),
            ("max_lanes", dec(self.max_lanes)),
            ("price_schedule_hash", hash_j(&self.price_schedule_hash)),
            ("terms_hash", hash_j(&self.terms_hash)),
            ("handshake_hash", hash_j(&self.handshake_hash)),
            ("nonce", dec(self.nonce)),
            ("expiry", ts_j(&self.expiry)),
        ])
    }
}

impl Fields for Voucher {
    fn fields(&self) -> J {
        J::O(vec![
            ("genesis", hash_j(&self.genesis)),
            ("bureau", ca_j(&self.bureau)),
            ("tab_id", dec(self.tab_id)),
            ("lane", dec(self.lane)),
            ("seq", dec(self.seq)),
            ("acked_cumulative", amt_j(&self.acked_cumulative)),
            ("max_price", amt_j(&self.max_price)),
            ("request_hash", hash_j(&self.request_hash)),
            ("prev_receipt_hash", hash_j(&self.prev_receipt_hash)),
            ("issued_at", ts_j(&self.issued_at)),
        ])
    }
}

impl Fields for Receipt {
    fn fields(&self) -> J {
        J::O(vec![
            ("genesis", hash_j(&self.genesis)),
            ("bureau", ca_j(&self.bureau)),
            ("tab_id", dec(self.tab_id)),
            ("lane", dec(self.lane)),
            ("seq", dec(self.seq)),
            ("voucher_hash", hash_j(&self.voucher_hash)),
            ("response_hash", hash_j(&self.response_hash)),
            ("charged", amt_j(&self.charged)),
            ("charged_cumulative", amt_j(&self.charged_cumulative)),
            ("issued_at", ts_j(&self.issued_at)),
        ])
    }
}

impl Fields for CloseVoucher {
    fn fields(&self) -> J {
        let lanes = self
            .lanes
            .iter()
            .map(|l| {
                J::O(vec![
                    ("lane", dec(l.lane)),
                    ("seq", dec(l.seq)),
                    ("charged_cumulative", amt_j(&l.charged_cumulative)),
                    ("last_receipt_hash", hash_j(&l.last_receipt_hash)),
                ])
            })
            .collect();
        J::O(vec![
            ("genesis", hash_j(&self.genesis)),
            ("bureau", ca_j(&self.bureau)),
            ("tab_id", dec(self.tab_id)),
            ("cycle", dec(self.cycle)),
            ("lane_count", dec(self.lanes.len())),
            ("lanes", J::A(lanes)),
            ("total", amt_j(&self.total)),
            ("issued_at", ts_j(&self.issued_at)),
        ])
    }
}

impl Fields for CloseAck {
    fn fields(&self) -> J {
        J::O(vec![
            ("genesis", hash_j(&self.genesis)),
            ("bureau", ca_j(&self.bureau)),
            ("tab_id", dec(self.tab_id)),
            ("cycle", dec(self.cycle)),
            ("close_hash", hash_j(&self.close_hash)),
            ("issued_at", ts_j(&self.issued_at)),
        ])
    }
}

impl Fields for Report {
    fn fields(&self) -> J {
        J::O(vec![
            ("genesis", hash_j(&self.genesis)),
            ("bureau", ca_j(&self.bureau)),
            ("tab_id", dec(self.tab_id)),
            ("cycle", dec(self.cycle)),
            ("vouchers_hash", hash_j(&self.vouchers_hash)),
            ("issued_at", ts_j(&self.issued_at)),
        ])
    }
}

impl Fields for LimitRaise {
    fn fields(&self) -> J {
        J::O(vec![
            ("genesis", hash_j(&self.genesis)),
            ("bureau", ca_j(&self.bureau)),
            ("tab_id", dec(self.tab_id)),
            ("new_limit", amt_j(&self.new_limit)),
            ("nonce", dec(self.nonce)),
            ("expiry", ts_j(&self.expiry)),
        ])
    }
}

/// One generated case: the message plus the label of its TEST-ONLY signer.
struct Case<M> {
    name: &'static str,
    signer: &'static str,
    msg: M,
}

fn vector_seed(signer: &str) -> [u8; 32] {
    seed(&format!("vectors:{signer}"))
}

fn case_json<M: SignedMessage + Fields>(c: &Case<M>) -> J {
    let bytes = c.msg.signing_bytes();
    let hash = sha256(&bytes);
    let seed = vector_seed(c.signer);
    let key = SigningKey::from_bytes(&seed);
    let sig = key.sign(&bytes);
    // Self-checks: the signature verifies and the bytes start with the tag.
    key.verifying_key().verify(&bytes, &sig).expect("signature verifies");
    assert!(bytes.starts_with(M::TAG));
    let mut out = vec![
        ("name", J::S(c.name.to_string())),
        ("fields", c.msg.fields()),
        ("bytes", hx(&bytes)),
        ("hash", hx(&hash)),
        ("signer_seed", hx(&seed)),
        ("public_key", hx(&key.verifying_key().to_bytes())),
        ("signature", hx(&sig.to_bytes())),
    ];
    if c.signer.starts_with("buyer-session") {
        out.push(("evm", evm_j(&bytes)));
    }
    J::O(out)
}

/// EIP-55 mixed-case form of a 20-byte address.
fn eip55(addr: &[u8; 20]) -> String {
    let lower = hex::encode(addr);
    let hash = hex::encode(keccak256(lower.as_bytes()));
    let mut out = String::from("0x");
    for (c, h) in lower.chars().zip(hash.chars()) {
        out.push(if h.to_digit(16).unwrap() >= 8 { c.to_ascii_uppercase() } else { c });
    }
    out
}

/// The `"evm"` object of a buyer-signed case: `bytes` signed by the TEST-ONLY
/// EVM session key with EIP-191 `personal_sign` (spec §2.0).
fn evm_j(bytes: &[u8]) -> J {
    let key = EvmKey::spec();
    let digest = eip191_digest_ref(bytes);
    // The contract's own prefix gives the same digest.
    assert_eq!(keccak256(&tab_bureau::sig::eip191_message(bytes)), digest);
    let (sig, _recid) = key.sign_digest(digest);
    // libsecp256k1 signs with a low S and verifies its own signature.
    let secp = secp256k1::Secp256k1::verification_only();
    let pk = secp256k1::PublicKey::from_slice(&key.pk33).unwrap();
    secp.verify_ecdsa(&secp256k1::Message::from_slice(&digest).unwrap(), &secp256k1::ecdsa::Signature::from_compact(&sig).unwrap(), &pk)
        .expect("EVM signature verifies");
    J::O(vec![
        ("secret", hx(&key.secret_bytes())),
        ("public_key_compressed", hx(&key.pk33)),
        ("address", J::S(eip55(&key.address()))),
        ("eip191_digest", hx(&digest)),
        ("signature", hx(&sig)),
    ])
}

fn file_json<M: SignedMessage + Fields>(cases: &[Case<M>]) -> String {
    let mut out = String::new();
    write_json(&J::A(cases.iter().map(case_json).collect()), 0, &mut out);
    out.push('\n');
    out
}

fn ts(ms: u64) -> Timestamp {
    Timestamp::from_timestamp_millis(ms)
}

fn genesis() -> HashSha2256 {
    HashSha2256(GENESIS)
}

fn vk(signer: &str) -> [u8; 32] {
    SigningKey::from_bytes(&vector_seed(signer)).verifying_key().to_bytes()
}

/// Build every file's content: `(file name, json)`.
fn generate() -> Vec<(String, String)> {
    let bureau_a = ContractAddress::new(13042, 0);
    let bureau_b = ContractAddress::new(7, 3);
    let owner_a = AccountAddress(sha256(b"vectors:account:buyer-owner-a"));
    let owner_b = AccountAddress(sha256(b"vectors:account:buyer-owner-b"));
    let seller_wallet_a = AccountAddress(sha256(b"vectors:account:seller-wallet-a"));
    let seller_wallet_b = AccountAddress(sha256(b"vectors:account:seller-wallet-b"));
    // 2026-11-18T12:00:00Z and friends.
    let t0 = 1_795_521_600_000u64;

    // Session keys of the buyer and seller (TEST-ONLY), as CIS-8 ExternalKeyIds.
    let buyer_key_a = ExternalKeyId::session_key(vk("buyer-session-a"));
    let buyer_key_b = ExternalKeyId::session_key(vk("buyer-session-b"));

    // §2.1 LineTermsV1
    let terms = [
        Case {
            name: "LineTermsV1/1 T0 line, 400 CCD, 30 days",
            signer: "owner-a",
            msg: LineTerms {
                genesis: genesis(),
                bureau: bureau_a,
                buyer_token: AgentTokenId(1253),
                owner: owner_a,
                session_key_hash: HashSha2256(sha256(&to_bytes(&buyer_key_a))),
                line_limit: Amount::from_ccd(400),
                per_seller_max: Amount::from_ccd(200),
                max_cycle_ms: 86_400_000,
                valid_until: ts(t0 + 30 * 86_400_000),
                nonce: 1,
                expiry: ts(t0 + 3_600_000),
            },
        },
        Case {
            name: "LineTermsV1/2 large values",
            signer: "owner-b",
            msg: LineTerms {
                genesis: genesis(),
                bureau: bureau_b,
                buyer_token: AgentTokenId(u64::MAX - 1),
                owner: owner_b,
                session_key_hash: HashSha2256(sha256(&to_bytes(&buyer_key_b))),
                line_limit: Amount::from_micro_ccd(5_000_000_000_123),
                per_seller_max: Amount::from_micro_ccd(1),
                max_cycle_ms: 604_800_000,
                valid_until: ts(u64::MAX),
                nonce: 0x0102_0304_0506_0708,
                expiry: ts(t0),
            },
        },
    ];
    let terms_hash_a = HashSha2256(sha256(&terms[0].msg.signing_bytes()));
    let terms_hash_b = HashSha2256(sha256(&terms[1].msg.signing_bytes()));

    // §2.2 ConsentAttestationV1
    let attestations = [
        Case {
            name: "ConsentAttestationV1/1 T0, zero subject key",
            signer: "attestor",
            msg: ConsentAttestation {
                genesis: genesis(),
                bureau: bureau_a,
                owner: owner_a,
                terms_hash: terms_hash_a,
                vra_tx: HashSha2256(sha256(b"vectors:vra-tx-a")),
                vaa_tx: HashSha2256(sha256(b"vectors:vaa-tx-a")),
                statements_hash: HashSha2256(sha256(b"vectors:statements-a")),
                tier: 0,
                subject_key: ZERO_HASH,
                valid_until: ts(t0 + 3_600_000),
            },
        },
        Case {
            name: "ConsentAttestationV1/2 T1 with HMAC subject key",
            signer: "attestor",
            msg: ConsentAttestation {
                genesis: genesis(),
                bureau: bureau_b,
                owner: owner_b,
                terms_hash: terms_hash_b,
                vra_tx: HashSha2256(sha256(b"vectors:vra-tx-b")),
                vaa_tx: HashSha2256(sha256(b"vectors:vaa-tx-b")),
                statements_hash: HashSha2256(sha256(b"vectors:statements-b")),
                tier: 1,
                subject_key: HashSha2256(sha256(b"vectors:subject-key-b")),
                valid_until: ts(t0 + 7_200_000),
            },
        },
    ];

    // §2.3 TabAgreementV1
    let agreements = [
        Case {
            name: "TabAgreementV1/1 buyer signature, 16 lanes",
            signer: "buyer-session-a",
            msg: TabAgreement {
                genesis: genesis(),
                bureau: bureau_a,
                line_id: 0,
                seller_token: AgentTokenId(1254),
                seller_wallet: seller_wallet_a,
                limit: Amount::from_ccd(150),
                cycle_ms: 3_600_000,
                grace_ms: 600_000,
                max_lanes: 16,
                price_schedule_hash: HashSha2256(sha256(b"vectors:prices-a")),
                terms_hash: HashSha2256(sha256(b"vectors:seller-terms-a")),
                handshake_hash: HashSha2256(sha256(b"vectors:handshake-a")),
                nonce: 42,
                expiry: ts(t0 + 600_000),
            },
        },
        Case {
            name: "TabAgreementV1/2 seller signature, 1 lane",
            signer: "seller-session-b",
            msg: TabAgreement {
                genesis: genesis(),
                bureau: bureau_b,
                line_id: 9_007_199_254_740_993,
                seller_token: AgentTokenId(0),
                seller_wallet: seller_wallet_b,
                limit: Amount::from_micro_ccd(1),
                cycle_ms: 60_000,
                grace_ms: 0,
                max_lanes: 1,
                price_schedule_hash: HashSha2256(sha256(b"vectors:prices-b")),
                terms_hash: HashSha2256(sha256(b"vectors:seller-terms-b")),
                handshake_hash: HashSha2256(sha256(b"vectors:handshake-b")),
                nonce: u64::MAX,
                expiry: ts(t0 + 60_000),
            },
        },
    ];

    // §2.4 VoucherV1
    let vouchers = [
        Case {
            name: "VoucherV1/1 first call on lane 0",
            signer: "buyer-session-a",
            msg: Voucher {
                genesis: genesis(),
                bureau: bureau_a,
                tab_id: 0,
                lane: 0,
                seq: 1,
                acked_cumulative: Amount::zero(),
                max_price: Amount::from_ccd(1),
                request_hash: HashSha2256(sha256(b"GET /v1/verdict?x=1\n")),
                prev_receipt_hash: ZERO_HASH,
                issued_at: ts(t0 + 1_000),
            },
        },
        Case {
            name: "VoucherV1/2 lane 15, seq 1000",
            signer: "buyer-session-b",
            msg: Voucher {
                genesis: genesis(),
                bureau: bureau_b,
                tab_id: 77,
                lane: 15,
                seq: 1000,
                acked_cumulative: Amount::from_micro_ccd(999_000_000),
                max_price: Amount::from_micro_ccd(1_500_000),
                request_hash: HashSha2256(sha256(b"POST /v1/infer\n{\"q\":\"hi\"}")),
                prev_receipt_hash: HashSha2256(sha256(b"vectors:receipt-999")),
                issued_at: ts(t0 + 3_599_999),
            },
        },
    ];
    let voucher_hash_a = HashSha2256(sha256(&vouchers[0].msg.signing_bytes()));
    let voucher_hash_b = HashSha2256(sha256(&vouchers[1].msg.signing_bytes()));

    // §2.5 ReceiptV1
    let receipts = [
        Case {
            name: "ReceiptV1/1 answers VoucherV1/1",
            signer: "seller-session-a",
            msg: Receipt {
                genesis: genesis(),
                bureau: bureau_a,
                tab_id: 0,
                lane: 0,
                seq: 1,
                voucher_hash: voucher_hash_a,
                response_hash: HashSha2256(sha256(b"{\"verdict\":\"ok\"}")),
                charged: Amount::from_micro_ccd(750_000),
                charged_cumulative: Amount::from_micro_ccd(750_000),
                issued_at: ts(t0 + 1_200),
            },
        },
        Case {
            name: "ReceiptV1/2 answers VoucherV1/2",
            signer: "seller-session-b",
            msg: Receipt {
                genesis: genesis(),
                bureau: bureau_b,
                tab_id: 77,
                lane: 15,
                seq: 1000,
                voucher_hash: voucher_hash_b,
                response_hash: HashSha2256(sha256(b"")),
                charged: Amount::from_micro_ccd(1_500_000),
                charged_cumulative: Amount::from_micro_ccd(1_000_500_000),
                issued_at: ts(t0 + 3_600_100),
            },
        },
    ];

    // §2.6 CloseVoucherV1
    let lane_state = |lane: u16, seq: u64, cc: u64, label: &str| LaneState {
        lane,
        seq,
        charged_cumulative: Amount::from_micro_ccd(cc),
        last_receipt_hash: HashSha2256(sha256(label.as_bytes())),
    };
    let closes = [
        Case {
            name: "CloseVoucherV1/1 two lanes",
            signer: "buyer-session-a",
            msg: CloseVoucher {
                genesis: genesis(),
                bureau: bureau_a,
                tab_id: 0,
                cycle: 0,
                lanes: vec![lane_state(0, 5, 70_000_000, "vectors:r0/5"), lane_state(3, 2, 50_000_000, "vectors:r3/2")],
                total: Amount::from_micro_ccd(120_000_000),
                issued_at: ts(t0 + 1_200_000),
            },
        },
        Case {
            name: "CloseVoucherV1/2 all 16 lanes",
            signer: "buyer-session-b",
            msg: CloseVoucher {
                genesis: genesis(),
                bureau: bureau_b,
                tab_id: 77,
                cycle: 4_294_967_295,
                lanes: (0..16u16)
                    .map(|l| lane_state(l, 1000 + l as u64, 1_000_000 * (l as u64 + 1), &format!("vectors:r{l}")))
                    .collect(),
                total: Amount::from_micro_ccd((1..=16u64).map(|x| 1_000_000 * x).sum()),
                issued_at: ts(t0 + 86_400_000),
            },
        },
    ];
    let close_hash_a = HashSha2256(sha256(&closes[0].msg.signing_bytes()));
    let close_hash_b = HashSha2256(sha256(&closes[1].msg.signing_bytes()));

    // §2.7 CloseAckV1 (issued_at echoes the close's issued_at, as settleTab requires)
    let acks = [
        Case {
            name: "CloseAckV1/1 acknowledges CloseVoucherV1/1",
            signer: "seller-session-a",
            msg: ack_for_close(&closes[0].msg, close_hash_a),
        },
        Case {
            name: "CloseAckV1/2 acknowledges CloseVoucherV1/2",
            signer: "seller-session-b",
            msg: ack_for_close(&closes[1].msg, close_hash_b),
        },
    ];

    // §2.8 ReportV1 (issued_at = end of the reported cycle, as reportDefault requires)
    let sv = |c: &Case<Voucher>| SignedVoucher {
        voucher: c.msg.clone(),
        sig: concordium_std::SignatureEd25519(
            SigningKey::from_bytes(&vector_seed(c.signer)).sign(&c.msg.signing_bytes()).to_bytes(),
        ),
    };
    let report_vouchers_a = vec![sv(&vouchers[0])];
    let report_vouchers_b: Vec<SignedVoucher> = vec![];
    let reports = [
        Case {
            name: "ReportV1/1 one voucher (VoucherV1/1), cycle 0 of a tab opened at t0 with 1 h cycles",
            signer: "seller-session-a",
            msg: report_for(
                genesis(),
                bureau_a,
                0,
                0,
                HashSha2256(sha256(&vouchers_bytes(&report_vouchers_a))),
                ts(t0 + 3_600_000),
            ),
        },
        Case {
            name: "ReportV1/2 empty voucher list",
            signer: "seller-session-b",
            msg: report_for(
                genesis(),
                bureau_b,
                77,
                12,
                HashSha2256(sha256(&vouchers_bytes(&report_vouchers_b))),
                ts(t0 + 13 * 60_000),
            ),
        },
    ];

    // §2.9 LimitV1
    let limits = [
        Case {
            name: "LimitV1/1 raise to 200 CCD",
            signer: "seller-session-a",
            msg: LimitRaise {
                genesis: genesis(),
                bureau: bureau_a,
                tab_id: 0,
                new_limit: Amount::from_ccd(200),
                nonce: 1,
                expiry: ts(t0 + 60_000),
            },
        },
        Case {
            name: "LimitV1/2 max values",
            signer: "seller-session-b",
            msg: LimitRaise {
                genesis: genesis(),
                bureau: bureau_b,
                tab_id: u64::MAX,
                new_limit: Amount::from_micro_ccd(u64::MAX),
                nonce: u64::MAX,
                expiry: ts(u64::MAX),
            },
        },
    ];

    // Byte lengths, generated rather than counted by hand.
    assert_eq!(terms[0].msg.signing_bytes().len(), 184);
    assert_eq!(attestations[0].msg.signing_bytes().len(), 267);
    assert_eq!(agreements[0].msg.signing_bytes().len(), 249);
    assert_eq!(vouchers[0].msg.signing_bytes().len(), 172);
    assert_eq!(receipts[0].msg.signing_bytes().len(), 172);
    assert_eq!(closes[0].msg.signing_bytes().len(), 94 + 50 * 2);
    assert_eq!(closes[1].msg.signing_bytes().len(), 94 + 50 * 16);
    assert_eq!(acks[0].msg.signing_bytes().len(), 120);
    assert_eq!(reports[0].msg.signing_bytes().len(), 117);
    assert_eq!(limits[0].msg.signing_bytes().len(), 96);

    let types = contract_types(
        &terms[0].msg,
        &buyer_key_a,
        &attestations[0].msg,
        &agreements[0],
        &closes[0],
        &vouchers[0],
        &report_vouchers_a,
    );

    vec![
        ("contract-types.json".to_string(), types),
        (format!("{}.json", LineTerms::NAME), file_json(&terms)),
        (format!("{}.json", ConsentAttestation::NAME), file_json(&attestations)),
        (format!("{}.json", TabAgreement::NAME), file_json(&agreements)),
        (format!("{}.json", Voucher::NAME), file_json(&vouchers)),
        (format!("{}.json", Receipt::NAME), file_json(&receipts)),
        (format!("{}.json", CloseVoucher::NAME), file_json(&closes)),
        (format!("{}.json", CloseAck::NAME), file_json(&acks)),
        (format!("{}.json", Report::NAME), file_json(&reports)),
        (format!("{}.json", LimitRaise::NAME), file_json(&limits)),
    ]
}


// ---------------------------------------------------------------------------
// contract-types.json: parameters, view return values and events
// ---------------------------------------------------------------------------

fn sig_j(x: &concordium_std::SignatureEd25519) -> J {
    hx(&x.0)
}
fn pk_j(x: &concordium_std::PublicKeyEd25519) -> J {
    hx(&x.0)
}
fn opt<T>(x: &Option<T>, f: impl Fn(&T) -> J) -> J {
    match x {
        Some(v) => f(v),
        None => J::Null,
    }
}
fn variant(name: &str, mut rest: Vec<(&'static str, J)>) -> J {
    let mut v = vec![("variant", J::S(name.to_string()))];
    v.append(&mut rest);
    J::O(v)
}

fn key_j(k: &ExternalKeyId) -> J {
    J::O(vec![
        ("namespace", J::S(k.namespace.clone())),
        ("key_type", J::S(k.key_type.clone())),
        ("public_key", hx(&k.public_key)),
    ])
}

fn standing_key_j(k: &StandingKey) -> J {
    match k {
        StandingKey::Account(a) => variant("Account", vec![("value", acc_j(a))]),
        StandingKey::Subject(h) => variant("Subject", vec![("value", hash_j(h))]),
    }
}

fn policy_j(p: &SellerPolicy) -> J {
    J::O(vec![
        ("max_tab_limit", amt_j(&p.max_tab_limit)),
        ("min_buyer_tier", dec(p.min_buyer_tier)),
        ("min_buyer_k", dec(p.min_buyer_k)),
        ("min_cycle_ms", dec(p.min_cycle_ms)),
        ("max_cycle_ms", dec(p.max_cycle_ms)),
        ("max_new_tabs_per_day", dec(p.max_new_tabs_per_day)),
        ("price_schedule_hash", hash_j(&p.price_schedule_hash)),
        ("admit_badge_invalid", dec(p.admit_badge_invalid)),
    ])
}

fn config_j(c: &Config) -> J {
    J::O(vec![
        ("genesis", hash_j(&c.genesis)),
        ("cis8004", ca_j(&c.cis8004)),
        ("cis8004_module", hash_j(&c.cis8004_module)),
        ("cis8", ca_j(&c.cis8)),
        ("cis8_module", hash_j(&c.cis8_module)),
        ("admin", acc_j(&c.admin)),
        ("allowed_idps", J::A(c.allowed_idps.iter().map(|x| dec(*x)).collect())),
        ("attestors", J::A(c.attestors.iter().map(pk_j).collect())),
        ("ci_attestors", J::A(c.ci_attestors.iter().map(pk_j).collect())),
        ("tier_base", J::A(c.tier_base.iter().map(amt_j).collect())),
        ("max_steps", dec(c.max_steps)),
        ("min_step", amt_j(&c.min_step)),
        ("max_lanes", dec(c.max_lanes)),
        ("settle_window_ms", dec(c.settle_window_ms)),
        ("flag_ttl_ms", dec(c.flag_ttl_ms)),
        ("min_identity_age_ms", J::A(c.min_identity_age_ms.iter().map(|x| dec(*x)).collect())),
    ])
}

fn signed_voucher_j(v: &SignedVoucher) -> J {
    J::O(vec![("voucher", v.voucher.fields()), ("sig", sig_j(&v.sig))])
}

fn report_default_j(rd: &ReportDefaultParams) -> J {
    J::O(vec![
        ("tab_id", dec(rd.tab_id)),
        ("cycle", dec(rd.cycle)),
        ("vouchers", J::A(rd.vouchers.iter().map(signed_voucher_j).collect())),
        ("report_sig", opt(&rd.report_sig, sig_j)),
    ])
}

/// `UpgradeParams`: `migrate` is `null` or `{ entrypoint, parameter }`
/// (an `OwnedEntrypointName` and an `OwnedParameter`, both `u16`-length on the wire).
fn upgrade_j(u: &UpgradeParams) -> J {
    J::O(vec![
        ("module", hx(&u.module.bytes)),
        (
            "migrate",
            opt(&u.migrate, |(entrypoint, parameter)| {
                J::O(vec![("entrypoint", J::S(entrypoint.to_string())), ("parameter", hx(parameter.as_ref()))])
            }),
        ),
    ])
}

/// Adds an extra key to an entry (after `bytes`).
fn with_extra(mut e: J, key: &'static str, value: J) -> J {
    if let J::O(ref mut f) = e {
        f.push((key, value));
    }
    e
}

fn standing_j(s: &Standing) -> J {
    J::O(vec![
        ("k", dec(s.k)),
        ("open_limits", amt_j(&s.open_limits)),
        ("open_defaults", dec(s.open_defaults)),
        ("flag_until", ts_j(&s.flag_until)),
        ("defaults_total", dec(s.defaults_total)),
        ("on_time_cycles", dec(s.on_time_cycles)),
    ])
}

fn seller_j(s: &Seller) -> J {
    J::O(vec![
        ("owner", acc_j(&s.owner)),
        ("wallet", acc_j(&s.wallet)),
        ("idp", dec(s.idp)),
        ("created_at", ts_j(&s.created_at)),
        ("session_key", key_j(&s.session_key)),
        ("policy", policy_j(&s.policy)),
        ("registered_at", ts_j(&s.registered_at)),
        ("day", dec(s.day)),
        ("tabs_today", dec(s.tabs_today)),
    ])
}

fn line_j(l: &Line) -> J {
    J::O(vec![
        ("buyer_token", dec(l.buyer_token)),
        ("owner", acc_j(&l.owner)),
        ("buyer_wallet", opt(&l.buyer_wallet, acc_j)),
        ("session_key", key_j(&l.session_key)),
        ("tier", dec(l.tier)),
        ("standing_key", standing_key_j(&l.standing_key)),
        ("line_limit", amt_j(&l.line_limit)),
        ("per_seller_max", amt_j(&l.per_seller_max)),
        ("max_cycle_ms", dec(l.max_cycle_ms)),
        ("valid_until", ts_j(&l.valid_until)),
        ("open_total", amt_j(&l.open_total)),
        ("ci", J::B(l.ci)),
        ("status", J::S(format!("{:?}", l.status))),
        ("stepped_by", J::A(l.stepped_by.iter().map(acc_j).collect())),
        ("open_tabs", J::A(l.open_tabs.iter().map(|x| dec(*x)).collect())),
        ("terms_hash", hash_j(&l.terms_hash)),
        ("opened_at", ts_j(&l.opened_at)),
    ])
}

fn tab_j(t: &Tab) -> J {
    J::O(vec![
        ("line_id", dec(t.line_id)),
        ("seller_token", dec(t.seller_token)),
        ("seller_owner", acc_j(&t.seller_owner)),
        ("seller_wallet", acc_j(&t.seller_wallet)),
        ("seller_key", pk_j(&t.seller_key)),
        ("limit", amt_j(&t.limit)),
        ("cycle_ms", dec(t.cycle_ms)),
        ("grace_ms", dec(t.grace_ms)),
        ("settle_window_ms", dec(t.settle_window_ms)),
        ("max_lanes", dec(t.max_lanes)),
        ("opened_at", ts_j(&t.opened_at)),
        (
            "lanes",
            J::A(
                t.lanes
                    .iter()
                    .map(|l| J::O(vec![("seq", dec(l.seq)), ("charged_cumulative", amt_j(&l.charged_cumulative))]))
                    .collect(),
            ),
        ),
        ("settled_total", amt_j(&t.settled_total)),
        ("last_settled_cycle", opt(&t.last_settled_cycle, |c| dec(*c))),
        ("last_settled_at", opt(&t.last_settled_at, ts_j)),
        ("last_acked", J::B(t.last_acked)),
        ("last_on_time", J::B(t.last_on_time)),
        ("reported_total", amt_j(&t.reported_total)),
        ("status", J::S(format!("{:?}", t.status))),
        ("close_requested_at", opt(&t.close_requested_at, ts_j)),
        ("cured_at", opt(&t.cured_at, ts_j)),
        ("agreement_hash", hash_j(&t.agreement_hash)),
    ])
}

fn event_j(e: &Event) -> J {
    match e {
        Event::SellerRegistered { token_id, policy_hash } => variant(
            "SellerRegistered",
            vec![("tag", dec(1)), ("token_id", dec(*token_id)), ("policy_hash", hash_j(policy_hash))],
        ),
        Event::LineOpened { line_id, commitment } => {
            variant("LineOpened", vec![("tag", dec(2)), ("line_id", dec(*line_id)), ("commitment", hash_j(commitment))])
        }
        Event::TabOpened { tab_id, line_id, seller_token } => variant(
            "TabOpened",
            vec![("tag", dec(3)), ("tab_id", dec(*tab_id)), ("line_id", dec(*line_id)), ("seller_token", dec(*seller_token))],
        ),
        Event::TabSettled { tab_id, cycle, on_time, acked } => variant(
            "TabSettled",
            vec![
                ("tag", dec(4)),
                ("tab_id", dec(*tab_id)),
                ("cycle", dec(*cycle)),
                ("on_time", dec(*on_time)),
                ("acked", dec(*acked)),
            ],
        ),
        Event::CapStepped { line_id, k } => {
            variant("CapStepped", vec![("tag", dec(5)), ("line_id", dec(*line_id)), ("k", dec(*k))])
        }
        Event::DefaultReported { tab_id, evidence_hash } => variant(
            "DefaultReported",
            vec![("tag", dec(6)), ("tab_id", dec(*tab_id)), ("evidence_hash", hash_j(evidence_hash))],
        ),
        Event::DefaultCured { tab_id } => variant("DefaultCured", vec![("tag", dec(7)), ("tab_id", dec(*tab_id))]),
        Event::TabClosed { tab_id } => variant("TabClosed", vec![("tag", dec(8)), ("tab_id", dec(*tab_id))]),
        Event::LineClosed { line_id } => variant("LineClosed", vec![("tag", dec(9)), ("line_id", dec(*line_id))]),
        Event::FlagCleared { evidence_hash } => {
            variant("FlagCleared", vec![("tag", dec(10)), ("evidence_hash", hash_j(evidence_hash))])
        }
        Event::ParamsChanged { what } => variant("ParamsChanged", vec![("tag", dec(11)), ("what", dec(*what))]),
    }
}

/// One entry of contract-types.json.
fn entry<T: concordium_std::Serial>(name: &str, ty: &str, fields: J, value: &T) -> J {
    let bytes = to_bytes(value);
    J::O(vec![
        ("name", J::S(name.to_string())),
        ("type", J::S(ty.to_string())),
        ("fields", fields),
        ("bytes", hx(&bytes)),
    ])
}

fn sign_with(signer: &str, msg: &[u8]) -> concordium_std::SignatureEd25519 {
    concordium_std::SignatureEd25519(SigningKey::from_bytes(&vector_seed(signer)).sign(msg).to_bytes())
}

#[allow(clippy::too_many_arguments)]
fn contract_types(
    terms: &LineTerms,
    buyer_key: &ExternalKeyId,
    attestation: &ConsentAttestation,
    agreement: &Case<TabAgreement>,
    close: &Case<CloseVoucher>,
    voucher: &Case<Voucher>,
    report_vouchers: &[SignedVoucher],
) -> String {
    let mut out: Vec<J> = Vec::new();
    let t0 = 1_795_521_600_000u64;
    let seller_key = ExternalKeyId::session_key(vk("seller-session-a"));

    // ExternalKeyId: its SHA-256 is LineTermsV1.session_key_hash.
    let mut e = entry("ExternalKeyId/buyer session key", "ExternalKeyId", key_j(buyer_key), buyer_key);
    if let J::O(ref mut f) = e {
        f.push(("hash", hx(&sha256(&to_bytes(buyer_key)))));
    }
    out.push(e);

    // Config: the init parameter of init_tab_bureau and the return of `config`.
    let config = Config {
        genesis: genesis(),
        cis8004: ContractAddress::new(12802, 0),
        cis8004_module: HashSha2256(hex::decode(CIS8004_REF_HEX).unwrap().try_into().unwrap()),
        cis8: ContractAddress::new(12801, 0),
        cis8_module: HashSha2256(hex::decode(CIS8_REF_HEX).unwrap().try_into().unwrap()),
        admin: AccountAddress(sha256(b"vectors:account:admin")),
        allowed_idps: vec![0, 3, 4, 5],
        attestors: vec![concordium_std::PublicKeyEd25519(vk("attestor"))],
        ci_attestors: vec![concordium_std::PublicKeyEd25519(vk("ci-attestor"))],
        tier_base: [Amount::from_ccd(500), Amount::from_ccd(2000), Amount::from_ccd(5000)],
        max_steps: 7,
        min_step: Amount::from_ccd(100),
        max_lanes: 16,
        settle_window_ms: 600_000,
        flag_ttl_ms: 86_400_000,
        min_identity_age_ms: [0, 0, 0],
    };
    out.push(entry("Config/testnet", "Config", config_j(&config), &config));

    let policy = SellerPolicy {
        max_tab_limit: Amount::from_ccd(200),
        min_buyer_tier: 0,
        min_buyer_k: 0,
        min_cycle_ms: 60_000,
        max_cycle_ms: 604_800_000,
        max_new_tabs_per_day: 20,
        price_schedule_hash: HashSha2256(sha256(b"vectors:prices-a")),
        admit_badge_invalid: 1,
    };
    let rs = RegisterSellerParams { seller_token: AgentTokenId(1254), session_key: seller_key.clone(), policy: policy.clone() };
    out.push(entry(
        "RegisterSellerParams/1",
        "RegisterSellerParams",
        J::O(vec![("seller_token", tok_j(&rs.seller_token)), ("session_key", key_j(&rs.session_key)), ("policy", policy_j(&rs.policy))]),
        &rs,
    ));
    // SellerRegistered.policy_hash = SHA-256(serialize(SellerPolicy)), no tag.
    let mut e = entry("SellerPolicy/1 (policy_hash preimage)", "SellerPolicy", policy_j(&policy), &policy);
    if let J::O(ref mut f) = e {
        f.push(("hash", hx(&sha256(&to_bytes(&policy)))));
    }
    out.push(e);

    let ol = OpenLineParams {
        terms: terms.clone(),
        session_key: buyer_key.clone(),
        attestation: attestation.clone(),
        attestor_key: concordium_std::PublicKeyEd25519(vk("attestor")),
        attestation_sig: sign_with("attestor", &attestation.signing_bytes()),
    };
    out.push(entry(
        "OpenLineParams/1 (LineTermsV1/1 + ConsentAttestationV1/1)",
        "OpenLineParams",
        J::O(vec![
            ("terms", terms.fields()),
            ("session_key", key_j(&ol.session_key)),
            ("attestation", attestation.fields()),
            ("attestor_key", pk_j(&ol.attestor_key)),
            ("attestation_sig", sig_j(&ol.attestation_sig)),
        ]),
        &ol,
    ));
    // LineOpened.commitment = SHA-256(terms_hash ‖ attestation_hash).
    let terms_hash = sha256(&terms.signing_bytes());
    let att_hash = sha256(&attestation.signing_bytes());
    let commitment = sha256(&line_commitment_preimage(&HashSha2256(terms_hash), &HashSha2256(att_hash)));

    let ot = OpenTabParams {
        agreement: agreement.msg.clone(),
        buyer_sig: sign_with("buyer-session-a", &agreement.msg.signing_bytes()),
        seller_sig: sign_with("seller-session-a", &agreement.msg.signing_bytes()),
    };
    out.push(entry(
        "OpenTabParams/1 (TabAgreementV1/1)",
        "OpenTabParams",
        J::O(vec![("agreement", ot.agreement.fields()), ("buyer_sig", sig_j(&ot.buyer_sig)), ("seller_sig", sig_j(&ot.seller_sig))]),
        &ot,
    ));

    let close_bytes = close.msg.signing_bytes();
    let ack = ack_for_close(&close.msg, HashSha2256(sha256(&close_bytes)));
    for (label, ack_sig) in [("with CloseAck", Some(sign_with("seller-session-a", &ack.signing_bytes()))), ("without CloseAck", None)] {
        let st = SettleTabParams { close: close.msg.clone(), buyer_sig: sign_with(close.signer, &close_bytes), ack_sig };
        out.push(entry(
            &format!("SettleTabParams/{label} (CloseVoucherV1/1)"),
            "SettleTabParams",
            J::O(vec![("close", st.close.fields()), ("buyer_sig", sig_j(&st.buyer_sig)), ("ack_sig", opt(&st.ack_sig, sig_j))]),
            &st,
        ));
    }

    let vouchers_hash = HashSha2256(sha256(&vouchers_bytes(report_vouchers)));
    let report = report_for(genesis(), voucher.msg.bureau, 0, 0, vouchers_hash, Timestamp::from_timestamp_millis(t0 + 3_600_000));
    let rd = ReportDefaultParams {
        tab_id: 0,
        cycle: 0,
        vouchers: report_vouchers.to_vec(),
        report_sig: Some(sign_with("seller-session-a", &report.signing_bytes())),
    };
    let mut e = entry("ReportDefaultParams/1 (signed by ReportV1/1)", "ReportDefaultParams", report_default_j(&rd), &rd);
    if let J::O(ref mut f) = e {
        // vouchers_hash = DefaultReported.evidence_hash = SHA-256 of these bytes.
        f.push(("vouchers_bytes", hx(&vouchers_bytes(report_vouchers))));
        f.push(("vouchers_hash", hash_j(&vouchers_hash)));
    }
    out.push(e);
    // Sent by the seller owner or wallet, so without a ReportV1 signature: VoucherV1/1 on
    // lane 0 plus a second voucher of the same tab on lane 3.
    let lane3 = Voucher {
        genesis: genesis(),
        bureau: voucher.msg.bureau,
        tab_id: 0,
        lane: 3,
        seq: 2,
        acked_cumulative: Amount::from_ccd(50),
        max_price: Amount::from_ccd(1),
        request_hash: HashSha2256(sha256(b"GET /v1/verdict?x=3\n")),
        prev_receipt_hash: HashSha2256(sha256(b"vectors:r3/1")),
        issued_at: Timestamp::from_timestamp_millis(t0 + 1_100_000),
    };
    let mut two_lanes = report_vouchers.to_vec();
    two_lanes.push(SignedVoucher { sig: sign_with("buyer-session-a", &lane3.signing_bytes()), voucher: lane3 });
    let rd2 = ReportDefaultParams { tab_id: 0, cycle: 0, vouchers: two_lanes, report_sig: None };
    let mut e = entry(
        "ReportDefaultParams/2 (sent by the seller owner: lanes 0 and 3, no report_sig)",
        "ReportDefaultParams",
        report_default_j(&rd2),
        &rd2,
    );
    if let J::O(ref mut f) = e {
        f.push(("vouchers_bytes", hx(&vouchers_bytes(&rd2.vouchers))));
        f.push(("vouchers_hash", hx(&sha256(&vouchers_bytes(&rd2.vouchers)))));
    }
    out.push(e);

    let cs = CheckSpendParams { tab_id: 0, amount_after: Amount::from_micro_ccd(120_750_000) };
    out.push(entry(
        "CheckSpendParams/1",
        "CheckSpendParams",
        J::O(vec![("tab_id", dec(cs.tab_id)), ("amount_after", amt_j(&cs.amount_after))]),
        &cs,
    ));
    let owner = AccountAddress(sha256(b"vectors:account:buyer-owner-a"));
    let subject = HashSha2256(sha256(b"vectors:subject-key-b"));
    for (label, k) in [("StandingKey/Account (T0)", StandingKey::Account(owner)), ("StandingKey/Subject (T1, T2)", StandingKey::Subject(subject))] {
        out.push(entry(label, "StandingKey", standing_key_j(&k), &k));
    }
    let co = CapOfParams { key: StandingKey::Account(owner), tier: 0 };
    out.push(entry(
        "CapOfParams/1",
        "CapOfParams",
        J::O(vec![("key", standing_key_j(&co.key)), ("tier", dec(co.tier))]),
        &co,
    ));
    let cf = ClearFlagParams { key: StandingKey::Subject(subject), evidence_hash: HashSha2256(sha256(b"vectors:review-1")) };
    out.push(entry(
        "ClearFlagParams/1",
        "ClearFlagParams",
        J::O(vec![("key", standing_key_j(&cf.key)), ("evidence_hash", hash_j(&cf.evidence_hash))]),
        &cf,
    ));
    let rdp = ResolveDefaultParams { tab_id: 0, evidence_hash: HashSha2256(sha256(b"vectors:review-2")) };
    out.push(entry(
        "ResolveDefaultParams/1",
        "ResolveDefaultParams",
        J::O(vec![("tab_id", dec(rdp.tab_id)), ("evidence_hash", hash_j(&rdp.evidence_hash))]),
        &rdp,
    ));
    let pp = PruneParams { keys: vec![StandingKey::Account(owner), StandingKey::Subject(subject)] };
    out.push(entry(
        "PruneParams/1",
        "PruneParams",
        J::O(vec![("keys", J::A(pp.keys.iter().map(standing_key_j).collect()))]),
        &pp,
    ));
    let limit = LimitRaise {
        genesis: genesis(),
        bureau: ContractAddress::new(13042, 0),
        tab_id: 0,
        new_limit: Amount::from_ccd(200),
        nonce: 1,
        expiry: Timestamp::from_timestamp_millis(t0 + 60_000),
    };
    let rl = RaiseLimitParams { tab_id: 0, limit: limit.clone(), seller_sig: sign_with("seller-session-a", &limit.signing_bytes()) };
    out.push(entry(
        "RaiseLimitParams/1 (LimitV1/1)",
        "RaiseLimitParams",
        J::O(vec![("tab_id", dec(rl.tab_id)), ("limit", limit.fields()), ("seller_sig", sig_j(&rl.seller_sig))]),
        &rl,
    ));
    let sp = SetParamsParams {
        tier_base: config.tier_base,
        max_steps: 7,
        min_step: Amount::from_ccd(100),
        max_lanes: 16,
        settle_window_ms: 600_000,
        flag_ttl_ms: 86_400_000,
        min_identity_age_ms: [0, 2_592_000_000, 7_776_000_000],
        admin: config.admin,
    };
    out.push(entry(
        "SetParamsParams/1",
        "SetParamsParams",
        J::O(vec![
            ("tier_base", J::A(sp.tier_base.iter().map(amt_j).collect())),
            ("max_steps", dec(sp.max_steps)),
            ("min_step", amt_j(&sp.min_step)),
            ("max_lanes", dec(sp.max_lanes)),
            ("settle_window_ms", dec(sp.settle_window_ms)),
            ("flag_ttl_ms", dec(sp.flag_ttl_ms)),
            ("min_identity_age_ms", J::A(sp.min_identity_age_ms.iter().map(|x| dec(*x)).collect())),
            ("admin", acc_j(&sp.admin)),
        ]),
        &sp,
    ));
    let al = SetAllowListsParams { allowed_idps: vec![0, 3], attestors: config.attestors.clone(), ci_attestors: vec![] };
    out.push(entry(
        "SetAllowListsParams/1",
        "SetAllowListsParams",
        J::O(vec![
            ("allowed_idps", J::A(al.allowed_idps.iter().map(|x| dec(*x)).collect())),
            ("attestors", J::A(al.attestors.iter().map(pk_j).collect())),
            ("ci_attestors", J::A(al.ci_attestors.iter().map(pk_j).collect())),
        ]),
        &al,
    ));
    let rp = RepinParams { cis8004_module: config.cis8004_module, cis8_module: config.cis8_module };
    out.push(entry(
        "RepinParams/1",
        "RepinParams",
        J::O(vec![("cis8004_module", hash_j(&rp.cis8004_module)), ("cis8_module", hash_j(&rp.cis8_module))]),
        &rp,
    ));
    let up = UpgradeParams { module: concordium_std::ModuleReference::from(sha256(b"vectors:new-module")), migrate: None };
    out.push(entry("UpgradeParams/1 (no migration)", "UpgradeParams", upgrade_j(&up), &up));
    let up2 = UpgradeParams {
        module: concordium_std::ModuleReference::from(sha256(b"vectors:new-module")),
        migrate: Some((
            concordium_std::OwnedEntrypointName::new("migrate".to_string()).expect("valid entrypoint name"),
            concordium_std::OwnedParameter::from_serial(&5u64).expect("small parameter"),
        )),
    };
    out.push(entry("UpgradeParams/2 (migrate with a u64 parameter)", "UpgradeParams", upgrade_j(&up2), &up2));
    out.push(entry("u64/tab_id 5 (lineOf, tabOf, sellerOf, closeTab, closeLine)", "u64", dec(5u64), &5u64));

    // View return values.
    out.push(entry("SpendDecision/Go", "SpendDecision", variant("Go", vec![]), &SpendDecision::Go));
    // Every NoGo reason, with its spec §3.8 name as the extra key `reason_name`.
    for (code, name) in [
        (nogo::TAB_NOT_ACTIVE, "TabNotActive"),
        (nogo::LINE_NOT_ACTIVE, "LineNotActive"),
        (nogo::LINE_EXPIRED, "LineExpired"),
        (nogo::OWNER_DEFAULTED, "OwnerDefaulted"),
        (nogo::AGENT_REVOKED, "AgentRevoked"),
        (nogo::OWNER_CHANGED, "OwnerChanged"),
        (nogo::KEY_REVOKED_OR_DISPLACED, "KeyRevokedOrDisplaced"),
        (nogo::SELLER_NOT_ACTIVE, "SellerNotActive"),
        (nogo::OVER_LIMIT, "OverLimit"),
        (nogo::PAST_DUE, "PastDue"),
        (nogo::REGISTRY_CHANGED, "RegistryChanged"),
    ] {
        let e = entry(
            &format!("SpendDecision/NoGo {name}"),
            "SpendDecision",
            variant("NoGo", vec![("reason", dec(code))]),
            &SpendDecision::NoGo(code),
        );
        out.push(with_extra(e, "reason_name", J::S(name.to_string())));
    }
    let standing = Standing {
        k: 2,
        open_limits: Amount::from_ccd(400),
        open_defaults: 1,
        flag_until: Timestamp::from_timestamp_millis(t0 + 86_400_000),
        defaults_total: 3,
        on_time_cycles: 17,
    };
    out.push(entry("Standing/1 (standingOf)", "Standing", standing_j(&standing), &standing));
    let unknown = Standing::default();
    out.push(entry("Standing/unknown key: all zero (standingOf)", "Standing", standing_j(&unknown), &unknown));
    out.push(entry("Amount/1000 CCD (capOf)", "Amount", amt_j(&Amount::from_ccd(1000)), &Amount::from_ccd(1000)));
    let seller = Seller {
        owner: AccountAddress(sha256(b"vectors:account:seller-owner-a")),
        wallet: AccountAddress(sha256(b"vectors:account:seller-wallet-a")),
        idp: 0,
        created_at: Timestamp::from_timestamp_millis(1_764_547_200_000),
        session_key: seller_key,
        policy,
        registered_at: Timestamp::from_timestamp_millis(t0),
        day: t0 / 86_400_000,
        tabs_today: 1,
    };
    out.push(entry("Option<Seller>/Some (sellerOf)", "Option<Seller>", seller_j(&seller), &Some(seller.clone())));
    out.push(entry("Option<Seller>/None (sellerOf)", "Option<Seller>", J::Null, &Option::<Seller>::None));
    let line = Line {
        buyer_token: 1253,
        owner,
        buyer_wallet: Some(AccountAddress(sha256(b"vectors:account:buyer-wallet-a"))),
        session_key: buyer_key.clone(),
        tier: 0,
        standing_key: StandingKey::Account(owner),
        line_limit: Amount::from_ccd(400),
        per_seller_max: Amount::from_ccd(200),
        max_cycle_ms: 86_400_000,
        valid_until: terms.valid_until,
        open_total: Amount::from_ccd(150),
        ci: false,
        status: LineStatus::Active,
        stepped_by: vec![seller.owner],
        open_tabs: vec![0],
        terms_hash: HashSha2256(terms_hash),
        opened_at: Timestamp::from_timestamp_millis(t0),
    };
    out.push(entry("Option<Line>/Some (lineOf)", "Option<Line>", line_j(&line), &Some(line.clone())));
    // A closed T1 line: subject standing key, no buyer wallet, CI attestor, nothing open.
    let closed_line = Line {
        buyer_token: u64::MAX - 1,
        owner: AccountAddress(sha256(b"vectors:account:buyer-owner-b")),
        buyer_wallet: None,
        session_key: ExternalKeyId::session_key(vk("buyer-session-b")),
        tier: 1,
        standing_key: StandingKey::Subject(subject),
        line_limit: Amount::from_micro_ccd(5_000_000_000_123),
        per_seller_max: Amount::from_micro_ccd(1),
        max_cycle_ms: 604_800_000,
        valid_until: Timestamp::from_timestamp_millis(u64::MAX),
        open_total: Amount::zero(),
        ci: true,
        status: LineStatus::Closed,
        stepped_by: vec![],
        open_tabs: vec![],
        terms_hash: HashSha2256(sha256(b"vectors:terms-hash-b")),
        opened_at: Timestamp::from_timestamp_millis(t0 + 60_000),
    };
    out.push(entry(
        "Option<Line>/Some T1, closed, CI, no wallet (lineOf)",
        "Option<Line>",
        line_j(&closed_line),
        &Some(closed_line.clone()),
    ));
    out.push(entry("Option<Line>/None (lineOf)", "Option<Line>", J::Null, &Option::<Line>::None));
    let mut lanes = vec![LaneRecord { seq: 0, charged_cumulative: Amount::zero() }; 4];
    lanes[0] = LaneRecord { seq: 5, charged_cumulative: Amount::from_ccd(70) };
    lanes[3] = LaneRecord { seq: 2, charged_cumulative: Amount::from_ccd(50) };
    let tab = Tab {
        line_id: 0,
        seller_token: 1254,
        seller_owner: seller.owner,
        seller_wallet: seller.wallet,
        seller_key: concordium_std::PublicKeyEd25519(vk("seller-session-a")),
        limit: Amount::from_ccd(150),
        cycle_ms: 3_600_000,
        grace_ms: 600_000,
        settle_window_ms: 600_000,
        max_lanes: 4,
        opened_at: Timestamp::from_timestamp_millis(t0),
        lanes,
        settled_total: Amount::from_ccd(120),
        last_settled_cycle: Some(0),
        last_settled_at: Some(Timestamp::from_timestamp_millis(t0 + 1_200_000)),
        last_acked: true,
        last_on_time: true,
        reported_total: Amount::zero(),
        status: TabStatus::Active,
        close_requested_at: None,
        cured_at: None,
        agreement_hash: HashSha2256(sha256(&agreement.msg.signing_bytes())),
    };
    out.push(entry("Option<Tab>/Some (tabOf)", "Option<Tab>", tab_j(&tab), &Some(tab.clone())));
    let defaulted = Tab {
        status: TabStatus::Defaulted,
        reported_total: Amount::from_ccd(132),
        last_acked: false,
        close_requested_at: Some(Timestamp::from_timestamp_millis(t0 + 1_800_000)),
        ..tab.clone()
    };
    out.push(entry("Option<Tab>/Some Defaulted (tabOf)", "Option<Tab>", tab_j(&defaulted), &Some(defaulted.clone())));
    // Cured by a late settlement in cycle 1 that paid the reported 132 CCD.
    let cured = Tab {
        settled_total: Amount::from_ccd(132),
        last_settled_cycle: Some(1),
        last_settled_at: Some(Timestamp::from_timestamp_millis(t0 + 4_800_000)),
        last_acked: false,
        last_on_time: false,
        reported_total: Amount::from_ccd(132),
        cured_at: Some(Timestamp::from_timestamp_millis(t0 + 4_800_000)),
        ..defaulted.clone()
    };
    let cured = Tab {
        status: TabStatus::Active,
        lanes: {
            let mut l = cured.lanes.clone();
            l[1] = LaneRecord { seq: 4, charged_cumulative: Amount::from_ccd(12) };
            l
        },
        ..cured
    };
    out.push(entry("Option<Tab>/Some cured, closing (tabOf)", "Option<Tab>", tab_j(&cured), &Some(cured.clone())));
    // Closed by the seller before any settlement: one lane, no settled cycle.
    let closed_tab = Tab {
        line_id: 1,
        seller_token: 0,
        seller_owner: AccountAddress(sha256(b"vectors:account:seller-owner-b")),
        seller_wallet: AccountAddress(sha256(b"vectors:account:seller-wallet-b")),
        seller_key: concordium_std::PublicKeyEd25519(vk("seller-session-b")),
        limit: Amount::from_micro_ccd(1),
        cycle_ms: 60_000,
        grace_ms: 0,
        settle_window_ms: 60_000,
        max_lanes: 1,
        opened_at: Timestamp::from_timestamp_millis(t0),
        lanes: vec![LaneRecord { seq: 0, charged_cumulative: Amount::zero() }],
        settled_total: Amount::zero(),
        last_settled_cycle: None,
        last_settled_at: None,
        last_acked: false,
        last_on_time: false,
        reported_total: Amount::zero(),
        status: TabStatus::Closed,
        close_requested_at: None,
        cured_at: None,
        agreement_hash: HashSha2256(sha256(b"vectors:agreement-hash-b")),
    };
    out.push(entry(
        "Option<Tab>/Some Closed, never settled (tabOf)",
        "Option<Tab>",
        tab_j(&closed_tab),
        &Some(closed_tab.clone()),
    ));
    out.push(entry("Option<Tab>/None (tabOf)", "Option<Tab>", J::Null, &Option::<Tab>::None));

    // Events.
    let events = vec![
        Event::SellerRegistered { token_id: 1254, policy_hash: HashSha2256(sha256(&to_bytes(&seller.policy))) },
        Event::LineOpened { line_id: 0, commitment: HashSha2256(commitment) },
        Event::TabOpened { tab_id: 0, line_id: 0, seller_token: 1254 },
        Event::TabSettled { tab_id: 0, cycle: 0, on_time: 1, acked: 1 },
        Event::CapStepped { line_id: 0, k: 1 },
        Event::DefaultReported { tab_id: 0, evidence_hash: vouchers_hash },
        Event::DefaultCured { tab_id: 0 },
        Event::TabClosed { tab_id: 0 },
        Event::LineClosed { line_id: 0 },
        Event::FlagCleared { evidence_hash: HashSha2256(sha256(b"vectors:review-1")) },
    ];
    for e in events {
        let name = match event_j(&e) {
            J::O(ref f) => match &f[0].1 {
                J::S(v) => format!("Event/{v}"),
                _ => unreachable!(),
            },
            _ => unreachable!(),
        };
        out.push(entry(&name, "Event", event_j(&e), &e));
    }
    // ParamsChanged once per `what`, with the admin entrypoint as the extra key `what_name`.
    for (what, name) in [
        (params_changed::SET_PARAMS, "setParams"),
        (params_changed::SET_ALLOW_LISTS, "setAllowLists"),
        (params_changed::REPIN_REGISTRY, "repinRegistry"),
        (params_changed::UPGRADE, "upgrade"),
        (params_changed::ACCEPT_ADMIN, "acceptAdmin"),
    ] {
        let e = Event::ParamsChanged { what };
        let j = entry(&format!("Event/ParamsChanged {name}"), "Event", event_j(&e), &e);
        out.push(with_extra(j, "what_name", J::S(name.to_string())));
    }

    // EVM session keys (spec §1.2, §2.0): the key id a line pins, an openLine
    // pinning it, a lineOf answer, and an openTab whose buyer_sig is the
    // 64-byte EIP-191 signature. Same types and layouts as the ed25519 entries.
    let evm = EvmKey::spec();
    let evm_key = evm.key_id(BASE_SEPOLIA);
    let mut e = entry("ExternalKeyId/evm session key (eip155:84532, secp256k1-compressed)", "ExternalKeyId", key_j(&evm_key), &evm_key);
    if let J::O(ref mut f) = e {
        f.push(("hash", hx(&sha256(&to_bytes(&evm_key)))));
    }
    out.push(e);
    let evm_terms = LineTerms { session_key_hash: HashSha2256(sha256(&to_bytes(&evm_key))), ..terms.clone() };
    let evm_terms_hash = sha256(&evm_terms.signing_bytes());
    let evm_attestation = ConsentAttestation { terms_hash: HashSha2256(evm_terms_hash), ..attestation.clone() };
    let evm_ol = OpenLineParams {
        terms: evm_terms.clone(),
        session_key: evm_key.clone(),
        attestation: evm_attestation.clone(),
        attestor_key: concordium_std::PublicKeyEd25519(vk("attestor")),
        attestation_sig: sign_with("attestor", &evm_attestation.signing_bytes()),
    };
    out.push(entry(
        "OpenLineParams/evm (LineTermsV1/1 pinning the EVM session key)",
        "OpenLineParams",
        J::O(vec![
            ("terms", evm_terms.fields()),
            ("session_key", key_j(&evm_ol.session_key)),
            ("attestation", evm_attestation.fields()),
            ("attestor_key", pk_j(&evm_ol.attestor_key)),
            ("attestation_sig", sig_j(&evm_ol.attestation_sig)),
        ]),
        &evm_ol,
    ));
    let evm_line = Line {
        buyer_token: 1253,
        owner,
        buyer_wallet: Some(AccountAddress(sha256(b"vectors:account:buyer-wallet-a"))),
        session_key: evm_key.clone(),
        tier: 0,
        standing_key: StandingKey::Account(owner),
        line_limit: Amount::from_ccd(400),
        per_seller_max: Amount::from_ccd(200),
        max_cycle_ms: 86_400_000,
        valid_until: evm_terms.valid_until,
        open_total: Amount::zero(),
        ci: false,
        status: LineStatus::Active,
        stepped_by: vec![],
        open_tabs: vec![],
        terms_hash: HashSha2256(evm_terms_hash),
        opened_at: Timestamp::from_timestamp_millis(t0),
    };
    out.push(entry("Option<Line>/Some, EVM session key (lineOf)", "Option<Line>", line_j(&evm_line), &Some(evm_line.clone())));
    let agreement_bytes = agreement.msg.signing_bytes();
    let evm_ot = OpenTabParams {
        agreement: agreement.msg.clone(),
        buyer_sig: concordium_std::SignatureEd25519(evm.sign_digest(eip191_digest_ref(&agreement_bytes)).0),
        seller_sig: sign_with("seller-session-a", &agreement_bytes),
    };
    out.push(entry(
        "OpenTabParams/evm (TabAgreementV1/1, buyer_sig by the EVM session key)",
        "OpenTabParams",
        J::O(vec![("agreement", evm_ot.agreement.fields()), ("buyer_sig", sig_j(&evm_ot.buyer_sig)), ("seller_sig", sig_j(&evm_ot.seller_sig))]),
        &evm_ot,
    ));

    // Reject codes (spec §3.10): the `i32` a rejected call returns, little-endian.
    for e in Error::ALL {
        let name = format!("{e:?}");
        let code = e.code();
        out.push(entry(
            &format!("RejectCode/{name}"),
            "RejectCode",
            J::O(vec![("variant", J::S(name.clone())), ("code", dec(code))]),
            &code,
        ));
    }

    let mut s = String::new();
    write_json(&J::A(out), 0, &mut s);
    s.push('\n');
    s
}

fn vectors_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("..").join("spec").join("vectors")
}

#[test]
fn golden_vectors_are_deterministic_and_written() {
    let first = generate();
    let second = generate();
    assert_eq!(first, second, "vector generation must be deterministic");
    let dir = vectors_dir();
    std::fs::create_dir_all(&dir).expect("create spec/vectors");
    for (name, json) in first {
        let path = dir.join(&name);
        let current = std::fs::read_to_string(&path).ok();
        if current.as_deref() != Some(json.as_str()) {
            std::fs::write(&path, json.as_bytes()).unwrap_or_else(|e| panic!("write {}: {e}", path.display()));
        }
        assert_eq!(std::fs::read_to_string(&path).unwrap(), json);
    }
}

#[test]
fn evm_vectors_match_viem() {
    // Spike S-B2: viem 2.58.0 (`signMessage({ message: { raw } })`) gives these
    // for VoucherV1/1 and the TEST-ONLY key, plus a trailing v byte 1b.
    let text = generate().into_iter().find(|(name, _)| name == "VoucherV1.json").unwrap().1;
    assert!(text.contains("\"eip191_digest\": \"7ce2746daadf31766bdaf413742bef95a6028f1d3ab086ff54d49289c5c95f35\""));
    assert!(text.contains(
        "\"signature\": \"5dbc5efbacee7e6799f8709a61b6ae5208f718c8c93063fc76b7fce15caeb31775da27edb8672481aec58eac7e28eb5fca60d343cdbbb4864619c99790c5b545\""
    ));
    let key = EvmKey::spec();
    assert_eq!(hex::encode(key.secret_bytes()), "08635c8dd5946bb589ae91cc5c869660f1812a6ff0ad825e98a2c93dcdb52d8d");
    assert_eq!(hex::encode(key.pk33), "02d12fa56d4216f8f58cdd296fd5115f3898eaacd96b74ce03d2afa142e22f4dde");
    assert_eq!(eip55(&key.address()), "0xd672c4C476B0FA5d73611f714B4767871c95C647");
}

#[test]
fn contract_verifies_evm_vector_signatures() {
    // A voucher, an agreement and a close signed as in the vectors' "evm"
    // objects verify on chain under a line pinned to that key.
    let mut env = Env::new();
    let owner = env.party("evm-vector-owner");
    let wallet = env.party("evm-vector-wallet");
    let token = env.register_agent(&owner);
    env.set_agent_wallet(token, &owner, &wallet).expect("wallet");
    let key = EvmKey::spec();
    let session_id = env.bind_evm_key(&owner, &key, BASE_SEPOLIA).expect("bind the vector key");
    let b = EvmBuyer { owner, wallet, token, key, session_id };
    let s = env.new_seller("seller");
    let line = env.open_evm_line(&b, Amount::from_ccd(100));
    let tab = env.open_tab_by(&b.signer(), b.wallet.addr, &s, line, Amount::from_ccd(100), 1);
    let v = env.voucher_by(&b.signer(), tab, 0, 2, Amount::from_ccd(3), env.now());
    assert_eq!(v.sig.0, b.key.sign_digest(eip191_digest_ref(&v.voucher.signing_bytes())).0);
    env.advance(2 * HOUR);
    env.report(s.owner.addr, &env.report_params(tab, 0, vec![v], None)).expect("report from an EVM voucher");
    let close = env.close_voucher(tab, 2, vec![lane(0, 2, Amount::from_ccd(3))], Amount::from_ccd(3));
    let p = env.settle_params_by(&b.signer(), close, None);
    env.settle(b.wallet.addr, &p, Amount::from_ccd(3)).expect("EVM close");
}

#[test]
fn contract_verifies_vector_style_signatures() {
    // The vector seeds and the contract agree on the signing bytes: a voucher
    // signed exactly as in the vectors verifies on-chain as default evidence.
    let mut w = World::new();
    let b = w.buyer.clone();
    let s = w.seller.clone();
    let tab_id = w.open_tab(Amount::from_ccd(100), 1);
    let v = w.env.voucher(&b, tab_id, 0, 2, Amount::from_ccd(3), w.env.now());
    assert_eq!(v.voucher.signing_bytes().len(), 172);
    assert_eq!(&v.voucher.signing_bytes()[..18], TAG_VOUCHER);
    w.env.advance(2 * HOUR);
    w.env.report(s.owner.addr, &w.env.report_params(tab_id, 0, vec![v], None)).expect("report");
}
