import { readFileSync } from 'node:fs';
import { jcs, sha256, toHex } from '@opentab/codec';
import * as registry from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import {
  type AgentCard,
  AgentCardSchema,
  BADGE_EXTENSION_URI,
  BadgeParamsSchema,
  badgeParams,
  CCD_TAB_EXTENSION_URI,
  ccdTabExtension,
  ccdTabParams,
  encodeAgentCard,
  findExtension,
  jsonRpcInterface,
  MAX_CARD_BYTES,
  parseAgentCard,
} from '../src/index.js';
import { BASE, cardObject } from './fixtures.js';

const OWNER = '3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG';
const WALLET = '3Wpy6RiSnkqdFnQxwNQKGa4gxwP7Yy5QsYnnChYzYN3ggHirsE';
const TOKEN = 1253n;

function badgeExtension(token: bigint = TOKEN) {
  const badge = registry.agentBadge(token);
  return {
    uri: BADGE_EXTENSION_URI,
    description: 'Concordium badge',
    required: false,
    params: {
      tokenAddress: `${registry.TESTNET_CAIP2}/cis-2:${badge}`,
      owner: { account: registry.accountCaip10(OWNER) },
      agentWallet: registry.accountCaip10(WALLET),
      contracts: { cis8004: registry.contractCaip(registry.CIS8004.address), cis8: registry.contractCaip(registry.CIS8.address) },
      verify: 'Resolve tokenAddress via CIS-8004 agent_of; confirm owner, status and card hash.',
      verification: { service: 'Concordium Agent Registry', verifyUrl: `${registry.HOSTED_REST_BASE}/v1/check-badge/${badge}?network=testnet` },
    },
  };
}

function withExtensions(...extensions: unknown[]): Record<string, unknown> {
  const card = cardObject();
  return { ...card, capabilities: { ...(card['capabilities'] as object), extensions } };
}

function issuesOf(input: unknown): readonly string[] {
  const r = parseAgentCard(input);
  if (r.ok) throw new Error('expected the card to be rejected');
  return r.issues;
}

