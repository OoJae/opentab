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
import type { CliConfig } from './config.js';
import { CliError } from './errors.js';
import type { CliIo } from './io.js';

export interface LiveSettleEnv {
  readonly config: CliConfig;
  readonly io: CliIo;
  readonly grpc: ReturnType<typeof createTestnetGrpcClient>;
}

/** Resyncs the tab's lanes from the seller, then settles through keyd and the facilitator. */
export async function settleLive({ config, io, grpc }: LiveSettleEnv, req: SettleRequest): Promise<SettleOutcome | null> {
  if (config.facilitatorUrl === null) throw new CliError('usage', 'set FACILITATOR_URL');
  const chain = new GrpcClientChain(grpc, { bureau: config.bureau });
  const facilitator = new HttpFacilitator({ baseUrl: config.facilitatorUrl, fetch: io.fetch });
  const now = (): number => io.now();
  const sender = new SponsoredSender({ chain, facilitator, bureau: config.bureau, now });
  const view = await chain.tabOf(req.tabId);
  if (view === null) throw new CliError('not_found', `tab ${req.tabId} does not exist`);
  const keyd = new KeydClient({ socketPath: config.keydSocket });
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
    });
    await tab.resync();
    const s = await tab.settle({ through: req.through });
    return s === null ? null : { cycle: s.cycle, total: s.total, amount: s.amount, acked: s.acked, txHash: s.txHash };
  } finally {
    wallet.destroy();
    keyd.close();
  }
}
