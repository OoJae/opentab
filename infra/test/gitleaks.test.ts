/**
 * The secret scan's configuration (.gitleaks.toml, read as text: no TOML parser in this package) and
 * the key-file patterns git ignores. CI runs gitleaks itself (ci.yml, job `secrets`); this keeps the
 * configuration from drifting back to what PRV-3 found: OpenTab's own seed and signKey rules turned
 * off for whole directories, and no rule for a recovery phrase.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { recoveryPhraseRegex } from '../../scripts/ci/gitleaks-bip39.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const config = (): Promise<string> => readFile(path.join(ROOT, '.gitleaks.toml'), 'utf8');

/** The `[[allowlists]]` (global) blocks: from each header to the next table header. */
function globalAllowlists(toml: string): string[] {
  const lines = toml.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim() !== '[[allowlists]]') continue;
    const end = lines.findIndex((l, j) => j > i && /^\[/.test(l.trim()));
    out.push(lines.slice(i, end === -1 ? undefined : end).join('\n'));
  }
  return out;
}

/** The rule block whose `id` is `id` with its `[[rules.allowlists]]`, up to the next top-level table. */
function rule(toml: string, id: string): string {
  const start = toml.indexOf(`[[rules]]\nid = "${id}"`);
  if (start === -1) throw new Error(`no rule ${id}`);
  const body = start + '[[rules]]\n'.length;
  const next = toml.slice(body).search(/^\[(?!\[rules\.allowlists\]\])/m);
  return toml.slice(start, next === -1 ? undefined : body + next);
}

/** A gitleaks (RE2) regex with a leading `(?i)` as a JavaScript RegExp. */
function asJs(re2: string): RegExp {
  return re2.startsWith('(?i)') ? new RegExp(re2.slice(4), 'i') : new RegExp(re2);
}

/**
 * The standard BIP39 test vectors' phrases (all-zero entropy): public, never a wallet's. Built at run
 * time, so this file never holds twelve listed words in a row and the secret scan stays clean.
 */
const TEST_ONLY_12 = [...Array<string>(11).fill('abandon'), 'about'].join(' ');
const TEST_ONLY_24 = [...Array<string>(23).fill('abandon'), 'art'].join(' ');

describe('.gitleaks.toml', () => {
  it("never turns off OpenTab's seed and signKey rules for a directory: the only global exception is build output", async () => {
    const toml = await config();
    const globals = globalAllowlists(toml);
    expect(globals).toHaveLength(1);
    const paths = [...globals[0]!.matchAll(/'''([^']+)'''/g)].map((m) => m[1]);
    expect(paths).toEqual(['(^|/)node_modules/', '^target/', '^contracts/tab_bureau_props/target/', '^sim/pg-offline/(target|out)/', '(^|/)dist/']);
    // Deployment records and test fixtures are let through for the default generic-api-key rule only.
    const generic = rule(toml, 'generic-api-key');
    for (const p of ["'''^docs/deployments/'''", "'''(^|/)test/fixtures/'''", "'''^spec/vectors/'''"]) expect(generic, p).toContain(p);
    for (const id of ['opentab-keyd-seed', 'concordium-wallet-export-sign-key', 'bip39-recovery-phrase']) {
      expect(rule(toml, id), id).not.toContain('allowlists');
    }
  });

  it('has the recovery-phrase rule that scripts/ci/gitleaks-bip39.ts generates from the BIP39 English list', async () => {
    const block = rule(await config(), 'bip39-recovery-phrase');
    const m = /^regex = '''(.+)'''$/m.exec(block);
    expect(m?.[1]).toBe(recoveryPhraseRegex());
  });

  it('flags twelve or more listed words in a row, and not ordinary prose', () => {
    const re = asJs(recoveryPhraseRegex());
    expect(re.test(TEST_ONLY_12)).toBe(true);
    expect(re.test(TEST_ONLY_24)).toBe(true);
    expect(re.test(TEST_ONLY_24.toUpperCase())).toBe(true);
    // Across line breaks and commas, as a phrase is often written down.
    expect(re.test(TEST_ONLY_12.replaceAll(' ', ',\n'))).toBe(true);
    // Eleven words are not a phrase.
    expect(re.test(TEST_ONLY_12.split(' ').slice(1).join(' '))).toBe(false);
    for (const prose of [
      'Your verified ID opens the tab: the seller sees a line, a limit and the standing of the buyer.',
      'We can also add more agents above the line before the next cycle, with any other limit.',
      'abandon abandon abandon abandon abandon abandon abandons abandon abandon abandon abandon abandon',
    ]) {
      expect(re.test(prose), prose).toBe(false);
    }
  });

  it('is not tripped by this file: its sample phrases exist only at run time', async () => {
    const re = asJs(recoveryPhraseRegex());
    expect(re.test(await readFile(import.meta.filename, 'utf8'))).toBe(false);
  });

  it("lets a run record's buyerKey/sellerKey through only as a public key: 32 bytes, or 33 compressed (02/03)", async () => {
    const line = (await config()).split('\n').find((l) => l.startsWith('regexes = [') && l.includes('buyerKey'));
    const source = /'''(\^\(buyerKey\|sellerKey\)[^']*)'''/.exec(line ?? '')?.[1];
    expect(source).toBeDefined();
    const re = new RegExp(source!);
    const hex = (n: number): string => 'ab'.repeat(n);
    expect(re.test(`buyerKey": "${hex(32)}"`)).toBe(true);
    expect(re.test(`buyerKey": "03${hex(32)}"`)).toBe(true);
    expect(re.test(`sellerKey": "02${hex(32)}"`)).toBe(true);
    expect(re.test(`buyerKey": "04${hex(32)}"`)).toBe(false);
    expect(re.test(`buyerKey": "${hex(33)}"`)).toBe(false);
    expect(re.test(`privateKey": "${hex(32)}"`)).toBe(false);
    expect(await config()).toContain('|evm-line-|kill-switch-)');
  });
});

describe('.gitignore', () => {
  it('ignores key files and wallet exports wherever they are written', async () => {
    const lines = (await readFile(path.join(ROOT, '.gitignore'), 'utf8')).split('\n').map((l) => l.trim());
    for (const pattern of ['*.key.json', '*.seed', '*.export', '*.key', '*.pem', '.env']) expect(lines, pattern).toContain(pattern);
  });
});
