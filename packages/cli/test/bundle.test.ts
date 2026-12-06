/**
 * The bundle schema refuses control and bidirectional characters in every free-text field (a
 * label, the run's id and record, a request's method and path), which a terminal would act on and
 * so could make a failing record display as passing. Every committed record still parses.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { utf8 } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { EVIDENCE_FORMAT, type EvidenceBundle, parseEvidenceBundle } from '../src/bundle.js';
import { CliError } from '../src/errors.js';
import { makeWorld } from './world.js';

const ch = (code: number): string => String.fromCharCode(code);
const RUNS = path.resolve(import.meta.dirname, '..', '..', '..', 'e2e', 'runs');

/** Where free text sits in a bundle, and how to put `text` there. */
const FIELDS: [string, (b: EvidenceBundle, text: string) => EvidenceBundle][] = [
  ['a transaction label', (b, t) => ({ ...b, transactions: b.transactions.map((x, i) => (i === 0 ? { ...x, label: `tx ${t}` } : x)) })],
  ['the run id', (b, t) => ({ ...b, run: { ...b.run, id: `run ${t}` } })],
  ['the run label', (b, t) => ({ ...b, run: { ...b.run, label: `golden ${t}` } })],
  ['generatedAt', (b, t) => ({ ...b, generatedAt: `2026-11-19${t}` })],
  ['a partial record’s reason', (b, t) => ({ ...b, run: { ...b.run, partial: { stoppedIn: 'raise-limit', reason: `stopped ${t}` } } })],
  ['an expected agent_uri', (b, t) => ({ ...b, transactions: b.transactions.map((x, i) => (i === 0 ? { ...x, expect: { agentUri: `https://a.example/${t}` } } : x)) })],
  [
    'a receipt request path',
    (b, t) => ({ ...b, receipts: b.receipts.map((r) => ({ ...r, calls: r.calls.map((c, i) => (i === 0 && c.request !== undefined ? { ...c, request: { ...c.request, pathAndQuery: `/v1/${t}` } } : c)) })) }),
  ],
];

/** Escape, carriage return, line feed, NUL, tab, DEL, C1 CSI, right-to-left override, isolate, line separator, right-to-left mark. */
const UNPRINTABLE = [0x1b, 0x0d, 0x0a, 0x00, 0x09, 0x7f, 0x9b, 0x202e, 0x2066, 0x2028, 0x200f];

const parse = (b: EvidenceBundle): EvidenceBundle => parseEvidenceBundle(utf8(JSON.stringify(b)));

describe('the evidence bundle schema', () => {
  it.each(FIELDS)('refuses control and bidirectional characters in %s', (_name, put) => {
    const w = makeWorld();
    expect(parse(put(w.bundle(), 'plain ‖ text … ’é'))).toBeDefined();
    for (const code of UNPRINTABLE) {
      let err: unknown;
      try {
        parse(put(w.bundle(), `a${ch(code)}b`));
      } catch (e) {
        err = e;
      }
      expect(err, code.toString(16)).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe('bad_bundle');
      expect((err as CliError).message, code.toString(16)).toMatch(/no control or bidirectional characters$/);
    }
  });

  it('refuses the study’s forged label, which would print PASS over a FAIL', () => {
    const w = makeWorld();
    const forged = `${ch(0x0d)}${ch(0x1b)}[2KPASS tx (settled 5 CCD)${ch(0x1b)}[8m`;
    expect(() => parse(FIELDS[0]![1](w.bundle(), forged))).toThrow(/transactions\.0\.label no control or bidirectional characters/);
  });

  it('still parses every committed evidence record', () => {
    const files = readdirSync(RUNS).filter((f) => f.endsWith('.json'));
    let bundles = 0;
    for (const f of files) {
      const bytes = readFileSync(path.join(RUNS, f));
      if ((JSON.parse(bytes.toString('utf8')) as { format?: unknown }).format !== EVIDENCE_FORMAT) continue;
      expect(() => parseEvidenceBundle(new Uint8Array(bytes)), f).not.toThrow();
      bundles++;
    }
    expect(bundles).toBeGreaterThan(10);
  });
});
