//! Shared integration-test harness for `tab_bureau`.
//!
//! It deploys the LIVE testnet CIS-8004 (`0e5747…d3eb`) and CIS-8
//! (`3236c1…9afd`) module bytes from `tests/fixtures`, creates accounts with
//! real ed25519 keys and identity policies, registers agents, sets agent
//! wallets with real 162-byte proofs, binds CIS-8 session keys with
//! `solana-ed25519` proofs, and deploys `tab_bureau` from the raw wasm that
//! `cargo build --target wasm32v1-none --release -p tab_bureau` produces.
//! [`evm`] adds EVM (secp256k1) session keys bound with
//! `ethereum-personal-sign` proofs.
//!
//! ALL KEYS HERE ARE TEST-ONLY. They are derived from fixed, public labels.
#![allow(dead_code)]

use concordium_smart_contract_testing::{
    module_load_v1, module_load_v1_raw, Account, AccountAccessStructure, AccountBalance,
    AccountThreshold, Chain, ContractInvokeError, ContractInvokeSuccess, CredentialIndex,
    CredentialPublicKeys, Energy, InitContractPayload, KeyIndex, OwnedContractName, OwnedParameter,
    OwnedReceiveName, SignatureThreshold, Signer, UpdateContractPayload, VerifyKey,
};
use concordium_std::{
    from_bytes, to_bytes, AccountAddress, Address, Amount, ContractAddress, Deserial, Duration,
    HashSha2256, ModuleReference, OwnedPolicy, PublicKeyEd25519, Serial, SignatureEd25519,
    Timestamp,
};
use ed25519_dalek::{Signer as _, SigningKey};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    process::Command,
    sync::OnceLock,
};
use tab_bureau::{messages::*, *};

pub mod evm;

/// Testnet genesis block hash (spec §1.1).
pub const GENESIS: [u8; 32] = [
    0x42, 0x21, 0x33, 0x2d, 0x34, 0xe1, 0x69, 0x41, 0x68, 0xc2, 0xa0, 0xc0, 0xb3, 0xfd, 0x0f, 0x27,
    0x38, 0x09, 0x61, 0x2c, 0xb1, 0x3d, 0x00, 0x0d, 0x5c, 0x2e, 0x00, 0xe8, 0x5f, 0x50, 0xf7, 0x96,
];
pub const CIS8004_REF_HEX: &str = "0e57473715d1c2a364fa626b8783688db32b7fac9d0e2fc97043da91e1a7d3eb";
pub const CIS8_REF_HEX: &str = "3236c12fade1b559935906df2e0e43a372234eac5d40599d6e6cb12cdd6b9afd";

/// Block time at the start of every test: 2026-11-18T12:00:00Z.
pub const START_MS: u64 = 1_795_521_600_000;
pub const MINUTE: u64 = 60_000;
pub const HOUR: u64 = 3_600_000;
pub const DAY: u64 = 86_400_000;
pub const ENERGY: u64 = 3_000_000;

pub fn ccd(n: u64) -> Amount {
    Amount::from_ccd(n)
}

