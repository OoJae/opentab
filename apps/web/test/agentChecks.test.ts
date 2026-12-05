/**
 * OpenTab's agents checked in the page (src/lib/agentChecks.ts): the CLI's six checks over this
 * browser's node read and the server's reads, each labelled with where it was read, and every
 * failure state kept apart: a card the server could not fetch fails, an invalid or missing
 * signature fails, and what could not be read (CIS-8, the hosted check-badge, the server, a stale
 * server read) is "not checked", never failed.
 */
import { toHex, utf8 } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { type AgentsReport, checkOpenTabAgents, mcpEndpoints, type ServerReads } from '../src/lib/agentChecks.js';
import { RegistryChangedError } from '../src/lib/moduleRefs.js';
import { AGENTS, agentWorld, BUREAU, bytesOf, cardFor, hostOf, keyIdOf, METER, SCOUT, seedOf, signCard } from './agentWorld.js';
import { OTHER, OWNER, runtimeConfig } from './fakes.js';

type World = ReturnType<typeof agentWorld>;

async function run(world: World, opts: { server?: ServerReads; mutate?: (s: ReturnType<World['services']>) => void } = {}): Promise<AgentsReport> {
  const s = world.services();
  opts.mutate?.(s);
  return checkOpenTabAgents({ node: s.registry, nodeUrl: runtimeConfig.nodeUrl, server: Promise.resolve(opts.server ?? { ok: true, reads: world.reads() }) });
}

const resultOf = (r: AgentsReport, token: bigint) => {
  const a = r.agents.find((x) => x.agent.tokenId === token);
  if (a === undefined) throw new Error(`no result for ${token}`);
  return a;
};
const check = (r: AgentsReport, token: bigint, key: string) => resultOf(r, token).checks.find((c) => c.key === key);

describe('OpenTab’s agents, all valid', () => {
  it('passes the six checks of verify agents for every listed agent, read from the node here', async () => {
    const r = await run(agentWorld());
    expect(r.agents.map((a) => a.agent.tokenId)).toEqual(AGENTS.map((a) => a.tokenId));
    expect(r.agents).toHaveLength(7);
    for (const a of r.agents) {
      expect(a.checks.map((c) => [c.key, c.status])).toEqual([
        ['registered', 'ok'],
        ['active', 'ok'],
        ['wallet', 'ok'],
        ['card', 'ok'],
        ['badge', 'ok'],
        ['signature', 'ok'],
      ]);
      expect(a.verdict).toBe('ok');
      expect(a.chainSource).toBe('browser');
      expect(a.pinned).toBe(true);
    }
    expect(r.node).toEqual({ ok: true, block: 'f0'.repeat(32) });
    expect(r.server.ok).toBe(true);
  });

  it('says where each check was read', async () => {
    const r = await run(agentWorld());
    const where = Object.fromEntries(resultOf(r, METER).checks.map((c) => [c.key, c.where]));
    expect(where['registered']).toBe('read from the node in this browser');
    expect(where['card']).toBe('card fetched by the server, hashed in this browser; metadata_hash read from the node in this browser');
    expect(where['badge']).toMatch(/^asked by the server/);
    expect(where['signature']).toMatch(/^signature verified in this browser; the key’s CIS-8 registration read by the server/);
  });

  it('shows the signer, its namespace, key and CIS-8 binding, and the card’s fields', async () => {
    const r = await run(agentWorld());
    const meter = resultOf(r, METER);
    expect(meter.signature).toBe('valid');
    expect(meter.signer).toEqual({
      kid: expect.stringMatching(/^urn:ccd-tab:cis8:ccd:4221332d34e1694168c2a0c0b3fd0f27:12801\.0:/),
      namespace: 'ccdtab:session-v1',
      keyType: 'ed25519',
      publicKey: toHex(keyIdOf(METER).publicKey),
      bindingRead: true,
      registration: { status: 'Active', owner: OWNER },
    });
    expect(meter.a2aEndpoint).toBe(`${hostOf(METER)}/a2a/v1`);
    expect(meter.mcpEndpoints).toEqual([{ url: `${hostOf(METER)}/mcp`, version: '2025-11-25' }]);
    expect(meter.handshakeBindings).toEqual(['http', 'a2a']);
    expect(meter.bindingsStated).toBe(true);
    expect([...meter.unsignedMembers].sort()).toEqual(['registrations', 'services']);
    expect(check(r, METER, 'signature')?.detail).toMatch(/^EdDSA by ccdtab:session-v1 key [0-9a-f]{8}…[0-9a-f]{4}, Active for the owner in CIS-8 <12801,0>$/);
    // The Bureau signs with its attestor key; a buyer states no bindings and has no MCP endpoint.
    expect(resultOf(r, BUREAU).signer?.namespace).toBe('ccdtab:attestor-v1');
    const scout = resultOf(r, SCOUT);
    expect(scout.mcpEndpoints).toEqual([]);
    expect(scout.bindingsStated).toBe(false);
    expect(scout.handshakeBindings).toEqual(['http']);
  });

  it('reads every agent at one block, two at a time', async () => {
    const w = agentWorld();
    const s = w.services();
    await checkOpenTabAgents({ node: s.registry, nodeUrl: runtimeConfig.nodeUrl, server: Promise.resolve({ ok: true, reads: w.reads() }) });
    expect(s.registry.reads.slice(0, 2)).toEqual(['genesis', 'lastFinalizedBlock']);
    expect(s.registry.reads.filter((x) => x.startsWith('agentOf'))).toHaveLength(7);
  });
});

