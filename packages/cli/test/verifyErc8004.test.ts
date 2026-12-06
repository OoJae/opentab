/**
 * `opentab verify erc8004` (src/verify/erc8004.ts): golden reports over fixtures, no network.
 *
 * - A post made by the exporter itself (@opentab/erc8004-export, --execute against the fake Base
 *   RPC) in the synthetic world passes every check, and each check fails on its own mutation.
 * - Over the recorded testnet answers of 5 Dec 2026 (Scout's real tab_bureau events), a forged post
 *   claiming 100.00% for Meter fails the standing and the rule: the chain says 9 of 10.
 */
import { keccak256, secp256k1KeyId, toHex, utf8 } from '@opentab/codec';
import {
  buildFeedback,
  computeStanding,
  decodeCall,
  encodeCall,
  EvmReader,
  type FeedbackFile,
  jcsBytes,
  jsonDataUri,
  REPUTATION_REGISTRY,
  runOnce,
  scoutRegistration,
} from '@opentab/erc8004-export';
import { describe, expect, it } from 'vitest';
import {
  AT,
  consentFor,
  FakeEvm,
  METER_KEY,
  NOTARY_KEY,
  O1,
  OTHER,
  recordedCcd,
  recordedLocator,
  recordedWindow,
  SCOUT_KEY,
  standardWorld,
  testSigner,
  type World,
} from '../../erc8004-export/test/world.js';
import type { Report } from '../src/report.js';
import { verifyErc8004 } from '../src/verify/erc8004.js';

async function posted(world: World = standardWorld()): Promise<{ world: World; evm: FakeEvm; txHash: string; calldata: Uint8Array }> {
  const evm = new FakeEvm();
  evm.owners.set(7n, SCOUT_KEY.address);
  evm.tokenUris.set(7n, scoutRegistration(7n, SCOUT_KEY.keyId).uri);
  const send = evm.request.bind(evm);
  evm.request = async (method, params) => {
    const out = await send(method, params);
    if (method === 'eth_sendRawTransaction') evm.confirm(String(params[0]), METER_KEY.address);
    return out;
  };
  const { MemoryStateStore } = await import('@opentab/erc8004-export');
  const o = await runOnce(
    { sellerToken: 1494n, buyerToken: 1492n, agentId: null, minCycles: 3, windowEndMs: AT('2026-12-05T00:00:00Z'), execute: true },
    { evm: new EvmReader(evm), ccd: world, locator: world.locator(), state: new MemoryStateStore(), poster: METER_KEY.address, signer: async () => testSigner(METER_KEY), now: () => Number(world.nowMs), sleep: async () => undefined },
  );
  if (o.kind !== 'sent') throw new Error(`expected a post, got ${o.kind}`);
  return { world, evm, txHash: o.txHash, calldata: o.feedback.calldata };
}

const verify = (world: Pick<World, keyof World> | ReturnType<typeof recordedCcd>, evm: FakeEvm, txHash: string, locator = (world as World).locator?.() ?? recordedLocator()) =>
  verifyErc8004({ evm: new EvmReader(evm), ccd: world as never, locator, locatorName: 'the test locator' }, txHash);

const failed = (r: Report): string[] => r.checks.filter((c) => !c.ok).map((c) => c.name);

/** Mines a forged giveFeedback whose file is `edit(file)`, with a matching hash. */
function forge(evm: FakeEvm, calldata: Uint8Array, edit: (f: FeedbackFile) => FeedbackFile, hash = `0x${'f0'.repeat(32)}`): string {
  const args = decodeCall(calldata)!.args;
  const file = JSON.parse(new TextDecoder().decode(Uint8Array.from(Buffer.from(String(args[6]).slice('data:application/json;base64,'.length), 'base64')))) as FeedbackFile;
  const next = edit(file);
  const bytes = jcsBytes(next);
  const forged = encodeCall('giveFeedback', [args[0]!, BigInt(next.value), 2n, next.tag1, next.tag2, '', jsonDataUri(bytes), keccak256(bytes)]);
  return evm.confirmCalldata(forged, METER_KEY.address, hash);
}

