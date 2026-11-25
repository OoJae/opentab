//! The scene, start to end: local parties, one synthetic person with two accounts (and a control
//! person), the Authority's DRP-1 request, two of three guardians decrypting, the identity
//! provider's lookup and the linking key. It records what it does in a transcript and returns the
//! outcome the tests and the transcript's `outcome` block check.

use std::time::Instant;

use anyhow::{anyhow, ensure};
use chrono::{DateTime, Utc};
use concordium_base::{
    common::{base16_encode_string, to_bytes},
    elgamal::Cipher,
    id::constants::ArCurve,
};
use rand::{rngs::StdRng, SeedableRng};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{
    disclosure::{
        combine_id_cred_pub, combine_linking_key, interpolate_id_cred_pub, interpolate_linking_key,
        linked_credentials, IdCredPubShare, LinkingKeyTable,
    },
    drp::DrpSummary,
    transcript::{iso, Recorder, Section, Statements},
    world::{Deployed, Person, World, MAX_ACCOUNTS},
};

pub const GUARDIANS: u8 = 3;
pub const THRESHOLD: u8 = 2;
/// The two guardians the Authority asks; PG-2 is not needed. Not 1 and 2, to show that any two
/// of the three will do.
pub const ASKED: [u32; 2] = [1, 3];

/// Every key, identity and credential id follows from the seed label; only the credentials'
/// encryption and proof randomness (drawn by concordium_base from the OS) differs between runs.
pub fn rng_for(seed: &str) -> StdRng {
    let digest = Sha256::digest(format!("opentab pg-offline LOCAL SIMULATION seed: {seed}"));
    StdRng::from_seed(digest.into())
}

pub struct SceneOptions {
    pub seed: String,
    pub drp: DrpSummary,
    /// How the transcript names the pack file.
    pub drp_source: String,
    pub at: DateTime<Utc>,
}

/// What the scene established. Every field is checked by the tests.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    /// Accounts 1 and 2 reveal the same idCredPub with 2 of 3 guardians.
    pub same_identity: bool,
    /// ... and it is person A's idCredPub, which the identity provider finds.
    pub provider_finds_person_a: bool,
    /// The control account reveals a different idCredPub.
    pub control_differs: bool,
    /// One guardian's share is refused, and interpolating it alone matches no record.
    pub single_share_refused: bool,
    pub single_share_matches_a_record: bool,
    /// Credential counters the linking key finds among the deployed credentials.
    pub linking_key_finds: Vec<u8>,
    pub linking_key_finds_control: bool,
    /// Deployed credentials found by a linking key interpolated from one share.
    pub single_linking_share_finds: usize,
}

impl Outcome {
    /// What threshold disclosure must give: 2 of 3 link the two accounts and only them; 1 of 3
    /// links nothing.
    pub fn as_expected(&self) -> bool {
        self.same_identity
            && self.provider_finds_person_a
            && self.control_differs
            && self.single_share_refused
            && !self.single_share_matches_a_record
            && self.linking_key_finds == [0, 1]
            && !self.linking_key_finds_control
            && self.single_linking_share_finds == 0
    }
}

pub struct Scene {
    pub sections: Vec<Section>,
    pub statements: Statements,
    pub drp: Value,
    pub facts: Value,
    pub outcome: Outcome,
}

fn hex(point: &ArCurve) -> String {
    base16_encode_string(point)
}

/// First 6 bytes and an ellipsis: enough to compare by eye in the printed transcript.
fn short(point: &ArCurve) -> String {
    format!("{}…", &hex(point)[..12])
}

fn short_cipher(c: &Cipher<ArCurve>) -> String {
    format!("{}…", &hex::encode(to_bytes(c))[..12])
}

fn short_hex(s: &str) -> String {
    format!("{}…", &s[..s.len().min(12)])
}

fn guardians_list(ids: &[u32]) -> String {
    ids.iter()
        .map(|g| format!("PG-{g}"))
        .collect::<Vec<_>>()
        .join(" + ")
}

fn simulated_statements(seed: &str) -> Vec<String> {
    vec![
        format!("every key: three Privacy Guardians (PG-1, PG-2, PG-3), the identity provider IP-0 and the global context, generated on this machine from seed \"{seed}\""),
        "the people: PERSON-A and the control PERSON-B have synthetic attributes (firstName SIMULATED, country ZZ, which no country has)".to_owned(),
        "the identities and the accounts: issued and created with concordium_base, checked with its chain-side verify_cdi, never sent to any chain".to_owned(),
        "the Authority and the court orders: none exists".to_owned(),
        "the link between the DRP-1 pack's subjects and the local accounts: local stand-ins, chosen by this program".to_owned(),
    ]
}

