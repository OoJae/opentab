import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { VerifierError } from '../src/errors.js';
import { normaliseIdentifier, normaliseName, SubjectKeyer, subjectKeyMessage, SUBJECT_KEY_TAG } from '../src/subjectKey.js';

const KEY = new Uint8Array(32).fill(9);
const keyer = new SubjectKeyer(KEY);
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof VerifierError) return e.code;
    throw e;
  }
  return 'no error';
}

describe('normaliseIdentifier', () => {
  it.each([
    ['AB123456', 'ab123456'],
    ['ab 12 34 56', 'ab123456'],
    ['  AB-123-456  ', 'ab123456'],
    ['AB.123/456', 'ab123456'],
    ['AB_123\\456', 'ab123456'],
    ['ＡＢ１２３４５６', 'ab123456'], // fullwidth (NFKC)
    ['A​B‍1­23456', 'ab123456'], // zero-width and soft hyphen
    ['AB–123—456', 'ab123456'], // en and em dashes
    ['AB 123 456', 'ab123456'], // no-break and em spaces
    ['AB\t12\n34', 'ab1234'],
    ['GB-ENG', 'gbeng'],
    ['straße', 'strasse'], // full case folding
    ['STRASSE', 'strasse'],
    ['İSTANBUL7', 'i̇stanbul7'], // capital dotted I keeps its mark consistently
    ['é', 'é'], // NFKC composes
    ['é', 'é'],
  ])('%j -> %j', (raw, expected) => {
    expect(normaliseIdentifier(raw)).toBe(expected);
  });

  it('is idempotent', () => {
    for (const raw of ['Ab-12 Cd', 'ＡＢ１２', 'straße', 'İx']) {
      const once = normaliseIdentifier(raw);
      expect(normaliseIdentifier(once)).toBe(once);
    }
  });

  it.each(['', '   ', '---', '#$%', 'AB#12', 'AB\u000012', 'AB\u001b12', 'x'.repeat(65), '\ud800AB'])('refuses %j', (raw) => {
    expect(code(() => normaliseIdentifier(raw))).toBe('attribute_unusable');
  });
});

describe('normaliseName', () => {
  it.each([
    ['Companies House', 'companies house'],
    ['  COMPANIES   HOUSE  ', 'companies house'],
    ['Companies\tHouse　', 'companies house'],
    ['Amtsgericht München', 'amtsgericht münchen'],
    ['AMTSGERICHT MÜNCHEN', 'amtsgericht münchen'],
    ['Ｃｏｍｐａｎｉｅｓ', 'companies'],
  ])('%j -> %j', (raw, expected) => {
    expect(normaliseName(raw)).toBe(expected);
  });

  it.each(['', '   ', '...', 'A\u0007B', 'x'.repeat(65)])('refuses %j', (raw) => {
    expect(code(() => normaliseName(raw))).toBe('attribute_unusable');
  });
});

describe('subject key', () => {
  it('matches an independent HMAC over the documented message', () => {
    const message = Buffer.concat([
      Buffer.from(SUBJECT_KEY_TAG, 'ascii'),
      Buffer.from([1]),
      Buffer.from([8, 0, 0, 0]),
      Buffer.from('ab123456'),
      Buffer.from([2, 0, 0, 0]),
      Buffer.from('de'),
    ]);
    expect(hex(subjectKeyMessage(1, ['ab123456', 'de']))).toBe(message.toString('hex'));
    expect(hex(keyer.derive(1, ['AB 123-456', 'DE']))).toBe(createHmac('sha256', KEY).update(message).digest('hex'));
  });

  it('is deterministic across spellings of the same document', () => {
    const a = keyer.derive(1, ['AB 123 456', 'de']);
    for (const v of [['ab123456', 'DE'], ['ＡＢ１２３４５６', ' De '], ['A​B-123-456', 'de']] as const) {
      expect(hex(keyer.derive(1, v))).toBe(hex(a));
    }
  });

  it('separates documents, fields, tiers and keys', () => {
    const base = hex(keyer.derive(1, ['AB123456', 'DE']));
    expect(hex(keyer.derive(1, ['AB123457', 'DE']))).not.toBe(base);
    expect(hex(keyer.derive(1, ['AB123456', 'FR']))).not.toBe(base);
    // The length prefixes keep the split between the two values.
    expect(hex(keyer.derive(1, ['AB12345', '6DE']))).not.toBe(base);
    // The tier is part of the message.
    expect(hex(keyer.derive(2, ['AB123456', 'DE']))).not.toBe(base);
    expect(hex(new SubjectKeyer(new Uint8Array(32).fill(1)).derive(1, ['AB123456', 'DE']))).not.toBe(base);
  });

  it('T2 normalises the registration authority as a name', () => {
    expect(hex(keyer.derive(2, ['HRB 1', 'Companies  House']))).toBe(hex(keyer.derive(2, ['hrb1', 'COMPANIES HOUSE'])));
    expect(hex(keyer.derive(2, ['HRB 1', 'Companies House']))).not.toBe(hex(keyer.derive(2, ['HRB 1', 'CompaniesHouse'])));
  });

  it('requires a 32-byte key', () => {
    expect(() => new SubjectKeyer(new Uint8Array(16))).toThrow(RangeError);
  });
});
