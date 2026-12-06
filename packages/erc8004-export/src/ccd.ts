/**
 * The Concordium side: the reads the export and the verify kit make (CIS-8004, CIS-8 and tab_bureau
 * views at a block, finalized transactions and their bureau events, blocks by height), and the
 * CIS-8004 parameters the scripts send (setMetadata, setExternalReference).
 *
 * `CcdReads` is the port; `GrpcCcdReads` (ccdGrpc.ts) implements it over a web-sdk node client, and
 * tests use recorded answers.
 */
import {
  type AgentView,
  type BureauEvent,
  type ContractAddress,
  decodeWith,
  encodeWith,
  type ExternalKeyId,
  type ExternalReference,
  externalReference,
  type LineView,
  type Registration,
  type Standing,
  type StandingKey,
  type TabView,
  TESTNET_CIS8,
  wire,
} from '@opentab/codec';

export interface BlockRef {
  readonly hash: string;
  readonly height: bigint;
  /** Block slot time, ms. */
  readonly timeMs: bigint;
}

/** A finalized transaction and the tab_bureau events it logged, in order. */
export interface BureauTx {
  readonly hash: string;
  readonly blockHash: string;
  readonly blockHeight: bigint;
  readonly blockTime: bigint;
  readonly ok: boolean;
  /** Receive names of the calls into the bureau (e.g. `tab_bureau.settleTab`). */
  readonly entrypoints: readonly string[];
  readonly events: readonly BureauEvent[];
}

export interface CcdReads {
  /** The node's genesis block hash (hex). */
  genesis(): Promise<string>;
  finalizedBlock(): Promise<BlockRef>;
  /** The finalized block at `height`. */
  blockAtHeight(height: bigint): Promise<BlockRef>;
  agentOf(tokenId: bigint, blockHash: string): Promise<AgentView | null>;
  /** CIS-8004 `getMetadata(token, key)`: the value, or null when absent. */
  getMetadata(tokenId: bigint, key: string, blockHash: string): Promise<Uint8Array | null>;
  ownerOfKey(key: ExternalKeyId, blockHash: string): Promise<Registration | null>;
  lineOf(lineId: bigint, blockHash: string): Promise<LineView | null>;
  tabOf(tabId: bigint, blockHash: string): Promise<TabView | null>;
  standingOf(key: StandingKey, blockHash: string): Promise<Standing>;
  /** A finalized transaction's bureau events; null when it is not finalized (or unknown). */
  bureauTx(hash: string): Promise<BureauTx | null>;
}

/**
 * The last finalized block with a slot time before `tMs` (bisection over heights). Throws when the
 * last finalized block is not after `tMs` yet: the window has not closed.
 */
export async function lastBlockBefore(ccd: Pick<CcdReads, 'finalizedBlock' | 'blockAtHeight'>, tMs: bigint): Promise<BlockRef> {
  const tip = await ccd.finalizedBlock();
  if (tip.timeMs < tMs) throw new RangeError(`the last finalized block (${tip.height}) is before ${new Date(Number(tMs)).toISOString()}: the window has not closed`);
  let lo = 0n; // invariant: time(lo) < tMs, unless lo = 0 and genesis is later
  let hi = tip.height; // invariant: time(hi) >= tMs
  const genesis = await ccd.blockAtHeight(0n);
  if (genesis.timeMs >= tMs) throw new RangeError('the time is before genesis');
  let best = genesis;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    const b = await ccd.blockAtHeight(mid);
    if (b.timeMs < tMs) {
      lo = mid;
      best = b;
    } else hi = mid;
  }
  return best.height === lo ? best : ccd.blockAtHeight(lo);
}

/** CIS-8004 `getMetadata` parameter: `AgentTokenId ‖ key: String`. */
export const encodeGetMetadataParams = (tokenId: bigint, key: string): Uint8Array =>
  encodeWith(wire.struct<{ tokenId: bigint; key: string }>('GetMetadataParam', [['tokenId', wire.agentTokenId], ['key', wire.string]]), { tokenId, key }, 'GetMetadataParam');

/** CIS-8004 `getMetadata` result: `Option<Bytestring>`, strictly. */
export const decodeGetMetadataResult = (bytes: Uint8Array): Uint8Array | null => decodeWith(wire.option(wire.bytestring), bytes, 'getMetadata result');

export interface SetMetadataParams {
  readonly tokenId: bigint;
  readonly key: string;
  readonly value: Uint8Array;
}

/** CIS-8004 `setMetadata`: `token_id: AgentTokenId ‖ key: String ‖ value: Bytestring` (live schema). */
export const encodeSetMetadataParams = (p: SetMetadataParams): Uint8Array =>
  encodeWith(
    wire.struct<SetMetadataParams>('SetMetadataParam', [
      ['tokenId', wire.agentTokenId],
      ['key', wire.string],
      ['value', wire.bytestring],
    ]),
    p,
    'SetMetadataParam',
  );

export interface SetExternalReferenceParams {
  readonly tokenId: bigint;
  readonly externalReference: ExternalReference | null;
}

/**
 * CIS-8004 `setExternalReference`: `token_id: AgentTokenId ‖ Option<ExternalReference>` (live
 * schema). Only kind Cis8 exists in the codec: tab_bureau's `agentOf` parser accepts kind 0 only.
 */
export const encodeSetExternalReferenceParams = (p: SetExternalReferenceParams): Uint8Array =>
  encodeWith(
    wire.struct<SetExternalReferenceParams>('SetExternalReferenceParam', [
      ['tokenId', wire.agentTokenId],
      ['externalReference', wire.option(externalReference)],
    ]),
    p,
    'SetExternalReferenceParam',
  );

/** The Cis8 external reference to an EVM key in the testnet CIS-8 registry. */
export const cis8Reference = (key: ExternalKeyId, cis8: ContractAddress = TESTNET_CIS8): ExternalReference => ({ contract: cis8, kind: 'Cis8', key });
