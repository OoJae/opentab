/**
 * `opentab verify agents`: the committed agent list, the hosted check-badge client (fake fetch), the
 * registry reads over recorded testnet answers, the per-agent checks over a fake registry, card host
 * and check-badge, then the command end to end through runCli, once with a card host that never
 * answers in time on a fake clock. The retries themselves are in test/httpRetry.test.ts; the live
 * run is in test/live.test.ts (LIVE=1).
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  base64urlEncode,
  cardKid,
  cardProtected,
  cardSigningInput,
  ed25519KeyId,
  ed25519PublicKey,
  ed25519Sign,
  encodeExternalKeyId,
  type ExternalKeyId,
  sha256,
  TESTNET_CAIP2,
  TESTNET_CIS8,
  TESTNET_GENESIS_HEX,
  toHex,
  utf8,
  withCardSignature,
} from '@opentab/codec';
import type { CardFetcher } from '@opentab/onboard';
import { type AgentView, agentBadge, ReadRetryExhaustedError, SafeFetchError, type SignerRegistration } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { chainFixture, FixtureGrpcClient } from '../../registry/test/helpers.js';
import { runCli } from '../src/cli.js';
import type { CommandEnv } from '../src/commands/env.js';
import type { cliConfig } from '../src/config.js';
import { CliError } from '../src/errors.js';
import type { CliIo } from '../src/io.js';
import { type CardGet, fetchCard } from '../src/liveCards.js';
import { type ListedAgent, listedAgents } from '../src/verify/agentList.js';
import { NodeAgentRegistry } from '../src/verify/agentReads.js';
import {
  type AgentCheckPorts,
  type AgentRegistryReader,
  CHECK_ACTIVE,
  CHECK_BADGE,
  CHECK_CARD,
  CHECK_REGISTERED,
  CHECK_SIGNATURE,
  CHECK_WALLET,
  BADGE_NOT_CHECKED,
  type CardResult,
  verifyAgent,
  verifyAgents,
} from '../src/verify/agents.js';
import { OutOfTimeError, ranOutOfTime } from '../src/verify/deadline.js';
import { chainLookupFailure, hostedCheckBadge, type HostedBadgeVerdict } from '../src/verify/hostedBadge.js';
import { HostedUnavailableError, hostedUnavailable } from '../src/verify/hostedVerdict.js';
import { account } from './world.js';

const REPO = path.resolve(import.meta.dirname, '..', '..', '..');
const OUR_TOKENS = [1492n, 1494n, 1495n, 1496n, 1497n, 1498n, 1513n];

describe('the committed agent list', () => {
  const agents = listedAgents();

  it("names OpenTab's seven agents (four production, three STAGED) by token id", () => {
    expect(agents.map((a) => a.tokenId)).toEqual(OUR_TOKENS);
    expect(agents.map((a) => a.slug)).toEqual(['scout', 'meter', 'notary', 'bureau', 'lapse-1', 'lapse-2', 'lapse-3']);
    expect(agents.filter((a) => a.staged).map((a) => a.slug)).toEqual(['lapse-1', 'lapse-2', 'lapse-3']);
    // Every pinned card is signed since the 26 Nov 2026 re-pin (spec §2.12): an unsigned one fails.
    expect(agents.every((a) => a.cardSigned)).toBe(true);
  });

  it('names each agent by its slug in the Railway topology (AGENT_SLUGS)', async () => {
    // Deliberately coupled: an agent added to infra/railway/topology.ts must also be added to the
    // `agents` of docs/deployments/testnet.json (and OUR_TOKENS above), so `verify agents` checks it.
    const { AGENT_SLUGS } = await import('../../../infra/railway/topology.js');
    expect(agents.map((a) => a.slug), 'testnet.json `agents` lists AGENT_SLUGS of infra/railway/topology.ts, in order').toEqual([...AGENT_SLUGS]);
  });

  it('matches the cards pinned for each agent in infra/cards (agent id and badge)', () => {
    for (const a of agents) {
      const dir = path.join(REPO, 'infra', 'cards', a.slug.startsWith('lapse') ? 'lapse' : a.slug);
      const cards = readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as { registrations?: { agentId?: number }[]; capabilities?: { extensions?: { params?: { tokenAddress?: string } }[] } });
      const own = cards.filter((c) => c.registrations?.some((r) => String(r.agentId) === a.tokenId.toString()));
      expect(own.length, a.slug).toBeGreaterThan(0);
      for (const c of own) {
        const tokenAddresses = (c.capabilities?.extensions ?? []).map((e) => e.params?.tokenAddress).filter((t) => t !== undefined);
        expect(tokenAddresses, a.slug).toContain(`ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:${agentBadge(a.tokenId)}`);
      }
    }
  });

  it('refuses a malformed list', () => {
    const one = { slug: 'scout', name: 'Scout', role: 'buyer', tokenId: '1492' };
    expect(listedAgents([one])).toEqual([{ slug: 'scout', name: 'Scout', role: 'buyer', tokenId: 1492n, staged: false, cardSigned: false }]);
    expect(listedAgents([{ ...one, cardSigned: true }])[0]?.cardSigned).toBe(true);
    for (const bad of [null, {}, [], [one, one], [{ ...one, role: 'admin' }], [{ ...one, tokenId: '01' }], [{ ...one, extra: 1 }], [{ ...one, tokenId: (1n << 64n).toString() }]]) {
      expect(() => listedAgents(bad), JSON.stringify(bad)).toThrow(CliError);
    }
  });
});

const BADGE_1492 = agentBadge(1492n);
const verdict = (patch: object = {}) => ({ token_id: 1492, token_address: BADGE_1492, badge_valid: true, issues: [], network: 'testnet', card_sha256: 'AB'.repeat(32), ...patch });

describe('hostedCheckBadge', () => {
  function fakeFetch(answers: (() => Response)[]): { fetch: typeof fetch; urls: string[] } {
    const urls: string[] = [];
    return {
      urls,
      fetch: (async (u: string | URL) => {
        urls.push(String(u));
        const next = answers.shift();
        if (next === undefined) throw new Error('no more answers');
        return next();
      }) as typeof fetch,
    };
  }
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status, headers });

  it('asks the testnet check-badge for the badge of the token and reads its verdict', async () => {
    const f = fakeFetch([json(verdict())]);
    const v = await hostedCheckBadge(f.fetch, 1492n);
    expect(f.urls).toEqual([`https://agent-registry-mcp.concordium.com/v1/check-badge/${BADGE_1492}?network=testnet`]);
    expect(v).toEqual({ url: f.urls[0], badgeValid: true, cardSha256: 'ab'.repeat(32), issues: [] });
    const invalid = await hostedCheckBadge(fakeFetch([json(verdict({ badge_valid: false, issues: ['card SHA-256 differs', { code: 'x' }], card_sha256: null }))]).fetch, 1492n);
    expect(invalid).toMatchObject({ badgeValid: false, cardSha256: null, issues: ['card SHA-256 differs', '{"code":"x"}'] });
  });

  it('waits out a short rate limit and asks again, at most three times', async () => {
    const slept: number[] = [];
    const sleep = async (ms: number) => void slept.push(ms);
    const ok = fakeFetch([json({}, 429, { 'retry-after': '2' }), json({}, 503), json(verdict())]);
    expect((await hostedCheckBadge(ok.fetch, 1492n, { sleep, random: () => 0 })).badgeValid).toBe(true);
    // Retry-After 2 s, then (none sent) the second backoff step, 1–2 s.
    expect(slept).toEqual([2000, 1000]);
    const tooMany = fakeFetch([0, 1, 2, 3].map(() => json({}, 429, { 'retry-after': '1' })));
    await expect(hostedCheckBadge(tooMany.fetch, 1492n, { sleep })).rejects.toThrow(/^the hosted registry is rate limiting \(HTTP 429\); gave up after 4 attempts/);
    expect(tooMany.urls).toHaveLength(4);
    const long = fakeFetch([json({}, 429, { 'retry-after': '60' })]);
    await expect(hostedCheckBadge(long.fetch, 1492n, { sleep })).rejects.toThrow(/rate limiting \(HTTP 429\); the server asks to wait 60 s: run again then$/);
    expect(long.urls).toHaveLength(1);
  });

  it('asks again after no answer in time, a connection error or a 5xx', async () => {
    const sleep = async () => undefined;
    const ok = fakeFetch([
      () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      },
      () => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 1.2.3.4:443'), { code: 'ECONNREFUSED' }) });
      },
      json(verdict()),
    ]);
    expect((await hostedCheckBadge(ok.fetch, 1492n, { sleep })).badgeValid).toBe(true);
    expect(ok.urls).toHaveLength(3);
    const down = fakeFetch([json({}, 500), json({}, 502), json({}, 504), json({ message: 'boom' }, 500)]);
    await expect(hostedCheckBadge(down.fetch, 1492n, { sleep })).rejects.toThrow(/\?network=testnet: HTTP 500; gave up after 4 attempts/);
    const offline = fakeFetch([0, 1, 2, 3].map(() => () => {
      throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND agent-registry-mcp.concordium.com') });
    }));
    await expect(hostedCheckBadge(offline.fetch, 1492n, { sleep })).rejects.toThrow(/: fetch failed \(getaddrinfo ENOTFOUND agent-registry-mcp\.concordium\.com\); gave up after 4 attempts/);
    // The service never answered: that says nothing about the badge (verify agents: not checked).
    for (const f of [fakeFetch([json({}, 500), json({}, 502), json({}, 504), json({}, 500)]), fakeFetch([0, 1, 2, 3].map(() => json({}, 429, { 'retry-after': '0' })))]) {
      const err = await hostedCheckBadge(f.fetch, 1492n, { sleep }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HostedUnavailableError);
      expect(hostedUnavailable(err)).toBe(true);
    }
  });

  it("asks again when the service could not read the chain itself, and says so if it never could", async () => {
    const sleep = async () => undefined;
    // As answered live on 25 Nov 2026 for an agent whose every on-chain check passed.
    const rpc502 = {
      severity: 'error',
      field: 'on_chain',
      message: 'on-chain lookup failed: chain RPC failed: invoke agentOf: RPC error: Call failed: status: Internal, message: "protocol error: received message with invalid compression flag: 10 (valid flags are 0 and 1) while receiving response with status: 502 Bad Gateway"',
    };
    const lookupFailed = json(verdict({ badge_valid: false, issues: [rpc502], card_sha256: null }));
    const ok = fakeFetch([lookupFailed, json(verdict())]);
    expect((await hostedCheckBadge(ok.fetch, 1492n, { sleep })).badgeValid).toBe(true);
    expect(ok.urls).toHaveLength(2);
    const never = fakeFetch([0, 1, 2, 3].map(() => lookupFailed));
    const err = await hostedCheckBadge(never.fetch, 1492n, { sleep }).then(
      () => new Error('no error'),
      (e: unknown) => e as Error,
    );
    expect(err.message).toMatch(/\?network=testnet: the service could not read the chain \(on-chain lookup failed: chain RPC failed: invoke agentOf: .{20,}…\); gave up after 4 attempts in \d+\.\d s$/);
    // Any other invalid verdict is the service's answer about the badge: reported at once.
    const invalid = fakeFetch([json(verdict({ badge_valid: false, issues: [{ field: 'card', message: 'card SHA-256 differs from the on-chain metadata_hash' }] }))]);
    expect(await hostedCheckBadge(invalid.fetch, 1492n, { sleep })).toMatchObject({ badgeValid: false });
    expect(invalid.urls).toHaveLength(1);
    expect(chainLookupFailure(['on-chain lookup failed', { field: 'card', message: 'on-chain lookup failed' }, { field: 'on_chain', message: 'agent not found' }])).toBeNull();
  });

  it('refuses an answer about another network or agent, an error status and a body that is not a verdict, at once', async () => {
    for (const [answer, why] of [
      [json(verdict({ network: 'mainnet' })), /for mainnet, not testnet$/],
      [json(verdict({ token_address: agentBadge(1n) })), /for badge .*, not /],
      [json(verdict({ token_id: 7 })), /for token 7, not 1492$/],
      [json({ message: 'nope' }, 404), /HTTP 404$/],
      [() => new Response('<html>'), /not JSON$/],
      [json({ ok: true }), /not a check-badge verdict \(badge_valid/],
      [() => new Response('{}', { headers: { 'content-length': String(1024 * 1024) } }), /larger than 262144 bytes$/],
    ] as const) {
      const f = fakeFetch([answer]);
      await expect(hostedCheckBadge(f.fetch, 1492n), String(why)).rejects.toThrow(why);
      expect(f.urls, String(why)).toHaveLength(1);
      // An answer: it fails the check, it is not the service being down.
      expect(hostedUnavailable(await hostedCheckBadge(fakeFetch([answer]).fetch, 1492n).catch((e: unknown) => e)), String(why)).toBe(false);
    }
  });
});

describe('NodeAgentRegistry (recorded testnet answers)', () => {
  const noWait = { sleep: async () => undefined, random: () => 0 };

  it('reads the genesis and agentOf, checking the registry modules once for every read', async () => {
    const client = new FixtureGrpcClient();
    const reg = new NodeAgentRegistry(client, { retry: noWait });
    expect(await reg.genesis()).toBe(chainFixture.genesis);
    const [a, b, none] = await Promise.all([reg.agentOf(1004n), reg.agentOf(882n), reg.agentOf(999_999_999n)]);
    expect(a).toMatchObject({ tokenId: 1004n, ownerAccount: '4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d', status: 'Active' });
    expect(b?.tokenId).toBe(882n);
    expect(none).toBeNull();
    // Both registries' instances, once.
    expect(client.count('getInstanceInfo')).toBe(2);
    expect(reg.retries()).toBe(0);
  });

  it('reads CIS-8 ownerOfKey for a card signer, as stored (recorded active binding of agent 882)', async () => {
    const client = new FixtureGrpcClient();
    const reg = new NodeAgentRegistry(client, { retry: noWait });
    const key = { namespace: 'solana:devnet', keyType: 'ed25519', publicKey: Uint8Array.from(Buffer.from('34857e4061edfd2199c57641842cc08e73133691a71f2f2ead12777ea215c846', 'hex')) };
    const r = await reg.ownerOfKey(key);
    expect(r).toMatchObject({ status: 'Active', owner: '4XvKUB5DupfotZED6ZCP1a1tVg3KCM65fsfq6cGUzGtX3TWsnX' });
    expect(Buffer.from(r?.externalKey ?? []).toString('hex')).toBe(toHex(encodeExternalKeyId(key)));
    expect(client.count('getInstanceInfo')).toBe(2);
  });

  it('fails every read when a registry runs another module than the pinned one', async () => {
    const client = new FixtureGrpcClient();
    client.moduleOverride.set('<12802,0>', 'ff'.repeat(32));
    const reg = new NodeAgentRegistry(client, { retry: noWait });
    await expect(reg.agentOf(1004n)).rejects.toThrow(/registry module changed: cis8004 <12802,0> expected/);
    await expect(reg.agentOf(882n)).rejects.toThrow(/registry module changed/);
  });

  it('asks again after a rate limit, and gives up as node_unavailable', async () => {
    const client = new FixtureGrpcClient();
    let failures = 2;
    const flaky = Object.assign(Object.create(client) as FixtureGrpcClient, {
      invokeContract: (...args: Parameters<FixtureGrpcClient['invokeContract']>) => {
        if (failures-- > 0) return Promise.reject(Object.assign(new Error('Received HTTP status code 429'), { code: 'UNAVAILABLE' }));
        return client.invokeContract(...args);
      },
    });
    const reg = new NodeAgentRegistry(flaky, { retry: noWait });
    expect((await reg.agentOf(1004n))?.tokenId).toBe(1004n);
    expect(reg.retries()).toBe(2);
    failures = 1_000;
    const tired = new NodeAgentRegistry(flaky, { retry: { ...noWait, attempts: 3 } });
    const err = await tired.agentOf(882n).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CliError);
    expect(err).toMatchObject({ code: 'node_unavailable', message: expect.stringMatching(/^CIS-8004\.agentOf 882: gave up after 3 attempts/) });
  });
});

/**
 * OpenTab's agents as the fakes serve them: each with its own owner, wallet and pinned card. With
 * `signed`, each agent the committed list marks `cardSigned` pins a card signed by a key its owner
 * bound in CIS-8, as on testnet; without it every card is unsigned.
 */
