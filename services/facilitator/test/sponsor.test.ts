import { AccountTransactionV1, buildBasicAccountSigner, Transaction } from '@concordium/web-sdk';
import {
  contractAddress,
  ed25519Verify,
  encodeCloseLineParams,
  encodeCloseTabParams,
  encodeOpenLineParams,
  encodeOpenTabParams,
  encodePruneExpiredParams,
  encodeRegisterSellerParams,
  encodeReportDefaultParams,
  fromHex,
  sha256,
  SESSION_KEY_NAMESPACE,
  testnetGenesis,
  toHex,
  type OpenLineParams,
  type TabAgreementV1,
} from '@opentab/codec';
import { beforeEach, describe, expect, it } from 'vitest';
import { decodeSponsoredTransaction, jsonSafe } from '../src/tx/wire.js';
import {
  accounts,
  BUREAU,
  CCD,
  clientTx,
  json,
  LINE_ID,
  makeHarness,
  OTHER_BUREAU,
  tabFixture,
  TAB_ID,
  type Harness,
} from './helpers/harness.js';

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

    const row = await h.ledger.find(`build:${accounts.owner.address}:1`);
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
  beforeEach(async () => {
    h = await makeHarness();
  });

  async function relay(body: Record<string, unknown>) {
    const res = await h.post('/relay', body);
    return { status: res.status, body: await json(res) };
  }

  const reportParameter = (reportSig: Uint8Array | null = new Uint8Array(64).fill(8), tabId = TAB_ID) =>
    toHex(encodeReportDefaultParams({ tabId, cycle: 0, vouchers: [], reportSig }));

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

  it('sends pruneExpired', async () => {
    const parameter = toHex(encodePruneExpiredParams([{ kind: 'account', account: accounts.owner.raw }]));
    expect((await relay({ entrypoint: 'pruneExpired', parameter })).status).toBe(200);
    expect((await h.ledger.findByTxHash(h.chain.sent[0]!.hash))?.owner).toBe(accounts.relay.address);
  });

  it('serializes relay submissions on the relay nonce', async () => {
    h.chain.finalizationDelayMs = 15;
    const results = await Promise.all([
      relay({ entrypoint: 'reportDefault', parameter: reportParameter() }),
      relay({ entrypoint: 'pruneExpired', parameter: toHex(encodePruneExpiredParams([{ kind: 'account', account: accounts.owner.raw }])) }),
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
