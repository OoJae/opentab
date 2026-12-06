import { AccountTransactionType, AccountTransactionV0, AccountTransactionV1, Parameter } from '@concordium/web-sdk';
import { decodeSponsoredTransaction } from '@opentab/facilitator';
import { describe, expect, it } from 'vitest';
import { ClientError, SponsoredSender, sponsoredRequestKey } from '../src/index.js';
import { BUREAU, Clock, FakeChain, FakeFacilitator, SelfPayChain, TAB_ID, testWallet } from './helpers.js';

const WALLET = testWallet('buyer wallet');
const OTHER = testWallet('other payer');

function sender(chain = new FakeChain(), facilitator = new FakeFacilitator()) {
  return { chain, facilitator, s: new SponsoredSender({ chain, facilitator, bureau: BUREAU, now: new Clock().now, maxRebuilds: 1, maxResends: 1 }) };
}

describe('SponsoredSender', () => {
  it('runs one update at a time per payer, and payers in parallel', async () => {
    const { facilitator, s } = sender();
    let active = 0;
    let peak = 0;
    facilitator.onRedeem = () => 0n;
    const original = facilitator.redeem.bind(facilitator);
    facilitator.redeem = async (tabId, tx) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return original(tabId, tx);
    };
    await Promise.all([1, 2, 3].map(() => s.redeem(WALLET, TAB_ID, new Uint8Array(), 1n)));
    expect(peak).toBe(1);
    await Promise.all([s.redeem(WALLET, TAB_ID, new Uint8Array(), 1n), s.redeem(OTHER, TAB_ID, new Uint8Array(), 1n)]);
    expect(peak).toBe(2);
  });

  it('gives up after the allowed rebuilds and resends', async () => {
    const { facilitator, s } = sender();
    facilitator.failures.push(new ClientError('nonce_mismatch', 'a'), new ClientError('nonce_mismatch', 'b'));
    await expect(s.redeem(WALLET, TAB_ID, new Uint8Array(), 1n)).rejects.toSatisfy((e: unknown) => (e as ClientError).code === 'nonce_mismatch');
    facilitator.failures.push(new ClientError('finalization_timeout', 'a'), new ClientError('finalization_timeout', 'b'));
    await expect(s.redeem(WALLET, TAB_ID, new Uint8Array(), 1n)).rejects.toSatisfy((e: unknown) => (e as ClientError).code === 'finalization_timeout');
  });

  it('passes other refusals and dry-run rejections through, and keeps the queue moving', async () => {
    const { chain, facilitator, s } = sender();
    facilitator.failures.push(new ClientError('amount_mismatch', 'no', { status: 403 }));
    await expect(s.redeem(WALLET, TAB_ID, new Uint8Array(), 1n)).rejects.toSatisfy((e: unknown) => (e as ClientError).status === 403);
    chain.rejectDryRun = true;
    await expect(s.submit(WALLET, 'openTab', new Uint8Array())).rejects.toSatisfy((e: unknown) => (e as ClientError).code === 'dry_run_failed');
    chain.rejectDryRun = false;
    await expect(s.submit(WALLET, 'openTab', new Uint8Array())).resolves.toMatchObject({ txHash: 'a'.repeat(64) });
  });

  it('refuses a facilitator that sponsors another bureau, and retries /supported after a failure', async () => {
    const { facilitator, s } = sender();
    facilitator.bureau = { index: 1n, subindex: 0n };
    await expect(s.info()).rejects.toSatisfy((e: unknown) => (e as ClientError).code === 'wrong_facilitator');
    facilitator.bureau = BUREAU;
    await expect(s.info()).resolves.toMatchObject({ bureau: BUREAU });
  });
});

