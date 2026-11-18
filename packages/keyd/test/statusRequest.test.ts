/**
 * TabStatusRequestV1: the buyer's short-lived, typed proof of the line's session key for
 * `GET /tab/:id` (an addition to spec §2, see the tab-gate README). keyd signs it for buyer keys
 * only, for this network and bureau, with issued_at inside its clock skew.
 */
import { ed25519Verify, toHex, utf8 } from '@opentab/codec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KeydError } from '../src/errors.js';
import type { LocalSigners } from '../src/local.js';
import { KeydClient } from '../src/rpc/client.js';
import { KeydServer } from '../src/rpc/server.js';
import {
  decodeTabStatusRequestV1,
  encodeTabAuthHeader,
  encodeTabStatusRequestV1,
  parseTabAuthHeader,
  TAB_STATUS_REQUEST_SIZE,
  type TabStatusRequestV1,
} from '../src/statusRequest.js';
import { BUREAU, BUYER_PUB, Clock, GENESIS, OTHER_BUREAU, signersAt, T0, tempDir, testBytes32 } from './helpers.js';

const REQ: TabStatusRequestV1 = { genesis: GENESIS, bureau: BUREAU, tabId: 7n, issuedAt: BigInt(T0) };

let s: LocalSigners;
let clock: Clock;
beforeEach(async () => {
  clock = new Clock();
  s = await signersAt(clock);
});
afterEach(async () => {
  await s.keyring.close();
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as KeydError).code;
  }
  return 'ok';
}

describe('TabStatusRequestV1', () => {
  it('encodes tag ‖ genesis ‖ bureau ‖ tab_id ‖ issued_at little-endian, and decodes it back strictly', () => {
    const bytes = encodeTabStatusRequestV1(REQ);
    expect(bytes.length).toBe(TAB_STATUS_REQUEST_SIZE);
    expect(new TextDecoder().decode(bytes.subarray(0, 17))).toBe('CCD-TAB/v1/status');
    expect(toHex(bytes.subarray(17, 49))).toBe(toHex(GENESIS));
    expect(toHex(bytes.subarray(65, 73))).toBe('0700000000000000');
    expect(decodeTabStatusRequestV1(bytes)).toEqual(REQ);
    expect(() => decodeTabStatusRequestV1(bytes.subarray(1))).toThrow();
    const wrongTag = Uint8Array.from(bytes);
    wrongTag.set(utf8('CCD-TAB/v1/statux'), 0);
    expect(() => decodeTabStatusRequestV1(wrongTag)).toThrow();
  });

  it('round-trips the CCD-TAB-AUTH header and refuses malformed values', () => {
    const sig = new Uint8Array(64).fill(9);
    const header = encodeTabAuthHeader(encodeTabStatusRequestV1(REQ), sig);
    expect(parseTabAuthHeader(header)).toMatchObject({ request: REQ, sig });
    for (const bad of ['', 'zz', `${toHex(encodeTabStatusRequestV1(REQ))}.`, `${toHex(encodeTabStatusRequestV1(REQ))}.${'ab'.repeat(63)}`, 'x'.repeat(5000)]) {
      expect(parseTabAuthHeader(bad)).toBeNull();
    }
  });

  it('is signed by the buyer key for this network and bureau, inside the clock skew', async () => {
    const sig = await s.buyer.signStatusRequest(REQ);
    expect(ed25519Verify(sig, encodeTabStatusRequestV1(REQ), BUYER_PUB)).toBe(true);
    expect(await code(s.buyer.signStatusRequest({ ...REQ, bureau: OTHER_BUREAU }))).toBe('wrong_bureau');
    expect(await code(s.buyer.signStatusRequest({ ...REQ, genesis: testBytes32('mainnet') }))).toBe('wrong_network');
    expect(await code(s.buyer.signStatusRequest({ ...REQ, issuedAt: BigInt(T0) - 600_000n }))).toBe('clock_skew');
  });

  it('is signed over the daemon socket too, and the client checks the signature', async () => {
    const socketPath = `${await tempDir()}/run/keyd.sock`;
    const server = await KeydServer.listen({ socketPath, backend: s.keyring.backend() });
    const client = new KeydClient({ socketPath });
    try {
      const sig = await client.buyer('buyer').signStatusRequest(REQ);
      expect(ed25519Verify(sig, encodeTabStatusRequestV1(REQ), BUYER_PUB)).toBe(true);
      expect(await code(client.signStatusRequest('seller', REQ))).toBe('role_forbidden');
    } finally {
      client.close();
      await server.close();
    }
  });
});
