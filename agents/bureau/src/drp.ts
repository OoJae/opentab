/**
 * The Bureau's DRP-1 route with its single-use nonce store.
 *
 * A DrpRequestV1 is fresh for 60 s either way, so its nonce must survive a restart of the Bureau:
 * by default (`DRP_NONCE_DB`, {@link DEFAULT_DRP_NONCE_DB}) nonces live in a SQLite file on the
 * service's `/data` volume. `DRP_NONCE_DB=memory` keeps them in process only (development), and the
 * Bureau logs a warning that a restart forgets them. A store that cannot be opened stops the start
 * with an error naming the variable, never a silent fallback to memory.
 */
import { EnvError, type Logger } from '@opentab/agent-kit';
import type { ContractAddress } from '@opentab/codec';
import { createDrpHandler, type DrpChain, MemoryNonceStore, type NonceStore, SqliteNonceStore } from '@opentab/drp';

/** Where the Bureau keeps DRP-1 nonces unless `DRP_NONCE_DB` says otherwise. */
export const DEFAULT_DRP_NONCE_DB = '/data/drp-nonces.sqlite';

export interface BureauDrpOptions {
  readonly chain: DrpChain;
  readonly bureau: ContractAddress;
  /** The SQLite file of the nonce store, or null for memory only. */
  readonly nonceDb: string | null;
  readonly patternMinAccounts: number;
  readonly log: Logger;
  readonly now?: () => number;
}

export interface BureauDrp {
  readonly handler: (req: Request) => Promise<Response>;
  /** True when nonces survive a restart. */
  readonly durable: boolean;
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
  const handler = createDrpHandler({ chain: o.chain, bureau: o.bureau, patternMinAccounts: o.patternMinAccounts, log: o.log, nonces, now });
  return { handler, durable: o.nonceDb !== null, close };
}
