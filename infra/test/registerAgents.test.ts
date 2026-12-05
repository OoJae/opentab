import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateKeyFile } from '../../packages/keyd/src/index.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts/testnet/register-agents.ts');

/**
 * The timeout of each test that runs the script as a process. What these tests prove is an exit
 * status and a message, not how fast `node --import tsx` starts: on a loaded machine compiling the
 * script's imports (onboarding, the web SDK) took more than vitest's default 5 s. So the limit only
 * guards against a hang; the child is killed just inside it, so a hang fails with a clear signal.
 */
const HANG_GUARD_MS = 180_000;

/** Runs register-agents.ts; its dry run loads no key and touches no network. */
function run(args: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['--import', 'tsx', SCRIPT, ...args], {
      cwd: ROOT,
      // Nowhere a key could be: the dry run must not need one.
      env: { PATH: process.env.PATH ?? '', HOME: '/nonexistent', OPENTAB_KEYS_DIR: '/nonexistent/keys', KEYD_KEY_DIR: '/nonexistent/keyd', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: HANG_GUARD_MS - 10_000,
      killSignal: 'SIGKILL',
    });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    c.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    c.on('error', reject);
    c.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

describe('register-agents.ts', () => {
  it("binds the Bureau to the allow-listed attestor key, keyd's `bureau-attestor` (dry run)", async () => {
    // keyd finds a key by the name inside its file (`<KEYD_KEY_DIR>/<name>.key.json`); the key
    // allow-listed in <13064,0> (docs/deployments/testnet.json attestors[0], 4caeea7e…ca49) is named
    // `bureau-attestor`. With `attestor`, the Bureau's register and setAgentWallet transactions would
    // be sent before the sessionKey step failed with "key attestor must already exist".
    const out = await run(['--domain', 'opentab.example', '--only', 'bureau']);
    expect(out.signal).toBeNull();
    expect(out.code, out.stderr).toBe(0);
    expect(out.stdout).toContain('session key bureau-attestor (attestor, must exist)');
    expect(out.stdout).not.toMatch(/session key attestor\b/);
  }, HANG_GUARD_MS);

  it('refuses --execute for the Bureau before it saves a plan or reads the chain when keyd has no `bureau-attestor` key', async () => {
    // Nothing can be sent here: HOME, OPENTAB_KEYS_DIR and KEYD_KEY_DIR do not exist. The check comes
    // first, so the Bureau's register and setAgentWallet are never sent for an agent whose sessionKey
    // step cannot finish. (example.com is reserved, and the script only refuses *.example hosts.)
    const out = await run(['--domain', 'opentab.example.com', '--only', 'bureau', '--execute']);
    expect(out.signal).toBeNull();
    expect(out.code, out.stderr).toBe(2);
    expect(out.stderr).toMatch(/^refusing --execute: the Bureau's attestor key: .+ \(\/nonexistent\/keyd\/bureau-attestor\.key\.json\)\n$/);
    expect(out.stdout).toBe('');
  }, HANG_GUARD_MS);

  it('refuses --execute for the Bureau when keyd’s `bureau-attestor` is not the allow-listed key', async () => {
    // A throwaway key under the right name in a temporary keyd directory, not the allow-listed one.
    // The owner and wallet keys still do not exist, so nothing could be signed or sent.
    const keyd = await mkdtemp(path.join(tmpdir(), 'register-agents-keyd-'));
    try {
      await generateKeyFile(keyd, 'bureau-attestor', 'attestor');
      const out = await run(['--domain', 'opentab.example.com', '--only', 'bureau', '--execute'], { KEYD_KEY_DIR: keyd });
      expect(out.signal).toBeNull();
      expect(out.code, out.stderr).toBe(2);
      expect(out.stderr).toMatch(/^refusing --execute: the Bureau's attestor key: keyd key bureau-attestor is [0-9a-f]{8}…, not the allow-listed attestor 4caeea7e…/);
      expect(out.stdout).toBe('');
    } finally {
      await rm(keyd, { recursive: true, force: true });
    }
  }, HANG_GUARD_MS);

  it('exports its agents without running, and names the same attestor key as the verifier on Railway', async () => {
    const { AGENTS, ATTESTOR_PUBLIC_KEY } = await import('../../scripts/testnet/register-agents.js');
    const { ATTESTOR_KEY_NAME, SERVICES } = await import('../railway/topology.js');
    const bureau = AGENTS.find((a) => a.slug === 'bureau');
    const spec = bureau?.spec('https://bureau.opentab.example', 'https://app.opentab.example');
    expect(spec?.sessionKey).toEqual({ name: 'bureau-attestor', role: 'attestor', mustExist: true, expectedPublicKey: ATTESTOR_PUBLIC_KEY });
    expect(ATTESTOR_KEY_NAME).toBe('bureau-attestor');
    const verifier = SERVICES.find((s) => s.name === 'verifier');
    expect(verifier?.env.KEYD_ATTESTOR_KEY).toBe(spec?.sessionKey.name);
    const deployment = JSON.parse(await readFile(path.join(ROOT, 'docs/deployments/testnet.json'), 'utf8')) as { config: { attestors: string[] } };
    expect(ATTESTOR_PUBLIC_KEY).toBe(deployment.config.attestors[0]);
    expect(ATTESTOR_PUBLIC_KEY).toMatch(/^4caeea7e[0-9a-f]{56}$/);
    expect(ATTESTOR_PUBLIC_KEY?.endsWith('ca49')).toBe(true);
  });

  it('gives every other agent a key of its own role, generated by keyd', async () => {
    const { AGENTS } = await import('../../scripts/testnet/register-agents.js');
    const keys = AGENTS.map((a) => a.spec(`https://x.opentab.example`, 'https://app.opentab.example').sessionKey);
    expect(keys.map((k) => k.name)).toEqual(['scout', 'meter', 'notary', 'bureau-attestor', 'lapse1', 'lapse2', 'lapse3']);
    for (const k of keys) if (k.name !== 'bureau-attestor') expect(k.mustExist ?? false).toBe(false);
  });
});

describe('register-agents.ts cards', () => {
  it('declares every skill the agent serves: agent-kit refuses to start on a skill its card lacks', async () => {
    const { AGENTS } = await import('../../scripts/testnet/register-agents.js');
    const { SKILL_IDS } = await import('../../agents/bureau/src/skills.js');
    const { STATUS_SKILL_ID } = await import('../../agents/lapse/src/card.js');
    const skillsOf = (slug: string): string[] =>
      (AGENTS.find((a) => a.slug === slug)?.spec('https://x.opentab.example', 'https://app.opentab.example').skills ?? []).map((s) => s.id);
    expect(skillsOf('bureau')).toEqual(expect.arrayContaining(Object.values(SKILL_IDS)));
    expect(skillsOf('lapse-1')).toContain(STATUS_SKILL_ID);
    expect(skillsOf('lapse-2')).toContain(STATUS_SKILL_ID);
  });

  it('builds the same skills as the Bureau’s and Lapse’s own cards', async () => {
    const { AGENTS } = await import('../../scripts/testnet/register-agents.js');
    const { BUREAU_SKILLS, cardSkills: bureauSkills } = await import('../../agents/bureau/src/skillCatalog.js');
    const { LAPSE_SKILLS, cardSkills: lapseSkills } = await import('../../agents/lapse/src/skillCatalog.js');
    const spec = (slug: string) => AGENTS.find((a) => a.slug === slug)?.spec('https://x.opentab.example', 'https://app.opentab.example');
    expect(spec('bureau')?.skills).toEqual(bureauSkills(BUREAU_SKILLS));
    expect(spec('lapse-1')?.skills).toEqual(lapseSkills(LAPSE_SKILLS));
  });
});

describe('refreshCard', () => {
  const ACCOUNTS = { owner: '4s68H3GkZLJmAGUvjpc6oN7soAMqBTmkcxFcxPQDd5yNUXiS2X', wallet: '4Mv2yhiDpfZYvUvmUU8VPtXtXFuc1hPA8ErcLew8t34LFWTPgj' };

  async function plans() {
    const { AGENTS, refreshCard } = await import('../../scripts/testnet/register-agents.js');
    const { createPlan } = await import('../../packages/onboard/src/index.js');
    const { contractAddress } = await import('../../packages/codec/src/index.js');
    const bureau = AGENTS.find((a) => a.slug === 'bureau');
    if (bureau === undefined) throw new Error('no bureau');
    const make = (skills?: { id: string; name: string; description: string; tags: string[] }[]) =>
      createPlan(
        { ...bureau.spec('https://bureau.opentab.example', 'https://app.opentab.example'), ...(skills === undefined ? {} : { skills }), owner: ACCOUNTS.owner, agentWallet: ACCOUNTS.wallet },
        { bureau: contractAddress(13064n, 0n), now: new Date('2026-11-25T00:00:00Z') },
      );
    const fresh = make();
    const old = make([{ id: 'standing', name: 'Standing explanation', description: 'Plain facts.', tags: ['standing'] }]);
    const card = { sha256: 'aa'.repeat(32), url: 'https://bureau.opentab.example/cards/x.json', stored: '/tmp/x.json' };
    const done = (p: typeof old) => ({ ...p.steps.register, status: 'done' as const, txHash: 'bb'.repeat(32) });
    const stored = {
      ...old,
      tokenId: '1493',
      cards: { initial: card, badged: card },
      steps: { ...old.steps, register: done(old), setAgentWallet: done(old), sessionKey: done(old), badge: { ...old.steps.badge, status: 'pending_hosting' as const, txHash: 'cc'.repeat(32) } },
    };
    return { refreshCard, fresh, stored };
  }

  it('keeps a plan whose card fields did not change', async () => {
    const { refreshCard, fresh } = await plans();
    const r = refreshCard(fresh, fresh);
    expect(r.ok && r.changed).toEqual([]);
    expect(r.ok && r.plan).toBe(fresh);
  });

  it('takes the new skills, forgets the badged card and runs the badge again, keeping the earlier steps', async () => {
    const { refreshCard, fresh, stored } = await plans();
    const r = refreshCard(stored, fresh, new Date('2026-11-25T06:00:00Z'));
    if (!r.ok) throw new Error(r.reason);
    expect(r.changed).toEqual(['skills']);
    expect(r.plan.spec.skills).toEqual(fresh.spec.skills);
    expect(r.plan.cards).toEqual({ initial: stored.cards.initial, badged: null });
    expect(r.plan.steps.badge.status).toBe('pending');
    expect(r.plan.steps.badge.txHash).toBeNull();
    expect(r.plan.steps.register).toEqual(stored.steps.register);
    expect(r.plan.steps.setAgentWallet).toEqual(stored.steps.setAgentWallet);
    expect(r.plan.steps.sessionKey).toEqual(stored.steps.sessionKey);
    expect(r.plan.tokenId).toBe('1493');
    expect(r.plan.spec.sessionKey).toEqual(stored.spec.sessionKey);
  });

  it("takes a seller's handshake bindings as a card change; a plan saved before them states none", async () => {
    const { AGENTS, refreshCard } = await import('../../scripts/testnet/register-agents.js');
    const { createPlan } = await import('../../packages/onboard/src/index.js');
    const { contractAddress } = await import('../../packages/codec/src/index.js');
    const meter = AGENTS.find((a) => a.slug === 'meter');
    if (meter === undefined) throw new Error('no meter');
    const fresh = createPlan(
      { ...meter.spec('https://meter.opentab.example', 'https://app.opentab.example'), owner: ACCOUNTS.owner, agentWallet: ACCOUNTS.wallet },
      { bureau: contractAddress(13064n, 0n), now: new Date('2026-11-25T00:00:00Z') },
    );
    expect(fresh.spec.handshakeBindings).toEqual(['http', 'a2a']);
    expect(fresh.spec.services.map((s) => s.name)).toEqual(['api', 'MCP']);
    const { handshakeBindings: _bindings, ...before } = fresh.spec;
    const stored = { ...fresh, spec: before };
    const r = refreshCard(stored, fresh);
    if (!r.ok) throw new Error(r.reason);
    expect(r.changed).toEqual(['handshakeBindings']);
    expect(r.plan.spec.handshakeBindings).toEqual(['http', 'a2a']);
    // And back: a fresh spec that states none leaves the refreshed plan stating none.
    const back = refreshCard(fresh, stored);
    if (!back.ok) throw new Error(back.reason);
    expect(back.changed).toEqual(['handshakeBindings']);
    expect(back.plan.spec).not.toHaveProperty('handshakeBindings');
  });

  it('keeps a re-pin pending, and gated on the served card, across a run that saved the rebuilt plan and stopped', async () => {
    const { refreshCard, fresh, stored } = await plans();
    const { repinPending } = await import('../../scripts/testnet/register-agents.js');
    // The pinned agent's card changed: the first run rebuilds it and must check it is served.
    const first = refreshCard(stored, fresh);
    if (!first.ok) throw new Error(first.reason);
    expect(first.changed).toEqual(['skills']);
    expect(repinPending(first.plan)).toBe(true);
    // That run saved the plan, then stopped before setAgentURI (an unfunded owner, say). The next
    // run finds no field changed, and the re-pin is still pending: it is gated again.
    const rerun = refreshCard(first.plan, fresh);
    if (!rerun.ok) throw new Error(rerun.reason);
    expect(rerun.changed).toEqual([]);
    expect(repinPending(rerun.plan)).toBe(true);
    // A failed badge step that sent nothing is still a pending re-pin.
    expect(repinPending({ ...first.plan, steps: { ...first.plan.steps, badge: { ...first.plan.steps.badge, status: 'failed' } } })).toBe(true);
    // A plan an earlier version saved, with refreshCard's note only, counts too.
    const legacy = { ...first.plan, steps: { ...first.plan.steps, badge: { ...first.plan.steps.badge, data: {} } } };
    expect(repinPending(legacy)).toBe(true);
    // Once setAgentURI is in flight or sent, nothing is gated: the pin has moved.
    for (const status of ['submitted', 'pending_hosting', 'done'] as const) {
      expect(repinPending({ ...first.plan, steps: { ...first.plan.steps, badge: { ...first.plan.steps.badge, status } } }), status).toBe(false);
    }
    // A first badge (no pin yet) is not a re-pin: the onboarder pins, then waits for hosting.
    expect(repinPending(fresh)).toBe(false);
    const unpinned = { ...stored, steps: { ...stored.steps, badge: { ...stored.steps.badge, status: 'pending' as const, txHash: null } } };
    const firstBadge = refreshCard(unpinned, fresh);
    if (!firstBadge.ok) throw new Error(firstBadge.reason);
    expect(firstBadge.plan.steps.badge.data).toEqual({ repin: 'false' });
    expect(repinPending(firstBadge.plan)).toBe(false);
    expect(first.plan.steps.badge.data).toEqual({ repin: 'true' });
  });

  it('refuses while a badge transaction is in flight', async () => {
    const { refreshCard, fresh, stored } = await plans();
    const inFlight = { ...stored, steps: { ...stored.steps, badge: { ...stored.steps.badge, status: 'submitted' as const } } };
    const r = refreshCard(inFlight, fresh);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/in flight/);
  });
});

describe('refreshSellerPolicy', () => {
  const ACCOUNTS = { owner: '3dEYKfpWvasEeGJyfeRPvu28exxzWgn6jiXh98QaEYPZ6CDNBG', wallet: '3Wpy6RiSnkqdFnQxwNQKGa4gxwP7Yy5QsYnnChYzYN3ggHirsE' };

  async function plans() {
    const { AGENTS, refreshSellerPolicy } = await import('../../scripts/testnet/register-agents.js');
    const { createPlan } = await import('../../packages/onboard/src/index.js');
    const { contractAddress } = await import('../../packages/codec/src/index.js');
    const meter = AGENTS.find((a) => a.slug === 'meter');
    if (meter === undefined) throw new Error('no meter');
    const fresh = createPlan(
      { ...meter.spec('https://meter.opentab.example', 'https://app.opentab.example'), owner: ACCOUNTS.owner, agentWallet: ACCOUNTS.wallet },
      { bureau: contractAddress(13064n, 0n), now: new Date('2026-11-25T00:00:00Z') },
    );
    if (fresh.spec.seller === null) throw new Error('meter is a seller');
    const oldSeller = { ...fresh.spec.seller, policy: { ...fresh.spec.seller.policy, priceScheduleHash: 'ab'.repeat(32) } };
    const done = { ...fresh.steps.role, status: 'done' as const, txHash: 'dd'.repeat(32) };
    const stored = { ...fresh, tokenId: '1494', spec: { ...fresh.spec, seller: oldSeller }, steps: { ...fresh.steps, role: done } };
    return { refreshSellerPolicy, fresh, stored };
  }

  it('keeps a plan whose seller policy did not change', async () => {
    const { refreshSellerPolicy, fresh } = await plans();
    const r = refreshSellerPolicy(fresh, fresh);
    expect(r.ok && r.changed).toBe(false);
    expect(r.ok && r.plan).toBe(fresh);
  });

  it('takes the new policy (a new price schedule hash) and runs registerSeller again, keeping the earlier steps', async () => {
    const { refreshSellerPolicy, fresh, stored } = await plans();
    const r = refreshSellerPolicy(stored, fresh, new Date('2026-11-25T15:00:00Z'));
    if (!r.ok) throw new Error(r.reason);
    expect(r.changed).toBe(true);
    expect(r.plan.spec.seller).toEqual(fresh.spec.seller);
    expect(r.plan.steps.role.status).toBe('pending');
    expect(r.plan.steps.role.txHash).toBeNull();
    expect(r.plan.steps.register).toEqual(stored.steps.register);
    expect(r.plan.tokenId).toBe('1494');
  });

  it('refuses while a registerSeller is in flight', async () => {
    const { refreshSellerPolicy, fresh, stored } = await plans();
    const inFlight = { ...stored, steps: { ...stored.steps, role: { ...stored.steps.role, status: 'submitted' as const } } };
    const r = refreshSellerPolicy(inFlight, fresh);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toMatch(/in flight/);
  });
});