describe('SponsoredSender: a lost answer is reconciled', () => {
  /** How a stopped facilitator (or a cut connection) reaches the client. */
  const unreachable = (): ClientError => new ClientError('facilitator_unreachable', 'POST /redeem failed: socket hang up');

  function lossy() {
    const chain = new FakeChain();
    const facilitator = new FakeFacilitator();
    const clock = new Clock();
    const waits: number[] = [];
    const s = new SponsoredSender({
      chain,
      facilitator,
      bureau: BUREAU,
      now: clock.now,
      reconcile: { attempts: 4, delayMs: 100, maxDelayMs: 300 },
      sleep: async (ms) => void waits.push(ms),
    });
    return { chain, facilitator, clock, s, waits };
  }

  const sentTransactions = (f: FakeFacilitator): string[] => f.redeemed.map((r) => r.transaction);

  it("sends the same transaction again and returns the facilitator's answer, with the transaction on chain", async () => {
    const { chain, facilitator, s, waits } = lossy();
    // The facilitator sent it and stopped before answering: the node took the nonce. The restarted
    // facilitator answers the resent request from its ledger.
    facilitator.onFailure = () => {
      chain.nonce = 6n;
    };
    facilitator.failures.push(unreachable(), unreachable());
    expect(await s.redeem(WALLET, TAB_ID, new Uint8Array(), 1n)).toEqual({ txHash: 'c'.repeat(64), blockHash: 'd'.repeat(64), amount: 0n });
    const sent = sentTransactions(facilitator);
    expect(sent).toHaveLength(3);
    expect(new Set(sent).size).toBe(1);
    expect(chain.dryRuns).toBe(1);
    expect(waits).toEqual([100, 200]);
  });

  it('sends the same transaction again after reservation_released at once, and after request_in_progress after a wait', async () => {
    const { facilitator, s, waits } = lossy();
    // A restarted facilitator released the reservation (nothing was sent), then found the request
    // still held by the previous process for a while.
    facilitator.failures.push(
      new ClientError('reservation_released', 'nothing was sent', { status: 409 }),
      new ClientError('request_in_progress', 'retry in a minute', { status: 409 }),
      new ClientError('request_in_progress', 'retry in a minute', { status: 409 }),
    );
    expect(await s.redeem(WALLET, TAB_ID, new Uint8Array(), 1n)).toMatchObject({ txHash: 'c'.repeat(64) });
    const sent = sentTransactions(facilitator);
    expect(sent).toHaveLength(4);
    expect(new Set(sent).size).toBe(1);
    expect(waits).toEqual([60_000, 60_000]);
  });

  it('gives up on request_in_progress past the reconcile budget', async () => {
    const facilitator = new FakeFacilitator();
    const s = new SponsoredSender({ chain: new FakeChain(), facilitator, bureau: BUREAU, now: new Clock().now, reconcile: { budgetMs: 100_000, busyDelayMs: 60_000 }, sleep: async () => undefined });
    for (let i = 0; i < 5; i++) facilitator.failures.push(new ClientError('request_in_progress', 'busy', { status: 409 }));
    await expect(s.redeem(WALLET, TAB_ID, new Uint8Array(), 1n)).rejects.toSatisfy((e: unknown) => (e as ClientError).code === 'request_in_progress');
    expect(facilitator.redeemed.length).toBeLessThan(5);
  });

  it('treats a 502 that did not come from the facilitator as a lost answer, and passes its own refusals through at once', async () => {
    const { facilitator, s } = lossy();
    facilitator.failures.push(new ClientError('facilitator_error', 'POST /redeem: 502', { status: 502 }));
    await expect(s.redeem(WALLET, TAB_ID, new Uint8Array(), 1n)).resolves.toMatchObject({ txHash: 'c'.repeat(64) });
    expect(facilitator.redeemed).toHaveLength(2);
    facilitator.failures.push(new ClientError('chain_unavailable', 'POST /redeem: 503 the node cannot be read', { status: 503 }));
    await expect(s.redeem(WALLET, TAB_ID, new Uint8Array(), 1n)).rejects.toMatchObject({ code: 'chain_unavailable' });
    expect(facilitator.redeemed).toHaveLength(3);
  });

  it('reports not_submitted once the chain shows the nonce unused and the transaction expired', async () => {
    const { facilitator, clock, s } = lossy();
    facilitator.onFailure = () => {
      clock.ms += 400_000; // past the 300 s expiry and the margin
    };
    facilitator.failures.push(unreachable());
    const err = (await s.redeem(WALLET, TAB_ID, new Uint8Array(), 1n).catch((e: unknown) => e)) as ClientError;
    expect(err).toBeInstanceOf(ClientError);
    expect(err).toMatchObject({ code: 'not_submitted', details: { chain: 'expired', nonce: '5', resent: 0, sender: WALLET.address } });
    // The key is the one the facilitator records the request under (its own computation).
    const [sent] = sentTransactions(facilitator);
    expect(err.details['requestKey']).toBe(decodeSponsoredTransaction(sent!).clientHash);
    expect(err.details['requestKey']).toBe(sponsoredRequestKey(sent!));
    expect(facilitator.redeemed).toHaveLength(1);
  });

  it('reports submitted_unconfirmed when the nonce is used but the facilitator stays away; resendRedeem gets the outcome later', async () => {
    const { chain, facilitator, s, waits } = lossy();
    facilitator.onFailure = () => {
      chain.nonce = 6n;
    };
    facilitator.failures.push(...Array.from({ length: 5 }, unreachable));
    const err = (await s.redeem(WALLET, TAB_ID, new Uint8Array(), 1n).catch((e: unknown) => e)) as ClientError;
    expect(err).toMatchObject({ code: 'submitted_unconfirmed', details: { chain: 'used', nonce: '5', resent: 4 } });
    expect(waits).toEqual([100, 200, 300, 300]);
    expect(facilitator.redeemed).toHaveLength(5);
    // The facilitator is back: the same transaction gets its recorded answer, once.
    const key = err.details['requestKey'] as string;
    await expect(s.resendRedeem(key)).resolves.toMatchObject({ txHash: 'c'.repeat(64) });
    expect(new Set(sentTransactions(facilitator)).size).toBe(1);
    expect(chain.dryRuns).toBe(1);
    await expect(s.resendRedeem(key)).rejects.toMatchObject({ code: 'unknown_request' });
  });

  it('starts no resend after the time budget', async () => {
    const facilitator = new FakeFacilitator();
    const s = new SponsoredSender({
      chain: new FakeChain(),
      facilitator,
      bureau: BUREAU,
      now: new Clock().now,
      reconcile: { attempts: 10, delayMs: 100, budgetMs: 150 },
      sleep: async () => undefined,
    });
    facilitator.failures.push(...Array.from({ length: 5 }, unreachable));
    // The first wait (100 ms) fits the 150 ms budget, the second (200 ms) does not.
    await expect(s.redeem(WALLET, TAB_ID, new Uint8Array(), 1n)).rejects.toMatchObject({ code: 'facilitator_unreachable', details: { resent: 1 } });
    expect(facilitator.redeemed).toHaveLength(2);
  });

  it('keeps facilitator_unreachable while the transaction is not on chain and still valid', async () => {
    const { facilitator, s } = lossy();
    facilitator.failures.push(...Array.from({ length: 5 }, unreachable));
    const err = (await s.redeem(WALLET, TAB_ID, new Uint8Array(), 1n).catch((e: unknown) => e)) as ClientError;
    expect(err).toMatchObject({ code: 'facilitator_unreachable', details: { chain: 'unused', nonce: '5', resent: 4 } });
    // Sent again later, the same transaction goes through.
    await expect(s.resendRedeem(err.details['requestKey'] as string)).resolves.toMatchObject({ txHash: 'c'.repeat(64) });
    expect(new Set(sentTransactions(facilitator)).size).toBe(1);
  });
});