describe('verify erc8004: a post the exporter made', () => {
  it('passes every check (golden)', async () => {
    const { world, evm, txHash } = await posted();
    const r = await verify(world, evm, txHash);
    expect(failed(r)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.checks.map((c) => c.name)).toEqual([
      'transaction hash is well formed',
      'the RPC is Base Sepolia (84532)',
      'the transaction is mined and succeeded',
      'it was sent to the Reputation Registry',
      'it logged exactly one NewFeedback',
      'the poster sent it',
      'both registries are version 2.0.0 at the post\'s block',
      'the post is stored and not revoked',
      'feedbackURI is a data: URI of JCS bytes',
      'keccak256(file) = feedbackHash',
      'the file’s registry, agent, client, value and tags equal the log’s',
      'the file’s OpenTab claims are well formed',
      'the window’s boundary blocks are right',
      'the poster is the seller agent’s external reference, bound in CIS-8 to its owner (at the window’s end)',
      'keccak256 of the bound key gives the poster address',
      'the buyer’s bound EVM key owns the ERC-8004 identity',
      'its registration file links back to CIS-8004 token 1492',
      'the buyer owner’s consent at the window’s end hashes to the file’s and was valid',
      'every located tab_bureau event is final on the node and the tab views agree',
      'the standing recomputes from tab_bureau events',
      'each listed settlement is a tab_bureau.settleTab that logged its TabSettled',
      'the value follows the rule (≥ 90.00%, the recomputed share, enough cycles, no default)',
    ]);
    expect(r.facts).toMatchObject({ 'ERC-8004 agent': '7', poster: METER_KEY.address, 'feedback index': '1', standing: '20 of 20 cycles on time and acknowledged', 'seller key now': 'still bound', 'consent now': 'still given' });
  });

  it.each<[string, (w: World, e: FakeEvm) => void, string[]]>([
    ['another chain', (_w, e) => (e.chainId = 8453), ['the RPC is Base Sepolia (84532)']],
    ['another registry version', (_w, e) => (e.versions[REPUTATION_REGISTRY.toLowerCase()] = '3.0.0'), ["both registries are version 2.0.0 at the post's block"]],
    ['a revoked post', (_w, e) => e.revoked.add(`7:${METER_KEY.address.toLowerCase()}:1`), ['the post is stored and not revoked']],
    ['a seller key bound to someone else', (w) => w.bind(METER_KEY.keyId, OTHER), ['the poster is the seller agent’s external reference, bound in CIS-8 to its owner (at the window’s end)']],
    ['a seller whose external reference is another key', (w) => w.agent(1494n, O1, NOTARY_KEY.keyId), ['the poster is the seller agent’s external reference, bound in CIS-8 to its owner (at the window’s end)']],
    ['an ERC-8004 identity owned by another key', (_w, e) => e.owners.set(7n, NOTARY_KEY.address), ['the buyer’s bound EVM key owns the ERC-8004 identity']],
    ['a registration file without the link back', (_w, e) => e.tokenUris.set(7n, jsonDataUri(jcsBytes({ type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1', registrations: [] }))), ['its registration file links back to CIS-8004 token 1492']],
    ['another consent value at the recorded block', (w) => w.metadata.set(1492n, [{ height: 0n, value: consentFor('7', { notAfter: '2027-01-31T00:00:00Z' }) }]), ['the buyer owner’s consent at the window’s end hashes to the file’s and was valid']],
  ])('fails on %s', async (_name, mutate, expected) => {
    const { world, evm, txHash } = await posted();
    mutate(world, evm);
    expect(failed(await verify(world, evm, txHash))).toEqual(expected);
  });

  it('fails the standing and the rule when the chain has a late cycle the file does not count', async () => {
    const { world, evm, txHash } = await posted();
    world.settle('2026-11-29T00:00:00Z', 0n, 25, false);
    expect(failed(await verify(world, evm, txHash))).toEqual(['the standing recomputes from tab_bureau events', 'the value follows the rule (≥ 90.00%, the recomputed share, enough cycles, no default)']);
  });

  it('fails a file whose hash is not the logged one', async () => {
    const { world, evm, calldata } = await posted();
    const args = decodeCall(calldata)!.args;
    const tx = evm.confirmCalldata(encodeCall('giveFeedback', [...args.slice(0, 7), keccak256(utf8('other'))]), METER_KEY.address, `0x${'e1'.repeat(32)}`);
    expect(failed(await verify(world, evm, tx))).toEqual(['keccak256(file) = feedbackHash']);
  });

  it('fails a forged value below the rule, even with a matching hash', async () => {
    const { world, evm, calldata } = await posted();
    const tx = forge(evm, calldata, (f) => ({ ...f, value: 8500 }));
    expect(failed(await verify(world, evm, tx))).toEqual(['the value follows the rule (≥ 90.00%, the recomputed share, enough cycles, no default)']);
  });

  it('fails a file that names another window end block', async () => {
    const { world, evm, calldata } = await posted();
    const tx = forge(evm, calldata, (f) => ({ ...f, ccdTab: { ...f.ccdTab, window: { ...f.ccdTab.window, toHeight: (BigInt(f.ccdTab.window.toHeight) - 1n).toString() } } }));
    expect(failed(await verify(world, evm, tx))).toContain('the window’s boundary blocks are right');
  });

  it('refuses a malformed hash before reading anything', async () => {
    const evm = new FakeEvm();
    const r = await verify(standardWorld(), evm, '0x1234');
    expect(failed(r)).toEqual(['transaction hash is well formed']);
    expect(evm.calls).toEqual([]);
  });
});

describe('verify erc8004 over the recorded testnet answers (golden)', () => {
  it('recomputes Meter’s real standing (9 of 10) and fails a forged 100.00% post', async () => {
    const ccd = recordedCcd();
    const w = recordedWindow();
    const block = await ccd.finalizedBlock();
    const real = computeStanding({ events: [], buyerLines: new Set(), sellerToken: 1494n, window: w });
    // A forged standing claiming every cycle on time: buildFeedback trusts its input, the verifier does not.
    const forgedStanding = { ...real, settledCycles: 10, onTimeAckedCycles: 10, share: 10000, eligible: true, value: 10000, reasons: [] };
    const meterKey = secp256k1KeyId(Uint8Array.from(Buffer.from('032f91bb17adf1115c431694335100e71068dbc2f9856b4ada034c7c75b10d71fb', 'hex')));
    const fb = buildFeedback({ agentId: 7n, clientAddress: '0xf626614b101CA28a5F1B6f909939edc8BAdC6598', buyerToken: 1492n, sellerToken: 1494n, sellerKey: meterKey, window: w, standing: forgedStanding, consentSha256: '00'.repeat(32) })!;
    const evm = new FakeEvm();
    const tx = evm.confirmCalldata(fb.calldata, '0xf626614b101CA28a5F1B6f909939edc8BAdC6598', `0x${'ab'.repeat(32)}`);
    const r = await verify(ccd, evm, tx, recordedLocator());
    const byName = new Map(r.checks.map((c) => [c.name, c]));
    expect(byName.get('the window’s boundary blocks are right')?.ok).toBe(true);
    expect(byName.get('every located tab_bureau event is final on the node and the tab views agree')?.ok).toBe(true);
    expect(byName.get('the standing recomputes from tab_bureau events')).toMatchObject({ ok: false, detail: 'file 10/10, chain 9/10; 0 open defaults, 0 in the window' });
    expect(byName.get('the value follows the rule (≥ 90.00%, the recomputed share, enough cycles, no default)')).toMatchObject({ ok: false, detail: '10000 posted, 9000 recomputed; minimum 3 cycles' });
    // No EVM key is bound on testnet yet (5 Dec 2026), and no consent is set: both links fail.
    expect(byName.get('the poster is the seller agent’s external reference, bound in CIS-8 to its owner (at the window’s end)')?.ok).toBe(false);
    expect(byName.get('the buyer owner’s consent at the window’s end hashes to the file’s and was valid')?.ok).toBe(false);
    expect(r.ok).toBe(false);
    expect(block.height).toBe(w.toHeight + 1n);
  });
});
