/** The receipt log names the line's key the way `opentab verify receipts` needs it (spec §1.2). */
import { ed25519PublicKey, encodeExternalKeyId, secp256k1KeyId, secp256k1PublicKey, sha256, toHex, utf8 } from '@opentab/codec';
import { receiptLogSchema } from '@useopentab/cli/bundle';
import { describe, expect, it } from 'vitest';
import { receiptLog } from '../src/evidence.js';

const GENESIS = sha256(utf8('evidence genesis'));
const BUREAU = { index: 13064n, subindex: 0n };
const SELLER = ed25519PublicKey(sha256(utf8('TEST ONLY evidence seller')));

describe('receiptLog', () => {
  it('names an ed25519 line by its public key alone', () => {
    const buyer = ed25519PublicKey(sha256(utf8('TEST ONLY evidence buyer')));
    const log = receiptLog({ wire: [], genesis: GENESIS, bureau: BUREAU, tabId: 7n, buyerKey: buyer, sellerKey: SELLER });
    expect(log.buyerKey).toBe(toHex(buyer));
    expect(log).not.toHaveProperty('buyerKeyId');
    expect(receiptLogSchema.safeParse(log).success).toBe(true);
  });

  it('names an EVM line by its compressed key and its whole key id', () => {
    const id = secp256k1KeyId(secp256k1PublicKey(sha256(utf8('TEST ONLY evidence evm buyer'))), 'eip155:84532');
    const log = receiptLog({ wire: [], genesis: GENESIS, bureau: BUREAU, tabId: 7n, buyerKey: id, sellerKey: SELLER });
    expect(log.buyerKey).toBe(toHex(id.publicKey));
    expect(log.buyerKey).toHaveLength(66);
    expect(log.buyerKeyId).toBe(toHex(encodeExternalKeyId(id)));
    expect(receiptLogSchema.safeParse(log).success).toBe(true);
    // Without the key id the verify kit refuses an EVM log.
    const { buyerKeyId: _, ...bare } = log;
    expect(receiptLogSchema.safeParse(bare).success).toBe(false);
  });
});
