/**
 * The shared signing interfaces, from `@opentab/keyd` (its `src/signer.ts`), and the subsets the
 * handshake uses.
 *
 * Every signature is a 64-byte raw ed25519 signature over the codec's domain-tagged signing
 * preimage for that message (or `helloSigningBytes` / `acceptSigningBytes` for the handshake).
 * No signer ever signs caller-supplied raw bytes.
 */
import type { BuyerSigner, SellerSigner } from '@opentab/keyd';

export type { BuyerSigner, KeyIdentity, SellerSigner, VoucherPolicy } from '@opentab/keyd';

/** The part of a {@link BuyerSigner} the handshake uses. Any full BuyerSigner satisfies it. */
export type HandshakeBuyerSigner = Pick<BuyerSigner, 'keyId' | 'publicKey' | 'signHello' | 'signAgreement'>;

/** The part of a {@link SellerSigner} the handshake uses. Any full SellerSigner satisfies it. */
export type HandshakeSellerSigner = Pick<SellerSigner, 'keyId' | 'publicKey' | 'signAccept' | 'signAgreement'>;
