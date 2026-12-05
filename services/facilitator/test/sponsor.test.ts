import { AccountTransactionV1, buildBasicAccountSigner, Transaction } from '@concordium/web-sdk';
import {
  contractAddress,
  decodePruneExpiredParams,
  ed25519Verify,
  encodeCloseLineParams,
  encodeCloseTabParams,
  encodeOpenLineParams,
  encodeOpenTabParams,
  encodePruneExpiredParams,
  encodeRegisterSellerParams,
  encodeReportDefaultParams,
  ed25519PublicKey,
  fromHex,
  reportFor,
  ReportV1Codec,
  sha256,
  SESSION_KEY_NAMESPACE,
  testnetGenesis,
  toHex,
  type OpenLineParams,
  type TabAgreementV1,
} from '@opentab/codec';
import { beforeEach, describe, expect, it } from 'vitest';
import { canonicalAccount } from '../src/account.js';
import type { DryRunRequest } from '../src/chain/port.js';
import { decodeSponsoredTransaction, jsonSafe } from '../src/tx/wire.js';
import { expiredStanding, standingId } from './helpers/fakeChain.js';
import {
  accounts,
  BUREAU,
  CCD,
  clientTx,
  closeFor,
  json,
  LINE_ID,
  makeHarness,
  OTHER_BUREAU,
  SELLER_SESSION_SEED,
  SELLER_TOKEN,
  sellerFixture,
  settleParameter,
  tabFixture,
  TAB_ID,
  type Harness,
} from './helpers/harness.js';

/** Makes every dry run of `receiveName` take `ms` (a slow node), leaving the others as they were. */
function slowDryRuns(h: Harness, receiveName: string, ms: number): void {
  const dryRun = h.chain.dryRun.bind(h.chain);
  h.chain.dryRun = async (request: DryRunRequest) => {
    if (request.receiveName === receiveName) await new Promise((r) => setTimeout(r, ms));
    return dryRun(request);
  };
}

function agreement(overrides: Partial<TabAgreementV1> = {}): TabAgreementV1 {
  return {
    genesis: testnetGenesis(),
    bureau: BUREAU,
    lineId: LINE_ID,
    sellerToken: 20n,
    sellerWallet: accounts.seller.raw,
    limit: 10n * CCD,
    cycleMs: 3_600_000n,
    graceMs: 600_000n,
    maxLanes: 4,
    priceScheduleHash: new Uint8Array(32),
    termsHash: new Uint8Array(32),
    handshakeHash: new Uint8Array(32),
    nonce: 1n,
    expiry: 4_000_000_000_000n,
    ...overrides,
  };
}

function openTabParameter(overrides: Partial<TabAgreementV1> = {}): Uint8Array {
  return encodeOpenTabParams({ agreement: agreement(overrides), buyerSig: new Uint8Array(64).fill(1), sellerSig: new Uint8Array(64).fill(2) });
}

function openLineParams(owner: Uint8Array = accounts.owner.raw): OpenLineParams {
  return {
    terms: {
      genesis: testnetGenesis(),
      bureau: BUREAU,
      buyerToken: 10n,
      owner,
      sessionKeyHash: new Uint8Array(32),
      lineLimit: 100n * CCD,
      perSellerMax: 50n * CCD,
      maxCycleMs: 3_600_000n,
      validUntil: 4_000_000_000_000n,
      nonce: 1n,
      expiry: 4_000_000_000_000n,
    },
    sessionKey: { namespace: SESSION_KEY_NAMESPACE, keyType: 'ed25519', publicKey: new Uint8Array(32).fill(3) },
    attestation: {
      genesis: testnetGenesis(),
      bureau: BUREAU,
      owner,
      termsHash: new Uint8Array(32),
      vraTx: new Uint8Array(32),
      vaaTx: new Uint8Array(32),
      statementsHash: new Uint8Array(32),
      tier: 0,
      subjectKey: new Uint8Array(32),
      validUntil: 4_000_000_000_000n,
    },
    attestorKey: new Uint8Array(32).fill(5),
    attestationSig: new Uint8Array(64).fill(6),
  };
}

