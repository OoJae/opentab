/**
 * The seller-side signing interface, from `@opentab/keyd` (its `src/signer.ts`), shared by every
 * OpenTab package.
 *
 * Every signature is a 64-byte raw ed25519 signature over the codec's domain-tagged signing preimage
 * of that message (or `acceptSigningBytes` for the handshake). No signer signs caller-supplied bytes.
 */
export type { KeyIdentity, SellerSigner } from '@opentab/keyd';
