/**
 * The DrpRequestV1 golden vector (spec §2.11, spec/vectors/offchain/DrpRequestV1.json; TS-generated
 * by services/drp/test/drpVector.ts): keyd's encoder rebuilds every case byte for byte, and keyd's
 * seller signer, holding the case's TEST-ONLY seed, signs the first case with exactly its signature
 * and header.
 */
import { readFileSync } from 'node:fs';
import { contractAddress, fromHex, sha256, toHex } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { DRP_REQUEST_SIZE, DRP_REQUEST_TAG, type DrpRequestV1, encodeDrpAuthHeader, encodeDrpRequestV1 } from '../src/drpRequest.js';
import { createLocalSigners } from '../src/local.js';

interface VectorCase {
  readonly name: string;
  readonly fields: {
    readonly genesis: string;
    readonly bureau: { readonly index: string; readonly subindex: string };
    readonly seller_token: string;
    readonly body_hash: string;
    readonly nonce: string;
    readonly issued_at: string;
  };
  readonly bytes: string;
  readonly hash: string;
  readonly signer_seed: string;
  readonly signature: string;
  readonly header: string;
}

const file = JSON.parse(readFileSync(new URL('../../../spec/vectors/offchain/DrpRequestV1.json', import.meta.url), 'utf8')) as {
  readonly message: string;
  readonly generated_by: string;
  readonly cases: readonly VectorCase[];
};

function requestOf(c: VectorCase): DrpRequestV1 {
  return {
    genesis: fromHex(c.fields.genesis, 32),
    bureau: contractAddress(BigInt(c.fields.bureau.index), BigInt(c.fields.bureau.subindex)),
    sellerToken: BigInt(c.fields.seller_token),
    bodyHash: fromHex(c.fields.body_hash, 32),
    nonce: fromHex(c.fields.nonce, 16),
    issuedAt: BigInt(c.fields.issued_at),
  };
}

describe('DrpRequestV1 golden vector (spec/vectors/offchain, TS-generated)', () => {
  it('names the message and says how it was generated', () => {
    expect(file.message).toBe('DrpRequestV1');
    expect(file.generated_by).toMatch(/^TS-generated/);
    expect(file.cases).toHaveLength(2);
  });

  for (const c of file.cases) {
    it(`${c.name}: keyd encodes it byte for byte`, () => {
      const bytes = encodeDrpRequestV1(requestOf(c));
      expect(toHex(bytes)).toBe(c.bytes);
      expect(bytes).toHaveLength(DRP_REQUEST_SIZE);
      expect(new TextDecoder().decode(bytes.subarray(0, DRP_REQUEST_TAG.length))).toBe(DRP_REQUEST_TAG);
      expect(toHex(sha256(bytes))).toBe(c.hash);
    });
  }

  it("keyd's seller signer signs the first case with the vector's signature and header", async () => {
    const c = file.cases[0] as VectorCase;
    const r = requestOf(c);
    const s = await createLocalSigners({ bureau: r.bureau, now: () => Number(r.issuedAt), sellerSeed: fromHex(c.signer_seed, 32) });
    try {
      const sig = await s.seller.signDrpRequest(r);
      expect(toHex(sig)).toBe(c.signature);
      expect(encodeDrpAuthHeader(encodeDrpRequestV1(r), sig)).toBe(c.header);
    } finally {
      await s.keyring.close();
    }
  });
});