describe('POST /sponsor/submit', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  async function submit(transaction: string) {
    const res = await h.post('/sponsor/submit', { transaction });
    return { status: res.status, body: await json(res) };
  }

  it('sponsors an openTab sent by the buyer wallet', async () => {
    const r = await submit(await clientTx(h.chain, { receiveName: 'tab_bureau.openTab', parameter: openTabParameter() }));
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ txHash: h.chain.sent[0]!.hash, blockHash: 'b'.repeat(64) });
    const row = await h.ledger.findByTxHash(h.chain.sent[0]!.hash);
    expect(row).toMatchObject({ kind: 'sponsor_submit', entrypoint: 'openTab', owner: accounts.owner.address, status: 'finalized' });
  });

  it('sponsors a closeTab by the seller owner, budgeted to the seller owner', async () => {
    const tx = await clientTx(h.chain, { sender: accounts.sellerOwner, receiveName: 'tab_bureau.closeTab', parameter: encodeCloseTabParams(TAB_ID) });
    expect((await submit(tx)).status).toBe(200);
    expect((await h.ledger.findByTxHash(h.chain.sent[0]!.hash))?.owner).toBe(accounts.sellerOwner.address);
  });

  it('sponsors a closeTab by the line owner', async () => {
    const tx = await clientTx(h.chain, { sender: accounts.owner, receiveName: 'tab_bureau.closeTab', parameter: encodeCloseTabParams(TAB_ID) });
    expect((await submit(tx)).status).toBe(200);
  });

  it('is idempotent on the transaction', async () => {
    const tx = await clientTx(h.chain, { receiveName: 'tab_bureau.openTab', parameter: openTabParameter() });
    const first = await submit(tx);
    expect(await submit(tx)).toEqual(first);
    expect(h.chain.sent).toHaveLength(1);
  });

  it.each([
    ['tab_bureau.settleTab', 'entrypoint_not_allowed'],
    ['tab_bureau.reportDefault', 'entrypoint_not_allowed'],
    ['tab_bureau.setParams', 'entrypoint_not_allowed'],
    ['other.openTab', 'entrypoint_not_allowed'],
  ])('refuses %s', async (receiveName, code) => {
    const r = await submit(await clientTx(h.chain, { receiveName, parameter: openTabParameter() }));
    expect(r).toMatchObject({ status: 403, body: { error: code } });
  });

  it('refuses a wrong instance', async () => {
    const r = await submit(await clientTx(h.chain, { contract: OTHER_BUREAU, receiveName: 'tab_bureau.openTab', parameter: openTabParameter() }));
    expect(r).toMatchObject({ status: 403, body: { error: 'wrong_instance' } });
  });

  it('refuses attached CCD', async () => {
    const r = await submit(await clientTx(h.chain, { receiveName: 'tab_bureau.openTab', parameter: openTabParameter(), amount: 1n }));
    expect(r).toMatchObject({ status: 403, body: { error: 'nonzero_amount' } });
  });

  it('refuses a sender that is not a party of the line', async () => {
    const r = await submit(await clientTx(h.chain, { sender: accounts.stranger, receiveName: 'tab_bureau.openTab', parameter: openTabParameter() }));
    expect(r).toMatchObject({ status: 403, body: { error: 'sender_not_party' } });
    const c = await submit(await clientTx(h.chain, { sender: accounts.stranger, receiveName: 'tab_bureau.closeTab', parameter: encodeCloseTabParams(TAB_ID) }));
    expect(c).toMatchObject({ status: 403, body: { error: 'sender_not_party' } });
  });

  it('refuses an agreement for another bureau', async () => {
    const r = await submit(await clientTx(h.chain, { receiveName: 'tab_bureau.openTab', parameter: openTabParameter({ bureau: contractAddress(1n, 0n) }) }));
    expect(r).toMatchObject({ status: 403, body: { error: 'wrong_domain' } });
  });

  it('refuses an unknown line or tab', async () => {
    const r = await submit(await clientTx(h.chain, { receiveName: 'tab_bureau.openTab', parameter: openTabParameter({ lineId: 99n }) }));
    expect(r).toMatchObject({ status: 404, body: { error: 'line_not_found' } });
    const c = await submit(await clientTx(h.chain, { receiveName: 'tab_bureau.closeTab', parameter: encodeCloseTabParams(99n) }));
    expect(c).toMatchObject({ status: 404, body: { error: 'tab_not_found' } });
  });

  it('refuses a parameter that does not decode', async () => {
    const r = await submit(await clientTx(h.chain, { receiveName: 'tab_bureau.openTab', parameter: new Uint8Array(10) }));
    expect(r).toMatchObject({ status: 400, body: { error: 'invalid_parameter' } });
    const c = await submit(await clientTx(h.chain, { receiveName: 'tab_bureau.closeTab', parameter: new Uint8Array(9) }));
    expect(c).toMatchObject({ status: 400, body: { error: 'invalid_parameter' } });
  });

  it('refuses sponsor as sender, another sponsor, expiry and energy', async () => {
    const p = { receiveName: 'tab_bureau.openTab', parameter: openTabParameter() };
    expect(await submit(await clientTx(h.chain, { ...p, sender: accounts.sponsor }))).toMatchObject({ body: { error: 'sponsor_as_sender' } });
    expect(await submit(await clientTx(h.chain, { ...p, sponsor: accounts.otherSponsor.address }))).toMatchObject({ body: { error: 'not_sponsored_by_us' } });
    expect(await submit(await clientTx(h.chain, { ...p, expiry: 1n }))).toMatchObject({ body: { error: 'transaction_expired' } });
    expect(await submit(await clientTx(h.chain, { ...p, executionEnergy: 50_000n }))).toMatchObject({ body: { error: 'energy_over_cap' } });
    expect(h.chain.sent).toHaveLength(0);
  });

  it('refuses when the dry run fails', async () => {
    h.chain.dryRunHandler = () => ({ ok: false, usedEnergy: 100n, rejectCode: -7316, reason: 'RejectedReceive' });
    const r = await submit(await clientTx(h.chain, { receiveName: 'tab_bureau.openTab', parameter: openTabParameter() }));
    expect(r).toMatchObject({ status: 422, body: { error: 'dry_run_failed', bureauError: 'Flagged' } });
  });
});

