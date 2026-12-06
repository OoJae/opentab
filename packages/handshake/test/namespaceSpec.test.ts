/**
 * spec/cis8-namespace-ccdtab.md §10 and §2a (and §9): the example bytes and the card kid form must
 * be what the codec produces.
 */
import { readFileSync } from 'node:fs';
import {
  ATTESTOR_KEY_NAMESPACE,
  CARD_KID_PREFIX,
  cardKid,
  cis8CanonicalMessage,
  ed25519KeyId,
  ed25519PublicKey,
  encodeExternalKeyId,
  evmAddress,
  keccak256,
  KEY_TYPE_ED25519,
  PROOF_SCHEME_SOLANA_ED25519,
  secp256k1KeyId,
  secp256k1PublicKey,
  SESSION_KEY_NAMESPACE,
  sessionKeyHash,
  sha256,
  signCis8Canonical,
  TESTNET_CAIP2,
  TESTNET_CIS8,
  toHex,
  utf8,
} from '@opentab/codec';
import { describe, expect, it } from 'vitest';

const doc = readFileSync(new URL('../../../spec/cis8-namespace-ccdtab.md', import.meta.url), 'utf8');

/** The text of section `n` (`## <n>. ...`), up to the next `## ` heading. */
function section(n: string): string {
  const start = doc.indexOf(`\n## ${n}. `);
  if (start < 0) throw new Error(`no section ${n} in the spec`);
  const end = doc.indexOf('\n## ', start + 1);
  return end < 0 ? doc.slice(start) : doc.slice(start, end);
}

/**
 * The hex after `label` in the example block of section `n` (default §10, the ed25519 example),
 * joined across continuation lines. Each section's example has its own labels, so the search stays
 * inside that section.
 */
function field(label: string, n = '10'): string {
  const lines = section(n).split('\n');
  const start = lines.findIndex((l) => l.startsWith(label));
  if (start < 0) throw new Error(`no ${label} in the spec example`);
  const parts = [lines[start]!.slice(label.length)];
  for (let i = start + 1; i < lines.length && /^ {18}[0-9a-f]/.test(lines[i]!); i++) parts.push(lines[i]!);
  return parts.join('').replace(/\s+/g, '');
}

describe('spec/cis8-namespace-ccdtab.md', () => {
  const seed = sha256(utf8('opentab TEST-ONLY seed: buyer session key'));
  const key = ed25519KeyId(ed25519PublicKey(seed));
  const account = sha256(utf8('opentab test bytes: buyer owner account'));
  const input = { account, externalKey: key, proofScheme: PROOF_SCHEME_SOLANA_ED25519 };

  it('uses the codec constants', () => {
    for (const s of [SESSION_KEY_NAMESPACE, ATTESTOR_KEY_NAMESPACE, KEY_TYPE_ED25519, PROOF_SCHEME_SOLANA_ED25519]) {
      expect(doc).toContain(`\`${s}\``);
    }
  });

  it('example bytes match the codec', () => {
    expect(field('public_key        ')).toBe(toHex(key.publicKey));
    expect(field('ExternalKeyId     ')).toBe(toHex(encodeExternalKeyId(key)));
    expect(field('session_key_hash  ')).toBe(toHex(sessionKeyHash(key)));
    expect(field('owner account     ')).toBe(toHex(account));
    expect(field('canonical (205 B) ')).toBe(toHex(cis8CanonicalMessage(input)));
    expect(field('proof signature   ')).toBe(toHex(signCis8Canonical(input, seed)));
  });

  it('§2a example bytes (an EVM session key) match the codec', () => {
    const secret = keccak256(utf8('opentab TEST-ONLY seed: evm session key'));
    const evm = secp256k1KeyId(secp256k1PublicKey(secret));
    expect(field('secret            ', '2a')).toBe(toHex(secret));
    expect(field('public_key        ', '2a')).toBe(toHex(evm.publicKey));
    expect(section('2a')).toContain(`address (EIP-55)  ${evmAddress(evm.publicKey)}`);
    expect(field('ExternalKeyId     ', '2a')).toBe(toHex(encodeExternalKeyId(evm)));
    expect(field('session_key_hash  ', '2a')).toBe(toHex(sessionKeyHash(evm)));
  });

  it('states the key id sizes', () => {
    expect(encodeExternalKeyId(key)).toHaveLength(68);
    expect(encodeExternalKeyId(ed25519KeyId(key.publicKey, ATTESTOR_KEY_NAMESPACE))).toHaveLength(69);
    expect(cis8CanonicalMessage(input)).toHaveLength(205);
    expect(doc).toContain('68 bytes, an attestor key id to 69');
  });

  it("names a card signer's key with the codec's kid (§9)", () => {
    const kid = cardKid({ chain: TESTNET_CAIP2, cis8: TESTNET_CIS8, keyId: key });
    expect(kid.startsWith(`${CARD_KID_PREFIX}${TESTNET_CAIP2}:12801.0:`)).toBe(true);
    expect(doc).toContain('kid ::= "urn:ccd-tab:cis8:" chain ":" index "." subindex ":" hex(serialize(ExternalKeyId))');
    expect(doc).toContain(`(testnet \`${TESTNET_CAIP2}\`)`);
  });
});
