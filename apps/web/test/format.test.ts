import { describe, expect, it } from 'vitest';
import { decodeJsonBase64url, encodeJsonBase64url, fragmentParam, MAX_FRAGMENT_CHARS, PayloadError } from '../src/lib/base64url.js';
import { ccdInputValue, formatCcd, formatCount, formatDuration, formatEurMicro, formatUtc, parseCcd, shortHex, txExplorerUrl } from '../src/lib/format.js';

describe('money formatting', () => {
  it('prints microCCD exactly', () => {
    expect(formatCcd(0n)).toBe('0 CCD');
    expect(formatCcd(1n)).toBe('0.000001 CCD');
    expect(formatCcd(1_234_500_000n)).toBe('1,234.5 CCD');
    expect(formatCcd(18_446_744_073_709_551_615n)).toBe('18,446,744,073,709.551615 CCD');
    expect(formatCcd(-2_000_000n)).toBe('-2 CCD');
  });

  it('parses typed CCD amounts', () => {
    expect(parseCcd('12.5')).toBe(12_500_000n);
    expect(parseCcd(' 100 ')).toBe(100_000_000n);
    expect(parseCcd('0.000001')).toBe(1n);
    for (const bad of ['', '1.0000001', '-1', '1e3', '1,000', 'abc', '12.']) expect(parseCcd(bad)).toBeNull();
    expect(parseCcd(ccdInputValue(1_234_500_000n))).toBe(1_234_500_000n);
  });

  it('prints micro-euros with sub-cent precision', () => {
    expect(formatEurMicro('0')).toBe('€0.00');
    expect(formatEurMicro('1234.5')).toBe('€0.0012345');
    expect(formatEurMicro('50000')).toBe('€0.05');
    expect(formatEurMicro('12345678')).toBe('€12.345678');
    expect(formatEurMicro('nope')).toBe('nope');
  });

  it('groups counts', () => {
    expect(formatCount('1234567')).toBe('1,234,567');
    expect(formatCount('12.5')).toBe('12.5');
  });
});

describe('other formatting', () => {
  it('prints durations in words', () => {
    expect(formatDuration(86_400_000n)).toBe('1 day');
    expect(formatDuration(90n * 60_000n)).toBe('1 hour 30 minutes');
    expect(formatDuration(500n)).toBe('500 ms');
  });

  it('prints UTC times', () => {
    expect(formatUtc('2026-11-19T12:34:56Z')).toBe('2026-11-19 12:34 UTC');
    expect(formatUtc(0n)).toBe('1970-01-01 00:00 UTC');
    expect(formatUtc('garbage')).toBe('garbage');
  });

  it('shortens hex and links to CCDExplorer testnet', () => {
    expect(shortHex('a'.repeat(64))).toBe(`${'a'.repeat(8)}…${'a'.repeat(8)}`);
    expect(shortHex('abcd')).toBe('abcd');
    expect(txExplorerUrl('ab'.repeat(32))).toBe(`https://ccdexplorer.io/testnet/transaction/${'ab'.repeat(32)}`);
  });
});

describe('base64url payloads', () => {
  it('round-trips JSON with non-ASCII text', () => {
    const value = { v: 1, label: 'Café ✓', n: [1, 2] };
    const text = encodeJsonBase64url(value);
    expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeJsonBase64url(text)).toEqual(value);
  });

  it.each([
    ['empty', ''],
    ['padding', 'eyJ2IjoxfQ=='],
    ['standard alphabet', 'a+b/'],
    ['impossible length', 'abcde'],
    ['not JSON', encodeJsonBase64url('x').slice(0, 2)],
    ['too large', 'A'.repeat(MAX_FRAGMENT_CHARS + 4)],
  ])('refuses %s', (_n, text) => {
    expect(() => decodeJsonBase64url(text)).toThrow(PayloadError);
  });

  it('refuses invalid UTF-8', () => {
    const text = btoa(String.fromCharCode(0xff, 0xfe)).replace(/=+$/, '').replace(/\//g, '_').replace(/\+/g, '-');
    expect(() => decodeJsonBase64url(text)).toThrow(/UTF-8/);
  });

  it('reads fragment parameters', () => {
    expect(fragmentParam('#p=abc&x=1', 'p')).toBe('abc');
    expect(fragmentParam('', 'p')).toBeNull();
  });
});