describe('POST /sponsor/build', () => {
  let h: Harness;
  const contract = { index: BUREAU.index.toString(), subindex: '0' };
  beforeEach(async () => {
    h = await makeHarness();
  });

  async function build(body: Record<string, unknown>) {
    const res = await h.post('/sponsor/build', body);
    return { status: res.status, body: await json(res) };
  }

  it('builds a sponsor-signed openLine for the owner, with energy = dry run + 20%', async () => {
    const parameter = toHex(encodeOpenLineParams(openLineParams()));
    const r = await build({ sender: accounts.owner.address, contract, entrypoint: 'openLine', parameter });
    expect(r.status).toBe(200);
    expect(h.chain.dryRuns[0]).toMatchObject({ invoker: accounts.owner.address, receiveName: 'tab_bureau.openLine', amount: 0n });
    expect(r.body).toMatchObject({ nonce: '1', sponsor: accounts.sponsor.address });

    // The JSON form is what Browser Wallet's sendSponsoredTransaction takes.
    const signable = Transaction.signableFromJSON(JSON.parse(JSON.stringify(r.body['sponsoredTransaction'])));
    if (signable.version !== 1) throw new Error('expected a version 1 transaction');
    expect(signable.header.executionEnergyAmount.value).toBe(3_446n);
    expect(signable.header.sender.address).toBe(accounts.owner.address);
    expect(Number(signable.header.expiry.expiryEpochSeconds)).toBe(r.body['expiry']);

    // The hex body is what both parties sign; the sponsor signature verifies over it.
    const body = Buffer.from(String(r.body['transaction']), 'hex');
    const digest = sha256(new Uint8Array([...new Uint8Array(31), 1]), body);
    expect(toHex(digest)).toBe(toHex(AccountTransactionV1.signDigest(Transaction.preFinalized(signable))));
    const sponsorSig = (r.body['sponsorSignature'] as Record<string, Record<string, string>>)['0']?.['0'];
    expect(ed25519Verify(fromHex(String(sponsorSig)), digest, fromHex(accounts.sponsor.publicKeyHex))).toBe(true);
    expect(signable.signatures.sponsor).toEqual(r.body['sponsorSignature']);

    // The owner adds its signature and the result is a valid sponsored transaction on the fake node.
    const ownerSigned = await Transaction.sign(signable, buildBasicAccountSigner(accounts.owner.seedHex));
    const hash = await h.chain.sendTransaction(Transaction.finalize(ownerSigned));
    expect(h.chain.outcomes.get(hash)?.sponsor).toBe(accounts.sponsor.address);

    // Keyed on the account (every alias of it) and the nonce.
    const row = await h.ledger.find(`build:${canonicalAccount(accounts.owner.address)}:1`);
    expect(row).toMatchObject({ kind: 'sponsor_build', status: 'built', owner: accounts.owner.address });
  });

  it('hands out the same build again while it is valid, and replaces it for a new request', async () => {
    const parameter = toHex(encodeOpenLineParams(openLineParams()));
    const first = await build({ sender: accounts.owner.address, contract, entrypoint: 'openLine', parameter });
    const again = await build({ sender: accounts.owner.address, contract, entrypoint: 'openLine', parameter });
    expect(again).toEqual(first);
    expect(h.chain.dryRuns).toHaveLength(1);
    const other = await build({ sender: accounts.owner.address, contract, entrypoint: 'closeLine', parameter: toHex(encodeCloseLineParams(LINE_ID)) });
    expect(other.status).toBe(200);
    expect(other.body['transaction']).not.toBe(first.body['transaction']);
    // One reservation per (sender, nonce): only one of the two builds can execute.
    const rows = await h.sql.query<{ n: string }>("SELECT COUNT(*)::text AS n FROM sponsored_tx WHERE kind = 'sponsor_build'");
    expect(rows.rows[0]?.n).toBe('1');
  });

  it('builds registerSeller and closeLine', async () => {
    const register = toHex(
      encodeRegisterSellerParams({
        sellerToken: 20n,
        sessionKey: { namespace: SESSION_KEY_NAMESPACE, keyType: 'ed25519', publicKey: new Uint8Array(32).fill(7) },
        policy: {
          maxTabLimit: 10n * CCD,
          minBuyerTier: 0,
          minBuyerK: 0,
          minCycleMs: 60_000n,
          maxCycleMs: 3_600_000n,
          maxNewTabsPerDay: 10,
          priceScheduleHash: new Uint8Array(32),
          admitBadgeInvalid: false,
        },
      }),
    );
    expect((await build({ sender: accounts.sellerOwner.address, contract, entrypoint: 'registerSeller', parameter: register })).status).toBe(200);
    expect((await build({ sender: accounts.owner.address, contract, entrypoint: 'closeLine', parameter: toHex(encodeCloseLineParams(LINE_ID)) })).status).toBe(200);
  });

  it.each([
    ['openTab', 'entrypoint_not_allowed'],
    ['settleTab', 'entrypoint_not_allowed'],
    ['upgrade', 'entrypoint_not_allowed'],
  ])('refuses %s', async (entrypoint, code) => {
    const r = await build({ sender: accounts.owner.address, contract, entrypoint, parameter: '00' });
    expect(r).toMatchObject({ status: 403, body: { error: code } });
  });

  it('refuses a wrong instance', async () => {
    const r = await build({ sender: accounts.owner.address, contract: { index: '7001', subindex: '0' }, entrypoint: 'closeLine', parameter: toHex(encodeCloseLineParams(LINE_ID)) });
    expect(r).toMatchObject({ status: 403, body: { error: 'wrong_instance' } });
  });

  it('refuses terms or lines of another owner', async () => {
    const terms = toHex(encodeOpenLineParams(openLineParams(accounts.stranger.raw)));
    expect(await build({ sender: accounts.owner.address, contract, entrypoint: 'openLine', parameter: terms })).toMatchObject({
      status: 403,
      body: { error: 'sender_not_owner' },
    });
    expect(await build({ sender: accounts.stranger.address, contract, entrypoint: 'closeLine', parameter: toHex(encodeCloseLineParams(LINE_ID)) })).toMatchObject({
      status: 403,
      body: { error: 'sender_not_owner' },
    });
  });

  it('refuses the sponsor as sender, bad parameters and a failing dry run', async () => {
    expect(await build({ sender: accounts.sponsor.address, contract, entrypoint: 'closeLine', parameter: toHex(encodeCloseLineParams(LINE_ID)) })).toMatchObject({
      body: { error: 'sponsor_as_sender' },
    });
    expect(await build({ sender: accounts.owner.address, contract, entrypoint: 'openLine', parameter: '0102' })).toMatchObject({
      status: 400,
      body: { error: 'invalid_parameter' },
    });
    h.chain.dryRunHandler = () => ({ ok: false, usedEnergy: 1n, rejectCode: -7313, reason: 'RejectedReceive' });
    expect(await build({ sender: accounts.owner.address, contract, entrypoint: 'closeLine', parameter: toHex(encodeCloseLineParams(LINE_ID)) })).toMatchObject({
      status: 422,
      body: { error: 'dry_run_failed', bureauError: 'PolicyIdp' },
    });
  });

  it('refuses a build whose energy would exceed the cap', async () => {
    h.chain.dryRunHandler = () => ({ ok: true, usedEnergy: 24_000n });
    const r = await build({ sender: accounts.owner.address, contract, entrypoint: 'closeLine', parameter: toHex(encodeCloseLineParams(LINE_ID)) });
    expect(r).toMatchObject({ status: 403, body: { error: 'energy_over_cap' } });
  });

  it('refuses when the owner budget is used up', async () => {
    h = await makeHarness({ policy: { ownerDailyMicroEur: 1_000n } });
    const r = await build({ sender: accounts.owner.address, contract, entrypoint: 'closeLine', parameter: toHex(encodeCloseLineParams(LINE_ID)) });
    expect(r).toMatchObject({ status: 429, body: { error: 'owner_budget_exceeded' } });
  });

  it("builds naming an account never fill that account's queue lane: its settlement still goes through", async () => {
    // Anyone may ask for a build naming the buyer wallet; each of these waits on a slow dry run.
    slowDryRuns(h, 'tab_bureau.registerSeller', 100);
    const register = (sellerToken: bigint) =>
      toHex(
        encodeRegisterSellerParams({
          sellerToken,
          sessionKey: { namespace: SESSION_KEY_NAMESPACE, keyType: 'ed25519', publicKey: new Uint8Array(32).fill(7) },
          policy: {
            maxTabLimit: 10n * CCD,
            minBuyerTier: 0,
            minBuyerK: 0,
            minCycleMs: 60_000n,
            maxCycleMs: 3_600_000n,
            maxNewTabsPerDay: 10,
            priceScheduleHash: new Uint8Array(32),
            admitBadgeInvalid: false,
          },
        }),
      );
    const builds = Array.from({ length: h.policy.maxQueueDepth }, (_, i) =>
      build({ sender: accounts.buyer.address, contract, entrypoint: 'registerSeller', parameter: register(100n + BigInt(i)) }),
    );
    await new Promise((r) => setTimeout(r, 20));
    // Builds have a lane of their own per account, and it is bounded.
    expect(await build({ sender: accounts.buyer.address, contract, entrypoint: 'registerSeller', parameter: register(99n) })).toMatchObject({
      status: 429,
      body: { error: 'payer_queue_full' },
    });
    // The buyer's own settlement does not wait behind them.
    const transaction = await clientTx(h.chain, { parameter: settleParameter(closeFor([[0, 3n, 5n * CCD]])), amount: 5n * CCD });
    expect((await h.post('/redeem', { tabId: '1', transaction })).status).toBe(200);
    expect((await Promise.all(builds)).map((r) => r.status)).toEqual(builds.map(() => 200));
  });

  it('a line that cannot be read answers 503 chain_unavailable, without the node error text', async () => {
    h.chain.lineOf = async () => {
      throw new Error('14 UNAVAILABLE: connect ECONNREFUSED 10.0.0.7:20000 (grpc.internal)');
    };
    const r = await build({ sender: accounts.owner.address, contract, entrypoint: 'closeLine', parameter: toHex(encodeCloseLineParams(LINE_ID)) });
    expect(r).toEqual({ status: 503, body: { error: 'chain_unavailable', message: 'cannot read the line; retry the same request' } });
    expect(h.chain.dryRuns).toHaveLength(0);
  });

  it('validates the body strictly', async () => {
    for (const bad of [
      { sender: 'not-an-address', contract, entrypoint: 'closeLine', parameter: '00' },
      { sender: accounts.owner.address, contract: { index: 7000, subindex: 0 }, entrypoint: 'closeLine', parameter: '00' },
      { sender: accounts.owner.address, contract, entrypoint: 'close Line', parameter: '00' },
      { sender: accounts.owner.address, contract, entrypoint: 'closeLine', parameter: '0' },
      { sender: accounts.owner.address, contract, entrypoint: 'closeLine', parameter: 'ab'.repeat(5000) },
    ]) {
      const r = await build(bad);
      expect(r).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
    }
  });

  it('serializes jsonSafe bigints the way Browser Wallet parses them', () => {
    expect(jsonSafe({ a: 1n, b: 2n ** 60n, c: [3n] })).toEqual({ a: 1, b: (2n ** 60n).toString(), c: [3] });
  });
});

