//! The transcript: printed line by line as the scene runs, then written as JSON and Markdown.
//! Every printed line, every Markdown line and both file names carry the label, so no excerpt,
//! screenshot or copied file can lose it.

use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{json, Value};

pub const LABEL: &str = "LOCAL SIMULATION";
/// The label in file names (no space).
pub const FILE_LABEL: &str = "LOCAL-SIMULATION";
pub const FORMAT: &str = "opentab/pg-offline-transcript/v1";

#[derive(Clone, Debug, Default)]
pub struct Section {
    pub title: String,
    pub lines: Vec<String>,
}

/// Collects the transcript and hands each printed line to `emit` as it is produced, so a long
/// step (the linking key's discrete logarithms) shows as a pause in the output, not at the end.
pub struct Recorder<'a> {
    sections: Vec<Section>,
    emit: Box<dyn FnMut(&str) + 'a>,
}

impl<'a> Recorder<'a> {
    pub fn new(emit: impl FnMut(&str) + 'a) -> Recorder<'a> {
        Recorder {
            sections: Vec::new(),
            emit: Box::new(emit),
        }
    }

    pub fn section(&mut self, title: impl Into<String>) {
        let section = Section {
            title: title.into(),
            lines: Vec::new(),
        };
        (self.emit)(&section_line(&section.title));
        self.sections.push(section);
    }

    pub fn line(&mut self, text: impl Into<String>) {
        let text = text.into();
        (self.emit)(&body_line(&text));
        match self.sections.last_mut() {
            Some(s) => s.lines.push(text),
            None => self.sections.push(Section {
                title: String::new(),
                lines: vec![text],
            }),
        }
    }

    pub fn finish(self) -> Vec<Section> {
        self.sections
    }
}

pub fn section_line(title: &str) -> String {
    format!("[{LABEL}] == {title}")
}

pub fn body_line(text: &str) -> String {
    format!("[{LABEL}]    {text}")
}

/// The printed form of the whole transcript.
pub fn text_lines(sections: &[Section]) -> Vec<String> {
    let mut out = Vec::new();
    for s in sections {
        if !s.title.is_empty() {
            out.push(section_line(&s.title));
        }
        out.extend(s.lines.iter().map(|l| body_line(l)));
    }
    out
}

/// `LOCAL-SIMULATION-pg-offline-2026-11-25-233000Z`, the e2e/runs time format.
pub fn file_stem(at: &DateTime<Utc>) -> String {
    format!("{FILE_LABEL}-pg-offline-{}", at.format("%Y-%m-%d-%H%M%SZ"))
}

pub fn iso(at: &DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Secs, true)
}

/// What the transcript states up front, also kept as lists in the JSON.
#[derive(Clone, Debug, Default)]
pub struct Statements {
    pub simulated: Vec<String>,
    pub real: Vec<String>,
    pub not_done: Vec<String>,
}

/// Markdown: every non-blank line carries the label. The statements are the transcript's first
/// section, so they are not repeated.
pub fn markdown(at: &DateTime<Utc>, sections: &[Section]) -> String {
    let mut md = Vec::new();
    md.push(format!(
        "# {LABEL}: Privacy Guardian identity disclosure (sim/pg-offline)"
    ));
    md.push(String::new());
    md.push(format!(
        "> **{LABEL}.** Generated {} by `sim/pg-offline` on one machine, with keys it generated. No real identity was disclosed, no real credential was decrypted and nothing was sent to any chain.",
        iso(at)
    ));
    for s in sections {
        md.push(String::new());
        md.push(format!("## {LABEL}: {}", s.title));
        md.push(String::new());
        md.extend(
            s.lines
                .iter()
                .map(|l| format!("- {LABEL}: {}", markdown_escape(l))),
        );
    }
    md.push(String::new());
    md.join("\n")
}

/// Keeps `*`, `_` and backticks in the transcript literal.
fn markdown_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if matches!(c, '*' | '_' | '`' | '<' | '>' | '[' | ']') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

pub struct JsonParts<'a> {
    pub at: &'a DateTime<Utc>,
    pub seed: &'a str,
    pub sections: &'a [Section],
    pub statements: &'a Statements,
    pub drp: Value,
    pub facts: Value,
    pub outcome: Value,
}

pub fn json(p: JsonParts<'_>) -> Value {
    json!({
        "label": LABEL,
        "format": FORMAT,
        "generatedAt": iso(p.at),
        "generatedBy": "sim/pg-offline (cargo run --release); concordium_base 11.0.0",
        "seed": p.seed,
        "simulated": p.statements.simulated,
        "real": p.statements.real,
        "notDone": p.statements.not_done,
        "drp": p.drp,
        "facts": p.facts,
        "outcome": p.outcome,
        "transcript": text_lines(p.sections),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn file_names_carry_the_label_and_the_time() {
        let at = Utc.with_ymd_and_hms(2026, 11, 25, 23, 30, 5).unwrap();
        assert_eq!(
            file_stem(&at),
            "LOCAL-SIMULATION-pg-offline-2026-11-25-233005Z"
        );
        assert_eq!(iso(&at), "2026-11-25T23:30:05Z");
    }

    #[test]
    fn every_rendered_line_carries_the_label() {
        let at = Utc.with_ymd_and_hms(2026, 11, 25, 0, 0, 0).unwrap();
        let sections = vec![
            Section {
                title: String::new(),
                lines: vec!["before any section".to_owned()],
            },
            Section {
                title: "1. Step".to_owned(),
                lines: vec!["a *b* `c` <d> [e]".to_owned()],
            },
        ];
        for line in text_lines(&sections) {
            assert!(line.starts_with("[LOCAL SIMULATION] "), "{line}");
        }
        let md = markdown(&at, &sections);
        for line in md.lines().filter(|l| !l.trim().is_empty()) {
            assert!(line.contains(LABEL), "{line}");
        }
        assert!(md.contains(r"a \*b\* \`c\` \<d\> \[e\]"));
    }

    #[test]
    fn the_recorder_emits_as_it_records() {
        let mut emitted = Vec::new();
        let mut rec = Recorder::new(|l: &str| emitted.push(l.to_owned()));
        rec.line("first");
        rec.section("S");
        rec.line("second");
        let sections = rec.finish();
        assert_eq!(text_lines(&sections), emitted);
        assert_eq!(
            emitted,
            [
                "[LOCAL SIMULATION]    first",
                "[LOCAL SIMULATION] == S",
                "[LOCAL SIMULATION]    second"
            ]
        );
    }
}