function makeAgents(opts: { readonly signed?: boolean } = {}) {
  const agents = listedAgents();
  const views = new Map<bigint, AgentView>();
  const cards = new Map<string, Uint8Array>();
  for (const a of agents) {
    const card = utf8(JSON.stringify({ name: a.name, registrations: [{ agentId: Number(a.tokenId) }] }));
    const uri = `https://${a.slug}.opentab.example/cards/${toHex(sha256(card))}.json`;
    cards.set(uri, card);
    views.set(a.tokenId, {
      tokenId: a.tokenId,
      ownerAccount: account(`owner ${a.slug}`),
      agentUri: uri,
      metadataHash: toHex(sha256(card)),
      externalReference: null,
      agentWallet: account(`wallet ${a.slug}`),
      status: 'Active',
      registeredAt: 1_795_000_000_000n,
      revokedAt: null,
      revocationReason: null,
      onChainMetadata: [],
    });
  }
  const badges = new Map<bigint, HostedBadgeVerdict | Error>(agents.map((a) => [a.tokenId, { url: `https://hosted.example/${a.tokenId}`, badgeValid: true, cardSha256: null, issues: [] }]));
  /** CIS-8 bindings by serialized key id (hex). */
  const bindings = new Map<string, SignerRegistration>();
  const registry: AgentRegistryReader & { genesisHex: string; failing: Set<bigint>; cis8Down: boolean } = {
    genesisHex: TESTNET_GENESIS_HEX,
    failing: new Set<bigint>(),
    cis8Down: false,
    genesis: async () => registry.genesisHex,
    agentOf: async (id) => {
      if (registry.failing.has(id)) throw new CliError('node_unavailable', `CIS-8004.agentOf ${id}: gave up after 12 attempts`);
      return views.get(id) ?? null;
    },
    ownerOfKey: async (key: ExternalKeyId) => {
      if (registry.cis8Down) throw new CliError('node_unavailable', 'CIS-8.ownerOfKey: gave up after 12 attempts');
      return bindings.get(toHex(encodeExternalKeyId(key))) ?? null;
    },
  };
  const fetchCard = async (url: string): Promise<CardResult> => {
    const body = cards.get(url);
    return body === undefined ? { ok: false, error: 'HTTP 404' } : { ok: true, body };
  };
  const checkBadge = async (tokenId: bigint): Promise<HostedBadgeVerdict> => {
    const v = badges.get(tokenId);
    if (v === undefined || v instanceof Error) throw v ?? new Error('no verdict');
    return v;
  };
  const ports: AgentCheckPorts = { registry, fetchCard, checkBadge };
  const patch = (id: bigint, p: Partial<AgentView>): void => void views.set(id, { ...views.get(id)!, ...p });
  /** Pins a copy of the agent's card signed by a TEST-ONLY session key, bound in CIS-8 as `binding` says. */
  const pinSigned = (id: bigint, binding: Partial<SignerRegistration> | null = {}): string => {
    const seed = sha256(utf8(`opentab test-only seed: cli card ${id}`));
    const keyId = ed25519KeyId(ed25519PublicKey(seed));
    const base = {
      name: `Agent ${id}`,
      description: 'A TEST-ONLY card.',
      supportedInterfaces: [{ url: 'https://agent.opentab.example/a2a/v1', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      version: '1.0.0',
      capabilities: {},
      defaultInputModes: ['application/json'],
      defaultOutputModes: ['application/json'],
      skills: [{ id: 's', name: 'S', description: 'S.', tags: ['t'] }],
      registrations: [{ agentId: Number(id) }],
    };
    const prot = cardProtected(cardKid({ chain: TESTNET_CAIP2, cis8: TESTNET_CIS8, keyId }));
    const card = utf8(JSON.stringify(withCardSignature(base, { protected: prot, signature: base64urlEncode(ed25519Sign(cardSigningInput(prot, base), seed)) })));
    const uri = `https://agent.opentab.example/cards/${toHex(sha256(card))}.json`;
    cards.set(uri, card);
    patch(id, { agentUri: uri, metadataHash: toHex(sha256(card)) });
    if (binding !== null) bindings.set(toHex(encodeExternalKeyId(keyId)), { status: 'Active', owner: views.get(id)!.ownerAccount, externalKey: encodeExternalKeyId(keyId), ...binding });
    return uri;
  };
  if (opts.signed === true) for (const a of agents) if (a.cardSigned) pinSigned(a.tokenId);
  return { agents, views, cards, badges, registry, ports, patch, pinSigned };
}

const check = (r: { checks: readonly { name: string; ok: boolean; detail: string }[] }, name: string) => r.checks.find((c) => c.name === name);

describe('verifyAgent', () => {
  // Not strict: these tests check each result on an unsigned card; the strict case has its own test.
  const scout = (w: ReturnType<typeof makeAgents>): ListedAgent => ({ ...w.agents[0]!, cardSigned: false });

  it('passes an Active agent with its own wallet, its pinned card and a valid hosted badge', async () => {
    const w = makeAgents();
    const r = await verifyAgent(w.ports, scout(w));
    expect(r.ok).toBe(true);
    expect(r.subject).toBe('agent 1492 Scout (buyer)');
    expect(r.checks.map((c) => c.name)).toEqual([CHECK_REGISTERED, CHECK_ACTIVE, CHECK_WALLET, CHECK_CARD, CHECK_BADGE, CHECK_SIGNATURE]);
    expect(check(r, CHECK_SIGNATURE)).toEqual({ name: CHECK_SIGNATURE, ok: true, detail: 'unsigned' });
    expect(r.facts).toMatchObject({ badge: BADGE_1492, owner: account('owner scout'), 'agent wallet': account('wallet scout') });
    const lapse = await verifyAgent(w.ports, w.agents[4]!);
    expect(lapse.facts.staged).toMatch(/not a customer/);
  });

  it('fails an agent the registry does not know, and checks nothing else', async () => {
    const w = makeAgents();
    w.views.delete(1492n);
    const r = await verifyAgent(w.ports, scout(w));
    expect(r.ok).toBe(false);
    expect(r.checks).toEqual([{ name: CHECK_REGISTERED, ok: false, detail: 'agentOf(1492) answers None' }]);
  });

  it('fails a revoked agent', async () => {
    const w = makeAgents();
    w.patch(1492n, { status: 'Revoked', revocationReason: 'key lost' });
    const r = await verifyAgent(w.ports, scout(w));
    expect(check(r, CHECK_ACTIVE)).toEqual({ name: CHECK_ACTIVE, ok: false, detail: 'Revoked: key lost' });
    expect(r.ok).toBe(false);
  });

  it('fails an agent without a wallet, with the owner as wallet, or with an alias of the owner', async () => {
    const w = makeAgents();
    const owner = account('owner scout');
    const aliasBytes = accountAddressFromBase58(owner);
    aliasBytes[31] = aliasBytes[31]! ^ 1;
    for (const [wallet, detail] of [
      [null, 'no agentWallet on chain'],
      [owner, 'it is the owner'],
      [accountAddressToBase58(aliasBytes), 'it is an alias of the owner'],
    ] as const) {
      w.patch(1492n, { agentWallet: wallet });
      expect(check(await verifyAgent(w.ports, scout(w)), CHECK_WALLET), String(wallet)).toEqual({ name: CHECK_WALLET, ok: false, detail });
    }
  });

  it('fails a card that is not the pinned one, cannot be fetched, or is not named on chain', async () => {
    const w = makeAgents();
    const uri = w.views.get(1492n)!.agentUri!;
    w.cards.set(uri, utf8('{"name":"Scout","tampered":true}'));
    const swapped = check(await verifyAgent(w.ports, scout(w)), CHECK_CARD);
    expect(swapped?.ok).toBe(false);
    expect(swapped?.detail).toBe(`the card hashes to ${toHex(sha256(utf8('{"name":"Scout","tampered":true}')))}, the chain pins ${w.views.get(1492n)!.metadataHash}`);
    w.cards.delete(uri);
    expect(check(await verifyAgent(w.ports, scout(w)), CHECK_CARD)).toEqual({ name: CHECK_CARD, ok: false, detail: `${uri}: HTTP 404` });
    w.patch(1492n, { metadataHash: null });
    expect(check(await verifyAgent(w.ports, scout(w)), CHECK_CARD)?.detail).toBe('no metadata_hash on chain');
    w.patch(1492n, { agentUri: null });
    expect(check(await verifyAgent(w.ports, scout(w)), CHECK_CARD)?.detail).toBe('no agent_uri on chain');
  });

  it('fails when the hosted check-badge says the badge is invalid or gives no verdict', async () => {
    const w = makeAgents();
    w.badges.set(1492n, { url: 'https://hosted.example/1492', badgeValid: false, cardSha256: null, issues: ['a', 'b', 'c', 'd'] });
    expect(check(await verifyAgent(w.ports, scout(w)), CHECK_BADGE)).toEqual({ name: CHECK_BADGE, ok: false, detail: 'badge_valid false; issues: a; b; c; …' });
    w.badges.set(1492n, new Error('the hosted registry is rate limiting (HTTP 429); run again in 60 s'));
    const r = await verifyAgent(w.ports, scout(w));
    expect(check(r, CHECK_BADGE)).toEqual({ name: CHECK_BADGE, ok: false, detail: 'the hosted registry is rate limiting (HTTP 429); run again in 60 s' });
    // The chain's own checks still ran and passed.
    expect(r.checks.filter((c) => c.ok).map((c) => c.name)).toEqual([CHECK_REGISTERED, CHECK_ACTIVE, CHECK_WALLET, CHECK_CARD, CHECK_SIGNATURE]);
  });

  it('reports the check-badge "not checked", not failed, when the hosted service never answered', async () => {
    const w = makeAgents();
    w.badges.set(1492n, new HostedUnavailableError('https://agent-registry-mcp.concordium.com/v1/check-badge/x?network=testnet: HTTP 502; gave up after 4 attempts in 3.0 s'));
    const r = await verifyAgent(w.ports, scout(w));
    expect(r.ok).toBe(true);
    expect(r.checks.map((c) => c.name)).toEqual([CHECK_REGISTERED, CHECK_ACTIVE, CHECK_WALLET, CHECK_CARD, CHECK_SIGNATURE]);
    expect(r.facts[BADGE_NOT_CHECKED]).toBe('not checked: the hosted service did not answer (https://agent-registry-mcp.concordium.com/v1/check-badge/x?network=testnet: HTTP 502; gave up after 4 attempts in 3.0 s)');
    // An agent that fails a chain check still fails.
    w.patch(1492n, { status: 'Revoked' });
    expect((await verifyAgent(w.ports, scout(w))).ok).toBe(false);
  });

  it("passes a card signed by a key CIS-8 binds to the owner, naming the signer", async () => {
    const w = makeAgents();
    w.pinSigned(1492n);
    const r = await verifyAgent(w.ports, scout(w));
    expect(r.ok).toBe(true);
    expect(check(r, CHECK_SIGNATURE)?.detail).toMatch(/^EdDSA by ccdtab:session-v1 key [0-9a-f]{8}…[0-9a-f]{4}, Active for the owner in CIS-8 <12801,0>$/);
    expect(r.facts['card signature']).toBe('valid');
    expect(r.facts['card signer kid']).toMatch(/^urn:ccd-tab:cis8:ccd:4221332d34e1694168c2a0c0b3fd0f27:12801\.0:11000000/);
    expect(r.facts['card members outside A2A (pinned by metadata_hash, not signed)']).toBe('registrations');
  });

  it('fails a signature whose key is unbound, revoked or another account’s, and a CIS-8 that cannot be read', async () => {
    const w = makeAgents();
    for (const [binding, code] of [
      [null, 'key_not_registered'],
      [{ status: 'Revoked' as const }, 'key_revoked'],
      [{ owner: account('someone else') }, 'key_other_owner'],
    ] as const) {
      w.pinSigned(1492n, binding);
      const r = await verifyAgent(w.ports, scout(w));
      expect(r.ok).toBe(false);
      expect(check(r, CHECK_SIGNATURE)?.detail).toMatch(new RegExp(`^signature 0: ${code} `));
      expect(r.facts['card signature']).toBe('invalid');
    }
    w.pinSigned(1492n);
    w.registry.cis8Down = true;
    expect(check(await verifyAgent(w.ports, scout(w)), CHECK_SIGNATURE)).toEqual({ name: CHECK_SIGNATURE, ok: false, detail: 'CIS-8 could not be read: CIS-8.ownerOfKey: gave up after 12 attempts' });
  });

  it('fails an unsigned card when the agent is listed with cardSigned, and skips the check without the pinned card', async () => {
    const w = makeAgents();
    const strict = { ...scout(w), cardSigned: true };
    expect(check(await verifyAgent(w.ports, strict), CHECK_SIGNATURE)).toEqual({
      name: CHECK_SIGNATURE,
      ok: false,
      detail: 'unsigned, but docs/deployments/testnet.json lists this agent with cardSigned',
    });
    w.pinSigned(1492n);
    expect(check(await verifyAgent(w.ports, strict), CHECK_SIGNATURE)?.ok).toBe(true);
    w.cards.delete(w.views.get(1492n)!.agentUri!);
    // The card check fails; the signature check is not counted against the agent a second time.
    const r = await verifyAgent(w.ports, strict);
    expect([r.ok, check(r, CHECK_CARD)?.ok, check(r, CHECK_SIGNATURE)]).toEqual([false, false, undefined]);
    expect(r.facts['card signature']).toBe('not checked: no pinned card (see the card check)');
  });

  it('passes a card signed only by keys outside CIS-8 (a stock A2A SDK) without checking it, unless cardSigned', async () => {
    const w = makeAgents();
    const card = {
      name: 'Agent',
      description: 'A TEST-ONLY card.',
      supportedInterfaces: [{ url: 'https://agent.opentab.example/a2a/v1', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      version: '1.0.0',
      capabilities: {},
      defaultInputModes: ['application/json'],
      defaultOutputModes: ['application/json'],
      skills: [{ id: 's', name: 'S', description: 'S.', tags: ['t'] }],
      signatures: [{ protected: base64urlEncode(utf8('{"alg":"ES256","kid":"hs-interop-test-v1","typ":"JOSE"}')), signature: base64urlEncode(new Uint8Array(64)) }],
    };
    const bytes = utf8(JSON.stringify(card));
    const uri = `https://agent.opentab.example/cards/${toHex(sha256(bytes))}.json`;
    w.cards.set(uri, bytes);
    w.patch(1492n, { agentUri: uri, metadataHash: toHex(sha256(bytes)) });
    const r = await verifyAgent(w.ports, scout(w));
    expect(r.ok).toBe(true);
    expect(check(r, CHECK_SIGNATURE)?.detail).toBe('signed only by keys outside CIS-8, not checked (signature 0: alg "ES256", kid "hs-interop-test-v1")');
    expect(r.facts['card signature']).toBe('unverifiable');
    expect(check(await verifyAgent(w.ports, { ...scout(w), cardSigned: true }), CHECK_SIGNATURE)?.ok).toBe(false);
  });
});

describe('verifyAgents', () => {
  it('checks every listed agent, and reports one that could not be read without stopping the others', async () => {
    const w = makeAgents({ signed: true });
    const all = await verifyAgents(w.ports, w.agents, { now: () => 0 });
    expect(all.ok).toBe(true);
    expect(all.children.map((c) => c.subject)).toEqual([
      'agent 1492 Scout (buyer)',
      'agent 1494 Meter (seller)',
      'agent 1495 Notary (seller)',
      'agent 1496 Bureau (operator)',
      'agent 1497 Lapse-1 (STAGED) (buyer)',
      'agent 1498 Lapse-2 (STAGED) (buyer)',
      'agent 1513 Lapse-3 (STAGED) (buyer)',
    ]);
    expect(all.facts.passed).toBe('7 of 7');
    w.registry.failing.add(1495n);
    const one = await verifyAgents(w.ports, w.agents, { now: () => 0 });
    expect(one.ok).toBe(false);
    expect(one.facts.passed).toBe('6 of 7');
    expect(one.children[2]).toMatchObject({ subject: 'agent 1495 Notary (seller)', ok: false, checks: [{ name: 'verifiable', ok: false, detail: expect.stringMatching(/gave up after 12 attempts/) }] });
  });

  it('reports agents not reached within the time limit as not checked', async () => {
    const w = makeAgents({ signed: true });
    let t = 0;
    // Each registry read takes 30 s on this clock; one agent at a time, 60 s in all.
    const slow: AgentCheckPorts = { ...w.ports, registry: { ...w.registry, agentOf: async (id) => ((t += 30_000), w.registry.agentOf(id)) } };
    const r = await verifyAgents(slow, w.agents, { concurrency: 1, deadlineMs: 60_000, startedAt: 0, now: () => t });
    expect(r.ok).toBe(false);
    expect(r.children.filter((c) => c.ok)).toHaveLength(3);
    expect(r.children.at(-1)?.checks[0]?.detail).toBe('not checked: over the 60 s limit');
    expect(check(r, 'checked in under 60 s')?.ok).toBe(false);
  });

  it('reports an agent whose CIS-8 read, card fetch or check-badge the deadline cut as not checked, never as a failed check', async () => {
    const w = makeAgents({ signed: true });
    const owner1492 = w.views.get(1492n)!.ownerAccount;
    const uri1494 = w.views.get(1494n)!.agentUri!;
    const uri1496 = w.views.get(1496n)!.agentUri!;
    // What each port gives when the command's deadline cut it (grpc.ts, liveCards.ts, hostedBadge.ts).
    const cis8Cut = new ReadRetryExhaustedError({ label: 'CIS-8.ownerOfKey 850df10b…', attempts: 1, elapsedMs: 200, budgetMs: 200, outOfTime: true, last: undefined, cutInFlight: true });
    const ports: AgentCheckPorts = {
      registry: {
        ...w.registry,
        ownerOfKey: async (key) => {
          const r = await w.registry.ownerOfKey(key);
          if (r?.owner === owner1492) throw new CliError('node_unavailable', cis8Cut.message, { cause: cis8Cut });
          return r;
        },
      },
      fetchCard: async (url) => {
        if (url === uri1494) return { ok: false, error: 'no answer within 2.8 s; out of time after 1 attempt in 3.0 s', outOfTime: true };
        // An answer, not a cut: still a failed check.
        if (url === uri1496) return { ok: false, error: 'HTTP 404' };
        return w.ports.fetchCard(url);
      },
      checkBadge: async (tokenId) => {
        if (tokenId === 1495n) throw new OutOfTimeError('https://hosted.example/1495: no answer within 0.4 s; out of time after 1 attempt in 0.7 s');
        return w.ports.checkBadge(tokenId);
      },
    };
    await expect(verifyAgent(ports, w.agents[0]!)).rejects.toSatisfy(ranOutOfTime);
    const r = await verifyAgents(ports, w.agents, { deadlineMs: 60_000, startedAt: 0, now: () => 3_000 });
    expect(r.children.map((c) => [c.subject.split(' ').slice(0, 2).join(' '), c.ok, c.checks.find((k) => !k.ok)?.detail ?? null])).toEqual([
      ['agent 1492', false, `not checked: ${cis8Cut.message}`],
      ['agent 1494', false, `not checked: card at ${uri1494}: no answer within 2.8 s; out of time after 1 attempt in 3.0 s`],
      ['agent 1495', false, 'not checked: hosted check-badge: https://hosted.example/1495: no answer within 0.4 s; out of time after 1 attempt in 0.7 s'],
      ['agent 1496', false, `${uri1496}: HTTP 404`],
      ['agent 1497', true, null],
      ['agent 1498', true, null],
      ['agent 1513', true, null],
    ]);
    expect(r.facts['not checked in time']).toBe('3 of 7');
    expect(check(r, 'checked in under 60 s')).toEqual({
      name: 'checked in under 60 s',
      ok: false,
      detail: '3.0 s; 3 agents not checked in time: the node or a host was slow; run it again, or allow more time with --timeout 120',
    });
  });

  it('fails "checked in under" a run that took the whole time limit (under, not at)', async () => {
    const w = makeAgents({ signed: true });
    let t = 0;
    const atLimit: AgentCheckPorts = { ...w.ports, registry: { ...w.registry, agentOf: async (id) => ((t = 60_000), w.registry.agentOf(id)) } };
    const r = await verifyAgents(atLimit, w.agents.slice(0, 1), { deadlineMs: 60_000, startedAt: 0, now: () => t });
    expect(r.children[0]?.ok).toBe(true);
    expect(check(r, 'checked in under 60 s')).toEqual({ name: 'checked in under 60 s', ok: false, detail: '60.0 s' });
    t = 0;
    const justUnder: AgentCheckPorts = { ...w.ports, registry: { ...w.registry, agentOf: async (id) => ((t = 59_999), w.registry.agentOf(id)) } };
    expect((await verifyAgents(justUnder, w.agents.slice(0, 1), { deadlineMs: 60_000, startedAt: 0, now: () => t })).ok).toBe(true);
  });

  it('fails an empty list', async () => {
    const w = makeAgents({ signed: true });
    expect((await verifyAgents(w.ports, [], { now: () => 0 })).ok).toBe(false);
  });
});

describe('opentab verify agents', () => {
  const START = Date.parse('2026-11-25T12:00:00Z');

  interface RunOptions {
    /** The command's clock. Default: fixed at START. */
    readonly now?: () => number;
    /** The card fetch the environment builds for a deadline. Default: the fake card host. */
    readonly cards?: (deadlineAt: number | undefined) => CardFetcher;
  }

  function run(args: string[], w: ReturnType<typeof makeAgents>, fetchImpl?: typeof fetch, opts: RunOptions = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = {
      stdout: (t) => void out.push(t),
      stderr: (t) => void err.push(t),
      env: {},
      readFile: async () => {
        throw new Error('no files');
      },
      writeFile: async () => {
        throw new Error('no files');
      },
      // The hosted check-badge: valid for every badge asked.
      fetch:
        fetchImpl ??
        ((async (u: string | URL) => {
          const badge = /\/v1\/check-badge\/([1-9A-HJ-NP-Za-km-z]+)\?network=testnet$/.exec(String(u))?.[1];
          return badge === undefined ? new Response('not found', { status: 404 }) : new Response(JSON.stringify({ token_address: badge, badge_valid: true, issues: [], network: 'testnet' }));
        }) as typeof fetch),
      now: opts.now ?? (() => START),
      prompt: async () => '',
    };
    const deadlines: (number | undefined)[] = [];
    const cardDeadlines: (number | undefined)[] = [];
    const makeEnv = (cio: CliIo, config: ReturnType<typeof cliConfig>): CommandEnv => ({
      io: cio,
      config,
      verifyChain: async () => {
        throw new Error('verify agents reads no bureau');
      },
      agentRegistry: async (opts) => {
        deadlines.push(opts?.deadlineAt);
        return w.registry;
      },
      indexer: () => null,
      onboardChain: async () => {
        throw new Error('no onboarding');
      },
      mcp: async () => null,
      settler: () => ({ settle: async () => null }),
      cardFetcher: (o) => {
        cardDeadlines.push(o?.deadlineAt);
        return opts.cards?.(o?.deadlineAt) ?? { fetch: w.ports.fetchCard };
      },
      close: async () => undefined,
    });
    return { code: runCli(args, io, makeEnv), out, err, deadlines, cardDeadlines };
  }

  it('prints PASS per agent and exits 0; --json is the same report', async () => {
    const w = makeAgents({ signed: true });
    const r = run(['verify', 'agents'], w);
    expect(await r.code).toBe(0);
    const text = r.out.join('');
    expect(text).toMatch(/^PASS OpenTab's agents on testnet/);
    for (const id of OUR_TOKENS) expect(text).toContain(`PASS agent ${id} `);
    expect(text).toContain(`ok   ${CHECK_BADGE}: badge_valid true`);
    // The node reads and the card fetches share one deadline: the command's start + --timeout.
    expect(r.deadlines).toEqual([START + 60_000]);
    expect(r.cardDeadlines).toEqual([START + 60_000]);
    const j = run(['verify', 'agents', '--json', '--timeout', '30'], w);
    expect(await j.code).toBe(0);
    expect(JSON.parse(j.out.join(''))).toMatchObject({ ok: true, facts: { passed: '7 of 7' } });
    expect(j.deadlines).toEqual([START + 30_000]);
    expect(j.cardDeadlines).toEqual([START + 30_000]);
  });

  it('ends by --timeout when the card host never answers in time (fake clock)', async () => {
    const w = makeAgents({ signed: true });
    const clock = { t: START };
    const now = () => clock.t;
    const sleep = async (ms: number) => void (clock.t += ms);
    // Every card request uses all of the time it is given, and then times out.
    const tried: number[] = [];
    const slowHost: CardGet = async (url, timeoutMs) => {
      tried.push(timeoutMs);
      clock.t += timeoutMs;
      throw new SafeFetchError('TIMEOUT', `no complete response within ${timeoutMs} ms`, url);
    };
    const r = run(['verify', 'agents', '--json', '--timeout', '40'], w, undefined, {
      now,
      cards: (deadlineAt) => ({ fetch: (url) => fetchCard(url, { get: slowHost, deadlineAt, now, sleep, random: () => 0 }) }),
    });
    expect(await r.code).toBe(1);
    expect(clock.t - START).toBeLessThanOrEqual(40_000);
    expect(tried.length).toBeGreaterThan(0);
    expect(tried.every((ms) => ms > 0 && ms <= 15_000)).toBe(true);
    const report = JSON.parse(r.out.join('')) as {
      checks: { name: string; ok: boolean; detail: string }[];
      facts: Record<string, string>;
      children: { ok: boolean; checks: { name: string; ok: boolean; detail: string }[] }[];
    };
    expect(report.checks.find((c) => c.name === 'checked in under 40 s')).toMatchObject({ ok: false, detail: expect.stringMatching(/; 7 agents not checked in time: .* --timeout 80$/) });
    // No card was answered in time: every agent is not checked, none failed a card check.
    expect(report.facts['not checked in time']).toBe('7 of 7');
    const details = report.children.map((c) => c.checks.find((k) => !k.ok)?.detail ?? '');
    for (const d of details) {
      expect(d).toMatch(/^not checked: (card at https:\/\/[^ ]+: (TIMEOUT: no complete response within \d+ ms; out of time after \d attempts? in \d+\.\d s|not attempted: no time left before the deadline)|over the 40 s limit)$/);
    }
    expect(details.some((d) => d.includes('out of time'))).toBe(true);
    expect(report.children.flatMap((c) => c.checks.filter((k) => k.name === CHECK_CARD))).toEqual([]);
  });

  it('exits 1 when a check fails, refuses a node that is not testnet, and takes no argument', async () => {
    const w = makeAgents({ signed: true });
    w.patch(1496n, { agentWallet: w.views.get(1496n)!.ownerAccount });
    const failed = run(['verify', 'agents'], w);
    expect(await failed.code).toBe(1);
    expect(failed.out.join('')).toMatch(/FAIL agent 1496 Bureau \(operator\)\n.*\n.*\n {4}FAIL agentWallet is set and is not the owner: it is the owner/);
    // A 502 is asked again (Retry-After 0: no wait in this test). A hosted service that never
    // answers is not checked: every agent passes on its chain and card checks, and the report says so.
    let asked = 0;
    const hostedDown = run(['verify', 'agents'], makeAgents({ signed: true }), (async () => (asked++, new Response('down', { status: 502, headers: { 'retry-after': '0' } }))) as typeof fetch);
    expect(await hostedDown.code).toBe(0);
    const downText = hostedDown.out.join('');
    expect(downText).not.toMatch(/FAIL/);
    expect(downText).toMatch(/· {4}hosted check-badge: not checked: the hosted service did not answer \(.*HTTP 502; gave up after 4 attempts/);
    expect(downText).toContain(`·    hosted check-badge not checked: ${OUR_TOKENS.length} of ${OUR_TOKENS.length}: the Concordium Agent Registry's hosted service did not answer;`);
    expect(asked).toBe(4 * OUR_TOKENS.length);
    const mainnet = makeAgents({ signed: true });
    mainnet.registry.genesisHex = '00'.repeat(32);
    const wrong = run(['verify', 'agents'], mainnet);
    expect(await wrong.code).toBe(1);
    expect(wrong.err.join('')).toMatch(/^opentab: wrong_network: /);
    const usage = run(['verify', 'agents', '1492'], w);
    expect(await usage.code).toBe(2);
    expect(usage.err.join('')).toMatch(/verify agents takes no argument/);
  });

  it('--token checks one agent of any team with the same checks', async () => {
    const w = makeAgents();
    const one = run(['verify', 'agents', '--token', '1494', '--json'], w);
    expect(await one.code).toBe(0);
    const report = JSON.parse(one.out.join('')) as { subject: string; facts: Record<string, string>; children: { subject: string; checks: { name: string; ok: boolean }[] }[] };
    expect(report.subject).toBe('agent 1494 on testnet');
    expect(report.facts['passed']).toBe('1 of 1');
    // Named by its token only: no name or role is claimed for it.
    expect(report.children.map((c) => c.subject)).toEqual(['agent 1494']);
    expect(report.children[0]?.checks.map((c) => c.name)).toEqual([CHECK_REGISTERED, CHECK_ACTIVE, CHECK_WALLET, CHECK_CARD, CHECK_BADGE, CHECK_SIGNATURE]);
    // Another team's card need not be signed.
    expect(report.children[0]?.checks.at(-1)).toEqual({ name: CHECK_SIGNATURE, ok: true, detail: 'unsigned' });
    w.patch(1494n, { agentWallet: w.views.get(1494n)!.ownerAccount });
    const same = run(['verify', 'agents', '--token', '1494'], w);
    expect(await same.code).toBe(1);
    expect(same.out.join('')).toMatch(/FAIL agentWallet is set and is not the owner: it is the owner/);
    const bad = run(['verify', 'agents', '--token', 'x'], w);
    expect(await bad.code).toBe(2);
    expect(bad.err.join('')).toMatch(/--token must be a u64 decimal id/);
  });
});
