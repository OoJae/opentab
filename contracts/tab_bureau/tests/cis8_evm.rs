//! CIS-8 bindings of EVM session keys against the live CIS-8 module
//! (`3236c1…9afd`).
//!
//! `packages/codec/test/fixtures/cis8-evm-canonical.json` records, for the
//! TEST-ONLY EVM key, the canonical bytes the codec builds (equal to the hosted
//! Agent Registry MCP's `build_cis8_canonical_bytes`) for the spec's test owner
//! `ccefb98b…` and CIS-8 at `<12801,0>` on testnet, and the 65-byte
//! `ethereum-personal-sign` proof viem produced over them. The first test puts
//! the live CIS-8 module at index 12801 of a test chain, so that those exact
//! bytes apply, submits the codec-built proof unchanged and checks that
//! `ownerOfKey` answers the compressed key id that a line pins. The others
//! codify how the module treats EVM keys: an uncompressed registration is
//! stored and answered in the compressed form; a 64-byte, high-S or
//! foreign-account proof is refused; bindings are per namespace.
mod common;
use common::{evm::*, *};
use concordium_smart_contract_testing::{module_load_v1, module_load_v1_raw, Chain, ContractInvokeError, Energy, InitContractPayload, OwnedContractName, OwnedParameter, Signer};
use concordium_std::{to_bytes, AccountAddress, Amount, ContractAddress, Serial};
use std::path::PathBuf;
use tab_bureau::{registry::*, *};

const CODEC_FIXTURE: &str = "../../packages/codec/test/fixtures/cis8-evm-canonical.json";

/// The live CIS-8 instance on testnet.
const LIVE_CIS8: ContractAddress = ContractAddress { index: 12801, subindex: 0 };

/// The value of `"key": "<value>"` in the object of the codec fixture whose
/// `name` is `name` (a tiny reader: the fixture holds only flat strings).
fn fixture_field(text: &str, name: &str, key: &str) -> String {
    let start = text.find(&format!("\"name\": \"{name}\"")).unwrap_or_else(|| panic!("no vector {name}"));
    let rest = &text[start..];
    let end = rest[1..].find("\"name\": ").map(|i| i + 1).unwrap_or(rest.len());
    let obj = &rest[..end];
    let tag = format!("\"{key}\": \"");
    let at = obj.find(&tag).unwrap_or_else(|| panic!("no {key} in {name}")) + tag.len();
    obj[at..at + obj[at..].find('"').unwrap()].to_string()
}

/// A minimal V1 module with one contract, `init_filler`, that keeps no state.
fn filler_module() -> PathBuf {
    let wasm: &[u8] = &[
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // magic, version
        0x01, 0x06, 0x01, 0x60, 0x01, 0x7e, 0x01, 0x7f, // type: (i64) -> i32
        0x03, 0x02, 0x01, 0x00, // one function of type 0
        0x07, 0x0f, 0x01, 0x0b, b'i', b'n', b'i', b't', b'_', b'f', b'i', b'l', b'l', b'e', b'r', 0x00, 0x00, // export
        // body: (i32.wrap_i64 (local.get 0)) * 0, i.e. return 0 (a bare
        // `i32.const 0` body runs one unmetered copy, which the engine refuses).
        0x0a, 0x0a, 0x01, 0x08, 0x00, 0x20, 0x00, 0xa7, 0x41, 0x00, 0x6c, 0x0b,
    ];
    let path = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("tab_bureau-cis8-evm-filler.wasm");
    std::fs::write(&path, wasm).expect("write filler module");
    path
}

/// A chain whose CIS-8 instance (the live module) is at `<12801,0>`, as on testnet.
fn chain_with_cis8_at_12801() -> (Chain, ContractAddress, Party) {
    let mut chain = Chain::new_with_time(ts(START_MS));
    let deployer = Party { label: "deployer".into(), addr: AccountAddress(seed("addr:deployer")), key: signing_key("account:deployer") };
    let admin = Party { label: "admin".into(), addr: AccountAddress(seed("addr:admin")), key: signing_key("account:admin") };
    for p in [&deployer, &admin] {
        create_account(&mut chain, p, Identity::default_for_tests());
    }
    let filler = chain
        .module_deploy_v1(Signer::with_one_key(), deployer.addr, module_load_v1_raw(filler_module()).unwrap())
        .expect("deploy filler")
        .module_reference;
    for i in 0..LIVE_CIS8.index {
        let addr = chain
            .contract_init(
                Signer::with_one_key(),
                deployer.addr,
                Energy::from(ENERGY),
                InitContractPayload {
                    mod_ref: filler,
                    init_name: OwnedContractName::new_unchecked("init_filler".into()),
                    param: OwnedParameter::empty(),
                    amount: Amount::zero(),
                },
            )
            .expect("filler init")
            .contract_address;
        assert_eq!(addr.index, i);
    }
    let cis8_mod = chain
        .module_deploy_v1(Signer::with_one_key(), deployer.addr, module_load_v1(fixture("cis8.wasm.v1")).unwrap())
        .expect("deploy CIS-8")
        .module_reference;
    assert_eq!(hex::encode(cis8_mod.bytes), CIS8_REF_HEX);
    let mut p = Vec::new();
    admin.addr.serial(&mut p).unwrap();
    p.extend_from_slice(&GENESIS);
    let cis8 = chain
        .contract_init(
            Signer::with_one_key(),
            deployer.addr,
            Energy::from(ENERGY),
            InitContractPayload {
                mod_ref: cis8_mod,
                init_name: OwnedContractName::new_unchecked("init_CIS-8".into()),
                param: OwnedParameter::new_unchecked(p),
                amount: Amount::zero(),
            },
        )
        .expect("init CIS-8")
        .contract_address;
    assert_eq!(cis8, LIVE_CIS8);
    (chain, cis8, deployer)
}

