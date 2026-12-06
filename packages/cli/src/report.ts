/**
 * Verification reports: a list of named checks, each passed or failed with a detail, plus facts
 * (decoded values a reader may want). Rendered as text for people and as JSON for machines.
 */

export interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
  /**
   * Not passed yet, and not failed either: the run waits for someone to act (`init` waiting for a
   * signature or for hosting, exit code 3). `ok` stays false, so a script that reads `ok` does not
   * take a waiting run for a finished one.
   */
  readonly waiting?: true;
}

export interface Report {
  /** What was verified, e.g. `settlement 9f…`. */
  readonly subject: string;
  readonly ok: boolean;
  readonly checks: readonly Check[];
  readonly facts: Readonly<Record<string, string>>;
  /**
   * The facts whose value is several lines the CLI wrote itself (`gate up`'s env file and docker
   * line), printed with their line breaks; absent when there are none. Every other fact prints on
   * one line, its line breaks escaped like any control character.
   */
  readonly blocks?: readonly string[];
  /** Nested reports (a demo bundle's items, a tab's settlements). */
  readonly children: readonly Report[];
}

/** Accumulates checks for one subject. */
export class ReportBuilder {
  readonly #subject: string;
  readonly #checks: Check[] = [];
  readonly #facts: Record<string, string> = {};
  readonly #blocks: string[] = [];
  readonly #children: Report[] = [];

  constructor(subject: string) {
    this.#subject = subject;
  }

  /** Records a check; returns `ok` so callers can stop early. */
  check(name: string, ok: boolean, detail = ''): boolean {
    this.#checks.push({ name, ok, detail });
    return ok;
  }

  /** Records a step that waits for someone to act (see {@link Check.waiting}). */
  wait(name: string, detail = ''): void {
    this.#checks.push({ name, ok: false, detail, waiting: true });
  }

  fact(name: string, value: string | bigint | number | boolean | null): void {
    this.#facts[name] = value === null ? 'none' : String(value);
    const block = this.#blocks.indexOf(name);
    if (block >= 0) this.#blocks.splice(block, 1);
  }

  /**
   * A fact of several lines that the CLI wrote itself, such as a file to save: printed with its line
   * breaks ({@link Report.blocks}). Never for text from a bundle, the chain or a remote answer.
   */
  block(name: string, value: string): void {
    this.#facts[name] = value;
    if (!this.#blocks.includes(name)) this.#blocks.push(name);
  }

  child(report: Report): void {
    this.#children.push(report);
  }

  get failed(): boolean {
    return this.#checks.some((c) => !c.ok) || this.#children.some((c) => !c.ok);
  }

  build(): Report {
    return {
      subject: this.#subject,
      ok: this.#checks.length + this.#children.length > 0 && !this.failed,
      checks: [...this.#checks],
      facts: { ...this.#facts },
      ...(this.#blocks.length === 0 ? {} : { blocks: [...this.#blocks] }),
      children: [...this.#children],
    };
  }
}

/** A report for a subject that could not be checked at all (`error` becomes its one failed check). */
export function errorReport(subject: string, error: string): Report {
  return { subject, ok: false, checks: [{ name: 'verifiable', ok: false, detail: error }], facts: {}, children: [] };
}

/** WAIT when nothing failed but something waits; PASS and FAIL otherwise. */
function verdict(r: Report): 'PASS' | 'FAIL' | 'WAIT' {
  if (r.ok) return 'PASS';
  const waits = r.checks.some((c) => c.waiting === true);
  return waits && r.checks.every((c) => c.ok || c.waiting === true) && r.children.every((c) => c.ok) ? 'WAIT' : 'FAIL';
}

/**
 * Characters a terminal acts on instead of showing: C0 controls (a newline, a carriage return, the
 * escape that starts a colour or cursor move), DEL, C1 controls, the line and paragraph separators,
 * and the bidirectional marks, embeddings, overrides and isolates that reorder what is shown.
 */
export const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;

/** `text` with every {@link UNPRINTABLE} character but the kept ones written as a `\uXXXX` escape. */
export function printable(text: string, keep = ''): string {
  return text.replace(UNPRINTABLE, (ch) => (keep.includes(ch) ? ch : `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`));
}

/**
 * Human-readable text, indented for nested reports. Subjects, check names, details and facts come
 * from bundles, the chain and remote answers too, so nothing in them reaches the terminal as a
 * control: each prints on its own line, escaped (`\u001b`). Only a block ({@link Report.blocks}, a
 * fact the CLI wrote itself, such as `gate up`'s env file) keeps its line breaks, and only those.
 */
export function renderReport(r: Report, indent = ''): string {
  const lines = [`${indent}${verdict(r)} ${printable(r.subject)}`];
  for (const c of r.checks) lines.push(`${indent}  ${c.ok ? 'ok  ' : c.waiting === true ? 'WAIT' : 'FAIL'} ${printable(c.name)}${c.detail === '' ? '' : `: ${printable(c.detail)}`}`);
  for (const [k, v] of Object.entries(r.facts)) lines.push(`${indent}  ·    ${printable(k)}: ${printable(v, r.blocks?.includes(k) === true ? '\n' : '')}`);
  for (const child of r.children) lines.push(renderReport(child, `${indent}  `));
  return lines.join('\n');
}

/** JSON with bigint-safe values. */
export function reportJson(r: Report): string {
  return JSON.stringify(r, null, 2);
}
