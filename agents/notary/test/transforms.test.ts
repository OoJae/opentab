import { BADGE_EXTENSION_URI, parseAgentCard } from '@opentab/agent-kit';
import { localBadge } from '@opentab/onboard';
import { describe, expect, it } from 'vitest';
import { cardHosts, fieldDiff, lintSubject, transformCard } from '../src/index.js';
import { goodCardJson, legacyCardJson, OTHER, OWNER, TOKEN, utf8, WALLET } from './fixtures.js';

const badge = localBadge({ tokenId: TOKEN, owner: OWNER, agentWallet: WALLET });

describe('transformCard', () => {
  it('upgrades an A2A v0.3 card to a valid v1.0 card with the badge', () => {
    const { card, notes } = transformCard(legacyCardJson(), badge);
    const parsed = parseAgentCard(card);
    expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
    expect(card['supportedInterfaces']).toEqual([
      { url: 'https://agent.team.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
      { url: 'https://agent.team.example/grpc', protocolBinding: 'GRPC', protocolVersion: '1.0' },
    ]);
    for (const k of ['url', 'preferredTransport', 'additionalInterfaces', 'protocolVersion', 'concordium', 'signatures', 'documentation_url', 'default_input_modes']) expect(card, k).not.toHaveProperty(k);
    expect(card['documentationUrl']).toBe('https://docs.team.example/probe');
    expect(card['defaultInputModes']).toEqual(['text/plain']);
    expect(card['defaultOutputModes']).toEqual(['application/json']);
    expect(card['version']).toBe('1.0.0');
    expect(notes).toEqual(expect.arrayContaining(['signatures removed: they signed the old bytes', 'legacy top-level concordium badge removed']));
    const lint = lintSubject({ mode: 'card', bytes: utf8(JSON.stringify(card)) });
    expect(lint.failed).toEqual([]);
    expect(lint.warnings).toEqual([]);
  });

  it('replaces any badge with the given block and keeps other extensions and registrations', () => {
    const wrong = localBadge({ tokenId: TOKEN, owner: OWNER, agentWallet: OTHER });
    const input = goodCardJson({
      capabilities: { extensions: [wrong.extension, { uri: 'urn:other', params: { a: 1 } }] },
      registrations: [...wrong.registrations, { agentId: 9, agentRegistry: 'eip155:84532:0x8004' }],
    });
    const { card } = transformCard(input, badge);
    const exts = (card['capabilities'] as { extensions: { uri: string; params: Record<string, unknown> }[] }).extensions;
    expect(exts.filter((e) => e.uri === BADGE_EXTENSION_URI)).toHaveLength(1);
    expect(exts.find((e) => e.uri === BADGE_EXTENSION_URI)?.params['agentWallet']).toBe(badge.extension.params.agentWallet);
    expect(exts.find((e) => e.uri === 'urn:other')).toBeDefined();
    expect(card['registrations']).toEqual([{ agentId: 9, agentRegistry: 'eip155:84532:0x8004' }, ...badge.registrations]);
  });

  it('changes nothing in a card that is already right, besides the badge block', () => {
    const { card, notes } = transformCard(goodCardJson(), badge);
    expect(card).toEqual(goodCardJson());
    expect(notes).toEqual(['Concordium badge block set (agentWallet = the registry agentWallet)']);
    expect(fieldDiff(goodCardJson(), card)).toEqual([]);
  });

  it('leaves unsafe hosts in place and reports them', () => {
    const input = goodCardJson({
      supportedInterfaces: [{ url: 'http://192.168.0.10:8080/a2a', protocolBinding: 'jsonrpc', protocolVersion: '0.3' }],
      provider: { url: 'https://admin.internal', organization: 'T' },
      iconUrl: 'ftp://files.team.example/i.png',
      documentationUrl: 'not a url',
    });
    const { card, unfixable } = transformCard(input, badge);
    expect((card['supportedInterfaces'] as { url: string }[])[0]).toEqual({ url: 'https://192.168.0.10:8080/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' });
    expect((card['provider'] as { url: string }).url).toBe('https://admin.internal');
    expect(unfixable).toEqual(
      expect.arrayContaining([
        expect.stringContaining('supportedInterfaces.0.url names an IP address'),
        expect.stringContaining('provider.url names a private host'),
        'iconUrl is not an http(s) URL',
        'documentationUrl is not a URL',
      ]),
    );
  });

  it.each([
    ['the legacy card', legacyCardJson()],
    ['a good card', goodCardJson()],
    ['unsafe hosts', goodCardJson({ supportedInterfaces: [{ url: 'http://u:p@10.1.2.3/a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }], services: [{ name: 'x', endpoint: 'http://api.team.example:8080/v1' }] })],
  ])('never changes a host (%s)', (_n, input) => {
    const { card } = transformCard(input, badge);
    const before = cardHosts(input);
    for (const h of cardHosts(card)) expect(before.has(h), h).toBe(true);
  });

  it('fills missing skill fields and the description from what the card has', () => {
    const { card, unfixable } = transformCard({ name: 'N', skills: [{ id: 'a' }, { id: 'b', name: 'B', description: '' }] }, badge);
    expect(card['skills']).toEqual([
      { id: 'a', name: 'a', description: 'a', tags: [] },
      { id: 'b', name: 'B', description: 'B', tags: [] },
    ]);
    expect(card['description']).toBe('N');
    expect(unfixable).toEqual([]);
    expect(transformCard({ description: 'no name' }, badge).unfixable).toContain('the card has no name');
  });

  it('does not mutate its input', () => {
    const input = legacyCardJson();
    const copy = structuredClone(input);
    transformCard(input, badge);
    expect(input).toEqual(copy);
  });
});

describe('fieldDiff', () => {
  it('lists adds, removes and replacements by path', () => {
    expect(fieldDiff({ a: 1, b: { c: 2 }, d: [1, 2], e: [1] }, { a: 1, b: { c: 3 }, d: [1, 5], e: [1, 2], f: true })).toEqual([
      { path: 'b.c', op: 'replace', before: 2, after: 3 },
      { path: 'd.1', op: 'replace', before: 2, after: 5 },
      { path: 'e', op: 'replace', before: [1], after: [1, 2] },
      { path: 'f', op: 'add', after: true },
    ]);
    expect(fieldDiff({ a: 1 }, {})).toEqual([{ path: 'a', op: 'remove', before: 1 }]);
    expect(fieldDiff(1, 2)).toEqual([{ path: '(root)', op: 'replace', before: 1, after: 2 }]);
  });
});
