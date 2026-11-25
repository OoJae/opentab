//! LOCAL SIMULATION: the `pg-offline` command end to end on the DRP-1 test fixture. The scene
//! behaves as threshold disclosure must, every printed and Markdown line carries the label, the
//! file names carry it, and no value of the pack's subjects reaches the transcript.

use std::{
    path::{Path, PathBuf},
    process::{Command, Output},
};

use pg_offline::{
    drp::{parse_pack, read_pack, TESTNET_CAIP2},
    scene::{self, Outcome, SceneOptions},
    transcript::{self, LABEL},
};
use serde_json::Value;

const FIXTURE: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/test/fixtures/drp-1.test-fixture.json"
);

fn scratch(name: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir =
        std::env::temp_dir().join(format!("pg-offline-{name}-{}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn pg_offline(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_pg-offline"))
        .args(args)
        .output()
        .unwrap()
}

/// Values of the pack's subjects that must never be copied into a transcript.
fn subject_values(pack: &Value) -> Vec<String> {
    let mut out = Vec::new();
    for s in pack["subjects"].as_array().unwrap() {
        out.push(s["owner"].as_str().unwrap().to_owned());
        for c in s["credentials"].as_array().unwrap() {
            out.push(c["credId"].as_str().unwrap().to_owned());
            for a in c["arData"].as_array().unwrap() {
                out.push(a["encIdCredPubShare"].as_str().unwrap().to_owned());
            }
        }
    }
    out
}

#[test]
fn the_fixture_reads_as_a_two_subject_testnet_request_without_anchor() {
    let drp = read_pack(Path::new(FIXTURE)).unwrap();
    assert_eq!(drp.network, TESTNET_CAIP2);
    assert_eq!(drp.anchor_tx, None);
    assert!(drp.ready_for_authority);
    assert_eq!(drp.owner_accounts, 2);
    assert_eq!(drp.subjects.len(), 2);
    for s in &drp.subjects {
        assert_eq!(
            (s.kind.as_str(), s.threshold, s.guardians.as_slice()),
            ("normal", Some(2), &[1, 2, 3][..])
        );
    }
}

#[test]
fn a_pack_with_a_wrong_payload_or_format_is_refused() {
    let text = std::fs::read_to_string(FIXTURE).unwrap();
    let mut pack: Value = serde_json::from_str(&text).unwrap();
    pack["integrity"]["anchor"]["payload"] = Value::String(format!(
        "{}00",
        &pack["integrity"]["anchor"]["payload"].as_str().unwrap()[..74]
    ));
    assert!(parse_pack(pack.to_string().as_bytes()).is_err());
    let mut pack: Value = serde_json::from_str(&text).unwrap();
    pack["format"] = Value::String("DRP-2".to_owned());
    assert!(parse_pack(pack.to_string().as_bytes()).is_err());
    assert!(parse_pack(b"not json").is_err());
}

#[test]
fn the_scene_refuses_a_pack_with_one_subject() {
    let mut pack: Value = serde_json::from_str(&std::fs::read_to_string(FIXTURE).unwrap()).unwrap();
    pack["subjects"].as_array_mut().unwrap().truncate(1);
    let opts = SceneOptions {
        seed: "test".to_owned(),
        drp: parse_pack(pack.to_string().as_bytes()).unwrap(),
        drp_source: "one-subject.json".to_owned(),
        at: chrono::Utc::now(),
    };
    let err = scene::run(&opts, |_| {}).err().expect("refused");
    assert!(
        err.to_string().contains("at least two owner accounts"),
        "{err}"
    );
}

#[test]
fn the_command_runs_the_scene_labels_everything_and_writes_both_files() {
    let out = scratch("cli");
    // The scratch directory stands in for a home directory: the output is meant to be recorded,
    // so the paths it prints must not show it.
    let home = out.parent().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_pg-offline"))
        .args(["--out", out.to_str().unwrap(), "--seed", "test: cli"])
        .env("HOME", home)
        .output()
        .unwrap();
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(
        output.status.success(),
        "{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    for line in stdout.lines() {
        assert!(line.contains(LABEL), "unlabelled line: {line}");
    }
    assert!(
        !stdout.contains(home.to_str().unwrap()),
        "the output shows the home directory"
    );
    let dir_name = out.file_name().unwrap().to_str().unwrap();
    assert_eq!(
        stdout
            .lines()
            .filter(|l| l.contains(&format!("wrote ~/{dir_name}/LOCAL-SIMULATION-pg-offline-")))
            .count(),
        2,
        "{stdout}"
    );
    assert!(stdout.contains("PG-1 + PG-3 combined, account 2: idCredPub"));
    assert!(stdout.contains("the same identity"));
    assert!(stdout.contains("a different identity"));
    // The fixture names testnet but was built from a fake chain: the output reports the field,
    // and that the pack has no anchor, without saying it is on testnet.
    assert!(stdout.contains("DRP-1, network field testnet,"), "{stdout}");
    assert!(stdout.contains("anchor: none recorded"), "{stdout}");
    assert!(!stdout.contains("on testnet"), "{stdout}");

    let mut files: Vec<_> = std::fs::read_dir(&out)
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    files.sort();
    assert_eq!(files.len(), 2);
    for f in &files {
        let name = f.file_name().unwrap().to_str().unwrap();
        assert!(name.starts_with("LOCAL-SIMULATION-pg-offline-"), "{name}");
    }
    let json: Value = serde_json::from_str(&std::fs::read_to_string(&files[0]).unwrap()).unwrap();
    let md = std::fs::read_to_string(&files[1]).unwrap();
    assert!(files[0].extension().unwrap() == "json" && files[1].extension().unwrap() == "md");

    assert_eq!(json["label"], LABEL);
    assert_eq!(json["format"], transcript::FORMAT);
    let outcome: Outcome = serde_json::from_value(json["outcome"].clone()).unwrap();
    assert!(outcome.as_expected(), "{outcome:?}");
    assert_eq!(json["drp"]["anchorTx"], Value::Null);
    assert_eq!(json["drp"]["anchorChecked"], false);
    for list in ["simulated", "real", "notDone"] {
        assert!(!json[list].as_array().unwrap().is_empty(), "{list}");
    }
    assert!(stdout.contains("not done: no real credential was decrypted"));
    for line in json["transcript"].as_array().unwrap() {
        assert!(line.as_str().unwrap().contains(LABEL));
    }
    for line in md.lines().filter(|l| !l.trim().is_empty()) {
        assert!(line.contains(LABEL), "unlabelled Markdown line: {line}");
    }

    // services/drp's own log rule: no account, credential id or encrypted share of the pack.
    let pack: Value = serde_json::from_str(&std::fs::read_to_string(FIXTURE).unwrap()).unwrap();
    let written = format!("{stdout}{json}{md}");
    for v in subject_values(&pack) {
        assert!(!written.contains(&v), "the transcript copies a pack value");
    }
    std::fs::remove_dir_all(&out).unwrap();
}

#[test]
fn bad_usage_exits_2_and_a_missing_pack_exits_1() {
    assert_eq!(pg_offline(&["--bogus"]).status.code(), Some(2));
    assert_eq!(pg_offline(&["--seed"]).status.code(), Some(2));
    let missing = pg_offline(&["--drp", "/nonexistent/pack.json", "--no-files"]);
    assert_eq!(missing.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&missing.stderr).contains(LABEL));
}
