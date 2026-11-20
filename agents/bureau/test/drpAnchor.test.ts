/**
 * The Bureau's DRP-1 anchor: off unless DRP_ANCHOR_KEY_FILE names the anchor account's key file;
 * when on, every issued pack's root is anchored with RegisterData ("OTDRP1" ‖ root) from that
 * account. Accounts, keys and chain data are TEST ONLY, derived from public labels.
 */
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EnvError } from '@opentab/agent-kit';
import {
  accountAddressToBase58,
  contractAddress,
  ed25519PublicKey,
  ed25519Sign,
  jcs,
  type LineView,
  sha256,
  type TabView,
  testnetGenesis,
  toHex,
  utf8,
} from '@opentab/codec';
import { anchorPayload, type AnchorSigner, type DrpChain, type DrpPackResponse, encodeDrpAuthHeader, encodeDrpRequestV1, verifyPack } from '@opentab/drp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBureauDrp, DEFAULT_DRP_ANCHOR_ACCOUNT, loadBureauConfig, loadDrpAnchor } from '../src/index.js';
import { memoryLogger, NOW } from './fixtures.js';

const BUREAU = contractAddress(13064n, 0n);
const h = (label: string): Uint8Array => sha256(utf8(`opentab test-only: bureau anchor ${label}`));
const SELLER_SEED = h('seller seed');
const account = (label: string): Uint8Array => h(`account ${label}`);
const base = { PUBLIC_BASE_URL: 'https://bureau.opentab.example', INDEXER_URL: 'https://indexer.opentab.example' };

function line(owner: Uint8Array, token: bigint): LineView {
  return {
    buyerToken: token,
    owner,
    buyerWallet: account(`wallet ${token}`),
    sessionKey: { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: h(`buyer key ${token}`) },
    tier: 0,
    standingKey: { kind: 'account', account: owner },
    lineLimit: 20_000_000n,
    perSellerMax: 10_000_000n,
    maxCycleMs: 86_400_000n,
    validUntil: BigInt(Date.UTC(2027, 0, 1)),
    openTotal: 1_000_000n,
    ci: true,
    status: 'Active',
    steppedBy: [],
    openTabs: [],
    termsHash: h(`terms ${token}`),
    openedAt: BigInt(Date.UTC(2026, 10, 18)),
  };
}

function tab(lineId: bigint): TabView {
  return {
    lineId,
    sellerToken: 12n,
    sellerOwner: account('seller owner'),
    sellerWallet: account('seller wallet'),
    sellerKey: ed25519PublicKey(SELLER_SEED),
    limit: 1_000_000n,
    cycleMs: 60_000n,
    graceMs: 6_000n,
    settleWindowMs: 600_000n,
    maxLanes: 4,
    openedAt: BigInt(Date.UTC(2026, 10, 19, 11)),
    lanes: [],
    settledTotal: 0n,
    lastSettledCycle: null,
    lastSettledAt: null,
    lastAcked: false,
    lastOnTime: false,
    reportedTotal: 8_000n,
    status: 'Defaulted',
    closeRequestedAt: null,
    curedAt: null,
    agreementHash: h(`agreement ${lineId}`),
  };
}

/** Seller 12 with two defaulted CI tabs by two owner accounts: a pattern across accounts. */
const owners = [account('owner A'), account('owner B')] as const;
const chain: DrpChain = {
  sellerOf: async (token) =>
    token === 12n
      ? ({
          owner: account('seller owner'),
          wallet: account('seller wallet'),
          sessionKey: { namespace: 'ccdtab:session-v1', keyType: 'ed25519', publicKey: ed25519PublicKey(SELLER_SEED) },
        } as never)
      : null,
  tabOf: async (id) => (id === 1n ? tab(10n) : id === 2n ? tab(11n) : null),
  lineOf: async (id) => (id === 10n ? line(owners[0], 100n) : id === 11n ? line(owners[1], 101n) : null),
  agentOf: async (token) => ({ owner: accountAddressToBase58(token === 100n ? owners[0] : owners[1]), status: 'Active' as const }),
  accountEvidence: async (address) => ({
    address,
    accountIndex: 7n,
    accountThreshold: 1,
    isInitialAccount: false,
    credentials: [
      {
        index: 0,
        type: 'normal' as const,
        credId: toHex(h(`cred ${address}`)) + toHex(h(`cred ${address}`)).slice(0, 32),
        ipIdentity: 0,
        policy: { createdAt: '202611', validTo: '203012' },
        revocationThreshold: 2,
        arData: [1, 2, 3].map((ar) => ({ arIdentity: ar, encIdCredPubShare: toHex(h(`ar ${address} ${ar}`)) })),
      },
    ],
  }),
  bureauTx: async (hash) => ({
    txHash: hash,
    blockHash: toHex(h(`block ${hash}`)),
    blockHeight: 100n,
    at: NOW - 60_000,
    events: [{ type: 'DefaultReported', tabId: hash === toHex(h('report 1')) ? 1n : 2n, evidenceHash: h(`evidence ${hash}`) }],
  }),
};

const caseFile = {
  format: 'DRP-1/case',
  claimantSellerToken: '12',
  defaults: [
    { tabId: '1', reportTx: toHex(h('report 1')) },
    { tabId: '2', reportTx: toHex(h('report 2')) },
  ],
};

