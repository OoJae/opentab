import { describe, expect, it } from 'vitest';
import { ClientError, SponsoredSender } from '../src/index.js';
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
