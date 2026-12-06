/**
 * The live tab settler (`opentab tab settle`): @opentab/client's `Tab` over the testnet node, keyd
 * and the facilitator. Loaded by live.ts only when a tab is settled, so no other command loads the
 * buyer SDK or keyd's client.
 */
import { caip2FromGenesis, fromHex, TESTNET_GENESIS_HEX } from '@opentab/codec';
import { GrpcClientChain, HttpFacilitator, SponsoredSender, Tab } from '@opentab/client';
import { KeydClient, KeyFileAccountSigner } from '@opentab/keyd';
import type { createTestnetGrpcClient } from '@opentab/registry';
import type { SettleOutcome, SettleRequest } from './commands/tab.js';
import { type CliConfig, setVariable } from './config.js';
import { CliError } from './errors.js';
import type { CliIo } from './io.js';

export interface LiveSettleEnv {
  readonly config: CliConfig;
  readonly io: CliIo;
  readonly grpc: ReturnType<typeof createTestnetGrpcClient>;
}

/**
 * How long a keyd request may take, ms. keyd's worst case is about 55 s (the first voucher on a tab
 * waits for its terms: a 30 s retry budget, a last 15 s read, and a refusal read again before it is
 * kept), and keyd goes on with a request its client gave up on, so a shorter limit can leave the
 * close signed after the client stopped waiting, and its retry refused (`seq_not_next`). Set here,
 * not left to the client's default.
 */
export const KEYD_TIMEOUT_MS = 60_000;

/** The keyd client options of `tab settle`. */
export function keydOptions(config: Pick<CliConfig, 'keydSocket'>): { readonly socketPath: string; readonly timeoutMs: number } {
  return { socketPath: config.keydSocket, timeoutMs: KEYD_TIMEOUT_MS };
}

/** Resyncs the tab's lanes from the seller, then settles through keyd and the facilitator. */
export async function settleLive({ config, io, grpc }: LiveSettleEnv, req: SettleRequest): Promise<SettleOutcome | null> {
  if (config.facilitatorUrl === null) throw new CliError('usage', setVariable(io.env, 'OPENTAB_FACILITATOR_URL'));
  const chain = new GrpcClientChain(grpc, { bureau: config.bureau });
  const facilitator = new HttpFacilitator({ baseUrl: config.facilitatorUrl, fetch: io.fetch });
  const now = (): number => io.now();
  const sender = new SponsoredSender({ chain, facilitator, bureau: config.bureau, now });
  const view = await chain.tabOf(req.tabId);
  if (view === null) throw new CliError('not_found', `tab ${req.tabId} does not exist`);
  const keyd = new KeydClient(keydOptions(config));
  const wallet = await KeyFileAccountSigner.fromFile(req.walletKeyFile);
  try {
    const genesis = fromHex(TESTNET_GENESIS_HEX, 32);
    const tab = new Tab({
      tabId: req.tabId,
      view,
      genesis,
      bureau: config.bureau,
      network: caip2FromGenesis(genesis),
      origin: new URL(req.origin).origin,
      signer: keyd.buyer(req.keyName),
      wallet,
      chain,
      sender,
      fetch: io.fetch,
      now,
      maxPricePerCall: req.maxPricePerCall,
      // The seller's current record: receipts and acks under a rotated seller key verify (COR-14).
      sellerOf: (token) => chain.sellerOf(token),
      // Recoveries the tab makes on its own (a settlement without an ack, a drain that timed out).
      log: (level, message, fields) => io.stderr(`${level}: ${message} ${JSON.stringify(fields, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}\n`),
    });
    await tab.resync();
    const s = await tab.settle({ through: req.through });
    if (s === null) return null;
    return {
      cycle: s.cycle,
      total: s.total,
      amount: s.amount,
      acked: s.acked,
      txHash: s.txHash,
      ...(s.noAck === undefined ? {} : { noAck: s.noAck }),
      ...(s.selfPaid === true ? { selfPaid: true } : {}),
    };
  } finally {
    wallet.destroy();
    keyd.close();
  }
}
