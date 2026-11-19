import { BADGE_EXTENSION_URI, CCD_TAB_EXTENSION_URI, ccdTabExtension } from '@opentab/agent-kit';
import { localBadge } from '@opentab/onboard';
import type { AgentView } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { type LintReport, lintSubject, RULE_IDS, type RuleId } from '../src/index.js';
import { agentView, goodCardJson, OTHER, OWNER, sha, TOKEN, utf8, WALLET } from './fixtures.js';

/** Lints `card` as the registered card of TOKEN (its hash pinned unless `agent` says otherwise). */
function lintToken(card: Record<string, unknown> | Uint8Array, agent: Partial<AgentView> = {}): LintReport {
  const bytes = card instanceof Uint8Array ? card : utf8(JSON.stringify(card));
  return lintSubject({ mode: 'token', token: TOKEN, agent: agentView({ metadataHash: sha(bytes), ...agent }), bytes });
}

function status(r: LintReport, id: RuleId): string | undefined {
  return r.results.find((x) => x.id === id)?.status;
}

function withBadgeParams(edit: (p: Record<string, unknown>) => void): Record<string, unknown> {
  const card = goodCardJson();
  const ext = ((card['capabilities'] as { extensions: { params: Record<string, unknown> }[] }).extensions[0] as { params: Record<string, unknown> });
  edit(ext.params);
  return card;
}

