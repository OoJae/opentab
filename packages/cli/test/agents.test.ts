/**
 * `opentab verify agents`: the committed agent list, the hosted check-badge client (fake fetch), the
 * registry reads over recorded testnet answers, the per-agent checks over a fake registry, card host
 * and check-badge, then the command end to end through runCli. The live run is in
 * test/live.test.ts (LIVE=1).
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { accountAddressFromBase58, accountAddressToBase58, sha256, TESTNET_GENESIS_HEX, toHex, utf8 } from '@opentab/codec';
import { type AgentView, agentBadge } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { chainFixture, FixtureGrpcClient } from '../../registry/test/helpers.js';
import { runCli } from '../src/cli.js';
import type { CommandEnv } from '../src/commands/env.js';
import type { cliConfig } from '../src/config.js';
import { CliError } from '../src/errors.js';
import type { CliIo } from '../src/io.js';
import { type ListedAgent, listedAgents } from '../src/verify/agentList.js';
import { NodeAgentRegistry } from '../src/verify/agentReads.js';
import { type AgentCheckPorts, type AgentRegistryReader, CHECK_ACTIVE, CHECK_BADGE, CHECK_CARD, CHECK_REGISTERED, CHECK_WALLET, type CardResult, verifyAgent, verifyAgents } from '../src/verify/agents.js';
import { hostedCheckBadge, type HostedBadgeVerdict } from '../src/verify/hostedBadge.js';
import { account } from './world.js';

const REPO = path.resolve(import.meta.dirname, '..', '..', '..');
const OUR_TOKENS = [1492n, 1494n, 1495n, 1496n, 1497n, 1498n, 1513n];

describe('the committed agent list', () => {
  const agents = listedAgents();

  it("names OpenTab's seven production agents by token id", () => {
    expect(agents.map((a) => a.tokenId)).toEqual(OUR_TOKENS);
    expect(agents.map((a) => a.slug)).toEqual(['scout', 'meter', 'notary', 'bureau', 'lapse-1', 'lapse-2', 'lapse-3']);
    expect(agents.filter((a) => a.staged).map((a) => a.slug)).toEqual(['lapse-1', 'lapse-2', 'lapse-3']);
  });

  it('names each agent by its slug in the Railway topology (AGENT_SLUGS)', async () => {
    const { AGENT_SLUGS } = await import('../../../infra/railway/topology.js');
    expect(agents.map((a) => a.slug)).toEqual([...AGENT_SLUGS]);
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
    expect(listedAgents([one])).toEqual([{ slug: 'scout', name: 'Scout', role: 'buyer', tokenId: 1492n, staged: false }]);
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

  it('waits out a short rate limit and asks again, at most twice', async () => {
    const slept: number[] = [];
    const sleep = async (ms: number) => void slept.push(ms);
    const ok = fakeFetch([json({}, 429, { 'retry-after': '2' }), json({}, 503), json(verdict())]);
    expect((await hostedCheckBadge(ok.fetch, 1492n, { sleep })).badgeValid).toBe(true);
    expect(slept).toEqual([2000, 1000]);
    const tooMany = fakeFetch([json({}, 429, { 'retry-after': '1' }), json({}, 429, { 'retry-after': '1' }), json({}, 429, { 'retry-after': '1' })]);
    await expect(hostedCheckBadge(tooMany.fetch, 1492n, { sleep })).rejects.toThrow(/rate limiting \(HTTP 429\); run again in 1 s/);
    expect(tooMany.urls).toHaveLength(3);
    const long = fakeFetch([json({}, 429, { 'retry-after': '60' })]);
    await expect(hostedCheckBadge(long.fetch, 1492n, { sleep })).rejects.toThrow(/run again in 60 s/);
    expect(long.urls).toHaveLength(1);
  });

  it('refuses an answer about another network or agent, an error status and a body that is not a verdict', async () => {
    for (const [answer, why] of [
      [json(verdict({ network: 'mainnet' })), /for mainnet, not testnet/],
      [json(verdict({ token_address: agentBadge(1n) })), /for badge .*, not /],
      [json(verdict({ token_id: 7 })), /for token 7, not 1492/],
      [json({ message: 'boom' }, 500), /HTTP 500/],
      [() => new Response('<html>'), /not JSON/],
      [json({ ok: true }), /not a check-badge verdict \(badge_valid/],
    ] as const) {
      await expect(hostedCheckBadge(fakeFetch([answer]).fetch, 1492n), String(why)).rejects.toThrow(why);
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

/** OpenTab's agents as the fakes serve them: each with its own owner, wallet and pinned card. */
function makeAgents() {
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
  const registry: AgentRegistryReader & { genesisHex: string; failing: Set<bigint> } = {
    genesisHex: TESTNET_GENESIS_HEX,
    failing: new Set<bigint>(),
    genesis: async () => registry.genesisHex,
    agentOf: async (id) => {
      if (registry.failing.has(id)) throw new CliError('node_unavailable', `CIS-8004.agentOf ${id}: gave up after 12 attempts`);
      return views.get(id) ?? null;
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
  return { agents, views, cards, badges, registry, ports, patch };
}

const check = (r: { checks: readonly { name: string; ok: boolean; detail: string }[] }, name: string) => r.checks.find((c) => c.name === name);

describe('verifyAgent', () => {
  const scout = (w: ReturnType<typeof makeAgents>): ListedAgent => w.agents[0]!;

  it('passes an Active agent with its own wallet, its pinned card and a valid hosted badge', async () => {
    const w = makeAgents();
    const r = await verifyAgent(w.ports, scout(w));
    expect(r.ok).toBe(true);
    expect(r.subject).toBe('agent 1492 Scout (buyer)');
    expect(r.checks.map((c) => c.name)).toEqual([CHECK_REGISTERED, CHECK_ACTIVE, CHECK_WALLET, CHECK_CARD, CHECK_BADGE]);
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
    expect(r.checks.filter((c) => c.ok).map((c) => c.name)).toEqual([CHECK_REGISTERED, CHECK_ACTIVE, CHECK_WALLET, CHECK_CARD]);
  });
});

describe('verifyAgents', () => {
  it('checks every listed agent, and reports one that could not be read without stopping the others', async () => {
    const w = makeAgents();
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
    const w = makeAgents();
    let t = 0;
    // Each registry read takes 30 s on this clock; one agent at a time, 60 s in all.
    const slow: AgentCheckPorts = { ...w.ports, registry: { ...w.registry, agentOf: async (id) => ((t += 30_000), w.registry.agentOf(id)) } };
    const r = await verifyAgents(slow, w.agents, { concurrency: 1, deadlineMs: 60_000, startedAt: 0, now: () => t });
    expect(r.ok).toBe(false);
    expect(r.children.filter((c) => c.ok)).toHaveLength(3);
    expect(r.children.at(-1)?.checks[0]?.detail).toBe('not checked: over the 60 s limit');
    expect(check(r, 'checked in under 60 s')?.ok).toBe(false);
  });

  it('fails an empty list', async () => {
    const w = makeAgents();
    expect((await verifyAgents(w.ports, [], { now: () => 0 })).ok).toBe(false);
  });
});

describe('opentab verify agents', () => {
  function run(args: string[], w: ReturnType<typeof makeAgents>, fetchImpl?: typeof fetch) {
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
      now: () => Date.parse('2026-11-25T12:00:00Z'),
      prompt: async () => '',
    };
    const deadlines: (number | undefined)[] = [];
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
      cardFetcher: () => ({ fetch: w.ports.fetchCard }),
      close: async () => undefined,
    });
    return { code: runCli(args, io, makeEnv), out, err, deadlines };
  }

  it('prints PASS per agent and exits 0; --json is the same report', async () => {
    const w = makeAgents();
    const r = run(['verify', 'agents'], w);
    expect(await r.code).toBe(0);
    const text = r.out.join('');
    expect(text).toMatch(/^PASS OpenTab's agents on testnet/);
    for (const id of OUR_TOKENS) expect(text).toContain(`PASS agent ${id} `);
    expect(text).toContain(`ok   ${CHECK_BADGE}: badge_valid true`);
    expect(r.deadlines).toEqual([Date.parse('2026-11-25T12:00:00Z') + 60_000]);
    const j = run(['verify', 'agents', '--json', '--timeout', '30'], w);
    expect(await j.code).toBe(0);
    expect(JSON.parse(j.out.join(''))).toMatchObject({ ok: true, facts: { passed: '7 of 7' } });
    expect(j.deadlines).toEqual([Date.parse('2026-11-25T12:00:00Z') + 30_000]);
  });

  it('exits 1 when a check fails, refuses a node that is not testnet, and takes no argument', async () => {
    const w = makeAgents();
    w.patch(1496n, { agentWallet: w.views.get(1496n)!.ownerAccount });
    const failed = run(['verify', 'agents'], w);
    expect(await failed.code).toBe(1);
    expect(failed.out.join('')).toMatch(/FAIL agent 1496 Bureau \(operator\)\n.*\n.*\n {4}FAIL agentWallet is set and is not the owner: it is the owner/);
    const hostedDown = run(['verify', 'agents'], makeAgents(), (async () => new Response('down', { status: 502 })) as typeof fetch);
    expect(await hostedDown.code).toBe(1);
    expect(hostedDown.out.join('')).toMatch(/FAIL hosted check-badge answers badge_valid true: .*HTTP 502/);
    const mainnet = makeAgents();
    mainnet.registry.genesisHex = '00'.repeat(32);
    const wrong = run(['verify', 'agents'], mainnet);
    expect(await wrong.code).toBe(1);
    expect(wrong.err.join('')).toMatch(/^opentab: wrong_network: /);
    const usage = run(['verify', 'agents', '1492'], w);
    expect(await usage.code).toBe(2);
    expect(usage.err.join('')).toMatch(/verify agents takes no argument/);
  });
});