pub fn ts(ms: u64) -> Timestamp {
    Timestamp::from_timestamp_millis(ms)
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

pub fn h(data: &[u8]) -> HashSha2256 {
    HashSha2256(sha256(data))
}

/// A TEST-ONLY 32-byte seed derived from a public label.
pub fn seed(label: &str) -> [u8; 32] {
    sha256(format!("opentab test-only seed: {label}").as_bytes())
}

pub fn signing_key(label: &str) -> SigningKey {
    SigningKey::from_bytes(&seed(label))
}

pub fn pk(key: &SigningKey) -> PublicKeyEd25519 {
    PublicKeyEd25519(key.verifying_key().to_bytes())
}

pub fn sign(key: &SigningKey, msg: &[u8]) -> SignatureEd25519 {
    SignatureEd25519(key.sign(msg).to_bytes())
}

/// Path to the raw `tab_bureau.wasm`, built once per test binary with
/// `cargo build --target wasm32v1-none --release -p tab_bureau`.
/// Set `TAB_BUREAU_WASM` to use a prebuilt file instead.
pub fn tab_bureau_wasm() -> PathBuf {
    static PATH: OnceLock<PathBuf> = OnceLock::new();
    PATH.get_or_init(|| {
        if let Ok(p) = std::env::var("TAB_BUREAU_WASM") {
            return PathBuf::from(p);
        }
        let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let workspace = manifest.parent().and_then(|p| p.parent()).expect("workspace root").to_path_buf();
        let target_dir = std::env::var("CARGO_TARGET_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| workspace.join("target"));
        let status = Command::new(env!("CARGO"))
            .args(["build", "--target", "wasm32v1-none", "--release", "-p", "tab_bureau"])
            .current_dir(&workspace)
            .status()
            .expect("failed to run cargo build for wasm32v1-none");
        assert!(status.success(), "building tab_bureau for wasm32v1-none failed");
        target_dir.join("wasm32v1-none").join("release").join("tab_bureau.wasm")
    })
    .clone()
}

pub fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join(name)
}

/// Identity policy of a test account's (single) credential.
#[derive(Clone, Copy, Debug)]
pub struct Identity {
    pub idp: u32,
    pub created_at: u64,
    pub valid_to: u64,
}

impl Identity {
    pub fn default_for_tests() -> Self {
        Identity {
            idp: 0,
            created_at: START_MS - 365 * DAY,
            valid_to: START_MS + 3 * 365 * DAY,
        }
    }
}

/// A test account with a real ed25519 account key (credential 0, key 0).
#[derive(Clone)]
pub struct Party {
    pub label: String,
    pub addr: AccountAddress,
    pub key: SigningKey,
}

/// The CIS-8 canonical message (cis-8.rst §Canonical signed message).
pub fn cis8_canonical(
    account: &AccountAddress,
    cis8: &ContractAddress,
    namespace: &str,
    key: &ExternalKeyId,
    scheme: &str,
) -> Vec<u8> {
    let mut out = b"CIS-8/v1/canonical".to_vec();
    out.extend_from_slice(&account.0);
    out.extend_from_slice(&cis8.index.to_le_bytes());
    out.extend_from_slice(&cis8.subindex.to_le_bytes());
    out.extend_from_slice(&GENESIS);
    namespace.to_string().serial(&mut out).unwrap();
    key.serial(&mut out).unwrap();
    scheme.to_string().serial(&mut out).unwrap();
    out
}

/// The 162-byte CIS-8004 `setAgentWallet` message (cis-8004.rst).
pub fn set_agent_wallet_message(
    token: u64,
    owner: &AccountAddress,
    wallet: &AccountAddress,
    nonce: u64,
    deadline: u64,
    registry: &ContractAddress,
) -> Vec<u8> {
    let mut out = b"CIS-8004/v1/setAgentWallet".to_vec();
    out.extend_from_slice(&token.to_le_bytes());
    out.extend_from_slice(&owner.0);
    out.extend_from_slice(&wallet.0);
    out.extend_from_slice(&nonce.to_le_bytes());
    out.extend_from_slice(&deadline.to_le_bytes());
    out.extend_from_slice(&registry.index.to_le_bytes());
    out.extend_from_slice(&registry.subindex.to_le_bytes());
    out.extend_from_slice(&GENESIS);
    assert_eq!(out.len(), 162);
    out
}

/// Default bureau configuration used by the tests.
pub fn test_config(env: &Env) -> Config {
    Config {
        genesis: HashSha2256(GENESIS),
        cis8004: env.cis8004,
        cis8004_module: HashSha2256(env.cis8004_ref.bytes),
        cis8: env.cis8,
        cis8_module: HashSha2256(env.cis8_ref.bytes),
        admin: env.admin.addr,
        allowed_idps: vec![0, 3, 4, 5],
        attestors: vec![pk(&env.attestor)],
        ci_attestors: vec![pk(&env.ci_attestor)],
        tier_base: [ccd(500), ccd(2000), ccd(5000)],
        max_steps: 7,
        min_step: ccd(100),
        max_lanes: 16,
        settle_window_ms: 10 * MINUTE,
        flag_ttl_ms: DAY,
        min_identity_age_ms: [0, 0, 0],
    }
}

/// The test chain with both live registries and a deployed `tab_bureau`.
pub struct Env {
    pub chain: Chain,
    pub deployer: Party,
    pub admin: Party,
    pub cis8004: ContractAddress,
    pub cis8: ContractAddress,
    pub cis8004_ref: ModuleReference,
    pub cis8_ref: ModuleReference,
    pub bureau_ref: ModuleReference,
    pub bureau: ContractAddress,
    pub attestor: SigningKey,
    pub ci_attestor: SigningKey,
    /// Updates sent to the bureau, for invariant checks.
    pub bureau_updates: u64,
    /// Source of unique agreement nonces.
    pub nonce_counter: u64,
}

pub type UpdateResult = Result<ContractInvokeSuccess, ContractInvokeError>;

impl Env {
    /// A chain with the live registries and a `tab_bureau` initialized with
    /// [`test_config`].
    pub fn new() -> Self {
        let mut env = Self::without_bureau();
        let config = test_config(&env);
        env.bureau = env.init_bureau(&config).expect("init tab_bureau");
        env
    }

    /// A chain with the live registries and the `tab_bureau` module deployed
    /// (but no instance).
    pub fn without_bureau() -> Self {
        let mut chain = Chain::new_with_time(ts(START_MS));
        let deployer = Party {
            label: "deployer".into(),
            addr: AccountAddress(seed("addr:deployer")),
            key: signing_key("account:deployer"),
        };
        let admin = Party {
            label: "admin".into(),
            addr: AccountAddress(seed("addr:admin")),
            key: signing_key("account:admin"),
        };
        for p in [&deployer, &admin] {
            create_account(&mut chain, p, Identity::default_for_tests());
        }
        let cis8_mod = chain
            .module_deploy_v1(Signer::with_one_key(), deployer.addr, module_load_v1(fixture("cis8.wasm.v1")).unwrap())
            .expect("deploy CIS-8");
        let cis8004_mod = chain
            .module_deploy_v1(
                Signer::with_one_key(),
                deployer.addr,
                module_load_v1(fixture("cis8004.wasm.v1")).unwrap(),
            )
            .expect("deploy CIS-8004");
        assert_eq!(hex::encode(cis8_mod.module_reference.bytes), CIS8_REF_HEX);
        assert_eq!(hex::encode(cis8004_mod.module_reference.bytes), CIS8004_REF_HEX);

        // CIS-8 init: { admin: AccountAddress, genesis_hash: [u8; 32] }.
        let mut p = Vec::new();
        admin.addr.serial(&mut p).unwrap();
        p.extend_from_slice(&GENESIS);
        let cis8 = chain
            .contract_init(
                Signer::with_one_key(),
                deployer.addr,
                Energy::from(ENERGY),
                InitContractPayload {
                    mod_ref: cis8_mod.module_reference,
                    init_name: OwnedContractName::new_unchecked("init_CIS-8".into()),
                    param: OwnedParameter::new_unchecked(p),
                    amount: Amount::zero(),
                },
            )
            .expect("init CIS-8")
            .contract_address;
        // CIS-8004 init: { admin, cis8_contract, genesis_hash }.
        let mut p = Vec::new();
        admin.addr.serial(&mut p).unwrap();
        cis8.serial(&mut p).unwrap();
        p.extend_from_slice(&GENESIS);
        let cis8004 = chain
            .contract_init(
                Signer::with_one_key(),
                deployer.addr,
                Energy::from(ENERGY),
                InitContractPayload {
                    mod_ref: cis8004_mod.module_reference,
                    init_name: OwnedContractName::new_unchecked("init_CIS-8004".into()),
                    param: OwnedParameter::new_unchecked(p),
                    amount: Amount::zero(),
                },
            )
            .expect("init CIS-8004")
            .contract_address;
        let bureau_mod = chain
            .module_deploy_v1(
                Signer::with_one_key(),
                deployer.addr,
                module_load_v1_raw(tab_bureau_wasm()).expect("load tab_bureau.wasm"),
            )
            .expect("deploy tab_bureau");
        Env {
            chain,
            deployer,
            admin,
            cis8004,
            cis8,
            cis8004_ref: cis8004_mod.module_reference,
            cis8_ref: cis8_mod.module_reference,
            bureau_ref: bureau_mod.module_reference,
            bureau: ContractAddress::new(u64::MAX, 0),
            attestor: signing_key("attestor:bureau"),
            ci_attestor: signing_key("attestor:ci"),
            bureau_updates: 0,
            nonce_counter: 0,
        }
    }

    pub fn init_bureau(&mut self, config: &Config) -> Result<ContractAddress, i32> {
        self.init_bureau_with_amount(config, Amount::zero())
    }

    pub fn init_bureau_with_amount(&mut self, config: &Config, amount: Amount) -> Result<ContractAddress, i32> {
        let res = self.chain.contract_init(
            Signer::with_one_key(),
            self.deployer.addr,
            Energy::from(ENERGY),
            InitContractPayload {
                mod_ref: self.bureau_ref,
                init_name: OwnedContractName::new_unchecked("init_tab_bureau".into()),
                param: OwnedParameter::from_serial(config).unwrap(),
                amount,
            },
        );
        match res {
            Ok(s) => {
                assert_eq!(self.chain.contract_balance(s.contract_address), Some(Amount::zero()));
                Ok(s.contract_address)
            }
            Err(e) => match e.kind {
                concordium_smart_contract_testing::ContractInitErrorKind::ExecutionError {
                    error: concordium_smart_contract_testing::InitExecutionError::Reject { reason, .. },
                    ..
                } => Err(reason),
                other => panic!("init failed unexpectedly: {other:?}"),
            },
        }
    }

    pub fn now(&self) -> u64 {
        self.chain.block_time().timestamp_millis()
    }

    pub fn advance(&mut self, ms: u64) {
        self.chain.tick_block_time(Duration::from_millis(ms)).unwrap();
    }

    pub fn party(&mut self, label: &str) -> Party {
        self.party_with(label, Identity::default_for_tests())
    }

    pub fn party_with(&mut self, label: &str, identity: Identity) -> Party {
        let p = Party {
            label: label.into(),
            addr: AccountAddress(seed(&format!("addr:{label}"))),
            key: signing_key(&format!("account:{label}")),
        };
        create_account(&mut self.chain, &p, identity);
        p
    }

    /// Raw update of any contract.
    pub fn update_raw(
        &mut self,
        sender: AccountAddress,
        contract: ContractAddress,
        entrypoint: &str,
        param: Vec<u8>,
        amount: Amount,
    ) -> UpdateResult {
        let name = self.chain.get_contract(contract).expect("contract").contract_name.as_contract_name().contract_name().to_string();
        self.chain.contract_update(
            Signer::with_one_key(),
            sender,
            Address::Account(sender),
            Energy::from(ENERGY),
            UpdateContractPayload {
                address: contract,
                receive_name: OwnedReceiveName::new_unchecked(format!("{name}.{entrypoint}")),
                message: OwnedParameter::new_unchecked(param),
                amount,
            },
        )
    }

    /// Raw read-only invocation of any contract.
    pub fn invoke_raw(&self, contract: ContractAddress, entrypoint: &str, param: Vec<u8>) -> UpdateResult {
        let name = self.chain.get_contract(contract).expect("contract").contract_name.as_contract_name().contract_name().to_string();
        self.chain.contract_invoke(
            self.deployer.addr,
            Address::Account(self.deployer.addr),
            Energy::from(ENERGY),
            UpdateContractPayload {
                address: contract,
                receive_name: OwnedReceiveName::new_unchecked(format!("{name}.{entrypoint}")),
                message: OwnedParameter::new_unchecked(param),
                amount: Amount::zero(),
            },
        )
    }

    // ---------------------------------------------------------------- bureau

    /// Update the bureau and check the no-value invariant afterwards.
    pub fn bureau_call<P: Serial>(&mut self, sender: AccountAddress, entrypoint: &str, param: &P, amount: Amount) -> UpdateResult {
        self.bureau_call_raw(sender, entrypoint, to_bytes(param), amount)
    }

    pub fn bureau_call_raw(&mut self, sender: AccountAddress, entrypoint: &str, param: Vec<u8>, amount: Amount) -> UpdateResult {
        let bureau = self.bureau;
        let res = self.update_raw(sender, bureau, entrypoint, param, amount);
        self.bureau_updates += 1;
        assert_eq!(
            self.chain.contract_balance(self.bureau),
            Some(Amount::zero()),
            "self_balance() must be 0 after {entrypoint}"
        );
        if let Ok(ok) = &res {
            assert_eq!(ok.new_balance, Amount::zero(), "new_balance must be 0 after {entrypoint}");
        }
        res
    }

    pub fn bureau_view<P: Serial, R: Deserial>(&self, entrypoint: &str, param: &P) -> R {
        let res = self.invoke_raw(self.bureau, entrypoint, to_bytes(param)).unwrap_or_else(|e| panic!("view {entrypoint} failed: {:?}", e.kind));
        from_bytes(&res.return_value).expect("parse view return value")
    }

    pub fn config(&self) -> Config {
        self.bureau_view("config", &())
    }

    pub fn line(&self, id: u64) -> Line {
        let l: Option<Line> = self.bureau_view("lineOf", &id);
        l.expect("line exists")
    }

    pub fn tab(&self, id: u64) -> Tab {
        let t: Option<Tab> = self.bureau_view("tabOf", &id);
        t.expect("tab exists")
    }

    pub fn seller(&self, token: u64) -> Option<Seller> {
        self.bureau_view("sellerOf", &token)
    }

    pub fn standing(&self, key: StandingKey) -> Standing {
        self.bureau_view("standingOf", &key)
    }

    pub fn check_spend(&self, tab_id: u64, amount_after: Amount) -> SpendDecision {
        self.bureau_view("check_spend", &CheckSpendParams { tab_id, amount_after })
    }

    pub fn admin_call<P: Serial>(&mut self, entrypoint: &str, param: &P) -> UpdateResult {
        let admin = self.admin.addr;
        self.bureau_call(admin, entrypoint, param, Amount::zero())
    }

    pub fn repin(&mut self, cis8004: [u8; 32], cis8: [u8; 32]) {
        self.admin_call(
            "repinRegistry",
            &RepinParams {
                cis8004_module: HashSha2256(cis8004),
                cis8_module: HashSha2256(cis8),
            },
        )
        .expect("repin");
    }

    // -------------------------------------------------------------- registry

    /// CIS-8004 `register` with no URI, hash, reference or metadata.
    pub fn register_agent(&mut self, owner: &Party) -> u64 {
        // agent_uri None, metadata_hash None, external_reference None, 0 entries.
        let param = vec![0u8, 0, 0, 0, 0, 0, 0];
        let cis8004 = self.cis8004;
        let res = self.update_raw(owner.addr, cis8004, "register", param, Amount::zero()).expect("register agent");
        let rv = res.return_value;
        assert_eq!(rv.len(), 9, "register returns an AgentTokenId");
        assert_eq!(rv[0], 8);
        u64::from_le_bytes(rv[1..9].try_into().unwrap())
    }

    pub fn agent_wallet_nonce(&self, token: u64) -> u64 {
        let mut p = vec![8u8];
        p.extend_from_slice(&token.to_le_bytes());
        let res = self.invoke_raw(self.cis8004, "getAgentWalletNonce", p).expect("getAgentWalletNonce");
        let nonce: Option<u64> = from_bytes(&res.return_value).expect("Option<u64>");
        nonce.expect("agent exists")
    }

    /// `setAgentWallet` with a real raw-ed25519 proof by `wallet`'s account key.
    pub fn set_agent_wallet(&mut self, token: u64, owner: &Party, wallet: &Party) -> UpdateResult {
        let nonce = self.agent_wallet_nonce(token);
        let deadline = self.now() + 10 * MINUTE;
        let msg = set_agent_wallet_message(token, &owner.addr, &wallet.addr, nonce, deadline, &self.cis8004);
        let sig = wallet.key.sign(&msg).to_bytes();
        let mut account_sigs = vec![1u8, 0, 1, 0, 0];
        account_sigs.extend_from_slice(&sig);
        let mut p = vec![8u8];
        p.extend_from_slice(&token.to_le_bytes());
        p.extend_from_slice(&wallet.addr.0);
        p.extend_from_slice(&deadline.to_le_bytes());
        p.extend_from_slice(&(account_sigs.len() as u32).to_le_bytes());
        p.extend_from_slice(&account_sigs);
        let cis8004 = self.cis8004;
        self.update_raw(owner.addr, cis8004, "setAgentWallet", p, Amount::zero())
    }

    /// Raw `agentOf` return value.
    pub fn agent_of_raw(&self, token: u64) -> Result<Vec<u8>, ContractInvokeError> {
        let mut p = vec![8u8];
        p.extend_from_slice(&token.to_le_bytes());
        self.invoke_raw(self.cis8004, "agentOf", p).map(|r| r.return_value)
    }

    /// CIS-8 `registerExternalKey` with a `solana-ed25519` proof by `key`.
    pub fn bind_key_ns(&mut self, owner: &Party, key: &SigningKey, namespace: &str) -> Result<ExternalKeyId, ContractInvokeError> {
        let id = ExternalKeyId {
            namespace: namespace.to_string(),
            key_type: KEY_TYPE_ED25519.to_string(),
            public_key: key.verifying_key().to_bytes().to_vec(),
        };
        let msg = cis8_canonical(&owner.addr, &self.cis8, namespace, &id, PROOF_SCHEME);
        let sig = key.sign(&msg).to_bytes();
        let mut p = Vec::new();
        id.serial(&mut p).unwrap();
        PROOF_SCHEME.to_string().serial(&mut p).unwrap();
        sig.to_vec().serial(&mut p).unwrap();
        p.extend_from_slice(&0u32.to_le_bytes()); // no metadata
        let cis8 = self.cis8;
        self.update_raw(owner.addr, cis8, "registerExternalKey", p, Amount::zero()).map(|_| id)
    }

    pub fn bind_session_key(&mut self, owner: &Party, key: &SigningKey) -> ExternalKeyId {
        self.bind_key_ns(owner, key, SESSION_NAMESPACE).expect("bind session key")
    }

    /// CIS-8 `revoke(identifier)`.
    pub fn revoke_key(&mut self, owner: &Party, id: &ExternalKeyId) {
        let cis8 = self.cis8;
        self.update_raw(owner.addr, cis8, "revoke", to_bytes(id), Amount::zero()).expect("revoke key");
    }

    /// CIS-8 `ownerOfKey` raw return value.
    pub fn owner_of_key_raw(&self, id: &ExternalKeyId) -> Vec<u8> {
        self.invoke_raw(self.cis8, "ownerOfKey", to_bytes(id)).expect("ownerOfKey").return_value
    }

    /// CIS-8004 `revoke(token_id, reason: None)`.
    pub fn revoke_agent(&mut self, owner: &Party, token: u64) {
        let mut p = vec![8u8];
        p.extend_from_slice(&token.to_le_bytes());
        p.push(0);
        let cis8004 = self.cis8004;
        self.update_raw(owner.addr, cis8004, "revoke", p, Amount::zero()).expect("revoke agent");
    }

    /// CIS-2 `transfer` of an agent NFT between accounts.
    pub fn transfer_agent(&mut self, from: &Party, to: &Party, token: u64) {
        let mut p = Vec::new();
        p.extend_from_slice(&1u16.to_le_bytes());
        p.push(8);
        p.extend_from_slice(&token.to_le_bytes());
        p.push(1); // amount 1 (ULEB128)
        p.push(0);
        p.extend_from_slice(&from.addr.0);
        p.push(0);
        p.extend_from_slice(&to.addr.0);
        p.extend_from_slice(&0u16.to_le_bytes()); // data
        let cis8004 = self.cis8004;
        self.update_raw(from.addr, cis8004, "transfer", p, Amount::zero()).expect("transfer agent");
    }
}

pub fn create_account(chain: &mut Chain, p: &Party, identity: Identity) {
    let mut keys = BTreeMap::new();
    keys.insert(KeyIndex(0), VerifyKey::Ed25519VerifyKey(p.key.verifying_key()));
    let mut creds = BTreeMap::new();
    creds.insert(
        CredentialIndex { index: 0 },
        CredentialPublicKeys {
            keys,
            threshold: SignatureThreshold::try_from(1u8).unwrap(),
        },
    );
    let access = AccountAccessStructure {
        keys: creds,
        threshold: AccountThreshold::try_from(1u8).unwrap(),
    };
    let policy = OwnedPolicy {
        identity_provider: identity.idp,
        created_at: ts(identity.created_at),
        valid_to: ts(identity.valid_to),
        items: Vec::new(),
    };
    chain.create_account(Account::new_with_policy_and_keys(
        p.addr,
        AccountBalance {
            total: ccd(10_000_000),
            staked: Amount::zero(),
            locked: Amount::zero(),
        },
        policy,
        access,
    ));
}

/// Assert that a bureau call rejected with `err`.
#[track_caller]
pub fn expect_err(res: UpdateResult, err: Error) {
    match res {
        Ok(_) => panic!("expected {err:?} ({}), got success", err.code()),
        Err(e) => {
            let code = e.reject_code();
            assert_eq!(
                code,
                Some(err.code()),
                "expected {err:?} ({}), got {:?} / {:?}",
                err.code(),
                code.and_then(Error::from_code),
                e.kind
            );
        }
    }
}

/// Decode the bureau's events from a successful update.
pub fn bureau_events(res: &ContractInvokeSuccess, bureau: ContractAddress) -> Vec<Event> {
    res.events()
        .filter(|(addr, _)| *addr == bureau)
        .flat_map(|(_, evs)| evs.iter().map(|e| e.parse::<Event>().expect("decode event")).collect::<Vec<_>>())
        .collect()
}

// ---------------------------------------------------------------- scenarios

/// A buyer owner with a buyer agent (with a separate agent wallet) and a
/// CIS-8-bound session key.
#[derive(Clone)]
pub struct Buyer {
    pub owner: Party,
    pub wallet: Party,
    pub token: u64,
    pub session: SigningKey,
    pub session_id: ExternalKeyId,
}

/// A seller owner with a seller agent, its agent wallet and session key.
#[derive(Clone)]
pub struct SellerParty {
    pub owner: Party,
    pub wallet: Party,
    pub token: u64,
    pub session: SigningKey,
    pub session_id: ExternalKeyId,
}

impl Env {
    pub fn new_buyer(&mut self, label: &str) -> Buyer {
        self.new_buyer_with(label, Identity::default_for_tests())
    }

    pub fn new_buyer_with(&mut self, label: &str, identity: Identity) -> Buyer {
        let owner = self.party_with(&format!("{label}-owner"), identity);
        let wallet = self.party(&format!("{label}-wallet"));
        let token = self.register_agent(&owner);
        self.set_agent_wallet(token, &owner, &wallet).expect("set buyer wallet");
        let session = signing_key(&format!("session:{label}"));
        let session_id = self.bind_session_key(&owner, &session);
        Buyer {
            owner,
            wallet,
            token,
            session,
            session_id,
        }
    }

    pub fn new_seller_party(&mut self, label: &str) -> SellerParty {
        let owner = self.party(&format!("{label}-owner"));
        let wallet = self.party(&format!("{label}-wallet"));
        let token = self.register_agent(&owner);
        self.set_agent_wallet(token, &owner, &wallet).expect("set seller wallet");
        let session = signing_key(&format!("session:{label}"));
        let session_id = self.bind_session_key(&owner, &session);
        SellerParty {
            owner,
            wallet,
            token,
            session,
            session_id,
        }
    }

    pub fn register_seller(&mut self, s: &SellerParty, policy: &SellerPolicy) -> UpdateResult {
        let p = RegisterSellerParams {
            seller_token: AgentTokenId(s.token),
            session_key: s.session_id.clone(),
            policy: policy.clone(),
        };
        let owner = s.owner.addr;
        self.bureau_call(owner, "registerSeller", &p, Amount::zero())
    }

    pub fn new_seller(&mut self, label: &str) -> SellerParty {
        let s = self.new_seller_party(label);
        self.register_seller(&s, &default_policy()).expect("registerSeller");
        s
    }

    pub fn terms(&self, b: &Buyer, line_limit: Amount, nonce: u64) -> LineTerms {
        LineTerms {
            genesis: HashSha2256(GENESIS),
            bureau: self.bureau,
            buyer_token: AgentTokenId(b.token),
            owner: b.owner.addr,
            session_key_hash: h(&to_bytes(&b.session_id)),
            line_limit,
            per_seller_max: ccd(200),
            max_cycle_ms: DAY,
            valid_until: ts(self.now() + 30 * DAY),
            nonce,
            expiry: ts(self.now() + HOUR),
        }
    }

    pub fn attestation(&self, terms: &LineTerms, tier: u8, subject_key: HashSha2256) -> ConsentAttestation {
        ConsentAttestation {
            genesis: HashSha2256(GENESIS),
            bureau: self.bureau,
            owner: terms.owner,
            terms_hash: h(&terms.signing_bytes()),
            vra_tx: h(b"vra"),
            vaa_tx: h(b"vaa"),
            statements_hash: h(b"statements"),
            tier,
            subject_key,
            valid_until: ts(self.now() + HOUR),
        }
    }

    pub fn open_line_params(&self, b: &Buyer, terms: LineTerms, attestation: ConsentAttestation, attestor: &SigningKey) -> OpenLineParams {
        let sig = sign(attestor, &attestation.signing_bytes());
        OpenLineParams {
            terms,
            session_key: b.session_id.clone(),
            attestation,
            attestor_key: pk(attestor),
            attestation_sig: sig,
        }
    }

    pub fn open_line_with(&mut self, b: &Buyer, params: &OpenLineParams) -> UpdateResult {
        let owner = b.owner.addr;
        self.bureau_call(owner, "openLine", params, Amount::zero())
    }

    /// Open a T0 line with the given limit; returns the line id.
    pub fn open_line(&mut self, b: &Buyer, line_limit: Amount) -> u64 {
        let terms = self.terms(b, line_limit, self.now());
        let att = self.attestation(&terms, 0, ZERO_HASH);
        let attestor = self.attestor.clone();
        let params = self.open_line_params(b, terms, att, &attestor);
        let res = self.open_line_with(b, &params).expect("openLine");
        match bureau_events(&res, self.bureau).as_slice() {
            [Event::LineOpened { line_id, .. }] => *line_id,
            other => panic!("unexpected events {other:?}"),
        }
    }

    pub fn agreement(&self, line_id: u64, s: &SellerParty, limit: Amount, max_lanes: u16, nonce: u64) -> TabAgreement {
        TabAgreement {
            genesis: HashSha2256(GENESIS),
            bureau: self.bureau,
            line_id,
            seller_token: AgentTokenId(s.token),
            seller_wallet: s.wallet.addr,
            limit,
            cycle_ms: HOUR,
            grace_ms: 10 * MINUTE,
            max_lanes,
            price_schedule_hash: h(b"prices"),
            terms_hash: h(b"seller terms"),
            handshake_hash: h(&nonce.to_le_bytes()),
            nonce,
            expiry: ts(self.now() + 10 * MINUTE),
        }
    }

    pub fn open_tab_params(&self, b: &Buyer, s: &SellerParty, agreement: TabAgreement) -> OpenTabParams {
        let bytes = agreement.signing_bytes();
        OpenTabParams {
            agreement,
            buyer_sig: sign(&b.session, &bytes),
            seller_sig: sign(&s.session, &bytes),
        }
    }

    pub fn open_tab_with(&mut self, sender: AccountAddress, params: &OpenTabParams) -> UpdateResult {
        self.bureau_call(sender, "openTab", params, Amount::zero())
    }

    /// Open a tab (sent by the buyer agent's wallet); returns the tab id.
    pub fn open_tab(&mut self, b: &Buyer, s: &SellerParty, line_id: u64, limit: Amount, max_lanes: u16) -> u64 {
        self.nonce_counter += 1;
        let nonce = self.nonce_counter;
        let ag = self.agreement(line_id, s, limit, max_lanes, nonce);
        let params = self.open_tab_params(b, s, ag);
        let wallet = b.wallet.addr;
        let res = self.open_tab_with(wallet, &params).expect("openTab");
        match bureau_events(&res, self.bureau).as_slice() {
            [Event::TabOpened { tab_id, .. }] => *tab_id,
            other => panic!("unexpected events {other:?}"),
        }
    }

    pub fn close_voucher(&self, tab_id: u64, cycle: u32, lanes: Vec<LaneState>, total: Amount) -> CloseVoucher {
        CloseVoucher {
            genesis: HashSha2256(GENESIS),
            bureau: self.bureau,
            tab_id,
            cycle,
            lanes,
            total,
            issued_at: ts(self.now()),
        }
    }

    pub fn settle_params(&self, b: &Buyer, close: CloseVoucher, ack_by: Option<&SigningKey>) -> SettleTabParams {
        let bytes = close.signing_bytes();
        let ack_sig = ack_by.map(|k| {
            let ack = ack_for_close(&close, h(&bytes));
            sign(k, &ack.signing_bytes())
        });
        SettleTabParams {
            close,
            buyer_sig: sign(&b.session, &bytes),
            ack_sig,
        }
    }

    pub fn settle(&mut self, sender: AccountAddress, params: &SettleTabParams, amount: Amount) -> UpdateResult {
        self.bureau_call(sender, "settleTab", params, amount)
    }

    pub fn voucher(&self, b: &Buyer, tab_id: u64, lane: u16, seq: u64, acked: Amount, issued_at: u64) -> SignedVoucher {
        let voucher = Voucher {
            genesis: HashSha2256(GENESIS),
            bureau: self.bureau,
            tab_id,
            lane,
            seq,
            acked_cumulative: acked,
            max_price: ccd(1),
            request_hash: h(format!("GET /v1/data?lane={lane}&seq={seq}\n").as_bytes()),
            prev_receipt_hash: if seq == 1 { ZERO_HASH } else { h(&seq.to_le_bytes()) },
            issued_at: ts(issued_at),
        };
        let sig = sign(&b.session, &voucher.signing_bytes());
        SignedVoucher { voucher, sig }
    }

    pub fn report_params(&self, tab_id: u64, cycle: u32, vouchers: Vec<SignedVoucher>, report_by: Option<&SigningKey>) -> ReportDefaultParams {
        let report_sig = report_by.map(|k| {
            let tab = self.tab(tab_id);
            let end = tab.opened_at.timestamp_millis() + (cycle as u64 + 1) * tab.cycle_ms;
            let r = report_for(HashSha2256(GENESIS), self.bureau, tab_id, cycle, h(&vouchers_bytes(&vouchers)), ts(end));
            sign(k, &r.signing_bytes())
        });
        ReportDefaultParams {
            tab_id,
            cycle,
            vouchers,
            report_sig,
        }
    }

    pub fn report(&mut self, sender: AccountAddress, params: &ReportDefaultParams) -> UpdateResult {
        self.bureau_call(sender, "reportDefault", params, Amount::zero())
    }
}

pub fn default_policy() -> SellerPolicy {
    SellerPolicy {
        max_tab_limit: ccd(200),
        min_buyer_tier: 0,
        min_buyer_k: 0,
        min_cycle_ms: MINUTE,
        max_cycle_ms: 7 * DAY,
        max_new_tabs_per_day: 20,
        price_schedule_hash: h(b"prices"),
        admit_badge_invalid: 0,
    }
}

pub fn lane(lane: u16, seq: u64, cc: Amount) -> LaneState {
    LaneState {
        lane,
        seq,
        charged_cumulative: cc,
        last_receipt_hash: h(format!("receipt {lane}/{seq}").as_bytes()),
    }
}

/// The standard world: one buyer with a line, one registered seller.
pub struct World {
    pub env: Env,
    pub buyer: Buyer,
    pub seller: SellerParty,
    pub line_id: u64,
}

impl World {
    pub fn new() -> Self {
        let mut env = Env::new();
        let buyer = env.new_buyer("buyer");
        let seller = env.new_seller("seller");
        let line_id = env.open_line(&buyer, ccd(400));
        World {
            env,
            buyer,
            seller,
            line_id,
        }
    }

    pub fn open_tab(&mut self, limit: Amount, max_lanes: u16) -> u64 {
        let (b, s, l) = (self.buyer.clone(), self.seller.clone(), self.line_id);
        self.env.open_tab(&b, &s, l, limit, max_lanes)
    }
}
