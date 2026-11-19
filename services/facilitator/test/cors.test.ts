import { AccountTransactionV1, Transaction } from '@concordium/web-sdk';
import { concatBytes, sha256, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { decodeSponsoredTransaction, transactionHash } from '../src/tx/wire.js';
import { clientTx, closeFor, makeHarness, settleParameter } from './helpers/harness.js';

const WEB = 'https://app.opentab.example';

const preflight = (origin: string, path: string) =>
  new Request(`http://facilitator.local${path}`, {
    method: 'OPTIONS',
    headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
  });

describe('CORS for the web app', () => {
  it('answers a preflight from an allowed origin on the browser routes only', async () => {
    const { facilitator } = await makeHarness({ corsOrigins: [WEB] });
    for (const path of ['/sponsor/build', '/sponsor/submit']) {
      const res = await facilitator.app.fetch(preflight(WEB, path));
      expect(res.headers.get('access-control-allow-origin')).toBe(WEB);
      expect(res.headers.get('access-control-allow-methods')).toContain('POST');
      expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    }
    for (const path of ['/redeem', '/relay', '/settle', '/verify']) {
      expect((await facilitator.app.fetch(preflight(WEB, path))).headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  it('sends no CORS headers to other origins, or when none are configured', async () => {
    const allowed = await makeHarness({ corsOrigins: [WEB] });
    expect((await allowed.facilitator.app.fetch(preflight('https://evil.example', '/sponsor/build'))).headers.get('access-control-allow-origin')).toBeNull();
    const none = await makeHarness();
    expect((await none.facilitator.app.fetch(preflight(WEB, '/sponsor/build'))).headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('transactionHash', () => {
  it("is SHA-256 of the block item, kind byte included, as the node computes it (not web-sdk's hash)", async () => {
    const { chain } = await makeHarness();
    const { finalized } = decodeSponsoredTransaction(await clientTx(chain, { parameter: settleParameter(closeFor([[0, 1n, 1_000n]])) }));
    const item = Transaction.serializeBlockItem(finalized);
    expect(item.slice(1)).toEqual(AccountTransactionV1.serialize(finalized));
    expect(transactionHash(finalized)).toBe(toHex(sha256(concatBytes(item.slice(0, 1), AccountTransactionV1.serialize(finalized)))));
    expect(transactionHash(finalized)).not.toBe(toHex(Transaction.getAccountTransactionHash(finalized)));
  });
});
