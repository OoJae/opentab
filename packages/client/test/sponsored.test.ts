import { decodeSponsoredTransaction } from '@opentab/facilitator';
import { describe, expect, it } from 'vitest';
import { ClientError, SponsoredSender, sponsoredRequestKey } from '../src/index.js';
import { BUREAU, Clock, FakeChain, FakeFacilitator, TAB_ID, testWallet } from './helpers.js';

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
