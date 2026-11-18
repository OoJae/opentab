import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { sha256 } from '@noble/hashes/sha2.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  decodeDataUri,
  evaluateBadge,
  fetchAgentCard,
  parseAgentOfResponse,
  recomputeBadge,
  RegistryReader,
  toHex,
  type AgentView,
  type CardFetch,
} from '../src/index.js';
import { cardBytes, cardsFixture, FixtureGrpcClient, hostedFixture, recorded } from './helpers.js';

const agent1004 = parseAgentOfResponse(recorded('CIS-8004.agentOf', 'agent 1004'), 1004n) as AgentView;
const card1004 = cardBytes('1004');
const okCard = (body: Uint8Array, uri = agent1004.agentUri as string): CardFetch => ({ ok: true, uri, status: 200, body });
const enc = new TextEncoder();

/** Re-serialize the recorded card after editing it, and re-anchor the on-chain hash to the new bytes. */
function edited(mutate: (card: any) => void): { agent: AgentView; card: CardFetch } {
  const card = JSON.parse(new TextDecoder().decode(card1004));
  mutate(card);
  const body = enc.encode(JSON.stringify(card));
  return { agent: { ...agent1004, metadataHash: toHex(sha256(body)) }, card: okCard(body) };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

describe('local badge recomputation (recorded agent 1004 and its card)', () => {
  it('passes every check, wallet included, and agrees with the hosted verdict', () => {
    const v = evaluateBadge(1004n, agent1004, okCard(card1004));
    expect(v.issues).toEqual([]);
    expect(v.badgeValid).toBe(true);
    expect(v.walletMatches).toBe(true);
    expect(v.badge).toBe('JyP9YLib1wYgFmztkcKJL');
    expect(v.card?.sha256).toBe(agent1004.metadataHash);
    expect(v.card?.wallet).toBe(agent1004.agentWallet);
    const hosted = hostedFixture.rest[`check-badge/${v.badge}`] as { checks: Record<string, unknown>; badge_valid: boolean };
    expect(hosted.badge_valid).toBe(true);
    for (const [name, value] of Object.entries(hosted.checks)) {
      expect(v.checks[name as keyof typeof v.checks], name).toBe(value);
    }
  });

  it('detects a card whose bytes differ from metadata_hash (one byte changed)', () => {
    const tampered = Uint8Array.from(card1004);
    tampered[tampered.length - 2] = (tampered[tampered.length - 2] as number) ^ 0x20;
    const v = evaluateBadge(1004n, agent1004, okCard(tampered));
    expect(v.checks.hash_matches_on_chain).toBe(false);
    expect(v.badgeValid).toBe(false);
    expect(v.issues).toContain('card SHA-256 differs from on-chain metadata_hash');
  });

  it('detects a card wallet that differs from the registry wallet', () => {
    const { agent, card } = edited((c) => {
      c.capabilities.extensions[0].params.agentWallet = 'ccd:4221332d34e1694168c2a0c0b3fd0f27:3TQPM3BmXjumRmj27ZFAApWJzfqJojrL2jUzX86EtjBcbggRta';
    });
    const v = evaluateBadge(1004n, agent, card);
    expect(v.badgeValid).toBe(true); // the hosted-equivalent checks still pass
    expect(v.walletMatches).toBe(false);
    expect(v.issues).toContain('card agentWallet differs from the registry wallet');
  });

  it('requires a testnet CAIP-10 wallet in the card, and a wallet in the registry', () => {
    const mainnet = edited((c) => {
      c.capabilities.extensions[0].params.agentWallet = 'ccd:9dd9ca4d19e9393877d2c44b70f89acb:4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d';
    });
    expect(evaluateBadge(1004n, mainnet.agent, mainnet.card).walletMatches).toBe(false);
    const missing = edited((c) => delete c.capabilities.extensions[0].params.agentWallet);
    const m = evaluateBadge(1004n, missing.agent, missing.card);
    expect(m.walletMatches).toBe(false);
    expect(m.issues).toContain('badge has no agentWallet');
    const noRegistryWallet = evaluateBadge(1004n, { ...agent1004, agentWallet: null }, okCard(card1004));
    expect(noRegistryWallet.walletMatches).toBe(false);
    expect(noRegistryWallet.issues).toContain('registry has no agent_wallet');
  });

  it('checks the badge block fields', () => {
    const cases: [string, (c: any) => void, string][] = [
      ['token address', (c) => (c.capabilities.extensions[0].params.tokenAddress = 'ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:JyP9WgQTRrY6S5tFdiQi3'), 'token_address_matches'],
      ['owner', (c) => (c.capabilities.extensions[0].params.owner.account = 'ccd:4221332d34e1694168c2a0c0b3fd0f27:3TQPM3BmXjumRmj27ZFAApWJzfqJojrL2jUzX86EtjBcbggRta'), 'owner_matches'],
      ['contracts', (c) => (c.capabilities.extensions[0].params.contracts.cis8 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27:10081.0'), 'contracts_match'],
      ['verify text', (c) => delete c.capabilities.extensions[0].params.verify, 'verify_present'],
      ['verification', (c) => delete c.capabilities.extensions[0].params.verification, 'verification_present'],
      ['verify url', (c) => (c.capabilities.extensions[0].params.verification.verifyUrl = 'https://evil.example/ok'), 'verify_url_matches'],
    ];
    for (const [label, mutate, check] of cases) {
      const { agent, card } = edited(mutate);
      const v = evaluateBadge(1004n, agent, card);
      expect(v.checks[check as keyof typeof v.checks], label).toBe(false);
      expect(v.badgeValid, label).toBe(false);
    }
    const otherUrl = edited((c) => (c.capabilities.extensions[0].params.verification.verifyUrl += '?network=testnet'));
    expect(evaluateBadge(1004n, otherUrl.agent, otherUrl.card).checks.verify_url_matches).toBe(true);
  });

  it('reports missing, legacy and unreadable badges', () => {
    const none = edited((c) => (c.capabilities.extensions = []));
    expect(evaluateBadge(1004n, none.agent, none.card).checks).toMatchObject({ badge_present: false, badge_embedding: 'none' });
    const legacy = edited((c) => {
      c.concordium = c.capabilities.extensions[0].params;
      c.capabilities.extensions = [];
    });
    const l = evaluateBadge(1004n, legacy.agent, legacy.card);
    expect(l.checks.badge_embedding).toBe('legacy');
    expect(l.badgeValid).toBe(false);
    const notJson = evaluateBadge(1004n, { ...agent1004, metadataHash: toHex(sha256(enc.encode('<html>'))) }, okCard(enc.encode('<html>')));
    expect(notJson.checks.hash_matches_on_chain).toBe(true);
    expect(notJson.issues).toContain('card is not valid UTF-8 JSON');
  });

  it('handles missing and revoked agents and failed fetches', () => {
    const missing = evaluateBadge(5n, null, null);
    expect(missing.checks.on_chain_agent_found).toBe(false);
    expect(missing.badgeValid).toBe(false);
    expect(missing.onChain).toBeNull();
    const revoked = evaluateBadge(1004n, { ...agent1004, status: 'Revoked' }, okCard(card1004));
    expect(revoked.checks.status_active).toBe(false);
    expect(revoked.badgeValid).toBe(false);
    const failed = evaluateBadge(1004n, agent1004, { ok: false, uri: 'https://x', error: 'BLOCKED_ADDRESS: nope' });
    expect(failed.checks.card_fetched).toBe(false);
    expect(failed.issues).toContain('card not fetched: BLOCKED_ADDRESS: nope');
  });
});

describe('fetchAgentCard', () => {
  it('decodes data: URIs locally (base64 and percent-encoded) under the same cap', async () => {
    const b64 = `data:application/json;base64,${Buffer.from(card1004).toString('base64')}`;
    const r = await fetchAgentCard(b64);
    expect(r.ok).toBe(true);
    expect(toHex(sha256(r.body as Uint8Array))).toBe(agent1004.metadataHash);
    expect(decodeDataUri('data:,%7B%22a%22%3A1%7D')).toEqual(enc.encode('{"a":1}'));
    expect(decodeDataUri('data:text/plain,caf%C3%A9 ☕')).toEqual(enc.encode('café ☕'));
    expect(decodeDataUri('data:;base64,@@@')).toBeNull();
    expect(decodeDataUri('nope')).toBeNull();
    expect((await fetchAgentCard('data:;base64,%E0%A4%A')).ok).toBe(false);
    expect((await fetchAgentCard(`data:,${'a'.repeat(70_000)}`)).error).toMatch(/exceeds/);
  });

  it('never throws, and refuses non-https and private targets', async () => {
    expect((await fetchAgentCard('ipfs://bafy')).error).toMatch(/SCHEME_NOT_ALLOWED/);
    expect((await fetchAgentCard('http://example.com/card.json')).error).toMatch(/SCHEME_NOT_ALLOWED/);
    expect((await fetchAgentCard('https://10.0.0.1/card.json')).error).toMatch(/BLOCKED_ADDRESS/);
    expect((await fetchAgentCard('https://[::1]/card.json')).error).toMatch(/BLOCKED_ADDRESS/);
  });
});

describe('recomputeBadge end to end', () => {
  it('reads the recorded chain bytes, fetches the card over the SSRF-safe path and verifies it', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(card1004);
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // The recorded agent, but with its card served by the local test server.
    const reader = { agentOf: async () => ({ ...agent1004, agentUri: `${origin}/.well-known/agent-card.json` }) };
    const v = await recomputeBadge(reader, 1004n, { fetch: { testOnlyAllowOrigins: [origin] } });
    expect(v.badgeValid).toBe(true);
    expect(v.walletMatches).toBe(true);
    expect(v.card?.finalUrl).toBe(`${origin}/.well-known/agent-card.json`);
    // Without the test allow-list the same URL is refused (http and loopback).
    const refused = await recomputeBadge(reader, 1004n);
    expect(refused.checks.card_fetched).toBe(false);
  });

  it('runs on a RegistryReader over the recorded chain with an injected card fetcher', async () => {
    const reader = new RegistryReader(new FixtureGrpcClient());
    const fetched: string[] = [];
    const v = await recomputeBadge(reader, 1004n, {
      fetchCard: async (uri) => {
        fetched.push(uri);
        return okCard(card1004, uri);
      },
    });
    expect(fetched).toEqual([cardsFixture.cards[0]?.uri]);
    expect(v.badgeValid).toBe(true);
    expect(v.walletMatches).toBe(true);
    const revoked = await recomputeBadge(reader, 44n, { fetchCard: async () => okCard(card1004) });
    expect(revoked.checks.has_agent_uri).toBe(false);
    expect(revoked.card).toBeNull();
  });
});