describe('AgentCard schema', () => {
  it('accepts a v1.0 card and keeps unknown fields', () => {
    const r = parseAgentCard({ ...cardObject(), registrations: [{ agentId: 1253 }], services: [{ name: 'api', endpoint: `${BASE}/v1` }] });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.card['registrations']).toEqual([{ agentId: 1253 }]);
      expect(jsonRpcInterface(r.card)?.url).toBe(`${BASE}/a2a/v1`);
    }
  });

  it('rejects a v0.3 card (no supportedInterfaces) such as the recorded testnet card', () => {
    const fixture = JSON.parse(readFileSync(new URL('../../registry/test/fixtures/testnet-cards.json', import.meta.url), 'utf8')) as { cards: { bodyBase64: string }[] };
    const bytes = Buffer.from(fixture.cards[0]!.bodyBase64, 'base64');
    const issues = issuesOf(new Uint8Array(bytes));
    expect(issues.some((i) => i.startsWith('supportedInterfaces'))).toBe(true);
    // Its badge block itself is well formed.
    const json = JSON.parse(bytes.toString('utf8')) as { capabilities: { extensions: { uri: string; params: unknown }[] } };
    const ext = json.capabilities.extensions.find((e) => e.uri === BADGE_EXTENSION_URI);
    expect(BadgeParamsSchema.safeParse(ext?.params).success).toBe(true);
  });

  it('requires the core fields and bounds sizes', () => {
    for (const field of ['name', 'description', 'version', 'capabilities', 'defaultInputModes', 'defaultOutputModes', 'skills']) {
      const card = cardObject();
      delete card[field];
      expect(issuesOf(card).some((i) => i.startsWith(field))).toBe(true);
    }
    expect(issuesOf(cardObject({ supportedInterfaces: [] }))[0]).toMatch(/^supportedInterfaces/);
    expect(issuesOf(cardObject({ name: 'x'.repeat(257) }))[0]).toMatch(/^name/);
    expect(issuesOf(cardObject({ skills: [{ id: 'a', name: 'A', description: 'd' }] }))[0]).toMatch(/^skills\.0\.tags/);
  });

  it('checks interfaces: http URLs for JSONRPC and Major.Minor versions', () => {
    expect(issuesOf(cardObject({ supportedInterfaces: [{ url: 'ftp://x.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] }))[0]).toMatch(/url/);
    expect(issuesOf(cardObject({ supportedInterfaces: [{ url: 'https://u:p@x.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] }))[0]).toMatch(/url/);
    expect(issuesOf(cardObject({ supportedInterfaces: [{ url: `${BASE}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: 'v1' }] }))[0]).toMatch(/protocolVersion/);
    const grpc = parseAgentCard(cardObject({ supportedInterfaces: [{ url: 'x.example:443', protocolBinding: 'GRPC', protocolVersion: '1.0' }] }));
    expect(grpc.ok).toBe(true);
    if (grpc.ok) expect(jsonRpcInterface(grpc.card)).toBeUndefined();
    const old = parseAgentCard(cardObject({ supportedInterfaces: [{ url: `${BASE}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '0.3' }] }));
    if (old.ok) expect(jsonRpcInterface(old.card)).toBeUndefined();
  });

  it('rejects duplicate skills and duplicate extension uris', () => {
    const card = cardObject();
    const skills = card['skills'] as unknown[];
    expect(issuesOf({ ...card, skills: [skills[0], skills[0]] })[0]).toMatch(/duplicate skill id/);
    const ext = ccdTabExtension({ bureau: { index: 1n, subindex: 0n } });
    expect(issuesOf(withExtensions(ext, ext))[0]).toMatch(/duplicate extension uri/);
  });

  it('caps the byte size and requires strict UTF-8 JSON', () => {
    expect(issuesOf(new Uint8Array(MAX_CARD_BYTES + 1))[0]).toMatch(/exceeds/);
    expect(issuesOf(Uint8Array.from([0x7b, 0xff, 0x7d]))[0]).toMatch(/UTF-8 JSON/);
    expect(issuesOf('{"name":')[0]).toMatch(/UTF-8 JSON/);
    expect(issuesOf('[]')[0]).toMatch(/\(root\)/);
    expect(parseAgentCard(JSON.stringify(cardObject())).ok).toBe(true);
    expect(parseAgentCard(JSON.stringify(cardObject()), { maxBytes: 100 }).ok).toBe(false);
  });

  it('reports at most 20 issues', () => {
    const issues = issuesOf({ skills: Array.from({ length: 30 }, () => ({})) });
    expect(issues).toHaveLength(21);
    expect(issues.at(-1)).toMatch(/more/);
  });
});

describe('badge extension', () => {
  it('validates the badge block as an opaque object', () => {
    const r = parseAgentCard(withExtensions(badgeExtension()));
    expect(r.ok).toBe(true);
    if (r.ok) expect(badgeParams(r.card)?.owner.account).toBe(registry.accountCaip10(OWNER));
  });

  it('rejects a malformed badge block with paths into params', () => {
    const bad = badgeExtension();
    const params = { ...bad.params } as Record<string, unknown>;
    delete params['contracts'];
    params['verification'] = { verifyUrl: 'javascript:alert(1)' };
    const issues = issuesOf(withExtensions({ ...bad, params }));
    expect(issues).toContain('capabilities.extensions.0.params.contracts: Invalid input: expected object, received undefined');
    expect(issues.some((i) => i.startsWith('capabilities.extensions.0.params.verification.verifyUrl'))).toBe(true);
    expect(issuesOf(withExtensions({ uri: BADGE_EXTENSION_URI }))[0]).toMatch(/params/);
  });

  it('pins the extension URI to the one @opentab/registry checks', () => {
    expect(BADGE_EXTENSION_URI).toBe(registry.BADGE_EXTENSION_URI);
  });

  it('produces card bytes that pass local badge recomputation', () => {
    const bytes = encodeAgentCard(withExtensions(badgeExtension(), ccdTabExtension({ bureau: { index: 13064n, subindex: 0n } })));
    const agent: registry.AgentView = {
      tokenId: TOKEN,
      ownerAccount: OWNER,
      agentUri: `${BASE}/cards/${toHex(sha256(bytes))}.json`,
      metadataHash: toHex(sha256(bytes)),
      externalReference: null,
      agentWallet: WALLET,
      status: 'Active',
      registeredAt: 0n,
      revokedAt: null,
      revocationReason: null,
      onChainMetadata: [],
    };
    const verdict = registry.evaluateBadge(TOKEN, agent, { ok: true, uri: agent.agentUri as string, body: bytes });
    expect(verdict.issues).toEqual([]);
    expect(verdict.badgeValid).toBe(true);
    expect(verdict.walletMatches).toBe(true);
  });
});

describe('ccd-tab/v1 extension', () => {
  it('builds and reads the extension', () => {
    const ext = ccdTabExtension({ bureau: { index: 13064n, subindex: 0n }, termsUrl: `${BASE}/.well-known/ccd-tab/terms` });
    expect(ext).toMatchObject({ uri: CCD_TAB_EXTENSION_URI, required: false });
    const r = parseAgentCard(withExtensions(ext));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(ccdTabParams(r.card)).toEqual({
      binding: 'ccd-tab/v1',
      network: 'ccd:4221332d34e1694168c2a0c0b3fd0f27',
      bureau: { index: '13064', subindex: '0' },
      sessionKeyNamespace: 'ccdtab:session-v1',
      assets: ['CCD'],
      termsUrl: `${BASE}/.well-known/ccd-tab/terms`,
    });
    expect(badgeParams(r.card)).toBeNull();
    expect(findExtension(r.card, 'urn:other')).toBeUndefined();
  });

  it('rejects bad params', () => {
    expect(() => ccdTabExtension({ bureau: { index: 1n, subindex: 0n }, termsUrl: 'not a url' })).toThrow();
    expect(() => ccdTabExtension({ bureau: { index: 1n << 64n, subindex: 0n } })).toThrow();
    const ext = ccdTabExtension({ bureau: { index: 1n, subindex: 0n } });
    for (const params of [
      { ...ext.params, binding: 'ccd-tab/v2' },
      { ...ext.params, network: 'eip155:1' },
      { ...ext.params, bureau: { index: '01', subindex: '0' } },
      { ...ext.params, assets: [] },
      { ...ext.params, handshakeUrl: 'file:///etc/passwd' },
    ]) {
      expect(issuesOf(withExtensions({ ...ext, params })).length).toBeGreaterThan(0);
    }
  });
});

describe('encodeAgentCard', () => {
  it('emits canonical JCS bytes, independent of key order', () => {
    const a = cardObject();
    const b = Object.fromEntries(Object.entries(a).reverse());
    expect(toHex(encodeAgentCard(a))).toBe(toHex(encodeAgentCard(b)));
    expect(toHex(encodeAgentCard(a))).toBe(toHex(jcs(AgentCardSchema.parse(a) as AgentCard)));
  });

  it('refuses invalid or oversized cards', () => {
    expect(() => encodeAgentCard({})).toThrow(/invalid agent card/);
    const skills = Array.from({ length: 100 }, (_, i) => ({ id: `s${i}`, name: 'n', description: 'd'.repeat(1000), tags: [] }));
    expect(() => encodeAgentCard(cardObject({ skills }))).toThrow(/exceeds/);
  });
});