describe('POST /relay', () => {
  let h: Harness;
  const ownerKey = { kind: 'account', account: accounts.owner.raw } as const;
  const buyerKey = { kind: 'account', account: accounts.buyer.raw } as const;
  const pruneParameter = (keys: Parameters<typeof encodePruneExpiredParams>[0] = [ownerKey]) => toHex(encodePruneExpiredParams(keys));
  beforeEach(async () => {
    h = await makeHarness();
    // The owner's standing key has nothing open and a flag that ran out long ago: prunable.
    h.chain.standings.set(standingId(ownerKey), expiredStanding());
  });

  async function relay(body: Record<string, unknown>) {
    const res = await h.post('/relay', body);
    return { status: res.status, body: await json(res) };
  }

  /** The ReportV1 signature by `seed` over a report of `cycle` of the tab, with no vouchers. */
  const reportSig = (seed = SELLER_SESSION_SEED, cycle = 0) => {
    const tab = tabFixture();
    const report = reportFor({ genesis: testnetGenesis(), bureau: BUREAU, tabId: TAB_ID, cycle, vouchers: [], openedAt: tab.openedAt, cycleMs: tab.cycleMs });
    return ReportV1Codec.sign(report, seed);
  };
  const reportParameter = (sig: Uint8Array | null = reportSig(), tabId = TAB_ID, cycle = 0) =>
    toHex(encodeReportDefaultParams({ tabId, cycle, vouchers: [], reportSig: sig }));
  const ROTATED_SEED = new Uint8Array(32).fill(11);

  it('sends a reportDefault from the relay account, budgeted to the seller owner', async () => {
    const r = await relay({ entrypoint: 'reportDefault', parameter: reportParameter() });
    expect(r.status).toBe(200);
    const sent = h.chain.sent[0]!;
    expect(sent.sender).toBe(accounts.relay.address);
    expect(sent.tx.version).toBe(0);
    expect(r.body).toEqual({ txHash: sent.hash, blockHash: 'b'.repeat(64) });
    const row = await h.ledger.findByTxHash(sent.hash);
    expect(row).toMatchObject({ kind: 'relay', feePayer: accounts.relay.address, owner: accounts.sellerOwner.address, entrypoint: 'reportDefault' });
    expect(h.chain.dryRuns[0]).toMatchObject({ invoker: accounts.relay.address, receiveName: 'tab_bureau.reportDefault' });
  });

  it('replays a relayed call instead of sending it twice, even after the tab changed', async () => {
    const first = await relay({ entrypoint: 'reportDefault', parameter: reportParameter() });
    h.chain.tabs.set(TAB_ID, { ...tabFixture(), status: 'Closed' });
    expect(await relay({ entrypoint: 'reportDefault', parameter: reportParameter() })).toEqual(first);
    expect(h.chain.sent).toHaveLength(1);
    expect(h.chain.dryRuns).toHaveLength(1);
  });

  it('sends pruneExpired for keys that are prunable now', async () => {
    expect((await relay({ entrypoint: 'pruneExpired', parameter: pruneParameter() })).status).toBe(200);
    expect((await h.ledger.findByTxHash(h.chain.sent[0]!.hash))?.owner).toBe(accounts.relay.address);
  });

  it('refuses a pruneExpired that would prune nothing: no dry run, no transaction, no budget', async () => {
    const now = BigInt(Date.now());
    const cases: [string, Parameters<typeof encodePruneExpiredParams>[0]][] = [
      // A key with no record (random keys): the contract would skip it.
      ['unknown key', [{ kind: 'subject', subjectKey: new Uint8Array(32).fill(7) }]],
      // One prunable key padded with one that is not.
      ['padded', [ownerKey, buyerKey]],
    ];
    for (const [, keys] of cases) {
      expect(await relay({ entrypoint: 'pruneExpired', parameter: pruneParameter(keys) })).toMatchObject({ status: 422, body: { error: 'nothing_to_prune' } });
    }
    for (const standing of [
      { ...expiredStanding(), openDefaults: 1 },
      { ...expiredStanding(), openLimits: 1n },
      // The flag has not run out yet, or only just (within the clock margin).
      expiredStanding(now + 3_600_000n),
      expiredStanding(now - 10_000n),
      // A record whose flag was never set.
      expiredStanding(0n),
    ]) {
      h.chain.standings.set(standingId(buyerKey), standing);
      expect(await relay({ entrypoint: 'pruneExpired', parameter: pruneParameter([buyerKey]) })).toMatchObject({
        status: 422,
        body: { error: 'nothing_to_prune', key: 0 },
      });
    }
    expect(h.chain.dryRuns).toHaveLength(0);
    expect(h.chain.sent).toHaveLength(0);
    expect(await h.ledger.spentToday({ feePayer: accounts.relay.address })).toBe(0n);
  });

  it('refuses a pruneExpired that names a key twice', async () => {
    expect(await relay({ entrypoint: 'pruneExpired', parameter: pruneParameter([ownerKey, ownerKey]) })).toMatchObject({
      status: 400,
      body: { error: 'invalid_parameter' },
    });
  });

  it('refuses every pruneExpired when the chain port cannot read standing records', async () => {
    (h.chain as { standingOf?: unknown }).standingOf = undefined;
    expect(await relay({ entrypoint: 'pruneExpired', parameter: pruneParameter() })).toMatchObject({ status: 503, body: { error: 'prune_unavailable' } });
  });

  it('a key pruned by an earlier prune in the lane is not pruned again', async () => {
    // The fake node applies a prune to the standing records, as the contract does.
    h.chain.onUpdate = (receiveName, _sender, _amount, parameter) => {
      if (receiveName !== 'tab_bureau.pruneExpired') return;
      for (const key of decodePruneExpiredParams(parameter)) h.chain.standings.delete(standingId(key));
    };
    h.chain.standings.set(standingId(buyerKey), expiredStanding());
    // The first prune is held just before the node takes it, while the second passes its checks
    // and queues behind it in the lane; the second is checked again once the first has landed.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.chain.beforeSend = () => held;
    const first = relay({ entrypoint: 'pruneExpired', parameter: pruneParameter([ownerKey]) });
    while ((await h.sql.query('SELECT 1 FROM sponsored_tx WHERE tx_hash IS NOT NULL')).rows.length === 0) await new Promise((r) => setTimeout(r, 2));
    const second = relay({ entrypoint: 'pruneExpired', parameter: pruneParameter([buyerKey, ownerKey]) });
    await new Promise((r) => setTimeout(r, 50));
    // The first prune read its key before and in the lane; the second read both of its keys.
    expect(h.chain.standingReads).toHaveLength(4);
    h.chain.beforeSend = null;
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.status).toBe(200);
    expect(b).toMatchObject({ status: 422, body: { error: 'nothing_to_prune', key: 1 } });
    expect(h.chain.sent).toHaveLength(1);
    // The same prune again is replayed from the ledger, although its key is gone now.
    expect(await relay({ entrypoint: 'pruneExpired', parameter: pruneParameter([ownerKey]) })).toEqual(a);
    expect(h.chain.sent).toHaveLength(1);
  });

  it('prunes have their own small daily cap: once it is used up, reports are still relayed', async () => {
    // One prune costs about 2 900 microEUR at the test rates.
    h = await makeHarness({ policy: { pruneDailyMicroEur: 4_000n, relayDailyMicroEur: 100_000n } });
    h.chain.standings.set(standingId(ownerKey), expiredStanding());
    h.chain.standings.set(standingId(buyerKey), expiredStanding());
    expect((await relay({ entrypoint: 'pruneExpired', parameter: pruneParameter([ownerKey]) })).status).toBe(200);
    expect(await relay({ entrypoint: 'pruneExpired', parameter: pruneParameter([buyerKey]) })).toMatchObject({
      status: 429,
      body: { error: 'global_cap_exceeded', message: 'the daily cap of relayed pruneExpired calls is used up' },
    });
    expect((await relay({ entrypoint: 'reportDefault', parameter: reportParameter() })).status).toBe(200);
    expect(h.chain.sent.map((s) => s.receiveName)).toEqual(['tab_bureau.pruneExpired', 'tab_bureau.reportDefault']);
  });

  it('reports stop at the relay cap less the prune cap, so prunes keep their share', async () => {
    // A relayed call costs about 3 600 microEUR at the test rates: reports get 2 000 of the 12 000.
    h = await makeHarness({ policy: { pruneDailyMicroEur: 10_000n, relayDailyMicroEur: 12_000n } });
    h.chain.standings.set(standingId(ownerKey), expiredStanding());
    expect(await relay({ entrypoint: 'reportDefault', parameter: reportParameter() })).toMatchObject({
      status: 429,
      body: { error: 'global_cap_exceeded', message: 'the daily cap of relayed reports is used up' },
    });
    expect((await relay({ entrypoint: 'pruneExpired', parameter: pruneParameter() })).status).toBe(200);
  });

  /** A second tab, at the same seller agent, whose seller owner is `owner`; returns a report parameter for its `cycle`. */
  const otherOwnersTab = (owner: Uint8Array, tabId = 2n) => {
    const tab = { ...tabFixture(), sellerOwner: owner };
    h.chain.tabs.set(tabId, tab);
    // The seller record belongs to the first owner, so the relay checks the key the tab snapshotted.
    return (cycle = 0) => {
      const report = reportFor({ genesis: testnetGenesis(), bureau: BUREAU, tabId, cycle, vouchers: [], openedAt: tab.openedAt, cycleMs: tab.cycleMs });
      return toHex(encodeReportDefaultParams({ tabId, cycle, vouchers: [], reportSig: ReportV1Codec.sign(report, SELLER_SESSION_SEED) }));
    };
  };

  it('one seller owner cannot use up the report cap: its reports stop at its own small relay budget', async () => {
    // A relayed call costs about 3 600 microEUR at the test rates: the owner gets two, the cap is far above.
    h = await makeHarness({ policy: { pruneDailyMicroEur: 0n, relayDailyMicroEur: 100_000n, ownerDailyMicroEur: 100_000n, relayOwnerDailyMicroEur: 8_000n } });
    for (const cycle of [0, 1]) expect((await relay({ entrypoint: 'reportDefault', parameter: reportParameter(reportSig(SELLER_SESSION_SEED, cycle), TAB_ID, cycle) })).status).toBe(200);
    expect(await relay({ entrypoint: 'reportDefault', parameter: reportParameter(reportSig(SELLER_SESSION_SEED, 2), TAB_ID, 2) })).toMatchObject({
      status: 429,
      body: { error: 'owner_budget_exceeded' },
    });
    // Another seller owner's report still goes through.
    const strangers = otherOwnersTab(accounts.stranger.raw);
    expect((await relay({ entrypoint: 'reportDefault', parameter: strangers() })).status).toBe(200);
    expect(h.chain.sent).toHaveLength(3);
  });

  it("the operator's own seller owners keep a part of the report cap no other owner can reach", async () => {
    // Reports get 9 000 microEUR; 5 000 of it is kept for the reserved owner, so the others stop at 4 000 (one report).
    h = await makeHarness({
      policy: {
        pruneDailyMicroEur: 0n,
        relayDailyMicroEur: 9_000n,
        ownerDailyMicroEur: 100_000n,
        relayOwnerDailyMicroEur: 100_000n,
        // Another alias of the seller owner's account: every alias counts as the owner.
        relayReservedOwners: [canonicalAccount(accounts.sellerOwner.address)],
        relayReservedDailyMicroEur: 5_000n,
      },
    });
    const strangers = otherOwnersTab(accounts.stranger.raw);
    expect((await relay({ entrypoint: 'reportDefault', parameter: strangers(0) })).status).toBe(200);
    expect(await relay({ entrypoint: 'reportDefault', parameter: strangers(1) })).toMatchObject({
      status: 429,
      body: { error: 'global_cap_exceeded', message: 'the daily cap of relayed reports is used up' },
    });
    // The reserved owner still reports.
    expect((await relay({ entrypoint: 'reportDefault', parameter: reportParameter() })).status).toBe(200);
    expect(h.chain.sent).toHaveLength(2);
  });

  it('a call that fails its checks does not wait in the relay lane behind a slow relay', async () => {
    h.chain.finalizationDelayMs = 300;
    const order: string[] = [];
    const slow = relay({ entrypoint: 'reportDefault', parameter: reportParameter() }).then((r) => order.push(`report ${r.status}`));
    await new Promise((r) => setTimeout(r, 20));
    const bogus = relay({ entrypoint: 'pruneExpired', parameter: pruneParameter([buyerKey]) }).then((r) => order.push(`prune ${r.status}`));
    await Promise.all([slow, bogus]);
    expect(order).toEqual(['prune 422', 'report 200']);
  });

  it('serializes relay submissions on the relay nonce', async () => {
    h.chain.finalizationDelayMs = 15;
    const results = await Promise.all([
      relay({ entrypoint: 'reportDefault', parameter: reportParameter() }),
      relay({ entrypoint: 'pruneExpired', parameter: pruneParameter() }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(h.chain.maxInFlight.get(accounts.relay.address)).toBe(1);
    expect(h.chain.sent.map((s) => s.tx.header.nonce.value)).toEqual([1n, 2n]);
  });

  it.each(['settleTab', 'openTab', 'clearFlag', 'upgrade'])('refuses %s', async (entrypoint) => {
    expect(await relay({ entrypoint, parameter: '00' })).toMatchObject({ status: 403, body: { error: 'entrypoint_not_allowed' } });
  });

  it('refuses a report without the seller signature, an unknown or closed tab, and bad parameters', async () => {
    expect(await relay({ entrypoint: 'reportDefault', parameter: reportParameter(null) })).toMatchObject({ status: 400, body: { error: 'missing_report_sig' } });
    expect(await relay({ entrypoint: 'reportDefault', parameter: reportParameter(undefined, 99n) })).toMatchObject({ status: 404, body: { error: 'tab_not_found' } });
    expect(await relay({ entrypoint: 'reportDefault', parameter: '0001' })).toMatchObject({ status: 400, body: { error: 'invalid_parameter' } });
    expect(await relay({ entrypoint: 'pruneExpired', parameter: '0000' })).toMatchObject({ status: 400, body: { error: 'invalid_parameter' } });
    h.chain.tabs.set(TAB_ID, { ...tabFixture(), status: 'Closed' });
    expect(await relay({ entrypoint: 'reportDefault', parameter: reportParameter() })).toMatchObject({ status: 409, body: { error: 'tab_closed' } });
  });

  it('refuses a report the seller did not sign before it waits in the relay lane: no dry run, nothing sent, no budget', async () => {
    for (const parameter of [
      reportParameter(new Uint8Array(64).fill(8)),
      // Signed by another key.
      reportParameter(reportSig(new Uint8Array(32).fill(9))),
      // The seller's signature, but over another cycle (the contract rebuilds the report from the call).
      reportParameter(reportSig(SELLER_SESSION_SEED, 1)),
    ]) {
      expect(await relay({ entrypoint: 'reportDefault', parameter })).toMatchObject({ status: 403, body: { error: 'invalid_report_sig' } });
    }
    expect(h.chain.dryRuns).toHaveLength(0);
    expect(h.chain.sent).toHaveLength(0);
    expect(await h.ledger.spentToday({ feePayer: accounts.relay.address })).toBe(0n);
  });

  it('unsigned reports do not fill the relay lane: an honest report still goes through', async () => {
    slowDryRuns(h, 'tab_bureau.reportDefault', 100);
    const junk = Array.from({ length: h.policy.maxQueueDepth }, (_, i) =>
      relay({ entrypoint: 'reportDefault', parameter: reportParameter(new Uint8Array(64).fill(i + 1)) }),
    );
    expect((await relay({ entrypoint: 'reportDefault', parameter: reportParameter() })).status).toBe(200);
    expect((await Promise.all(junk)).map((r) => r.status)).toEqual(junk.map(() => 403));
    expect(h.chain.dryRuns).toHaveLength(1);
  });

  it("checks the report under the key the contract uses: the seller's current key, the snapshot once the agent changed hands", async () => {
    // The seller rotated its session key after the tab opened: the contract checks the new key.
    h.chain.sellers.set(SELLER_TOKEN, sellerFixture(ed25519PublicKey(ROTATED_SEED)));
    expect(await relay({ entrypoint: 'reportDefault', parameter: reportParameter() })).toMatchObject({ status: 403, body: { error: 'invalid_report_sig' } });
    expect((await relay({ entrypoint: 'reportDefault', parameter: reportParameter(reportSig(ROTATED_SEED)) })).status).toBe(200);

    // The seller agent now belongs to someone else: the contract checks the key snapshotted at openTab.
    h.chain.sellers.set(SELLER_TOKEN, { ...sellerFixture(ed25519PublicKey(ROTATED_SEED)), owner: accounts.stranger.raw });
    expect(await relay({ entrypoint: 'reportDefault', parameter: reportParameter(reportSig(ROTATED_SEED, 1), TAB_ID, 1) })).toMatchObject({
      status: 403,
      body: { error: 'invalid_report_sig' },
    });
    expect((await relay({ entrypoint: 'reportDefault', parameter: reportParameter(reportSig(SELLER_SESSION_SEED, 1), TAB_ID, 1) })).status).toBe(200);

    // A chain port that cannot read seller records checks the snapshot.
    h.chain.sellers.set(SELLER_TOKEN, sellerFixture(ed25519PublicKey(ROTATED_SEED)));
    (h.chain as { sellerOf?: unknown }).sellerOf = undefined;
    expect((await relay({ entrypoint: 'reportDefault', parameter: reportParameter(reportSig(SELLER_SESSION_SEED, 2), TAB_ID, 2) })).status).toBe(200);
    expect(h.chain.sent).toHaveLength(3);
  });

  it('a seller record that cannot be read answers 503 chain_unavailable, without the node error text', async () => {
    h.chain.sellerOf = async () => {
      throw new Error('14 UNAVAILABLE: connect ECONNREFUSED 10.0.0.7:20000');
    };
    expect(await relay({ entrypoint: 'reportDefault', parameter: reportParameter() })).toEqual({
      status: 503,
      body: { error: 'chain_unavailable', message: 'cannot read the seller record; retry the same request' },
    });
  });

  it('refuses when the relay cap is used up', async () => {
    h = await makeHarness({ policy: { relayDailyMicroEur: 100n } });
    expect(await relay({ entrypoint: 'reportDefault', parameter: reportParameter() })).toMatchObject({ status: 429, body: { error: 'global_cap_exceeded' } });
  });

  it('refuses when the dry run fails', async () => {
    h.chain.dryRunHandler = () => ({ ok: false, usedEnergy: 1n, rejectCode: -7326, reason: 'RejectedReceive' });
    expect(await relay({ entrypoint: 'reportDefault', parameter: reportParameter() })).toMatchObject({
      status: 422,
      body: { error: 'dry_run_failed', bureauError: 'TooEarly' },
    });
    expect(h.chain.sent).toHaveLength(0);
  });
});

describe('the wire format', () => {
  it('round-trips a client transaction and derives its execution energy', async () => {
    const h = await makeHarness();
    const tx = await clientTx(h.chain, { receiveName: 'tab_bureau.openTab', parameter: openTabParameter(), executionEnergy: 4_000n });
    const decoded = decodeSponsoredTransaction(tx);
    expect(decoded.executionEnergy).toBe(4_000n);
    expect(decoded.signable.header.sponsor?.numSignatures).toBe(1n);
    expect(decoded.finalized.header.sender.address).toBe(accounts.buyer.address);
  });

  it('matches the byte layout documented in API.md', async () => {
    const h = await makeHarness();
    const bytes = fromHex(await clientTx(h.chain, { receiveName: 'tab_bureau.closeTab', parameter: encodeCloseTabParams(TAB_ID) }));
    // One credential with one key: count, index, key count, key index, u16 length 64, signature.
    expect([...bytes.slice(0, 6)]).toEqual([1, 0, 1, 0, 0, 64]);
    expect(bytes[70]).toBe(0); // no sponsor signatures
    expect([...bytes.slice(71, 73)]).toEqual([0, 1]); // header bitmap: sponsor present
    expect(toHex(bytes.slice(73, 105))).toBe(toHex(accounts.buyer.raw));
    expect(toHex(bytes.slice(133, 165))).toBe(toHex(accounts.sponsor.raw)); // after nonce, energy, size, expiry
    expect(bytes[165]).toBe(2); // payload: Update
  });
});
