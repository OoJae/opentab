//! `pg-offline`: runs the LOCAL SIMULATION, prints its transcript as it goes and writes it as
//! JSON and Markdown. Offline: it reads one DRP-1 pack file and writes two files, nothing else.

use std::{
    fs::OpenOptions,
    io::Write,
    path::{Path, PathBuf},
    process::ExitCode,
    time::Duration,
};

use anyhow::{bail, Context};
use pg_offline::{
    drp::read_pack,
    scene::{self, SceneOptions},
    transcript::{self, JsonParts},
    LABEL,
};

const USAGE: &str = "usage: pg-offline [--drp <pack.json>] [--out <dir>] [--seed <label>] [--pace-ms <n>] [--no-files]

LOCAL SIMULATION of Privacy Guardian identity disclosure. Runs offline on keys it generates.
  --drp <pack.json>  the Authority's request, a DRP-1 pack (default: the test fixture,
                     sim/pg-offline/test/fixtures/drp-1.test-fixture.json)
  --out <dir>        where the JSON and Markdown transcripts go (default: sim/pg-offline/out)
  --seed <label>     derives every key and identity (default: \"default\")
  --pace-ms <n>      pause after each printed line, for a screen recording
  --no-files         print only

Exit 0 when the disclosure behaved as threshold disclosure must, 1 when it did not, 2 on bad usage.";

struct Args {
    drp: Option<PathBuf>,
    out: PathBuf,
    seed: String,
    pace: Duration,
    files: bool,
}

const MANIFEST_DIR: &str = env!("CARGO_MANIFEST_DIR");

fn parse_args(mut it: impl Iterator<Item = String>) -> anyhow::Result<Option<Args>> {
    let mut args = Args {
        drp: None,
        out: Path::new(MANIFEST_DIR).join("out"),
        seed: "default".to_owned(),
        pace: Duration::ZERO,
        files: true,
    };
    while let Some(flag) = it.next() {
        let mut value = |name: &str| it.next().with_context(|| format!("{name} needs a value"));
        match flag.as_str() {
            "--drp" => args.drp = Some(PathBuf::from(value("--drp")?)),
            "--out" => args.out = PathBuf::from(value("--out")?),
            "--seed" => args.seed = value("--seed")?,
            "--pace-ms" => {
                let ms: u64 = value("--pace-ms")?
                    .parse()
                    .context("--pace-ms takes milliseconds")?;
                args.pace = Duration::from_millis(ms.min(5_000));
            }
            "--no-files" => args.files = false,
            "-h" | "--help" => return Ok(None),
            other => bail!("unknown argument {other}"),
        }
    }
    Ok(Some(args))
}

/// Writes a new file; never replaces one.
fn write_new(path: &Path, content: &str) -> anyhow::Result<()> {
    let mut f = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .with_context(|| format!("cannot create {}", path.display()))?;
    f.write_all(content.as_bytes())?;
    Ok(())
}

fn run(args: Args) -> anyhow::Result<bool> {
    let default_pack = Path::new(MANIFEST_DIR).join("test/fixtures/drp-1.test-fixture.json");
    let (pack_path, source) = match &args.drp {
        None => (
            default_pack,
            "sim/pg-offline/test/fixtures/drp-1.test-fixture.json".to_owned(),
        ),
        // Only the file name: a path can carry a home directory into a transcript.
        Some(p) => (
            p.clone(),
            p.file_name()
                .map_or("(pack)".to_owned(), |n| n.to_string_lossy().into_owned()),
        ),
    };
    let drp = read_pack(&pack_path)?;
    let at = chrono::Utc::now();
    let opts = SceneOptions {
        seed: args.seed.clone(),
        drp,
        drp_source: source,
        at,
    };
    let pace = args.pace;
    let scene = scene::run(&opts, |line| {
        println!("{line}");
        if !pace.is_zero() {
            std::thread::sleep(pace);
        }
    })?;
    let ok = scene.outcome.as_expected();
    println!(
        "[{LABEL}] == outcome: {}",
        if ok {
            "as threshold disclosure must behave"
        } else {
            "NOT as expected"
        }
    );

    if args.files {
        std::fs::create_dir_all(&args.out)
            .with_context(|| format!("cannot create {}", args.out.display()))?;
        let stem = transcript::file_stem(&at);
        let json = transcript::json(JsonParts {
            at: &at,
            seed: &args.seed,
            sections: &scene.sections,
            statements: &scene.statements,
            drp: scene.drp.clone(),
            facts: scene.facts.clone(),
            outcome: serde_json::to_value(&scene.outcome)?,
        });
        let json_path = args.out.join(format!("{stem}.json"));
        write_new(
            &json_path,
            &format!("{}\n", serde_json::to_string_pretty(&json)?),
        )?;
        let md_path = args.out.join(format!("{stem}.md"));
        write_new(&md_path, &transcript::markdown(&at, &scene.sections))?;
        println!("[{LABEL}] wrote {}", json_path.display());
        println!("[{LABEL}] wrote {}", md_path.display());
    }
    Ok(ok)
}

fn main() -> ExitCode {
    let args = match parse_args(std::env::args().skip(1)) {
        Ok(Some(args)) => args,
        Ok(None) => {
            println!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        Err(e) => {
            eprintln!("[{LABEL}] {e:#}\n\n{USAGE}");
            return ExitCode::from(2);
        }
    };
    match run(args) {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::from(1),
        Err(e) => {
            eprintln!("[{LABEL}] error: {e:#}");
            ExitCode::from(1)
        }
    }
}
