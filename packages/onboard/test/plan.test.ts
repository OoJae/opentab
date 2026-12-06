import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createPlan, FilePlanStore, MemoryPlanStore, parsePlan, PLAN_FORMAT } from '../src/plan.js';
import { priceScheduleHash } from '../src/prices.js';
import { BUREAU, tempDir } from './fakes.js';
import { OWNER, POLICY, specFor } from './harness.js';

describe('createPlan', () => {
  it('fills defaults and marks steps outside the plan skipped', () => {
    const { webBaseUrl: _web, ...spec } = specFor('operator', { publicBaseUrl: 'https://opentab.example/agents/bureau/' });
    const plan = createPlan({ ...spec, steps: ['sessionKey', 'register', 'register'] }, { bureau: BUREAU });
    expect(plan.format).toBe(PLAN_FORMAT);
    expect(plan.bureau).toBe('<13064,0>');
    expect(plan.cis8004).toBe('<12802,0>');
    expect(plan.spec.publicBaseUrl).toBe('https://opentab.example/agents/bureau');
    expect(plan.spec.webBaseUrl).toBe('https://opentab.example');
    expect(plan.spec.steps).toEqual(['register', 'sessionKey']);
    expect(plan.steps.role.status).toBe('skipped');
    expect(plan.steps.badge.status).toBe('skipped');
    expect(plan.steps.register.status).toBe('pending');
    expect(plan.spec.sessionKey).toEqual({ name: 'meter', role: 'attestor', mustExist: false, expectedPublicKey: null });
  });

  it.each([
    ['a seller without a policy', specFor('seller', { seller: null }), 'plan_invalid'],
    ['a buyer with a policy', specFor('buyer', { seller: { policy: POLICY } }), 'plan_invalid'],
    ['a bad owner', specFor('buyer', { owner: 'x' }), 'plan_invalid'],
    ['an http base', specFor('buyer', { publicBaseUrl: 'http://opentab.example' }), 'invalid_input'],
    ['a bad key name', specFor('buyer', { sessionKey: { name: 'Bad Name', role: 'buyer' } }), 'plan_invalid'],
    ['inverted cycle bounds', specFor('seller', { seller: { policy: { ...POLICY, minCycleMs: '9', maxCycleMs: '1' } } }), 'plan_invalid'],
    ['a tier above T2', specFor('seller', { seller: { policy: { ...POLICY, minBuyerTier: 3 } } }), 'plan_invalid'],
    ['no steps', specFor('buyer', { steps: [] }), 'plan_invalid'],
    ['wallet = owner', specFor('buyer', { agentWallet: OWNER }), 'wallet_is_owner'],
    // An EVM session key (spec §1.2) is a buyer's, under eip155:<chain id>, 33 bytes, and signs no card.
    ['an EVM seller key', specFor('seller', { sessionKey: { name: 'm', role: 'seller', keyType: 'secp256k1', namespace: 'eip155:84532' } }), 'plan_invalid'],
    ['an EVM attestor key', specFor('operator', { sessionKey: { name: 'm', role: 'attestor', keyType: 'secp256k1', namespace: 'eip155:84532' } }), 'plan_invalid'],
    ['an EVM key with no namespace', specFor('buyer', { sessionKey: { name: 'm', role: 'buyer', keyType: 'secp256k1' } }), 'plan_invalid'],
    ['an EVM key under eip155:0', specFor('buyer', { sessionKey: { name: 'm', role: 'buyer', keyType: 'secp256k1', namespace: 'eip155:0' } }), 'plan_invalid'],
    ['an EVM key under a chain id with a leading 0', specFor('buyer', { sessionKey: { name: 'm', role: 'buyer', keyType: 'secp256k1', namespace: 'eip155:01' } }), 'plan_invalid'],
    ['an EVM key under ccdtab:session-v1', specFor('buyer', { sessionKey: { name: 'm', role: 'buyer', keyType: 'secp256k1', namespace: 'ccdtab:session-v1' } }), 'plan_invalid'],
    ['an EVM key expecting 32 bytes', specFor('buyer', { sessionKey: { name: 'm', role: 'buyer', keyType: 'secp256k1', namespace: 'eip155:84532', expectedPublicKey: 'ab'.repeat(32) } }), 'plan_invalid'],
    ['an EVM key expecting a bad prefix', specFor('buyer', { sessionKey: { name: 'm', role: 'buyer', keyType: 'secp256k1', namespace: 'eip155:84532', expectedPublicKey: `04${'ab'.repeat(32)}` } }), 'plan_invalid'],
    ['an EVM key that signs the card', specFor('buyer', { signCard: true, sessionKey: { name: 'm', role: 'buyer', keyType: 'secp256k1', namespace: 'eip155:84532' } }), 'plan_invalid'],
    ['an ed25519 key with a namespace', specFor('buyer', { sessionKey: { name: 'm', role: 'buyer', namespace: 'eip155:84532' } }), 'plan_invalid'],
    ['an ed25519 key expecting 33 bytes', specFor('buyer', { sessionKey: { name: 'm', role: 'buyer', expectedPublicKey: `02${'ab'.repeat(32)}` } }), 'plan_invalid'],
  ])('refuses %s', (_name, spec, code) => {
    expect(() => createPlan(spec, { bureau: BUREAU })).toThrow(expect.objectContaining({ code }));
  });
});

