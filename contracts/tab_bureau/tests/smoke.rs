//! Smoke test: the live registries behave as the harness expects.
mod common;
use common::*;
use concordium_std::to_bytes;
use tab_bureau::registry::{parse_agent_of, parse_owner_of_key};

#[test]
fn live_registries_round_trip() {
    let mut env = Env::new();
    let b = env.new_buyer("smoke");
    let raw = env.agent_of_raw(b.token).expect("agentOf");
    println!("agentOf = {}", hex::encode(&raw));
    let info = parse_agent_of(&raw, b.token).expect("strict parse").expect("some");
    assert_eq!(info.owner, b.owner.addr);
    assert_eq!(info.wallet, Some(b.wallet.addr));
    assert!(info.active);
    let reg = env.owner_of_key_raw(&b.session_id);
    println!("ownerOfKey = {}", hex::encode(&reg));
    let r = parse_owner_of_key(&reg, &to_bytes(&b.session_id)).expect("strict parse").expect("some");
    assert!(r.active && r.key_matches);
    assert_eq!(r.owner, b.owner.addr);
    // unknown token
    match env.agent_of_raw(999) {
        Ok(rv) => println!("agentOf(999) = {}", hex::encode(rv)),
        Err(e) => println!("agentOf(999) rejected: {:?}", e.reject_code()),
    }
}
