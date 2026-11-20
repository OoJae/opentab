import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EnvError } from '@opentab/agent-kit';
import { contractAddress, ed25519PublicKey, ed25519Sign, sha256, testnetGenesis, utf8 } from '@opentab/codec';
import { type DrpChain, encodeDrpAuthHeader, encodeDrpRequestV1 } from '@opentab/drp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBureauDrp, DEFAULT_DRP_NONCE_DB, loadBureauConfig } from '../src/index.js';
import { memoryLogger, NOW } from './fixtures.js';

const BUREAU = contractAddress(13064n, 0n);
const SEED = sha256(utf8('opentab test-only seed: bureau drp nonce seller'));
const chain: DrpChain = {
  sellerOf: async () => ({ sessionKey: { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: ed25519PublicKey(SEED) } }) as never,
  // Authentication passes; the first chain read after it fails, so the answer is 503, not 409.
  tabOf: async () => Promise.reject(new Error('chain down')),
  lineOf: async () => null,
  agentOf: async () => null,
  accountEvidence: async () => Promise.reject(new Error('no')),
  bureauTx: async () => null,
};
const caseBody = utf8(JSON.stringify({ format: 'DRP-1/case', claimantSellerToken: '12', defaults: [{ tabId: '1', reportTx: 'ab'.repeat(32) }] }));
const request = encodeDrpRequestV1({ genesis: testnetGenesis(), bureau: BUREAU, sellerToken: 12n, bodyHash: sha256(caseBody), nonce: new Uint8Array(16).fill(4), issuedAt: BigInt(NOW) });
const auth = encodeDrpAuthHeader(request, ed25519Sign(request, SEED));
const post = (handler: (req: Request) => Promise<Response>) =>
  handler(new Request('https://bureau.opentab.example/v1/drp/packs', { method: 'POST', headers: { 'content-type': 'application/json', 'CCD-TAB-DRP': auth }, body: caseBody }));

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'bureau-drp-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('DRP-1 nonce store wiring', () => {
  const base = { PUBLIC_BASE_URL: 'https://bureau.opentab.example', INDEXER_URL: 'https://indexer.opentab.example' };

  it('keeps nonces on the volume by default, in memory only when asked', () => {
    expect(DEFAULT_DRP_NONCE_DB).toBe('/data/drp-nonces.sqlite');
    expect(loadBureauConfig(base).drpNonceDb).toBe(DEFAULT_DRP_NONCE_DB);
    expect(loadBureauConfig({ ...base, DRP_NONCE_DB: '/var/lib/bureau/n.sqlite' }).drpNonceDb).toBe('/var/lib/bureau/n.sqlite');
    expect(loadBureauConfig({ ...base, DRP_NONCE_DB: 'memory' }).drpNonceDb).toBeNull();
  });

  it('refuses a request replayed across a Bureau restart within the 60 s window', async () => {
    const { log } = memoryLogger();
    const nonceDb = path.join(dir, 'drp-nonces.sqlite');
    const first = createBureauDrp({ chain, bureau: BUREAU, nonceDb, patternMinAccounts: 2, log, now: () => NOW });
    expect(first.durable).toBe(true);
    expect((await post(first.handler)).status).toBe(503);
    first.close();
    const second = createBureauDrp({ chain, bureau: BUREAU, nonceDb, patternMinAccounts: 2, log, now: () => NOW + 30_000 });
    const res = await post(second.handler);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe('replayed');
    second.close();
  });

  it('warns that memory-only nonces do not survive a restart', async () => {
    const { log, lines } = memoryLogger();
    const drp = createBureauDrp({ chain, bureau: BUREAU, nonceDb: null, patternMinAccounts: 2, log, now: () => NOW });
    expect(drp.durable).toBe(false);
    expect(lines.join('\n')).toMatch(/memory/);
    expect((await post(drp.handler)).status).toBe(503);
    expect((await post(drp.handler)).status).toBe(409);
    drp.close();
  });

  it('fails to start, naming the variable, when the store cannot be opened', () => {
    const { log } = memoryLogger();
    const missing = path.join(dir, 'missing', 'drp-nonces.sqlite');
    const err = (() => {
      try {
        createBureauDrp({ chain, bureau: BUREAU, nonceDb: missing, patternMinAccounts: 2, log });
      } catch (e) {
        return e;
      }
      throw new Error('expected an EnvError');
    })();
    expect(err).toBeInstanceOf(EnvError);
    expect((err as EnvError).variables).toEqual(['DRP_NONCE_DB']);
  });
});