describe('an EVM buyer key in the plan', () => {
  it('writes the key type and namespace for an EVM key only', () => {
    const evm = createPlan(specFor('buyer', { sessionKey: { name: 'scout', role: 'buyer', keyType: 'secp256k1', namespace: 'eip155:84532' } }), { bureau: BUREAU });
    expect(evm.spec.sessionKey).toEqual({ name: 'scout', role: 'buyer', mustExist: false, expectedPublicKey: null, keyType: 'secp256k1', namespace: 'eip155:84532' });
    expect(parsePlan(JSON.parse(JSON.stringify(evm)))).toEqual(evm);
    const ed = createPlan(specFor('buyer', { sessionKey: { name: 'scout', role: 'buyer', keyType: 'ed25519' } }), { bureau: BUREAU });
    expect(ed.spec.sessionKey).toEqual({ name: 'scout', role: 'buyer', mustExist: false, expectedPublicKey: null });
  });

  it('refuses a saved plan edited into an EVM seller key', () => {
    const plan = JSON.parse(JSON.stringify(createPlan(specFor('seller'), { bureau: BUREAU }))) as { spec: { sessionKey: Record<string, unknown> } };
    plan.spec.sessionKey = { ...plan.spec.sessionKey, keyType: 'secp256k1', namespace: 'eip155:84532' };
    expect(() => parsePlan(plan)).toThrow(expect.objectContaining({ code: 'plan_invalid' }));
  });
});

describe('parsePlan', () => {
  const plan = createPlan(specFor('seller'), { bureau: BUREAU });

  it('round-trips a plan', () => {
    expect(parsePlan(JSON.parse(JSON.stringify(plan)))).toEqual(plan);
  });

  it.each([
    ['an extra field', (p: Record<string, unknown>) => ({ ...p, secret: 'x' })],
    ['another format', (p: Record<string, unknown>) => ({ ...p, format: 'other/v1' })],
    ['mainnet', (p: Record<string, unknown>) => ({ ...p, network: 'mainnet' })],
    ['a non-hex tx hash', (p: Record<string, unknown>) => ({ ...p, steps: { ...(p.steps as object), register: { ...(p.steps as Record<string, object>).register, txHash: 'zz' } } })],
    ['an unknown status', (p: Record<string, unknown>) => ({ ...p, steps: { ...(p.steps as object), register: { ...(p.steps as Record<string, object>).register, status: 'weird' } } })],
    ['a bare contract index', (p: Record<string, unknown>) => ({ ...p, bureau: '13064,0' })],
  ])('refuses %s', (_name, patch) => {
    expect(() => parsePlan(patch(JSON.parse(JSON.stringify(plan)) as Record<string, unknown>))).toThrow(expect.objectContaining({ code: 'plan_invalid' }));
  });

  it('refuses another genesis', () => {
    expect(() => parsePlan({ ...JSON.parse(JSON.stringify(plan)), genesis: '00'.repeat(32) })).toThrow(expect.objectContaining({ code: 'wrong_network' }));
  });
});

describe('plan stores', () => {
  const plan = createPlan(specFor('buyer'), { bureau: BUREAU });

  it('writes and reads a plan file atomically', async () => {
    const dir = await tempDir();
    const store = new FilePlanStore(path.join(dir, 'nested', 'scout.plan.json'));
    expect(await store.load()).toBeNull();
    await store.save(plan);
    expect(await store.load()).toEqual(plan);
    expect((await fsp.readdir(path.join(dir, 'nested'))).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    const text = await fsp.readFile(store.file, 'utf8');
    expect(text).not.toMatch(/seed|signKey|secret/i);
  });

  it('refuses a corrupt, oversized or non-file plan', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'p.json');
    await fsp.writeFile(file, '{');
    await expect(new FilePlanStore(file).load()).rejects.toThrow(expect.objectContaining({ code: 'plan_invalid' }));
    await fsp.writeFile(file, `{"x":"${'a'.repeat(300_000)}"}`);
    await expect(new FilePlanStore(file).load()).rejects.toThrow(expect.objectContaining({ code: 'plan_invalid' }));
    await expect(new FilePlanStore(dir).load()).rejects.toThrow(expect.objectContaining({ code: 'plan_invalid' }));
    await expect(new FilePlanStore(file).save({ ...plan, network: 'mainnet' } as never)).rejects.toThrow();
  });

  it('keeps an in-memory copy that callers cannot mutate', async () => {
    const store = new MemoryPlanStore();
    expect(await store.load()).toBeNull();
    await store.save(plan);
    const loaded = await store.load();
    if (loaded !== null) loaded.tokenId = '1';
    expect((await store.load())?.tokenId).toBeNull();
  });
});

describe('priceScheduleHash', () => {
  it('hashes the canonical price map', () => {
    const a = priceScheduleHash({ 'GET /v1/*': '1000000', 'POST /v1/ask': '3000000' });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(priceScheduleHash({ 'POST /v1/ask': '3000000', 'GET /v1/*': '1000000' })).toBe(a);
    expect(priceScheduleHash({ 'GET /v1/*': '1000001', 'POST /v1/ask': '3000000' })).not.toBe(a);
  });

  it.each([[{}], [{ 'GET /': '1.5' }], [{ 'GET /': '-1' }], [{ 'GET /': 1 }]])('refuses %j', (schedule) => {
    expect(() => priceScheduleHash(schedule as Record<string, string>)).toThrow(expect.objectContaining({ code: 'invalid_input' }));
  });
});