describe('lint: a good card', () => {
  it('passes every error rule by token, with no warnings', () => {
    const r = lintToken(goodCardJson());
    expect(r.failed).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.pass).toBe(true);
    expect(r.results.map((x) => x.id)).toEqual(RULE_IDS);
    expect(status(r, 'ccdtab.params')).toBe('skip');
    expect(r.card?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('passes as an inline card, skipping what needs the registry', () => {
    const r = lintSubject({ mode: 'card', bytes: utf8(JSON.stringify(goodCardJson())) });
    expect(r.pass).toBe(true);
    for (const id of ['registry.agent', 'card.hash', 'card.fetched', 'badge.owner', 'badge.agent_wallet'] as const) expect(status(r, id), id).toBe('skip');
    expect(status(r, 'badge.verify_url')).toBe('pass');
  });

  it('skips only the hash for a draft checked against the record', () => {
    const r = lintSubject({ mode: 'draft', token: TOKEN, agent: agentView({ metadataHash: '00'.repeat(32) }), bytes: utf8(JSON.stringify(goodCardJson())) });
    expect(r.pass).toBe(true);
    expect(status(r, 'card.hash')).toBe('skip');
    expect(status(r, 'badge.agent_wallet')).toBe('pass');
  });
});

describe('lint: every rule fails when it should', () => {
  it.each<[string, () => LintReport, RuleId]>([
    ['card.fetched', () => lintSubject({ mode: 'token', token: TOKEN, agent: agentView(), bytes: null, fetchError: 'HTTP 404' }), 'card.fetched'],
    ['card.size', () => lintToken(utf8(JSON.stringify({ ...goodCardJson(), pad: 'x'.repeat(70_000) }))), 'card.size'],
    ['card.json (not JSON)', () => lintToken(utf8('<html>')), 'card.json'],
    ['card.json (an array)', () => lintToken(utf8('[1,2]')), 'card.json'],
    ['card.json (bad UTF-8)', () => lintToken(new Uint8Array([0x7b, 0xff, 0x7d])), 'card.json'],
    ['card.hash', () => lintToken(goodCardJson(), { metadataHash: '00'.repeat(32) }), 'card.hash'],
    ['a2a.schema (no supportedInterfaces)', () => lintToken({ ...goodCardJson(), supportedInterfaces: undefined }), 'a2a.schema'],
    ['a2a.schema (no defaultInputModes)', () => lintToken({ ...goodCardJson(), defaultInputModes: undefined }), 'a2a.schema'],
    ['a2a.interfaces (0.3 version)', () => lintToken({ ...goodCardJson(), supportedInterfaces: [{ url: 'https://agent.team.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '0.3' }] }), 'a2a.interfaces'],
    ['a2a.interfaces (unknown binding)', () => lintToken({ ...goodCardJson(), supportedInterfaces: [{ url: 'https://agent.team.example/a2a', protocolBinding: 'SOAP', protocolVersion: '1.0' }] }), 'a2a.interfaces'],
    ['url.valid', () => lintToken({ ...goodCardJson(), documentationUrl: 'docs' }), 'url.valid'],
    ['url.https', () => lintToken({ ...goodCardJson(), supportedInterfaces: [{ url: 'http://agent.team.example/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] }), 'url.https'],
    ['url.credentials', () => lintToken({ ...goodCardJson(), iconUrl: 'https://u:p@cdn.team.example/i.png' }), 'url.credentials'],
    ['url.public_host (IP)', () => lintToken({ ...goodCardJson(), supportedInterfaces: [{ url: 'https://10.0.0.5/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] }), 'url.public_host'],
    ['url.public_host (internal)', () => lintToken({ ...goodCardJson(), provider: { url: 'https://admin.internal', organization: 'T' } }), 'url.public_host'],
    ['registry.agent (missing)', () => lintSubject({ mode: 'token', token: TOKEN, agent: null, bytes: null }), 'registry.agent'],
    ['registry.agent (revoked)', () => lintToken(goodCardJson(), { status: 'Revoked' }), 'registry.agent'],
    ['registry.agent_uri (http)', () => lintToken(goodCardJson(), { agentUri: 'http://cards.team.example/a.json' }), 'registry.agent_uri'],
    ['registry.agent_uri (private)', () => lintToken(goodCardJson(), { agentUri: 'https://192.168.1.4/a.json' }), 'registry.agent_uri'],
    ['badge.present', () => lintToken({ ...goodCardJson(), capabilities: { extensions: [] } }), 'badge.present'],
    ['badge.embedding (legacy block)', () => lintToken({ ...goodCardJson(), capabilities: {}, concordium: localBadge({ tokenId: TOKEN, owner: OWNER, agentWallet: WALLET }).extension.params }), 'badge.embedding'],
    ['badge.well_formed (no agentWallet)', () => lintToken(withBadgeParams((p) => delete p['agentWallet'])), 'badge.well_formed'],
    ['badge.well_formed (no contracts)', () => lintToken(withBadgeParams((p) => delete p['contracts'])), 'badge.well_formed'],
    ['badge.token_address', () => lintToken({ ...goodCardJson(), capabilities: { extensions: [localBadge({ tokenId: 6n, owner: OWNER, agentWallet: WALLET }).extension] } }), 'badge.token_address'],
    ['badge.owner', () => lintToken(goodCardJson(), { ownerAccount: OTHER }), 'badge.owner'],
    ['badge.contracts', () => lintToken(withBadgeParams((p) => (p['contracts'] = { cis8004: 'ccd:x:1.0', cis8: 'ccd:x:2.0' }))), 'badge.contracts'],
    ['badge.verify', () => lintToken(withBadgeParams((p) => delete p['verify'])), 'badge.verify'],
    ['badge.verify_url', () => lintToken(withBadgeParams((p) => (p['verification'] = { verifyUrl: 'https://evil.example/check' }))), 'badge.verify_url'],
    ['badge.agent_wallet (registry differs)', () => lintToken(goodCardJson(), { agentWallet: OTHER }), 'badge.agent_wallet'],
    ['ccdtab.params', () => lintToken({ ...goodCardJson(), capabilities: { extensions: [localBadge({ tokenId: TOKEN, owner: OWNER, agentWallet: WALLET }).extension, { uri: CCD_TAB_EXTENSION_URI, params: { binding: 'ccd-tab/v2' } }] } }), 'ccdtab.params'],
  ])('%s', (_name, run, id) => {
    const r = run();
    expect(r.failed).toContain(id);
    expect(r.pass).toBe(false);
    const result = r.results.find((x) => x.id === id);
    expect(result?.message).not.toBe('ok');
  });

  it.each<[string, () => LintReport, RuleId]>([
    ['a2a.legacy_fields', () => lintToken({ ...goodCardJson(), url: 'https://agent.team.example/a2a', protocolVersion: '0.3.0' }), 'a2a.legacy_fields'],
    ['a2a.skills', () => lintToken({ ...goodCardJson(), skills: [] }), 'a2a.skills'],
    ['registry.wallet (unset)', () => lintToken(goodCardJson(), { agentWallet: null }), 'registry.wallet'],
    ['registry.wallet (owner)', () => lintToken(goodCardJson(), { agentWallet: OWNER }), 'registry.wallet'],
  ])('warns on %s', (_name, run, id) => {
    expect(run().warnings).toContain(id);
  });

  it('accepts a well-formed ccd-tab/v1 extension', () => {
    const r = lintToken({ ...goodCardJson(), capabilities: { extensions: [localBadge({ tokenId: TOKEN, owner: OWNER, agentWallet: WALLET }).extension, ccdTabExtension({ bureau: { index: 13064n, subindex: 0n } })] } });
    expect(status(r, 'ccdtab.params')).toBe('pass');
    expect(r.pass).toBe(true);
  });

  it('reports the JSON paths of failing URLs', () => {
    const r = lintToken({ ...goodCardJson(), iconUrl: 'https://127.0.0.1/i.png' });
    expect(r.results.find((x) => x.id === 'url.public_host')?.paths).toEqual(['iconUrl']);
  });

  it('checks the badge shape of an inline card without the registry', () => {
    const r = lintSubject({ mode: 'card', bytes: utf8(JSON.stringify(withBadgeParams((p) => ((p['agentWallet'] = 'nope'), (p['owner'] = { account: 'nope' }))))) });
    expect(r.failed).toEqual(expect.arrayContaining(['badge.agent_wallet', 'badge.owner']));
    const t = lintSubject({ mode: 'card', bytes: utf8(JSON.stringify(withBadgeParams((p) => (p['tokenAddress'] = 'ccd:x/cis-2:abc')))) });
    expect(t.failed).toContain('badge.token_address');
    expect(t.results.find((x) => x.id === 'badge.verify_url')?.status).toBe('skip');
  });

  it('skips the dependent badge rules when there is no badge, and card rules without a card', () => {
    const r = lintToken({ ...goodCardJson(), capabilities: {} });
    expect(r.failed).toEqual(['badge.present']);
    expect(status(r, 'badge.owner')).toBe('skip');
    const none = lintSubject({ mode: 'token', token: TOKEN, agent: agentView(), bytes: null, fetchError: 'HTTP 500' });
    expect(none.failed).toEqual(['card.fetched']);
    expect(status(none, 'a2a.schema')).toBe('skip');
  });

  it('never treats an unknown extension URI as the badge', () => {
    const r = lintToken({ ...goodCardJson(), capabilities: { extensions: [{ uri: `${BADGE_EXTENSION_URI}x`, params: {} }] } });
    expect(r.failed).toContain('badge.present');
  });
});
