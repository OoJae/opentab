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
  /** Nested reports (a demo bundle's items, a tab's settlements). */
  readonly children: readonly Report[];
}

/** Accumulates checks for one subject. */
export class ReportBuilder {
  readonly #subject: string;
  readonly #checks: Check[] = [];
  readonly #facts: Record<string, string> = {};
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

/** Human-readable text, indented for nested reports. */
export function renderReport(r: Report, indent = ''): string {
  const lines = [`${indent}${verdict(r)} ${r.subject}`];
  for (const c of r.checks) lines.push(`${indent}  ${c.ok ? 'ok  ' : c.waiting === true ? 'WAIT' : 'FAIL'} ${c.name}${c.detail === '' ? '' : `: ${c.detail}`}`);
  for (const [k, v] of Object.entries(r.facts)) lines.push(`${indent}  ·    ${k}: ${v}`);
  for (const child of r.children) lines.push(renderReport(child, `${indent}  `));
  return lines.join('\n');
}

/** JSON with bigint-safe values. */
export function reportJson(r: Report): string {
  return JSON.stringify(r, null, 2);
}
