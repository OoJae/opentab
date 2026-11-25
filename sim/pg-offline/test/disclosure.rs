//! LOCAL SIMULATION: threshold disclosure on locally generated keys. Two of three guardians
//! reveal idCredPub and the linking key; one cannot; the revealed idCredPub is the same for both
//! accounts of one identity and differs for another identity; foreign keys reveal nothing.

use concordium_base::id::{constants::ArCurve, secret_sharing::Threshold, types::ArIdentity};
use pg_offline::{
    disclosure::{
        check_threshold, combine_id_cred_pub, combine_linking_key, interpolate_id_cred_pub,
        interpolate_linking_key, linked_credentials, DisclosureError, LinkingKeyTable,
    },
    scene::rng_for,
    world::{Deployed, Holder, Person, World, MAX_ACCOUNTS},
};

const PAIRS: [[u32; 2]; 3] = [[1, 2], [1, 3], [2, 3]];

struct Fixture {
    world: World,
    a: Holder,
    a0: Deployed,
    a1: Deployed,
    b: Holder,
    b0: Deployed,
}

/// One world: guardians 1, 2, 3 (threshold 2), PERSON-A with two accounts, PERSON-B with one.
fn fixture(seed: &str) -> Fixture {
    let mut rng = rng_for(seed);
    let mut world = World::new(3, &mut rng).unwrap();
    let mut a = world
        .issue_identity(Person::synthetic("A"), 2, &mut rng)
        .unwrap();
    let a0 = world.deploy_credential(&mut a, &mut rng).unwrap();
    let a1 = world.deploy_credential(&mut a, &mut rng).unwrap();
    let mut b = world
        .issue_identity(Person::synthetic("B"), 2, &mut rng)
        .unwrap();
    let b0 = world.deploy_credential(&mut b, &mut rng).unwrap();
    Fixture {
        world,
        a,
        a0,
        a1,
        b,
        b0,
    }
}

fn threshold() -> Threshold {
    Threshold::try_new(2).unwrap()
}

fn id(n: u32) -> ArIdentity {
    ArIdentity::try_from(n).unwrap()
}

/// What the guardians `ids` reveal for `credential` together.
fn reveal(f: &Fixture, credential: &Deployed, ids: &[u32]) -> Result<ArCurve, DisclosureError> {
    let shares: Vec<_> = ids
        .iter()
        .map(|g| {
            f.world
                .guardian(*g)
                .unwrap()
                .decrypt_id_cred_pub_share(&credential.credential)
                .unwrap()
        })
        .collect();
    combine_id_cred_pub(threshold(), &shares)
}

#[test]
fn every_two_of_three_guardians_reveal_id_cred_pub() {
    let f = fixture("test: two of three");
    let truth = f.a.id_cred_pub(&f.world.global);
    for pair in PAIRS {
        assert_eq!(
            reveal(&f, &f.a0, &pair).unwrap(),
            truth,
            "guardians {pair:?}, account 1"
        );
        assert_eq!(
            reveal(&f, &f.a1, &pair).unwrap(),
            truth,
            "guardians {pair:?}, account 2"
        );
    }
    // All three agree too (any threshold-sized subset of a consistent sharing does).
    assert_eq!(reveal(&f, &f.a0, &[1, 2, 3]).unwrap(), truth);
}

#[test]
fn one_of_three_guardians_cannot_reveal_id_cred_pub() {
    let f = fixture("test: one of three");
    let truth = f.a.id_cred_pub(&f.world.global);
    for g in 1..=3 {
        assert_eq!(
            reveal(&f, &f.a0, &[g]),
            Err(DisclosureError::BelowThreshold { have: 1, need: 2 }),
            "guardian {g}"
        );
        // Not just a refusal: one share interpolated on its own is that guardian's point, which is
        // not idCredPub and matches no record at the identity provider.
        let share = f
            .world
            .guardian(g)
            .unwrap()
            .decrypt_id_cred_pub_share(&f.a0.credential)
            .unwrap();
        let alone = interpolate_id_cred_pub(&[share]);
        assert_ne!(alone, truth, "guardian {g}");
        assert!(f.world.idp.find(&alone).is_none(), "guardian {g}");
    }
    // The same guardian twice is not two guardians: refused, even beside a second guardian,
    // because interpolating a repeated share gives a wrong value.
    assert_eq!(
        reveal(&f, &f.a0, &[1, 1]),
        Err(DisclosureError::DuplicateGuardian(id(1)))
    );
    assert_eq!(
        reveal(&f, &f.a0, &[1, 1, 3]),
        Err(DisclosureError::DuplicateGuardian(id(1)))
    );
    let share = |g: u32| {
        f.world
            .guardian(g)
            .unwrap()
            .decrypt_id_cred_pub_share(&f.a0.credential)
            .unwrap()
    };
    assert_ne!(
        interpolate_id_cred_pub(&[share(1), share(1), share(3)]),
        truth
    );
    assert_eq!(
        check_threshold(threshold(), []),
        Err(DisclosureError::BelowThreshold { have: 0, need: 2 })
    );
}