fn register(chain: &mut Chain, sender: AccountAddress, cis8: ContractAddress, param: Vec<u8>) -> Result<(), ContractInvokeError> {
    chain
        .contract_update(
            Signer::with_one_key(),
            sender,
            concordium_std::Address::Account(sender),
            Energy::from(ENERGY),
            concordium_smart_contract_testing::UpdateContractPayload {
                address: cis8,
                receive_name: concordium_smart_contract_testing::OwnedReceiveName::new_unchecked("CIS-8.registerExternalKey".into()),
                message: OwnedParameter::new_unchecked(param),
                amount: Amount::zero(),
            },
        )
        .map(|_| ())
}

fn owner_of_key(chain: &Chain, cis8: ContractAddress, invoker: AccountAddress, id: &ExternalKeyId) -> Vec<u8> {
    chain
        .contract_invoke(
            invoker,
            concordium_std::Address::Account(invoker),
            Energy::from(ENERGY),
            concordium_smart_contract_testing::UpdateContractPayload {
                address: cis8,
                receive_name: concordium_smart_contract_testing::OwnedReceiveName::new_unchecked("CIS-8.ownerOfKey".into()),
                message: OwnedParameter::new_unchecked(to_bytes(id)),
                amount: Amount::zero(),
            },
        )
        .expect("ownerOfKey")
        .return_value
}

#[test]
fn the_live_cis8_module_accepts_the_codec_built_evm_proof() {
    let text = std::fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(CODEC_FIXTURE)).expect("codec fixture");
    let v = |k: &str| fixture_field(&text, "TEST-ONLY", k);
    let owner_addr = AccountAddress(hex::decode(v("accountHex")).unwrap().try_into().unwrap());
    let pk33: [u8; 33] = hex::decode(v("publicKeyCompressed")).unwrap().try_into().unwrap();
    let canonical = hex::decode(v("canonicalHex")).unwrap();
    let digest = hex::decode(v("digest")).unwrap();
    let proof = hex::decode(v("signature")).unwrap();
    assert_eq!((canonical.len(), proof.len()), (217, 65));

    // The TEST-ONLY secret is keccak256(seed); its key is the fixture's.
    let key = EvmKey::from_secret(keccak256(v("seed").as_bytes()));
    assert_eq!(key.pk33, pk33);
    assert_eq!(hex::encode(key.address()), v("address").to_lowercase().trim_start_matches("0x"));
    let id = key.key_id(BASE_SEPOLIA);

    // Independent implementations agree: this harness's canonical bytes, the
    // contract's EIP-191 prefix, sha3's Keccak, and libsecp256k1's RFC 6979
    // signature equal the codec's bytes and viem's proof.
    assert_eq!(cis8_canonical(&owner_addr, &LIVE_CIS8, BASE_SEPOLIA, &id, PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN), canonical);
    assert_eq!(eip191_digest_ref(&canonical).to_vec(), digest);
    assert_eq!(keccak256(&tab_bureau::sig::eip191_message(&canonical)).to_vec(), digest);
    assert_eq!(key.sign_eip191_65(&canonical).to_vec(), proof);

    let (mut chain, cis8, _deployer) = chain_with_cis8_at_12801();
    let owner = Party { label: "spec test owner".into(), addr: owner_addr, key: signing_key("account:spec-test-owner") };
    create_account(&mut chain, &owner, Identity::default_for_tests());
    // The codec-built parameter, unchanged: key id, scheme, the 65-byte proof, no metadata.
    let param = register_external_key_param(&id, PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN, &proof);
    register(&mut chain, owner.addr, cis8, param).expect("the live CIS-8 module accepts the codec-built proof");

    let raw = owner_of_key(&chain, cis8, owner.addr, &id);
    let reg = parse_owner_of_key(&raw, &to_bytes(&id)).expect("tab_bureau's strict parse").expect("registered");
    assert_eq!(reg.owner, owner.addr);
    assert!(reg.active && reg.key_matches);
    assert!(key_valid_for(&Some(reg), &owner.addr));
    // The answer carries the compressed id, the form a line pins.
    let id_bytes = to_bytes(&id);
    assert!(raw.windows(id_bytes.len()).any(|w| w == id_bytes.as_slice()), "ownerOfKey answers the compressed id");
    assert_eq!(id.buyer_session_key(), Some(SessionKey::Secp256k1(concordium_std::PublicKeyEcdsaSecp256k1(pk33))));
    // Asked with the uncompressed form, CIS-8 finds the same registration but
    // answers the compressed id, so tab_bureau's byte equality fails.
    let raw_u = owner_of_key(&chain, cis8, owner.addr, &key.uncompressed_key_id(BASE_SEPOLIA));
    let reg_u = parse_owner_of_key(&raw_u, &to_bytes(&key.uncompressed_key_id(BASE_SEPOLIA))).unwrap().unwrap();
    assert!(!reg_u.key_matches && !key_valid_for(&Some(reg_u), &owner.addr));
    assert!(raw_u.windows(id_bytes.len()).any(|w| w == id_bytes.as_slice()));
}

