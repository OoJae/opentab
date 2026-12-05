/**
 * scripts/testnet/render-cards.ts (spec §2.12): the signed cards of OpenTab's agents, rendered
 * without sending anything. With no network and throwaway keys:
 *
 * - each agent's card rebuilt from its definition is, unsigned, the content of a signed card
 *   committed in infra/cards/<role>/ (what render-cards writes), so the committed cards follow the
 *   definitions and rendering changes nothing but the signature; after a field is added, rerunning
 *   render-cards and committing its output is all this needs;
 * - a rendered card carries one signature by the agent's own session key under keyd's fixed header,
 *   is what the onboarder would pin, and is written once under infra/cards/<role>/<sha256>.json;
 * - the Bureau's card is refused unless keyd's `bureau-attestor` is the allow-listed key;
 * - register-agents refreshes a plan saved before card signing, and `--unsigned` takes an agent back
 *   to its unsigned card.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeCardProtected, encodeExternalKeyId, jcs, parseCardKid, toHex } from '../../packages/codec/src/index.js';
import { generateKeyFile } from '../../packages/keyd/src/index.js';
import { KeydSessionKeys } from '../../packages/onboard/src/index.js';
import { checkCardSignatures } from '../../packages/registry/src/index.js';
import { AGENTS, agentPlan, BUREAU, expectedBadgedCard, hasPin, refreshCard } from '../../scripts/testnet/register-agents.js';
import { cardShaVariables, changedAgents, planLines, renderAgentCard, repinCommand, unsignedAgentCard, writeCard } from '../../scripts/testnet/render-cards.js';
import { agentRole } from '../railway/topology.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const DOMAIN = 'useopentab.com';
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function temp(prefix: string): Promise<string> {
  const d = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

/** A keyd directory holding a throwaway key of the right name and role for each agent but the Bureau. */
async function keydWithAgentKeys(): Promise<{ dir: string; keys: KeydSessionKeys; pub: Map<string, string> }> {
  const dir = path.join(await temp('render-cards-keyd-'), 'keyd');
  const pub = new Map<string, string>();
  for (const a of AGENTS) {
    const sk = agentPlan(a, DOMAIN).spec.sessionKey;
    if (a.slug === 'bureau') continue;
    const key = await generateKeyFile(dir, sk.name, sk.role);
    pub.set(a.slug, toHex(key.secret.publicKey));
    key.secret.destroy();
  }
  return { dir, keys: new KeydSessionKeys(dir, { bureau: BUREAU }), pub };
}

