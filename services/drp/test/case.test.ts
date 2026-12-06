import { describe, expect, it } from 'vitest';
import { DrpError, MAX_CASE_REPORTS, parseCase } from '../src/index.js';
import { SELLER_TOKEN, txHash, world } from './fixtures.js';

function code(f: () => unknown): string {
  try {
    f();
  } catch (e) {
    if (e instanceof DrpError) return e.code;
    throw e;
  }
  throw new Error('expected a DrpError');
}

describe('parseCase', () => {
  it('parses and sorts the reports by tab, then transaction', () => {
    const { caseFile } = world();
    const c = parseCase(caseFile);
    expect(c.claimantSellerToken).toBe(SELLER_TOKEN);
    expect(c.defaults.map((d) => d.tabId)).toEqual([1n, 2n, 3n]);
    expect(c.caseHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('gives the same hash for any ordering, from bytes, text or JSON', () => {
    const { caseFile } = world();
    const reversed = { ...caseFile, defaults: [...caseFile.defaults].reverse() };
    const text = JSON.stringify(caseFile);
    const a = parseCase(caseFile).caseHash;
    expect(parseCase(reversed).caseHash).toBe(a);
    expect(parseCase(text).caseHash).toBe(a);
    expect(parseCase(new TextEncoder().encode(text)).caseHash).toBe(a);
  });

  it('gives another hash for another case', () => {
    const { caseFile } = world();
    expect(parseCase({ ...caseFile, defaults: caseFile.defaults.slice(1) }).caseHash).not.toBe(parseCase(caseFile).caseHash);
  });

  it('accepts several reports for the same tab', () => {
    const c = parseCase({ format: 'DRP-1/case', claimantSellerToken: '1', defaults: [{ tabId: '5', reportTx: txHash('a') }, { tabId: '5', reportTx: txHash('b') }] });
    expect(c.defaults).toHaveLength(2);
  });

  it.each([
    ['a duplicate transaction', (c: Record<string, unknown>) => ({ ...c, defaults: [{ tabId: '1', reportTx: txHash('x') }, { tabId: '2', reportTx: txHash('x') }] })],
    ['an unknown field', (c: Record<string, unknown>) => ({ ...c, notes: 'please collect' })],
    ['an unknown field in a report', (c: Record<string, unknown>) => ({ ...c, defaults: [{ tabId: '1', reportTx: txHash('x'), owner: 'x' }] })],
    ['the wrong format', (c: Record<string, unknown>) => ({ ...c, format: 'DRP-2/case' })],
    ['no reports', (c: Record<string, unknown>) => ({ ...c, defaults: [] })],
    ['too many reports', (c: Record<string, unknown>) => ({ ...c, defaults: Array.from({ length: MAX_CASE_REPORTS + 1 }, (_, i) => ({ tabId: String(i), reportTx: txHash(`t${i}`) })) })],
    ['a leading zero', (c: Record<string, unknown>) => ({ ...c, claimantSellerToken: '012' })],
    ['a token beyond u64', (c: Record<string, unknown>) => ({ ...c, claimantSellerToken: '18446744073709551616' })],
    ['an uppercase hash', (c: Record<string, unknown>) => ({ ...c, defaults: [{ tabId: '1', reportTx: txHash('x').toUpperCase() }] })],
    ['a numeric token', (c: Record<string, unknown>) => ({ ...c, claimantSellerToken: 12 })],
  ])('refuses %s', (_name, mutate) => {
    expect(code(() => parseCase(mutate(world().caseFile as unknown as Record<string, unknown>)))).toBe('invalid_case');
  });

  it('refuses oversized, non-UTF-8 and non-JSON bodies', () => {
    expect(code(() => parseCase(new Uint8Array(16 * 1024 + 1)))).toBe('invalid_case');
    expect(code(() => parseCase(Uint8Array.of(0xff, 0xfe, 0x7b)))).toBe('invalid_case');
    expect(code(() => parseCase('{"format":'))).toBe('invalid_case');
    expect(code(() => parseCase(null))).toBe('invalid_case');
  });
});