describe('failure states', () => {
  it('a card the server could not fetch fails the card check, and the signature is not checked', async () => {
    const w = agentWorld();
    w.server.set(METER, { ...w.server.get(METER)!, card: { ok: false, error: 'HTTP 404' }, signers: null });
    const r = await run(w);
    expect(check(r, METER, 'card')).toMatchObject({ status: 'bad', detail: expect.stringMatching(/: the server could not fetch it: HTTP 404$/) });
    expect(check(r, METER, 'signature')).toMatchObject({ status: 'unchecked', detail: 'not checked: no pinned card (see the card check)' });
    expect(resultOf(r, METER).verdict).toBe('bad');
    expect(resultOf(r, METER).a2aEndpoint).toBeNull();
    expect(resultOf(r, SCOUT).verdict).toBe('ok');
  });

  it('a card fetch the server’s deadline cut is not checked, never failed', async () => {
    const w = agentWorld();
    w.server.set(METER, { ...w.server.get(METER)!, card: { ok: false, error: 'no answer within the 45 s deadline', outOfTime: true }, signers: null });
    const r = await run(w);
    expect(check(r, METER, 'card')).toMatchObject({ status: 'unchecked', detail: 'not checked: the server’s fetch ran out of time: no answer within the 45 s deadline' });
    expect(check(r, METER, 'signature')?.status).toBe('unchecked');
    expect(resultOf(r, METER).verdict).toBe('unchecked');
    expect(resultOf(r, SCOUT).verdict).toBe('ok');
  });

  it('served bytes that are not the pinned card fail, and none of their fields are shown', async () => {
    const w = agentWorld();
    const read = w.server.get(METER) as never as { card: { ok: true; url: string; body: string } };
    w.server.set(METER, { ...w.server.get(METER)!, card: { ...read.card, body: Buffer.from(utf8('{"name":"someone else"}')).toString('base64url') } });
    const r = await run(w);
    expect(check(r, METER, 'card')).toMatchObject({ status: 'bad', detail: expect.stringContaining('the chain pins') });
    expect(resultOf(r, METER).pinned).toBe(false);
    expect(resultOf(r, METER).mcpEndpoints).toEqual([]);
  });

  it('an invalid signature fails', async () => {
    const w = agentWorld();
    // Signed, then changed: re-pinned with the changed bytes, so the hash still matches.
    const signed = signCard(cardFor(METER), seedOf(METER), keyIdOf(METER));
    w.pin(METER, bytesOf({ ...signed, name: 'Meter, changed' }));
    const r = await run(w);
    expect(check(r, METER, 'card')?.status).toBe('ok');
    expect(check(r, METER, 'signature')).toMatchObject({ status: 'bad', detail: expect.stringContaining('bad_signature') });
    expect(resultOf(r, METER).signature).toBe('invalid');
    expect(resultOf(r, METER).verdict).toBe('bad');
  });

  it('an unsigned card fails for an agent listed with cardSigned', async () => {
    const w = agentWorld();
    w.pin(SCOUT, bytesOf(cardFor(SCOUT)));
    const r = await run(w);
    expect(check(r, SCOUT, 'signature')).toMatchObject({ status: 'bad', detail: 'unsigned, but docs/deployments/testnet.json lists this agent with cardSigned' });
    expect(resultOf(r, SCOUT).signature).toBe('unsigned');
    expect(resultOf(r, SCOUT).signer).toBeNull();
  });

  it('a key bound to another account fails the signature', async () => {
    const w = agentWorld();
    const read = w.server.get(METER) as never as { signers: { ok: true; keys: { keyId: string; registration: { owner: string } }[] } };
    const key = read.signers.keys[0]!;
    w.server.set(METER, { ...w.server.get(METER)!, signers: { ok: true, keys: [{ ...key, registration: { ...key.registration, owner: OTHER } } as never] } });
    const r = await run(w);
    expect(check(r, METER, 'signature')).toMatchObject({ status: 'bad', detail: expect.stringContaining('key_other_owner') });
    expect(resultOf(r, METER).signer?.registration).toEqual({ status: 'Active', owner: OTHER });
  });

  it('CIS-8 the server could not read leaves the signature unchecked, not failed', async () => {
    const w = agentWorld();
    w.server.set(METER, { ...w.server.get(METER)!, signers: { ok: false, error: 'CIS-8 could not be read: UNAVAILABLE' } });
    const r = await run(w);
    expect(check(r, METER, 'signature')).toMatchObject({ status: 'unchecked', detail: 'not checked: CIS-8 could not be read: UNAVAILABLE' });
    expect(resultOf(r, METER).verdict).toBe('unchecked');
    // The JWS itself still verifies here: the signer is shown, its binding not read.
    expect(resultOf(r, METER).signer).toMatchObject({ namespace: 'ccdtab:session-v1', bindingRead: false, registration: null });
  });

  it('a hosted check-badge that answered false fails; one that did not answer is not checked', async () => {
    const w = agentWorld();
    const hosted = (w.server.get(METER) as never as { hostedBadge: Record<string, unknown> }).hostedBadge;
    w.server.set(METER, { ...w.server.get(METER)!, hostedBadge: { ...hosted, badgeValid: false, issues: ['card SHA-256 differs from on-chain metadata_hash'] } as never });
    w.server.set(SCOUT, { ...w.server.get(SCOUT)!, hostedBadge: { ok: false, error: 'the hosted registry is rate limiting (HTTP 429)' } });
    const r = await run(w);
    expect(check(r, METER, 'badge')).toMatchObject({ status: 'bad', detail: expect.stringMatching(/^badge_valid false; issues: card SHA-256 differs/) });
    expect(check(r, SCOUT, 'badge')).toMatchObject({ status: 'unchecked', detail: 'not checked: the server got no verdict: the hosted registry is rate limiting (HTTP 429)' });
    expect(resultOf(r, SCOUT).verdict).toBe('unchecked');
  });

  it('without the server, the chain checks still run here and the rest is not checked', async () => {
    const r = await run(agentWorld(), { server: { ok: false, reason: 'The service could not be reached.' } });
    for (const a of r.agents) {
      expect(a.checks.map((c) => c.status)).toEqual(['ok', 'ok', 'ok', 'unchecked', 'unchecked', 'unchecked']);
      expect(a.verdict).toBe('unchecked');
    }
    expect(check(r, METER, 'card')?.detail).toBe('not checked: the server did not answer: The service could not be reached.');
    expect(r.server).toEqual({ ok: false, reason: 'The service could not be reached.' });
  });

  it('a server that could not read the chain is not taken for a failed card', async () => {
    const w = agentWorld();
    const r = await run(w, { server: { ok: true, reads: { ...w.reads(), error: 'the node could not be read: UNAVAILABLE', agents: [] } } });
    expect(check(r, METER, 'card')).toMatchObject({ status: 'unchecked', detail: 'not checked: the server could not read: the node could not be read: UNAVAILABLE' });
  });

  it('a server read of an earlier pin is not checked against the newer one', async () => {
    const w = agentWorld();
    const stale = w.server.get(METER);
    w.pin(METER, bytesOf(signCard({ ...cardFor(METER), version: '1.0.1' }, seedOf(METER), keyIdOf(METER))));
    w.server.set(METER, stale as never);
    const r = await run(w);
    expect(check(r, METER, 'card')).toMatchObject({ status: 'unchecked', detail: expect.stringContaining('the server read an earlier pin of this agent') });
    expect(resultOf(r, METER).verdict).toBe('unchecked');
  });

  it('when this browser cannot read the node, the server’s registry read is used and labelled', async () => {
    const r = await run(agentWorld(), { mutate: (s) => (s.registry.fail = new Error('Received HTTP status code 429')) });
    expect(r.node).toEqual({ ok: false, reason: 'Received HTTP status code 429' });
    const meter = resultOf(r, METER);
    expect(meter.chainSource).toBe('server');
    expect(meter.verdict).toBe('ok');
    expect(meter.checks[0]?.where).toBe('read by the server (this browser could not read the node)');
  });

  it('a registry running another module than its pin fails the registry check, and the server’s read is not used instead', async () => {
    const changed = new RegistryChangedError([
      { label: 'cis8004', address: '<12802,0>', expectedModule: 'aa'.repeat(32), actualModule: 'bb'.repeat(32), expectedName: 'init_CIS-8004', actualName: 'init_CIS-8004', ok: false },
    ]);
    const r = await run(agentWorld(), {
      mutate: (s) => {
        s.registry.registryAgent = async () => {
          throw changed;
        };
      },
    });
    const meter = resultOf(r, METER);
    expect(meter.registryChanged).toBe(true);
    expect(meter.chainSource).toBeNull();
    expect(meter.verdict).toBe('bad');
    // The whole finding, both module refs, not cut short.
    expect(check(r, METER, 'registered')).toMatchObject({ status: 'bad', detail: changed.message, where: 'module refs read from the node in this browser' });
    expect(meter.checks.slice(1).every((c) => c.status === 'unchecked' && c.detail.includes('another module than its pin'))).toBe(true);
    expect(r.agents.every((a) => a.verdict === 'bad')).toBe(true);
  });

  it('a node on another network is not used', async () => {
    const r = await run(agentWorld(), { mutate: (s) => (s.registry.genesisHex = 'ab'.repeat(32)) });
    expect(r.node).toEqual({ ok: false, reason: `the node at ${runtimeConfig.nodeUrl} is not on Concordium testnet` });
    expect(resultOf(r, METER).chainSource).toBe('server');
  });

  it('with neither the node nor the server, nothing is checked', async () => {
    const r = await run(agentWorld(), { server: { ok: false, reason: 'down' }, mutate: (s) => (s.registry.fail = new Error('offline')) });
    const meter = resultOf(r, METER);
    expect(meter.chainSource).toBeNull();
    expect(meter.checks.every((c) => c.status === 'unchecked')).toBe(true);
    expect(meter.checks[0]?.detail).toBe('not checked: this browser could not read the node (offline), nor could the server (the server did not answer: down)');
  });

  it('an agent missing from the registry fails, and nothing else is checked', async () => {
    const r = await run(agentWorld(), { mutate: (s) => s.registry.agents.set(METER, null) });
    expect(check(r, METER, 'registered')).toMatchObject({ status: 'bad', detail: 'agentOf(1494) answers None' });
    expect(check(r, METER, 'card')).toMatchObject({ status: 'unchecked', detail: 'not checked: the agent is not in the registry' });
    expect(resultOf(r, METER).verdict).toBe('bad');
  });

  it('an agentWallet that is the owner fails', async () => {
    const w = agentWorld();
    const r = await run(w, {
      mutate: (s) => {
        const v = w.views.get(METER)!;
        s.registry.agents.set(METER, { ...v, agentWallet: v.ownerAccount });
      },
    });
    expect(check(r, METER, 'wallet')).toMatchObject({ status: 'bad', detail: 'it is the owner' });
  });
});

describe('mcpEndpoints', () => {
  it('reads the services named MCP, https only, once each', () => {
    expect(
      mcpEndpoints({
        services: [
          { name: 'api', endpoint: 'https://a.example/v1' },
          { name: 'MCP', endpoint: 'https://a.example/mcp', version: '2025-11-25' },
          { name: 'mcp', url: 'https://b.example/mcp' },
          { name: 'MCP', endpoint: 'https://a.example/mcp' },
          { name: 'MCP', endpoint: 'http://c.example/mcp' },
          { name: 'MCP', endpoint: 'javascript:alert(1)' },
          { name: 'MCP' },
          'MCP',
        ],
      }),
    ).toEqual([
      { url: 'https://a.example/mcp', version: '2025-11-25' },
      { url: 'https://b.example/mcp', version: null },
    ]);
    expect(mcpEndpoints({ services: 'MCP' })).toEqual([]);
    expect(mcpEndpoints(null)).toEqual([]);
  });
});
