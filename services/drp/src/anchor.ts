/**
 * The RegisterData anchor of a DRP-1 pack: `"OTDRP1" ‖ root` (6 + 32 bytes). The anchor timestamps
 * the root on chain without revealing anything about the pack (its leaves are keyed).
 */
import { ascii, concatBytes, fromHex, toHex } from '@opentab/codec';
import { ANCHOR_PREFIX } from './constants.js';
import { DrpError } from './errors.js';
import type { DrpPack } from './pack.js';
import type { AnchorSigner } from './ports.js';

/** `"OTDRP1" ‖ root`; `root` is 32 bytes of hex. */
export function anchorPayload(root: string): Uint8Array {
  return concatBytes(ascii(ANCHOR_PREFIX), fromHex(root, 32));
}

/** The pack with its anchor transaction recorded (the root does not cover it). */
export function withAnchor(pack: DrpPack, txHash: string): DrpPack {
  return { ...pack, integrity: { ...pack.integrity, anchor: { ...pack.integrity.anchor, txHash } } };
}

/**
 * Sends the pack's anchor through `signer` and records its transaction. Throws `anchor_failed`
 * (the pack itself stays valid; the claimant can anchor the payload later).
 */
export async function anchorPack(pack: DrpPack, signer: AnchorSigner): Promise<DrpPack> {
  const payload = anchorPayload(pack.integrity.root);
  if (toHex(payload) !== pack.integrity.anchor.payload) throw new DrpError('invalid_pack', 'the pack anchor payload does not match its root');
  let txHash: string;
  try {
    ({ txHash } = await signer.registerData(payload));
  } catch (e) {
    throw new DrpError('anchor_failed', 'the RegisterData anchor was not sent', { cause: e });
  }
  if (!/^[0-9a-f]{64}$/.test(txHash)) throw new DrpError('anchor_failed', 'the anchor signer returned a malformed transaction hash');
  return withAnchor(pack, txHash);
}
