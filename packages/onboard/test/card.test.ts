import { contractAddress, sha256, toHex, utf8 } from '@opentab/codec';
import { BADGE_EXTENSION_URI, evaluateBadge } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { localBadge } from '../src/badge.js';
import { ccdTabParams, parseAgentCard } from '@opentab/agent-kit';
import { agentCardSchema, buildAgentCard, CCD_TAB_EXTENSION_URI, cardUrl, MAX_CARD_BYTES, normalizeBaseUrl, signBuiltCard } from '../src/card.js';
import { jcsBytes } from '../src/jcs.js';
import { accountFor } from './fakes.js';

const OWNER = accountFor('owner');
const WALLET = accountFor('wallet');
const BASE = 'https://opentab.example/agents/meter';
const BUREAU = contractAddress(13064n, 0n);

const input = {
  name: 'Meter',
  description: 'Decoded Agent Registry data on tabs.',
  skills: [{ id: 'agents', name: 'Agent history', description: 'Decoded CIS-8004 history.', tags: ['registry'] }],
  publicBaseUrl: BASE,
  agentWallet: WALLET,
};

describe('buildAgentCard', () => {
  it('builds an A2A v1.0 card as canonical bytes, hashed and content-addressed', () => {
    const built = buildAgentCard(input);
    expect(built.card).toMatchObject({
      name: 'Meter',
      version: '1.0.0',
      supportedInterfaces: [{ url: `${BASE}/a2a/v1`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      defaultInputModes: ['application/json'],
      capabilities: { streaming: false, pushNotifications: false, extensions: [] },
    });
    expect(agentCardSchema.safeParse(JSON.parse(new TextDecoder().decode(built.bytes))).success).toBe(true);
    expect(built.bytes).toEqual(jcsBytes(built.card));
    expect(built.sha256).toBe(toHex(sha256(built.bytes)));
    expect(built.url).toBe(`${BASE}/cards/${built.sha256}.json`);
    // JCS: keys sorted, no whitespace.
    const text = new TextDecoder().decode(built.bytes);
    expect(text.startsWith('{"capabilities":')).toBe(true);
    expect(text).not.toMatch(/\n| {2}/);
  });

  it('is deterministic and changes hash with any field', () => {
    expect(buildAgentCard(input).sha256).toBe(buildAgentCard({ ...input, publicBaseUrl: `${BASE}/` }).sha256);
    expect(buildAgentCard({ ...input, description: 'other' }).sha256).not.toBe(buildAgentCard(input).sha256);
  });

  it("adds agent-kit's ccd-tab/v1 extension naming the agent wallet, with seller endpoints", () => {
    expect(CCD_TAB_EXTENSION_URI).toBe('urn:ccd-tab:v1');
    const seller = buildAgentCard({ ...input, ccdTab: { role: 'seller', bureau: BUREAU } });
    const ext = seller.card.capabilities.extensions?.find((e) => e.uri === CCD_TAB_EXTENSION_URI);
    expect(ext?.params).toEqual({
      binding: 'ccd-tab/v1',
      network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
      bureau: { index: '13064', subindex: '0' },
      sessionKeyNamespace: 'ccdtab:session-v1',
      assets: ['CCD'],
      handshakeUrl: `${BASE}/.well-known/ccd-tab/handshake`,
      termsUrl: `${BASE}/.well-known/ccd-tab/terms`,
      role: 'seller',
      agentWallet: `ccd:4221332d34e1694168c2a0c0b3fd0f27:${WALLET}`,
    });
    // The card agents parse with agent-kit reads the same extension.
    const parsed = parseAgentCard(seller.bytes);
    expect(parsed.ok && ccdTabParams(parsed.card)).toMatchObject({ binding: 'ccd-tab/v1', bureau: { index: '13064', subindex: '0' } });
    const buyer = buildAgentCard({ ...input, ccdTab: { role: 'buyer', bureau: BUREAU } });
    expect(buyer.card.capabilities.extensions?.[0]?.params).not.toHaveProperty('handshakeUrl');
  });

  it("states a seller's handshake bindings in the ccd-tab/v1 extension only when given (spec §5.1)", () => {
    const both = buildAgentCard({ ...input, ccdTab: { role: 'seller', bureau: BUREAU, handshakeBindings: ['http', 'a2a'] } });
    const params = both.card.capabilities.extensions?.find((e) => e.uri === CCD_TAB_EXTENSION_URI)?.params;
    expect(params).toMatchObject({ handshakeUrl: `${BASE}/.well-known/ccd-tab/handshake`, handshakeBindings: ['http', 'a2a'] });
    const parsed = parseAgentCard(both.bytes);
    expect(parsed.ok && ccdTabParams(parsed.card)?.handshakeBindings).toEqual(['http', 'a2a']);
    // Not given: not stated, which readers take as HTTP only; the card is the one built before.
    const plain = buildAgentCard({ ...input, ccdTab: { role: 'seller', bureau: BUREAU } });
    expect(plain.card.capabilities.extensions?.find((e) => e.uri === CCD_TAB_EXTENSION_URI)?.params).not.toHaveProperty('handshakeBindings');
    expect(plain.sha256).not.toBe(both.sha256);
    // A buyer answers no handshake: bindings given for one are not stated.
    const buyer = buildAgentCard({ ...input, ccdTab: { role: 'buyer', bureau: BUREAU, handshakeBindings: ['http'] } });
    expect(buyer.card.capabilities.extensions?.[0]?.params).not.toHaveProperty('handshakeBindings');
  });

  it('inserts a badge only when it names the agent wallet', () => {
    const badge = localBadge({ tokenId: 9n, owner: OWNER, agentWallet: WALLET });
    const built = buildAgentCard({ ...input, badge });
    expect(built.card.capabilities.extensions?.[0]?.uri).toBe(BADGE_EXTENSION_URI);
    expect(built.card.registrations).toEqual(badge.registrations);
    const ownerBadge = localBadge({ tokenId: 9n, owner: OWNER, agentWallet: OWNER });
    expect(() => buildAgentCard({ ...input, badge: ownerBadge })).toThrow(expect.objectContaining({ code: 'badge_invalid' }));
    const broken = { ...badge, extension: { ...badge.extension, params: { ...badge.extension.params, verify: '' } } };
    expect(() => buildAgentCard({ ...input, badge: broken })).toThrow(expect.objectContaining({ code: 'badge_invalid' }));
  });

  it('passes the registry badge recomputation once pinned on chain', () => {
    const built = buildAgentCard({ ...input, badge: localBadge({ tokenId: 9n, owner: OWNER, agentWallet: WALLET }) });
    const agent = {
      tokenId: 9n,
      ownerAccount: OWNER,
      agentUri: built.url,
      metadataHash: built.sha256,
      externalReference: null,
      agentWallet: WALLET,
      status: 'Active' as const,
      registeredAt: 0n,
      revokedAt: null,
      revocationReason: null,
      onChainMetadata: [],
    };
    const verdict = evaluateBadge(9n, agent, { ok: true, uri: built.url, body: built.bytes });
    expect(verdict.issues).toEqual([]);
    expect(verdict.badgeValid).toBe(true);
    expect(verdict.walletMatches).toBe(true);
  });

  it('labels staged agents and refuses an unlabelled one', () => {
    expect(() => buildAgentCard({ ...input, ccdTab: { role: 'buyer', bureau: BUREAU, staged: true } })).toThrow(
      expect.objectContaining({ code: 'card_invalid' }),
    );
    const staged = buildAgentCard({ ...input, description: 'STAGED defaulter for the demo.', ccdTab: { role: 'buyer', bureau: BUREAU, staged: true } });
    expect(staged.card.capabilities.extensions?.[0]?.params).toMatchObject({ staged: true });
  });

  it.each([
    ['an http base', { publicBaseUrl: 'http://opentab.example' }, 'invalid_input'],
    ['a base with a query', { publicBaseUrl: 'https://opentab.example/?x=1' }, 'invalid_input'],
    ['a base with credentials', { publicBaseUrl: 'https://u:p@opentab.example' }, 'invalid_input'],
    ['not a URL', { publicBaseUrl: 'opentab' }, 'invalid_input'],
    ['a bad wallet', { agentWallet: 'x' }, 'invalid_input'],
    ['an empty name', { name: '' }, 'card_invalid'],
    ['a skill without tags', { skills: [{ id: 'a', name: 'a', description: 'a' }] }, 'card_invalid'],
    ['an http interface', { interfaces: [{ url: 'http://a.example', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] }, 'card_invalid'],
    ['an oversized card', { description: 'x'.repeat(4000), skills: Array.from({ length: 64 }, (_, i) => ({ id: `s${i}`, name: 'n', description: 'd'.repeat(1200), tags: [] })) }, 'card_invalid'],
  ])('refuses %s', (_name, patch, code) => {
    expect(() => buildAgentCard({ ...input, ...(patch as object) } as typeof input)).toThrow(expect.objectContaining({ code }));
  });

  it('keeps optional A2A fields and ERC-8004 services', () => {
    const built = buildAgentCard({
      ...input,
      provider: { organization: 'OpenTab', url: 'https://opentab.example' },
      documentationUrl: 'https://opentab.example/docs',
      iconUrl: 'https://opentab.example/icon.png',
      services: [{ name: 'api', endpoint: 'https://opentab.example/v1', version: '1' }],
    });
    expect(built.card).toMatchObject({ provider: { organization: 'OpenTab' }, services: [{ name: 'api' }], iconUrl: 'https://opentab.example/icon.png' });
  });
});

describe('cardUrl and normalizeBaseUrl', () => {
  it('content-addresses under the normalized base', () => {
    expect(normalizeBaseUrl('https://opentab.example/a/')).toBe('https://opentab.example/a');
    expect(cardUrl('https://opentab.example', 'ab'.repeat(32))).toBe(`https://opentab.example/cards/${'ab'.repeat(32)}.json`);
    expect(() => cardUrl('https://opentab.example', 'AB'.repeat(32))).toThrow();
    expect(() => cardUrl('https://opentab.example', '../x')).toThrow();
  });

  it('jcsBytes refuses values without JSON form', () => {
    expect(() => jcsBytes(undefined)).toThrow();
    expect(new TextDecoder().decode(jcsBytes({ b: 1, a: [true, 'x'] }))).toBe('{"a":[true,"x"],"b":1}');
    expect(jcsBytes('é')).toEqual(utf8('"é"'));
  });
});

describe('signBuiltCard', () => {
  it('appends the signature and content-addresses the signed bytes, leaving the A2A members as they were', () => {
    const built = buildAgentCard({ ...input, ccdTab: { role: 'seller', bureau: BUREAU } });
    const signed = signBuiltCard(built, { protected: 'eyJhbGciOiJFZERTQSJ9', signature: 'sig' });
    expect(JSON.parse(new TextDecoder().decode(signed.bytes))).toEqual({ ...JSON.parse(new TextDecoder().decode(built.bytes)), signatures: [{ protected: 'eyJhbGciOiJFZERTQSJ9', signature: 'sig' }] });
    expect(signed.sha256).toBe(toHex(sha256(signed.bytes)));
    expect(signed.url).toBe(`${BASE}/cards/${signed.sha256}.json`);
    expect(parseAgentCard(signed.bytes).ok).toBe(true);
  });

  it('refuses a signed card over the size limit', () => {
    const built = buildAgentCard(input);
    expect(() => signBuiltCard(built, { protected: 'p', signature: 'x'.repeat(MAX_CARD_BYTES) })).toThrow(expect.objectContaining({ code: 'card_invalid' }));
  });
});