describe('render-cards.ts', () => {
  it("rebuilds every agent's committed signed card exactly, but for its signature", async () => {
    for (const a of AGENTS) {
      const card = unsignedAgentCard(a.slug, DOMAIN);
      const dir = path.join(ROOT, 'infra', 'cards', agentRole(a.slug));
      const unsignedContents: Buffer[] = [];
      for (const name of await readdir(dir)) {
        if (!name.endsWith('.json')) continue;
        const { signatures, ...rest } = JSON.parse(await readFile(path.join(dir, name), 'utf8')) as Record<string, unknown>;
        if (Array.isArray(signatures) && signatures.length > 0) unsignedContents.push(Buffer.from(jcs(rest)));
      }
      const found = unsignedContents.some((b) => Buffer.compare(b, card.bytes) === 0);
      expect(found, `${a.slug}: no signed card in infra/cards/${agentRole(a.slug)}/ holds its current definition; run scripts/testnet/render-cards.ts and commit what it writes`).toBe(true);
    }
  });

  it("signs each card with the agent's own session key, adding only the signature", async () => {
    const { keys, pub } = await keydWithAgentKeys();
    for (const a of AGENTS.filter((x) => x.slug !== 'bureau')) {
      const r = await renderAgentCard(a.slug, DOMAIN, keys);
      const scan = checkCardSignatures(r.signed.card);
      expect(scan.status === 'signed' && scan.problems).toEqual([]);
      const header = decodeCardProtected((r.signed.card['signatures'] as { protected: string }[])[0]?.protected ?? '');
      expect(header['alg']).toBe('EdDSA');
      const kid = parseCardKid(r.kid);
      expect(toHex(kid.keyId.publicKey)).toBe(pub.get(a.slug));
      expect(kid.keyId.namespace).toBe('ccdtab:session-v1');
      const { signatures, ...rest } = JSON.parse(Buffer.from(r.signed.bytes).toString('utf8')) as Record<string, unknown>;
      expect(signatures).toHaveLength(1);
      expect(rest).toEqual(JSON.parse(Buffer.from(r.unsigned.bytes).toString('utf8')));
      expect(r.signed.url).toBe(`https://${agentRole(a.slug)}.${DOMAIN}/cards/${r.signed.sha256}.json`);
      // Deterministic: a second render gives the same bytes.
      expect((await renderAgentCard(a.slug, DOMAIN, keys)).signed.sha256).toBe(r.signed.sha256);
    }
  });

  it('refuses the Bureau unless its attestor key is the allow-listed one, and never generates a key', async () => {
    const { dir, keys } = await keydWithAgentKeys();
    await expect(renderAgentCard('bureau', DOMAIN, keys)).rejects.toThrow(/must already exist/);
    expect((await readdir(dir)).some((n) => n.startsWith('bureau-attestor'))).toBe(false);
    const k = await generateKeyFile(dir, 'bureau-attestor', 'attestor');
    k.secret.destroy();
    await expect(renderAgentCard('bureau', DOMAIN, keys)).rejects.toThrow(/not the expected 4caeea7e/);
  });

  it('writes each card once under its role and refuses other bytes under the same name', async () => {
    const { keys } = await keydWithAgentKeys();
    const out = await temp('render-cards-out-');
    const r = await renderAgentCard('lapse-2', DOMAIN, keys);
    expect(await writeCard(out, r)).toEqual({ file: path.join(out, 'lapse', `${r.signed.sha256}.json`), written: true });
    expect((await writeCard(out, r)).written).toBe(false);
    const bytes = await readFile(path.join(out, 'lapse', `${r.signed.sha256}.json`));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(r.signed.sha256);
    await expect(writeCard(out, { ...r, signed: { ...r.signed, bytes: Buffer.from('{}') } })).rejects.toThrow(/other bytes/);
  });

  it('prints the re-pin plan and the CARD_SHA256 of each Railway service', async () => {
    const { keys } = await keydWithAgentKeys();
    const scout = await renderAgentCard('scout', DOMAIN, keys);
    const lapse1 = await renderAgentCard('lapse-1', DOMAIN, keys);
    const lapse2 = await renderAgentCard('lapse-2', DOMAIN, keys);
    const lines = planLines(scout, { pinnedUri: scout.unsigned.url, pinnedSha: scout.unsigned.sha256, blockers: [], served: 'served' }, 'infra/cards/scout/x.json', true);
    expect(lines[0]).toBe('scout (token 1492, owner O2 4s68H3GkZLJmAGUvjpc6oN7soAMqBTmkcxFcxPQDd5yNUXiS2X)');
    expect(lines).toContain(`  pinned  ${scout.unsigned.url} (sha256 ${scout.unsigned.sha256.slice(0, 8)}…: the same content, unsigned)`);
    expect(lines).toContain(`  re-pin  setAgentURI(token 1492, ${scout.signed.url}, ${scout.signed.sha256}) from O2`);
    expect(planLines(scout, null, 'f', false).some((l) => l.startsWith('  pinned'))).toBe(false);
    expect(cardShaVariables([scout, lapse1, lapse2])).toEqual([`scout: CARD_SHA256=${scout.signed.sha256}`, `lapse: CARD_SHA256=${lapse1.signed.sha256}`]);
  });

  it('names only the changed agents in the register-agents command, never all of them', async () => {
    const { keys } = await keydWithAgentKeys();
    const scout = await renderAgentCard('scout', DOMAIN, keys);
    const lapse1 = await renderAgentCard('lapse-1', DOMAIN, keys);
    const lapse2 = await renderAgentCard('lapse-2', DOMAIN, keys);
    const live = (pinnedSha: string | null) => ({ pinnedUri: null, pinnedSha, blockers: [], served: 'served' });
    // Scout is pinned to an older card, Lapse-1 already to this signed card, Lapse-2's pin was not read.
    const changed = changedAgents([
      { r: scout, live: live(scout.unsigned.sha256) },
      { r: lapse1, live: live(lapse1.signed.sha256) },
      { r: lapse2, live: null },
    ]);
    expect(changed).toEqual(['scout', 'lapse-2']);
    expect(repinCommand(DOMAIN, changed)).toBe(`pnpm exec tsx scripts/testnet/register-agents.ts --domain ${DOMAIN} --execute --only scout,lapse-2`);
    // Nothing changed: no command at all, rather than one without --only.
    expect(repinCommand(DOMAIN, changedAgents([{ r: lapse1, live: live(lapse1.signed.sha256) }]))).toBeNull();
    // The script prints no register-agents --execute line without --only.
    const source = await readFile(path.join(ROOT, 'scripts', 'testnet', 'render-cards.ts'), 'utf8');
    const printed = source.split('\n').filter((l) => l.includes('console.log(') && l.includes('register-agents.ts') && l.includes('--execute'));
    expect(printed.length).toBeGreaterThan(0);
    for (const l of printed) expect(l).toMatch(/--only/);
  });
});