#[test]
fn an_uncompressed_registration_is_stored_and_answered_compressed() {
    let mut env = Env::new();
    let owner = env.party("owner");
    let key = EvmKey::from_label("uncompressed");
    let u = key.uncompressed_key_id(BASE_SEPOLIA);
    assert_eq!(cis8_canonical(&owner.addr, &env.cis8, BASE_SEPOLIA, &u, PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN).len(), 251);
    assert_eq!(cis8_canonical(&owner.addr, &env.cis8, BASE_SEPOLIA, &key.key_id(BASE_SEPOLIA), PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN).len(), 217);
    env.bind_evm_key_id(&owner, &key, &u).expect("uncompressed registration");
    let c = key.key_id(BASE_SEPOLIA);
    let reg = parse_owner_of_key(&env.owner_of_key_raw(&c), &to_bytes(&c)).unwrap().unwrap();
    assert!(reg.active && reg.key_matches && reg.owner == owner.addr);
    let reg = parse_owner_of_key(&env.owner_of_key_raw(&u), &to_bytes(&u)).unwrap().unwrap();
    assert!(!reg.key_matches);
    // Bindings are per namespace.
    assert_eq!(parse_owner_of_key(&env.owner_of_key_raw(&key.key_id("eip155:8453")), &to_bytes(&key.key_id("eip155:8453"))).unwrap(), None);
}

#[test]
fn the_live_cis8_module_refuses_malformed_evm_proofs() {
    let mut env = Env::new();
    let owner = env.party("owner");
    let other = env.party("other");
    let key = EvmKey::from_label("proofs");
    let id = key.key_id(BASE_SEPOLIA);
    let canonical = cis8_canonical(&owner.addr, &env.cis8, BASE_SEPOLIA, &id, PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN);
    let sig65 = key.sign_eip191_65(&canonical);
    let cis8 = env.cis8;
    let reject = |env: &mut Env, sender: AccountAddress, param: Vec<u8>| -> Option<i32> {
        env.update_raw(sender, cis8, "registerExternalKey", param, Amount::zero()).err().map(|e| e.reject_code().unwrap_or(0))
    };
    // 64 bytes (no v), high S, and a proof made for another account: InvalidProof.
    let p = register_external_key_param(&id, PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN, &sig65[..64]);
    assert_eq!(reject(&mut env, owner.addr, p), Some(-7100));
    let mut hs = sig65;
    hs[..64].copy_from_slice(&high_s(&sig65[..64].try_into().unwrap()));
    hs[64] ^= 1; // the high-S twin recovers with the other parity
    let p = register_external_key_param(&id, PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN, &hs);
    assert_eq!(reject(&mut env, owner.addr, p), Some(-7100));
    let p = register_external_key_param(&id, PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN, &sig65);
    assert_eq!(reject(&mut env, other.addr, p), Some(-7100));
    // A 20-byte address is not a key type CIS-8 supports.
    let addr_id = ExternalKeyId { namespace: BASE_SEPOLIA.into(), key_type: "secp256k1-address".into(), public_key: key.address().to_vec() };
    let p = register_external_key_param(&addr_id, PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN, &sig65);
    assert_eq!(reject(&mut env, owner.addr, p), Some(-7107));
    // v as 0/1 instead of 27/28 is accepted.
    let mut v01 = sig65;
    v01[64] -= 27;
    let p = register_external_key_param(&id, PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN, &v01);
    assert_eq!(reject(&mut env, owner.addr, p), None);
}