function post(handler: (req: Request) => Promise<Response>): Promise<Response> {
  const body = jcs(caseFile);
  const request = encodeDrpRequestV1({ genesis: testnetGenesis(), bureau: BUREAU, sellerToken: 12n, bodyHash: sha256(body), nonce: h('nonce').slice(0, 16), issuedAt: BigInt(NOW) });
  const auth = encodeDrpAuthHeader(request, ed25519Sign(request, SELLER_SEED));
  return handler(new Request('https://bureau.opentab.example/v1/drp/packs', { method: 'POST', headers: { 'content-type': 'application/json', 'CCD-TAB-DRP': auth }, body }));
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'bureau-anchor-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A TEST-ONLY Browser Wallet export (owner-only) for `address`, with a key derived from a public label. */
async function testExport(address: string): Promise<string> {
  const seed = h('anchor export key');
  const file = path.join(dir, 'anchor.export');
  await writeFile(
    file,
    JSON.stringify({
      type: 'concordium-browser-wallet-account',
      v: 0,
      environment: 'testnet',
      value: {
        address,
        accountKeys: { keys: { 0: { keys: { 0: { signKey: toHex(seed), verifyKey: toHex(ed25519PublicKey(seed)) } }, threshold: 1 } }, threshold: 1 },
        credentials: { 0: toHex(h('cred')) + toHex(h('cred')).slice(0, 32) },
      },
    }),
    { mode: 0o600 },
  );
  await chmod(file, 0o600);
  return file;
}

const grpcUnused = {
  getNextAccountNonce: async () => Promise.reject(new Error('not used')),
  sendTransaction: async () => Promise.reject(new Error('not used')),
  waitForTransactionFinalization: async () => Promise.reject(new Error('not used')),
} as never;

describe('DRP-1 anchor configuration', () => {
  it('anchors nothing unless DRP_ANCHOR_KEY_FILE is set; the account defaults to ANCHOR', () => {
    expect(DEFAULT_DRP_ANCHOR_ACCOUNT).toBe('4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo');
    expect(loadBureauConfig(base).drpAnchor).toBeNull();
    expect(loadBureauConfig({ ...base, DRP_ANCHOR_KEY_FILE: '/dev/shm/anchor.export' }).drpAnchor).toEqual({ keyFile: '/dev/shm/anchor.export', account: DEFAULT_DRP_ANCHOR_ACCOUNT });
    const other = accountAddressToBase58(account('other anchor'));
    expect(loadBureauConfig({ ...base, DRP_ANCHOR_KEY_FILE: '/x', DRP_ANCHOR_ACCOUNT: other }).drpAnchor).toEqual({ keyFile: '/x', account: other });
  });

  it('names the variable of a malformed anchor account', () => {
    const err = (() => {
      try {
        loadBureauConfig({ ...base, DRP_ANCHOR_KEY_FILE: '/x', DRP_ANCHOR_ACCOUNT: 'not-an-address' });
      } catch (e) {
        return e;
      }
      throw new Error('expected an EnvError');
    })();
    expect(err).toBeInstanceOf(EnvError);
    expect((err as EnvError).variables).toEqual(['DRP_ANCHOR_ACCOUNT']);
  });

  it('refuses to start with a key file of another account, and loads the right one', async () => {
    const file = await testExport(accountAddressToBase58(account('someone else')));
    await expect(loadDrpAnchor(grpcUnused, { keyFile: file, account: DEFAULT_DRP_ANCHOR_ACCOUNT })).rejects.toSatisfy(
      (e: unknown) => e instanceof EnvError && e.variables.includes('DRP_ANCHOR_KEY_FILE'),
    );
    const mine = accountAddressToBase58(account('anchor'));
    const anchor = await loadDrpAnchor(grpcUnused, { keyFile: await testExport(mine), account: mine });
    expect(anchor.address).toBe(mine);
    anchor.close();
    await expect(loadDrpAnchor(grpcUnused, { keyFile: path.join(dir, 'missing.export'), account: mine })).rejects.toSatisfy(
      (e: unknown) => e instanceof EnvError && e.variables.includes('DRP_ANCHOR_KEY_FILE'),
    );
  });
});

describe('DRP-1 anchoring', () => {
  it('anchors each issued pack’s root through the anchor signer', async () => {
    const payloads: string[] = [];
    const anchor: AnchorSigner = {
      async registerData(payload) {
        payloads.push(toHex(payload));
        return { txHash: toHex(h('anchor tx')) };
      },
    };
    const { log, lines } = memoryLogger();
    const drp = createBureauDrp({ chain, bureau: BUREAU, nonceDb: null, patternMinAccounts: 2, log, now: () => NOW, anchor });
    expect(drp.anchored).toBe(true);
    const res = await post(drp.handler);
    expect(res.status).toBe(200);
    const answer = (await res.json()) as DrpPackResponse;
    expect(answer.anchored).toBe(true);
    expect(answer.pack.integrity.anchor.txHash).toBe(toHex(h('anchor tx')));
    expect(payloads).toEqual([toHex(anchorPayload(answer.pack.integrity.root))]);
    expect(answer.pack.defaults.every((d) => d.ci)).toBe(true);
    expect((await verifyPack(answer.pack, Uint8Array.from(Buffer.from(answer.key, 'hex')))).ok).toBe(true);
    expect(lines.join('\n')).not.toContain(accountAddressToBase58(owners[0]));
    drp.close();
  });

  it('issues packs with the payload only when no anchor signer is configured', async () => {
    const { log } = memoryLogger();
    const drp = createBureauDrp({ chain, bureau: BUREAU, nonceDb: null, patternMinAccounts: 2, log, now: () => NOW });
    expect(drp.anchored).toBe(false);
    const answer = (await (await post(drp.handler)).json()) as DrpPackResponse;
    expect(answer.anchored).toBe(false);
    expect(answer.pack.integrity.anchor.txHash).toBeNull();
    drp.close();
  });
});