describe('register-agents.ts and card signing', () => {
  it('signs every agent’s card, and refreshes a plan saved before card signing', () => {
    for (const a of AGENTS) expect(agentPlan(a, DOMAIN).spec.signCard).toBe(true);
    const meter = AGENTS.find((a) => a.slug === 'meter');
    if (meter === undefined) throw new Error('no meter');
    const fresh = agentPlan(meter, DOMAIN);
    const { signCard: _, ...oldSpec } = fresh.spec;
    const card = { sha256: 'aa'.repeat(32), url: 'https://meter.useopentab.com/cards/x.json', stored: '/tmp/x.json' };
    const stored = { ...fresh, spec: oldSpec, tokenId: '1494', cards: { initial: card, badged: card }, steps: { ...fresh.steps, badge: { ...fresh.steps.badge, status: 'done' as const } } };
    const r = refreshCard(stored, fresh, new Date('2026-11-26T00:00:00Z'));
    if (!r.ok) throw new Error(r.reason);
    expect(r.changed).toEqual(['signCard']);
    expect(r.plan.spec.signCard).toBe(true);
    expect(r.plan.cards.badged).toBeNull();
    expect(r.plan.steps.badge.status).toBe('pending');
  });

  it('--unsigned rebuilds the card unsigned, the card pinned before signing, and re-pins it', async () => {
    const meter = AGENTS.find((a) => a.slug === 'meter');
    if (meter === undefined) throw new Error('no meter');
    const signedPlan = agentPlan(meter, DOMAIN);
    const unsignedPlan = agentPlan(meter, DOMAIN, new Map(), false);
    expect(unsignedPlan.spec.signCard).toBe(false);
    const card = { sha256: 'bb'.repeat(32), url: 'https://meter.useopentab.com/cards/y.json', stored: '/tmp/y.json' };
    // The hosted check-badge refused the signed card: the badge step waits on hosting.
    const refused = { ...signedPlan, tokenId: '1494', cards: { initial: card, badged: card }, steps: { ...signedPlan.steps, badge: { ...signedPlan.steps.badge, status: 'pending_hosting' as const } } };
    expect(hasPin(refused)).toBe(true);
    const r = refreshCard(refused, unsignedPlan, new Date('2026-11-26T00:00:00Z'));
    if (!r.ok) throw new Error(r.reason);
    expect([r.changed, r.plan.spec.signCard, r.plan.cards.badged, r.plan.steps.badge.status]).toEqual([['signCard'], false, null, 'pending']);
    // What it pins is byte for byte the unsigned card render-cards starts from.
    const { keys } = await keydWithAgentKeys();
    const info = await keys.ensure('meter', 'seller', { mustExist: true });
    const bound = { ...r.plan, sessionKey: { publicKey: toHex(info.publicKey), keyIdHex: toHex(encodeExternalKeyId(info.keyId)) } };
    expect(Buffer.compare(Buffer.from((await expectedBadgedCard(bound, keys)).bytes), Buffer.from(unsignedAgentCard('meter', DOMAIN).bytes))).toBe(0);
    // A plan saved before card signing is unsigned already: --unsigned changes nothing there.
    const { signCard: _, ...oldSpec } = signedPlan.spec;
    const old = { ...refused, spec: oldSpec, steps: { ...refused.steps, badge: { ...refused.steps.badge, status: 'done' as const } } };
    expect(refreshCard(old, unsignedPlan)).toMatchObject({ ok: true, changed: [] });
    expect(hasPin({ ...old, steps: { ...old.steps, badge: { ...old.steps.badge, status: 'pending' as const } } })).toBe(false);
  });

  it('builds the plan’s session key id the way the kid names it', async () => {
    const { keys } = await keydWithAgentKeys();
    const r = await renderAgentCard('meter', DOMAIN, keys);
    const info = await keys.ensure('meter', 'seller', { mustExist: true });
    expect(toHex(encodeExternalKeyId(parseCardKid(r.kid).keyId))).toBe(toHex(encodeExternalKeyId(info.keyId)));
  });
});