fn real_statements(drp: &DrpSummary, source: &str) -> Vec<String> {
    let mut real = vec![
        "the cryptography: concordium_base 11.0.0's identity issuance, credential creation and checks, and the guardians' decryption and combination as Concordium's identity_disclosure tool performs them".to_owned(),
    ];
    match &drp.anchor_tx {
        Some(tx) => real.push(format!(
            "the DRP-1 pack {source} records its anchor, RegisterData transaction {tx} on {}; this offline run does not check it (drp verify <root> --pack <pack> --key <key> --check-anchor does)",
            if drp.is_testnet() { "testnet" } else { "its network" }
        )),
        None => real.push(format!(
            "nothing from the DRP-1 pack {source}: it records no anchor (the default pack is a test fixture that services/drp builds from a fake chain)"
        )),
    }
    real
}

fn not_done_statements() -> Vec<String> {
    vec![
        "no real credential was decrypted and no real identity disclosed. A testnet credential's shares are encrypted to Concordium's own Privacy Guardians, and only they hold the keys".to_owned(),
        "nothing was sent to or read from any chain".to_owned(),
    ]
}

fn drp_json(drp: &DrpSummary, source: &str) -> Value {
    json!({
        "source": source,
        "fileSha256": drp.file_sha256,
        "network": drp.network,
        "bureau": drp.bureau,
        "root": drp.root,
        "anchorTx": drp.anchor_tx,
        "anchorChecked": false,
        "readyForAuthority": drp.ready_for_authority,
        "defaults": drp.defaults,
        "ownerAccounts": drp.owner_accounts,
        "subjects": drp.subjects.iter().map(|s| json!({
            "credentials": s.credentials,
            "type": s.kind,
            "revocationThreshold": s.threshold,
            "guardians": s.guardians,
        })).collect::<Vec<_>>(),
    })
}

fn attributes_json(person: &Person) -> Value {
    Value::Object(
        person
            .attributes
            .iter()
            .map(|(k, v)| ((*k).to_owned(), Value::String(v.clone())))
            .collect(),
    )
}

fn deploy_line(name: &str, d: &Deployed) -> String {
    format!(
        "{name} (credential counter {}): address {}, credId {}; the chain-side check verify_cdi: accepted",
        d.counter,
        d.address,
        short(&d.credential.values.cred_id)
    )
}

