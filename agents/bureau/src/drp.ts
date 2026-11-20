/**
 * The Bureau's DRP-1 route with its single-use nonce store and, optionally, its anchor.
 *
 * A DrpRequestV1 is fresh for 60 s either way, so its nonce must survive a restart of the Bureau:
 * by default (`DRP_NONCE_DB`, {@link DEFAULT_DRP_NONCE_DB}) nonces live in a SQLite file on the
 * service's `/data` volume. `DRP_NONCE_DB=memory` keeps them in process only (development), and the
 * Bureau logs a warning that a restart forgets them. A store that cannot be opened stops the start
 * with an error naming the variable, never a silent fallback to memory.
 *
 * The anchor is off unless `DRP_ANCHOR_KEY_FILE` names the key file of the anchor account
 * (`DRP_ANCHOR_ACCOUNT`, default ANCHOR, docs/provenance.md). Then every issued pack's root is
 * anchored with a plain RegisterData (`"OTDRP1" ‖ root`) from that account, which pays the fee.
 * The key file is read once at start into keyd's `KeyFileAccountSigner`; a file for another account
 * stops the start. Without it, packs carry the anchor payload and no transaction.
 */
import { EnvError, type Logger } from '@opentab/agent-kit';
import type { ContractAddress } from '@opentab/codec';
import {
  type AnchorGrpcClient,
  type AnchorSigner,
  createDrpHandler,
  type DrpChain,
  GrpcAnchorSigner,
  MemoryNonceStore,
  type NonceStore,
  SqliteNonceStore,
} from '@opentab/drp';
import { KeyFileAccountSigner } from '@opentab/keyd';

/** Where the Bureau keeps DRP-1 nonces unless `DRP_NONCE_DB` says otherwise. */
export const DEFAULT_DRP_NONCE_DB = '/data/drp-nonces.sqlite';

/** The account that sends DRP-1 anchors unless `DRP_ANCHOR_ACCOUNT` says otherwise: ANCHOR (docs/provenance.md). */
export const DEFAULT_DRP_ANCHOR_ACCOUNT = '4HT2tWdvyiZ4TcZ6WnCWJhs8Vid8PTREVvTh597b9aTaYXMGeo';

export interface DrpAnchorConfig {
  /** The anchor account's Browser Wallet key export (owner-only file, outside the repository). */
  readonly keyFile: string;
  /** Base58 address the key file must be for. */
  readonly account: string;
}

export interface DrpAnchor {
  readonly signer: AnchorSigner;
  readonly address: string;
  /** Wipes the key from memory. */
  close(): void;
}

/** Loads the anchor account's key file. Throws {@link EnvError} naming the variable. */
export async function loadDrpAnchor(grpc: AnchorGrpcClient, c: DrpAnchorConfig): Promise<DrpAnchor> {
  let wallet: KeyFileAccountSigner;
  try {
    wallet = await KeyFileAccountSigner.fromFile(c.keyFile);
  } catch {
    throw new EnvError([{ variable: 'DRP_ANCHOR_KEY_FILE', message: 'cannot load the DRP-1 anchor key file: it must be an owner-only testnet wallet export' }]);
  }
  if (wallet.address !== c.account) {
    wallet.destroy();
    throw new EnvError([{ variable: 'DRP_ANCHOR_KEY_FILE', message: 'the DRP-1 anchor key file is for another account than DRP_ANCHOR_ACCOUNT' }]);
  }
  return { signer: new GrpcAnchorSigner(grpc, wallet), address: wallet.address, close: () => wallet.destroy() };
}

export interface BureauDrpOptions {
  readonly chain: DrpChain;
  readonly bureau: ContractAddress;
  /** The SQLite file of the nonce store, or null for memory only. */
  readonly nonceDb: string | null;
  readonly patternMinAccounts: number;
  readonly log: Logger;
  readonly now?: () => number;
  /** Anchors each issued pack's root (RegisterData); without it packs carry the payload only. */
  readonly anchor?: AnchorSigner;
}

export interface BureauDrp {
  readonly handler: (req: Request) => Promise<Response>;
  /** True when nonces survive a restart. */
  readonly durable: boolean;
  /** True when issued packs are anchored. */
  readonly anchored: boolean;
  /** Closes the nonce store. */
  close(): void;
}

/** Opens the nonce store and builds the claimant-only DRP-1 handler. Throws {@link EnvError}. */
export function createBureauDrp(o: BureauDrpOptions): BureauDrp {
  const now = o.now ?? Date.now;
  let nonces: NonceStore;
  let close = (): void => undefined;
  if (o.nonceDb === null) {
    nonces = new MemoryNonceStore({ now });
    o.log('warn', 'DRP-1 nonces are kept in memory only (DRP_NONCE_DB=memory): a restart forgets them, so a request can be replayed within its 60 s window');
  } else {
    let store: SqliteNonceStore;
    try {
      store = new SqliteNonceStore({ path: o.nonceDb, now });
    } catch {
      throw new EnvError([{ variable: 'DRP_NONCE_DB', message: 'cannot open the DRP-1 nonce store: its directory must exist and be writable (or set it to memory for development)' }]);
    }
    nonces = store;
    close = () => store.close();
  }
  const handler = createDrpHandler({
    chain: o.chain,
    bureau: o.bureau,
    patternMinAccounts: o.patternMinAccounts,
    log: o.log,
    nonces,
    now,
    ...(o.anchor === undefined ? {} : { anchor: o.anchor }),
  });
  return { handler, durable: o.nonceDb !== null, anchored: o.anchor !== undefined, close };
}