describe('SponsoredSender: a settleTab the facilitator refuses is sent self-paid', () => {
  const PARAMETER = Uint8Array.of(7, 7, 7);
  const capUsedUp = (): ClientError => new ClientError('global_cap_exceeded', 'POST /redeem: 429 the daily sponsorship cap is used up', { status: 429 });
  const unreachable = (): ClientError => new ClientError('facilitator_unreachable', 'POST /redeem failed: socket hang up');

  function world(opts: { selfPaid?: boolean } = {}) {
    const chain = new SelfPayChain();
    const facilitator = new FakeFacilitator();
    const logs: string[] = [];
    const s = new SponsoredSender({
      chain,
      facilitator,
      bureau: BUREAU,
      now: new Clock().now,
      reconcile: { attempts: 1 },
      sleep: async () => undefined,
      log: (level, message) => void logs.push(`${level}: ${message}`),
      ...(opts.selfPaid === undefined ? {} : { selfPaid: opts.selfPaid }),
    });
    return { chain, facilitator, s, logs };
  }

  /** The self-paid transaction: a version 0 settleTab from the wallet, with no sponsor. */
  function decodeSelfPaid(hex: string) {
    const tx = AccountTransactionV0.deserialize(Uint8Array.from(Buffer.from(hex, 'hex')).buffer);
    if (tx.payload.type !== AccountTransactionType.Update) throw new Error('not an update');
    return {
      sender: tx.header.sender.address,
      nonce: tx.header.nonce.value,
      amount: tx.payload.amount.microCcdAmount,
      parameter: Uint8Array.from(Parameter.toBuffer(tx.payload.message)),
    };
  }

  it('sends the same settleTab from the buyer wallet, at the nonce of the refused one, and says so', async () => {
    const { chain, facilitator, s, logs } = world();
    facilitator.failures.push(capUsedUp());
    const result = await s.redeem(WALLET, TAB_ID, PARAMETER, 4_000n);
    expect(result).toEqual({ txHash: 'e'.repeat(64), blockHash: 'f'.repeat(64), amount: 4_000n, selfPaid: true });
    expect(chain.selfPaid).toHaveLength(1);
    const sponsored = AccountTransactionV1.deserialize(Uint8Array.from(Buffer.from(facilitator.redeemed[0]!.transaction, 'hex')).buffer);
    expect(decodeSelfPaid(chain.selfPaid[0]!)).toEqual({ sender: WALLET.address, nonce: sponsored.header.nonce.value, amount: 4_000n, parameter: PARAMETER });
    expect(logs).toEqual([
      'warn: the facilitator refused the sponsored settleTab; the buyer wallet sends it itself and pays the fee',
      'info: the self-paid settleTab is finalized',
    ]);
  });

  it('sends it self-paid when the facilitator stays away and the transaction is not on chain, and drops the open request', async () => {
    const { chain, facilitator, s } = world();
    facilitator.failures.push(unreachable(), unreachable());
    await expect(s.redeem(WALLET, TAB_ID, PARAMETER, 1n)).resolves.toMatchObject({ selfPaid: true });
    expect(decodeSelfPaid(chain.selfPaid[0]!).nonce).toBe(5n);
    // The sponsored transaction can no longer execute (its nonce is taken): nothing is left to resend.
    const key = sponsoredRequestKey(facilitator.redeemed[0]!.transaction);
    await expect(s.resendRedeem(key)).rejects.toMatchObject({ code: 'unknown_request' });
  });

  it('is off with selfPaid: false, and needs a chain port that can send', async () => {
    const off = world({ selfPaid: false });
    off.facilitator.failures.push(capUsedUp());
    await expect(off.s.redeem(WALLET, TAB_ID, PARAMETER, 1n)).rejects.toMatchObject({ code: 'global_cap_exceeded', status: 429 });
    expect(off.chain.selfPaid).toHaveLength(0);
    const facilitator = new FakeFacilitator();
    const readOnly = new SponsoredSender({ chain: new FakeChain(), facilitator, bureau: BUREAU, now: new Clock().now });
    facilitator.failures.push(capUsedUp());
    await expect(readOnly.redeem(WALLET, TAB_ID, PARAMETER, 1n)).rejects.toMatchObject({ code: 'global_cap_exceeded' });
  });

  it('never follows an answer that the transaction may be on chain, or a refusal the contract gives', async () => {
    const { chain, facilitator, s } = world();
    // The nonce is used: the facilitator's transaction was taken.
    facilitator.onFailure = (e) => {
      if (e.code === 'facilitator_unreachable') chain.nonce = 6n;
    };
    facilitator.failures.push(unreachable(), unreachable());
    await expect(s.redeem(WALLET, TAB_ID, PARAMETER, 1n)).rejects.toMatchObject({ code: 'submitted_unconfirmed' });
    // A 503 naming the transaction the facilitator sent: send the same request again instead.
    facilitator.failures.push(new ClientError('chain_unavailable', 'POST /redeem: 503 cannot read the status', { status: 503, details: { txHash: 'a'.repeat(64) } }));
    await expect(s.redeem(WALLET, TAB_ID, PARAMETER, 1n)).rejects.toMatchObject({ code: 'chain_unavailable' });
    facilitator.failures.push(new ClientError('amount_mismatch', 'POST /redeem: 403', { status: 403 }));
    await expect(s.redeem(WALLET, TAB_ID, PARAMETER, 1n)).rejects.toMatchObject({ code: 'amount_mismatch' });
    expect(chain.selfPaid).toHaveLength(0);
  });

  it("keeps the facilitator's error, with why, when the self-paid send fails or the nonce moved on", async () => {
    const { chain, facilitator, s, logs } = world();
    chain.onSelfPaid = () => {
      throw new ClientError('self_paid_unconfirmed', 'not finalized', { details: { txHash: '9'.repeat(64) } });
    };
    facilitator.failures.push(capUsedUp());
    await expect(s.redeem(WALLET, TAB_ID, PARAMETER, 1n)).rejects.toMatchObject({
      code: 'global_cap_exceeded',
      status: 429,
      details: { selfPaid: 'not finalized', selfPaidTxHash: '9'.repeat(64) },
    });
    expect(logs.at(-1)).toBe('warn: the self-paid settleTab did not go through');
    // Another transaction of the wallet took the refused one's nonce meanwhile: nothing is sent.
    chain.onSelfPaid = () => {};
    facilitator.onFailure = () => {
      chain.nonce += 1n;
    };
    facilitator.failures.push(capUsedUp());
    const before = chain.selfPaid.length;
    const err = (await s.redeem(WALLET, TAB_ID, PARAMETER, 1n).catch((e: unknown) => e)) as ClientError;
    expect(err).toMatchObject({ code: 'global_cap_exceeded' });
    expect(String(err.details['selfPaid'])).toMatch(/is used/);
    expect(chain.selfPaid.length).toBe(before);
  });
});