/// Runs the scene, handing each transcript line to `emit` as it is produced.
pub fn run(opts: &SceneOptions, emit: impl FnMut(&str)) -> anyhow::Result<Scene> {
    let mut recorder = Recorder::new(emit);
    let rec = &mut recorder;
    let drp = &opts.drp;
    ensure!(
        drp.subjects.len() >= 2,
        "the scene needs a DRP-1 pack that names at least two owner accounts; this one names {}",
        drp.subjects.len()
    );
    let statements = Statements {
        simulated: simulated_statements(&opts.seed),
        real: real_statements(drp, &opts.drp_source),
        not_done: not_done_statements(),
    };
    let mut rng = rng_for(&opts.seed);

    rec.section("Privacy Guardian disclosure on this machine: what is simulated, what is real");
    rec.line(format!("generated {} by sim/pg-offline", iso(&opts.at)));
    for s in &statements.simulated {
        rec.line(format!("simulated: {s}"));
    }
    for s in &statements.real {
        rec.line(format!("real: {s}"));
    }
    for s in &statements.not_done {
        rec.line(format!("not done: {s}"));
    }

    rec.section("1. Local parties");
    let mut world = World::new(GUARDIANS, &mut rng)?;
    rec.line(
        "Privacy Guardians PG-1, PG-2, PG-3: ElGamal key pairs on BLS12-381 G1, generated here",
    );
    rec.line("identity provider IP-0: Pointcheval-Sanders signing key, generated here");

    rec.section("2. One identity, issued to a synthetic person");
    let mut person_a = world.issue_identity(Person::synthetic("A"), THRESHOLD, &mut rng)?;
    let id_cred_pub_a = person_a.id_cred_pub(&world.global);
    rec.line(format!(
        "PERSON-A: {} (synthetic)",
        person_a.person.describe()
    ));
    rec.line(format!(
        "the wallet's request shares idCredPub's secret and the linking key among PG-1, PG-2 and PG-3, threshold {THRESHOLD}"
    ));
    rec.line(format!(
        "IP-0 checked the request's proofs, signed the identity and kept its identity record: idCredPub {}, the linking key encrypted to the guardians, maxAccounts {MAX_ACCOUNTS}",
        short(&id_cred_pub_a)
    ));

    rec.section("3. Two accounts from that identity, and a control");
    let account_1 = world.deploy_credential(&mut person_a, &mut rng)?;
    rec.line(deploy_line("account 1", &account_1));
    let account_2 = world.deploy_credential(&mut person_a, &mut rng)?;
    rec.line(deploy_line("account 2", &account_2));
    let mut person_b = world.issue_identity(Person::synthetic("B"), THRESHOLD, &mut rng)?;
    let control = world.deploy_credential(&mut person_b, &mut rng)?;
    rec.line(deploy_line("control, PERSON-B's account", &control));
    let first_guardian = world.guardian(ASKED[0])?.id();
    let share_of = |d: &Deployed| {
        d.credential
            .values
            .ar_data
            .get(&first_guardian)
            .map(|a| short_cipher(&a.enc_id_cred_pub_share))
            .unwrap_or_default()
    };
    rec.line(format!(
        "on chain accounts 1 and 2 share nothing visible: different credIds, different addresses, and fresh encryptions of idCredPub's shares (PG-{} share: {} and {})",
        ASKED[0],
        share_of(&account_1),
        share_of(&account_2)
    ));

    rec.section("4. The Authority's request: a DRP-1 pack");
    // "network field", not "on testnet": the test fixture names testnet too, though services/drp
    // built it from a fake chain. Only the anchor line below says whether the pack was registered.
    rec.line(format!(
        "pack {}: sha256 {}, DRP-1, network field {}, bureau {}, root {}, readyForAuthority {}",
        opts.drp_source,
        short_hex(&drp.file_sha256),
        if drp.is_testnet() {
            "testnet"
        } else {
            drp.network.as_str()
        },
        drp.bureau,
        short_hex(&drp.root),
        drp.ready_for_authority
    ));
    match &drp.anchor_tx {
        Some(tx) => rec.line(format!(
            "anchor: RegisterData transaction {tx} (real, recorded in the pack; not checked offline)"
        )),
        None => rec.line(
            "anchor: none recorded, so the pack was never registered on a chain (a test fixture or an unsent pack)",
        ),
    }
    rec.line(format!(
        "pattern: {} defaulted tab(s) across {} owner accounts, {} microCCD unpaid",
        drp.defaults, drp.owner_accounts, drp.unpaid_micro_ccd
    ));
    for (i, s) in drp.subjects.iter().enumerate() {
        let guardians = s
            .guardians
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        rec.line(format!(
            "subjects[{i}]: {} credential(s); the first is {}, threshold {}, encrypted shares for guardians {}",
            s.credentials,
            s.kind,
            s.threshold.map_or("none".to_owned(), |t| t.to_string()),
            if guardians.is_empty() { "none".to_owned() } else { guardians }
        ));
    }
    rec.line("a real pack's shares are encrypted to the network's own Privacy Guardians: nobody here holds their keys, so the scene continues on local stand-ins");
    rec.line("stand-ins: subjects[0] is account 1, subjects[1] is account 2. The Authority's question: are they one person?");
    rec.line("court order from the guardians' jurisdiction: SIMULATED (none exists)");

    rec.section(format!(
        "5. {} of {} guardians decrypt (legal scenario 1: account to person)",
        ASKED.len(),
        GUARDIANS
    ));
    let asked: Vec<_> = ASKED
        .iter()
        .map(|g| world.guardian(*g))
        .collect::<anyhow::Result<_>>()?;
    let mut decrypt_all = |name: &str, d: &Deployed| -> anyhow::Result<Vec<IdCredPubShare>> {
        let mut shares = Vec::new();
        for g in &asked {
            let share = g.decrypt_id_cred_pub_share(&d.credential)?;
            rec.line(format!(
                "PG-{} decrypts its share of {name}'s idCredPub: {}",
                g.id(),
                short(&share.point)
            ));
            shares.push(share);
        }
        Ok(shares)
    };
    let shares_1 = decrypt_all("account 1", &account_1)?;
    let shares_2 = decrypt_all("account 2", &account_2)?;
    let shares_c = decrypt_all("the control account", &control)?;
    rec.line("PG-2 is not asked: two of three is the threshold");

    // Each credential carries the threshold it was created with, as the chain stores it.
    let threshold_of = |d: &Deployed| d.credential.values.threshold;
    let single = &shares_1[..1];
    let refusal = combine_id_cred_pub(threshold_of(&account_1), single).err();
    let forced = interpolate_id_cred_pub(single);
    let forced_record = world.idp.find(&forced).is_some();
    // With one point, interpolation returns that point: the guardian's share, not idCredPub.
    rec.line(format!(
        "PG-{}'s share alone: refused ({}). Interpolated anyway it gives {}, which matches {} identity record",
        ASKED[0],
        refusal.as_ref().map_or("not refused".to_owned(), ToString::to_string),
        short(&forced),
        if forced_record { "an" } else { "no" }
    ));

    let both = guardians_list(&ASKED);
    let revealed_1 = combine_id_cred_pub(threshold_of(&account_1), &shares_1)?;
    let revealed_2 = combine_id_cred_pub(threshold_of(&account_2), &shares_2)?;
    let revealed_c = combine_id_cred_pub(threshold_of(&control), &shares_c)?;
    rec.line(format!(
        "{both} combined, account 1: idCredPub {}",
        short(&revealed_1)
    ));
    rec.line(format!(
        "{both} combined, account 2: idCredPub {}: {}",
        short(&revealed_2),
        if revealed_2 == revealed_1 {
            "the same identity"
        } else {
            "a different identity"
        }
    ));
    rec.line(format!(
        "{both} combined, control: idCredPub {}: {}",
        short(&revealed_c),
        if revealed_c == revealed_1 {
            "the same identity"
        } else {
            "a different identity"
        }
    ));

    rec.section("6. The identity provider looks up idCredPub");
    rec.line("court order for the identity provider: SIMULATED (needed again if it sits in another jurisdiction)");
    let record = world
        .idp
        .find(&revealed_1)
        .ok_or_else(|| anyhow!("IP-0 has no record for the revealed idCredPub"))?;
    rec.line(format!(
        "IP-0 finds the identity record for {}: {} (synthetic)",
        short(&revealed_1),
        record.person.describe()
    ));
    rec.line("the record also holds the linking key, encrypted in shares to PG-1, PG-2 and PG-3");

    rec.section("7. The linking key finds every account of the identity");
    rec.line("court order for the linking key: SIMULATED");
    let started = Instant::now();
    let table = LinkingKeyTable::new(&world.global);
    rec.line(format!(
        "baby-step giant-step table, 2^16 entries: {:.1} s",
        started.elapsed().as_secs_f64()
    ));
    let mut key_shares = Vec::new();
    let mut seconds = Vec::new();
    for g in &asked {
        let started = Instant::now();
        let share = g.decrypt_linking_key_share(&record.record, &table)?;
        let took = started.elapsed().as_secs_f64();
        rec.line(format!(
            "PG-{} decrypts its linking-key share: 8 chunks of 32 bits, each a discrete logarithm: {took:.1} s",
            g.id()
        ));
        seconds.push((took * 10.0).round() / 10.0);
        key_shares.push(share);
    }
    let deployed = [
        ("account 1", &account_1),
        ("account 2", &account_2),
        ("the control account", &control),
    ];
    let finds = |cred_ids: &[ArCurve]| -> Vec<(&str, &Deployed)> {
        deployed
            .iter()
            .copied()
            .filter(|(_, d)| cred_ids.contains(&d.credential.values.cred_id))
            .collect()
    };

    let lone_key = interpolate_linking_key(&key_shares[..1]);
    let lone_ids: Vec<ArCurve> =
        linked_credentials(&world.global, &lone_key, record.record.max_accounts)
            .iter()
            .map(|l| l.cred_id)
            .collect();
    let single_linking_share_finds = finds(&lone_ids).len();
    let lone_refusal = combine_linking_key(record.record.threshold, &key_shares[..1]).err();
    rec.line(format!(
        "PG-{}'s linking-key share alone: refused ({}). Interpolated anyway, its credIds find {single_linking_share_finds} of the accounts",
        ASKED[0],
        lone_refusal.as_ref().map_or("not refused".to_owned(), ToString::to_string),
    ));

    let linking_key = combine_linking_key(record.record.threshold, &key_shares)?;
    rec.line(format!("{both} combined: the linking key (not printed)"));
    let linked = linked_credentials(&world.global, &linking_key, record.record.max_accounts);
    let linked_ids: Vec<ArCurve> = linked.iter().map(|l| l.cred_id).collect();
    let found = finds(&linked_ids);
    rec.line(format!(
        "credIds for counters 0 to {}: {} computed and matched against the accounts",
        record.record.max_accounts,
        linked.len()
    ));
    for l in &linked {
        if let Some((name, _)) = found
            .iter()
            .find(|(_, d)| d.credential.values.cred_id == l.cred_id)
        {
            rec.line(format!(
                "counter {}: credId {}, address {}: {name}",
                l.counter,
                short(&l.cred_id),
                l.address
            ));
        }
    }
    let unused = linked.len().saturating_sub(found.len());
    rec.line(format!(
        "the other {unused} counters: credIds of accounts this identity has not opened"
    ));
    let finds_control = found.iter().any(|(_, d)| d.address == control.address);
    rec.line(format!(
        "the control account: {}",
        if finds_control {
            "found (unexpected)"
        } else {
            "not among them"
        }
    ));

    let linking_key_finds: Vec<u8> = found
        .iter()
        .filter(|(_, d)| d.address != control.address)
        .map(|(_, d)| d.counter)
        .collect();
    let outcome = Outcome {
        same_identity: revealed_1 == revealed_2,
        provider_finds_person_a: revealed_1 == id_cred_pub_a,
        control_differs: revealed_c != revealed_1,
        single_share_refused: refusal.is_some(),
        single_share_matches_a_record: forced_record,
        linking_key_finds: linking_key_finds.clone(),
        linking_key_finds_control: finds_control,
        single_linking_share_finds,
    };

    rec.section("Result");
    rec.line(format!(
        "subjects[0] and subjects[1] (stand-ins: accounts 1 and 2): {}, idCredPub {}, the synthetic {}",
        if outcome.same_identity { "one identity" } else { "two identities" },
        short(&revealed_1),
        record.person.get("lastName").unwrap_or("person")
    ));
    rec.line(format!(
        "the linking key lists both accounts (counters {:?}) and not the control",
        linking_key_finds
    ));
    rec.line("one guardian alone could do neither");

    let account_json = |name: &str,
                        stands_in: Option<&str>,
                        d: &Deployed,
                        shares: &[IdCredPubShare],
                        revealed: &ArCurve| {
        json!({
            "name": name,
            "standsInFor": stands_in,
            "counter": d.counter,
            "address": d.address.to_string(),
            "credId": hex(&d.credential.values.cred_id),
            "decryptedShares": shares.iter().map(|s| json!({ "guardian": u32::from(s.guardian), "point": hex(&s.point) })).collect::<Vec<_>>(),
            "revealedIdCredPub": hex(revealed),
        })
    };
    let facts = json!({
        "guardians": [1, 2, 3],
        "threshold": THRESHOLD,
        "asked": ASKED,
        "identityProvider": 0,
        "maxAccounts": MAX_ACCOUNTS,
        "personA": { "attributes": attributes_json(&person_a.person), "idCredPub": hex(&id_cred_pub_a) },
        "personB": { "attributes": attributes_json(&person_b.person), "idCredPub": hex(&person_b.id_cred_pub(&world.global)) },
        "accounts": [
            account_json("account 1", Some("subjects[0]"), &account_1, &shares_1, &revealed_1),
            account_json("account 2", Some("subjects[1]"), &account_2, &shares_2, &revealed_2),
        ],
        "control": account_json("control (PERSON-B)", None, &control, &shares_c, &revealed_c),
        "singleShare": {
            "guardian": ASKED[0],
            "refused": refusal.map(|e| e.to_string()),
            "interpolated": hex(&forced),
            "matchesARecord": forced_record,
        },
        "linking": {
            "computed": linked.len(),
            "found": found.iter().map(|(name, d)| json!({ "name": name, "counter": d.counter, "address": d.address.to_string() })).collect::<Vec<_>>(),
            "singleShareFinds": single_linking_share_finds,
            "secondsPerShare": seconds,
        },
    });

    Ok(Scene {
        sections: recorder.finish(),
        statements,
        drp: drp_json(drp, &opts.drp_source),
        facts,
        outcome,
    })
}