#[test]
fn the_revealed_id_cred_pub_matches_both_credentials_and_the_record() {
    let f = fixture("test: both credentials");
    // On chain the two accounts look unrelated.
    assert_ne!(
        f.a0.credential.values.cred_id,
        f.a1.credential.values.cred_id
    );
    assert_ne!(f.a0.address, f.a1.address);
    let g1 = id(1);
    assert_ne!(
        concordium_base::common::to_bytes(
            &f.a0.credential.values.ar_data[&g1].enc_id_cred_pub_share
        ),
        concordium_base::common::to_bytes(
            &f.a1.credential.values.ar_data[&g1].enc_id_cred_pub_share
        )
    );
    // Disclosed, they are one identity, the one the identity provider issued to PERSON-A.
    let revealed_0 = reveal(&f, &f.a0, &[1, 3]).unwrap();
    let revealed_1 = reveal(&f, &f.a1, &[1, 3]).unwrap();
    assert_eq!(revealed_0, revealed_1);
    let record = f
        .world
        .idp
        .find(&revealed_0)
        .expect("the provider finds a record");
    assert_eq!(record.person, Person::synthetic("A"));
    assert_eq!(record.record.id_cred_pub, revealed_0);
    assert_eq!(u8::from(record.record.threshold), 2);
    assert_eq!(record.record.max_accounts, MAX_ACCOUNTS);
}

#[test]
fn a_credential_of_another_identity_does_not_match() {
    let f = fixture("test: another identity");
    let a = reveal(&f, &f.a0, &[1, 3]).unwrap();
    let b = reveal(&f, &f.b0, &[1, 3]).unwrap();
    assert_ne!(a, b);
    assert_eq!(b, f.b.id_cred_pub(&f.world.global));
    assert_eq!(f.world.idp.find(&b).unwrap().person, Person::synthetic("B"));
    // Shares from different credentials do not combine into either identity.
    let s_a = f
        .world
        .guardian(1)
        .unwrap()
        .decrypt_id_cred_pub_share(&f.a0.credential)
        .unwrap();
    let s_b = f
        .world
        .guardian(3)
        .unwrap()
        .decrypt_id_cred_pub_share(&f.b0.credential)
        .unwrap();
    let mixed = combine_id_cred_pub(threshold(), &[s_a, s_b]).unwrap();
    assert!(f.world.idp.find(&mixed).is_none());
}

#[test]
fn guardian_keys_from_another_network_reveal_nothing() {
    // The situation with a real testnet credential: its shares are encrypted to other guardians'
    // keys. Guardians with the same identities 1, 2, 3 but their own keys decrypt noise.
    let f = fixture("test: home network");
    let other = World::new(3, &mut rng_for("test: another network")).unwrap();
    let shares: Vec<_> = [1, 3]
        .iter()
        .map(|g| {
            other
                .guardian(*g)
                .unwrap()
                .decrypt_id_cred_pub_share(&f.a0.credential)
                .unwrap()
        })
        .collect();
    let revealed = combine_id_cred_pub(threshold(), &shares).unwrap();
    assert_ne!(revealed, f.a.id_cred_pub(&f.world.global));
    assert!(f.world.idp.find(&revealed).is_none());
}

#[test]
fn the_linking_key_needs_two_of_three_and_finds_exactly_that_identitys_accounts() {
    let f = fixture("test: linking key");
    let record = &f
        .world
        .idp
        .find(&f.a.id_cred_pub(&f.world.global))
        .unwrap()
        .record;
    let table = LinkingKeyTable::new(&f.world.global);
    let shares: Vec<_> = [1, 2, 3]
        .iter()
        .map(|g| {
            f.world
                .guardian(*g)
                .unwrap()
                .decrypt_linking_key_share(record, &table)
                .unwrap()
        })
        .collect();
    let a_ids = [
        f.a0.credential.values.cred_id,
        f.a1.credential.values.cred_id,
    ];
    let b_id = f.b0.credential.values.cred_id;

    for pair in [[0, 1], [0, 2], [1, 2]] {
        let two = [shares[pair[0]].clone(), shares[pair[1]].clone()];
        let key = combine_linking_key(record.threshold, &two).unwrap();
        let linked = linked_credentials(&f.world.global, &key, record.max_accounts);
        assert_eq!(linked.len(), usize::from(MAX_ACCOUNTS) + 1);
        let counters: Vec<u8> = linked
            .iter()
            .filter(|l| a_ids.contains(&l.cred_id))
            .map(|l| l.counter)
            .collect();
        assert_eq!(counters, [0, 1], "shares {pair:?}");
        assert_eq!(linked[0].address, f.a0.address);
        assert_eq!(linked[1].address, f.a1.address);
        assert!(linked.iter().all(|l| l.cred_id != b_id), "shares {pair:?}");
    }

    for (i, share) in shares.iter().enumerate() {
        let one = [share.clone()];
        assert!(matches!(
            combine_linking_key(record.threshold, &one),
            Err(DisclosureError::BelowThreshold { have: 1, need: 2 })
        ));
        let lone = interpolate_linking_key(&one);
        let linked = linked_credentials(&f.world.global, &lone, record.max_accounts);
        assert!(
            linked
                .iter()
                .all(|l| !a_ids.contains(&l.cred_id) && l.cred_id != b_id),
            "share {i} alone finds an account"
        );
    }
}

#[test]
fn the_seed_fixes_keys_identities_and_credential_ids() {
    let x = fixture("test: determinism");
    let y = fixture("test: determinism");
    assert_eq!(
        x.a.id_cred_pub(&x.world.global),
        y.a.id_cred_pub(&y.world.global)
    );
    assert_eq!(
        x.a0.credential.values.cred_id,
        y.a0.credential.values.cred_id
    );
    assert_eq!(x.a1.address, y.a1.address);
    assert_eq!(x.b0.address, y.b0.address);
    let z = fixture("test: another seed");
    assert_ne!(
        x.a.id_cred_pub(&x.world.global),
        z.a.id_cred_pub(&z.world.global)
    );
}
