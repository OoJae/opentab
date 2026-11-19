/**
 * Verifies a DRP-1 pack against its key: the pack parses strictly, the root recomputed from every
 * value matches the recorded root (and the expected one, when given), the leaf count matches, and
 * the anchor payload is `"OTDRP1" ‖ root`. Any changed, added or removed value changes the root.
 * With an {@link AnchorReader} it also checks the anchor transaction on chain.
 */
import { toHex } from '@opentab/codec';
import { anchorPayload } from './anchor.js';
import { MAX_PACK_BYTES } from './constants.js';
import { DrpError } from './errors.js';
import { commitBody } from './merkle.js';
import { type DrpPack, DrpPackSchema } from './pack.js';
import type { AnchorReader } from './ports.js';

export interface VerifyOptions {
  /** The root the verifier expects (for example the one anchored on chain), hex. */
  readonly expectedRoot?: string;
  /** Check `integrity.anchor.txHash` on chain: a finalized RegisterData of exactly the payload. */
  readonly anchors?: AnchorReader;
  /** Required sender of the anchor transaction (base58), when checking it. */
  readonly anchorSender?: string;
}

export interface VerifyResult {
  readonly ok: boolean;
  /** The root recomputed from the pack and the key (null when the pack does not parse). */
  readonly root: string | null;
  readonly issues: readonly string[];
  readonly pack: DrpPack | null;
}

/** Parses untrusted pack bytes, text or JSON. Throws `invalid_pack`. */
export function parsePack(input: Uint8Array | string | unknown): DrpPack {
  let json: unknown = input;
  if (input instanceof Uint8Array || typeof input === 'string') {
    const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
    if (bytes.length > MAX_PACK_BYTES) throw new DrpError('invalid_pack', `a pack is at most ${MAX_PACK_BYTES} bytes`);
    try {
      json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw new DrpError('invalid_pack', 'the pack is not UTF-8 JSON');
    }
  }
  const parsed = DrpPackSchema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`);
    throw new DrpError('invalid_pack', `invalid pack: ${issues.join('; ')}`);
  }
  return parsed.data;
}

/** Verifies `input` with `key`. Never throws for a bad pack; returns the issues instead. */
export async function verifyPack(input: Uint8Array | string | unknown, key: Uint8Array, opts: VerifyOptions = {}): Promise<VerifyResult> {
  let pack: DrpPack;
  try {
    pack = parsePack(input);
  } catch (e) {
    if (e instanceof DrpError) return { ok: false, root: null, issues: [e.message], pack: null };
    throw e;
  }
  const { integrity, ...body } = pack;
  const { leafCount, root } = commitBody(body, key);
  const issues: string[] = [];
  if (root !== integrity.root) issues.push('root mismatch: the pack was changed or the key is wrong');
  if (leafCount !== integrity.leafCount) issues.push(`leaf count mismatch: ${leafCount} values, ${integrity.leafCount} recorded`);
  if (opts.expectedRoot !== undefined && opts.expectedRoot.toLowerCase() !== root) issues.push('the pack does not have the expected root');
  if (integrity.anchor.payload !== toHex(anchorPayload(integrity.root))) issues.push('the anchor payload is not "OTDRP1" followed by the recorded root');
  if (opts.anchors !== undefined) issues.push(...(await anchorIssues(pack, root, opts.anchors, opts.anchorSender)));
  return { ok: issues.length === 0, root, issues, pack };
}

async function anchorIssues(pack: DrpPack, root: string, anchors: AnchorReader, sender: string | undefined): Promise<string[]> {
  const txHash = pack.integrity.anchor.txHash;
  if (txHash === null) return ['the pack records no anchor transaction'];
  let tx;
  try {
    tx = await anchors.registeredData(txHash);
  } catch {
    return ['the anchor transaction could not be read from the chain'];
  }
  if (tx === null) return ['the anchor transaction is not a finalized RegisterData transaction'];
  const issues: string[] = [];
  if (tx.data !== toHex(anchorPayload(root))) issues.push('the anchored data is not "OTDRP1" followed by this root');
  if (sender !== undefined && tx.sender !== sender) issues.push('the anchor was sent by another account');
  return issues;
}
