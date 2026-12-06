/**
 * A buyer agent's first tab with the buyer SDK: read a seller's 402 offer, open a tab (the mutual
 * handshake, then a sponsored openTab sent by the agent's own wallet), pay calls with vouchers, and
 * settle once. The web app's "Build with OpenTab" page shows this file; `pnpm --dir packages/client
 * typecheck` checks it against the SDK.
 *
 * It needs an open line for the agent (`opentab init --role buyer`, then the owner on the consent
 * page), keyd serving the line's session key (`KEYD_BUREAU=13064,0 pnpm --dir packages/keyd keyd
 * serve`), and the agent wallet's key export, which pays the settlement. From a checkout:
 *
 *   BUYER_TOKEN=<agent token> LINE_ID=<line id> KEYD_BUYER_KEY=<key name from init> \
 *   WALLET_KEY_FILE=<agent wallet export> pnpm --dir packages/client exec tsx examples/buyer.ts
 *
 * Each call costs what the seller's receipt says, at most this buyer's own ceiling (MAX_PRICE_PER_CALL,
 * never the seller's offer); the tab settles in CCD from the agent wallet. Nothing here signs with the
 * owner's account.
 */
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { GrpcClientChain, HttpFacilitator, OpenTabClient } from '@opentab/client';
import { contractAddress, testnetGenesis } from '@opentab/codec';
import { registryAdapters } from '@opentab/handshake';
import { KeydClient, KeyFileAccountSigner } from '@opentab/keyd';

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`set ${name}`);
  return value;
}

const bureau = contractAddress(13064n, 0n); // tab_bureau on testnet
// The buyer's own caps, in microCCD: the most one call may charge and the most one cycle may.
const MAX_PRICE_PER_CALL = 10_000n; // 0.01 CCD
const CYCLE_BUDGET = 2_000_000n; // 2 CCD
const seller = process.env.SELLER_URL ?? 'https://meter.useopentab.com'; // Meter: registry data, 0.005 CCD a call
const grpc = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl(), { timeout: 15_000 });
const keyd = new KeydClient({ socketPath: process.env.KEYD_SOCKET ?? `${process.env.HOME}/.opentab/run/keyd.sock` });
const handshake = registryAdapters({ client: grpc, bureau });

const client = new OpenTabClient({
  genesis: testnetGenesis(),
  bureau,
  buyerToken: BigInt(required('BUYER_TOKEN')),
  lineId: BigInt(required('LINE_ID')),
  signer: keyd.buyer(required('KEYD_BUYER_KEY')), // the session key the line pins; it never leaves keyd
  wallet: await KeyFileAccountSigner.fromFile(required('WALLET_KEY_FILE')), // the agent wallet: sends openTab and settleTab
  chain: new GrpcClientChain(grpc, { bureau }),
  facilitator: new HttpFacilitator({ baseUrl: process.env.FACILITATOR_URL ?? 'https://pay.useopentab.com' }), // sponsors the fees
  handshakeChain: handshake.chain,
  cards: handshake.cards, // the seller's card must hash to its on-chain metadata_hash
  badges: handshake.badges, // and its badge must recompute valid, before the handshake
  cycleBudget: CYCLE_BUDGET, // keyd refuses vouchers past it
});

// 1. The seller's 402 offer: its token, its agentWallet (payTo) and the most it says one call costs.
const url = `${seller}/v1/agents/1492`;
const offer = await client.discover(url);

// 2. Open a tab of up to 5 CCD, one-hour cycles, 4 lanes, within the room the line leaves for this
//    seller (a starter line allows 25 CCD per seller, shared by sellers with the same owner). The
//    handshake refuses a seller that quotes more per call than this buyer's caps (price_above_cap).
const { tab, openTx } = await client.openTab({
  url,
  sellerToken: offer.sellerToken,
  payTo: offer.payTo,
  limit: 5_000_000n,
  cycleMs: 3_600_000n,
  maxLanes: 4,
  maxPricePerCall: MAX_PRICE_PER_CALL,
  offeredPricePerCall: offer.maxPricePerCall,
});
console.log(`tab ${tab.tabId} opened in ${openTx.txHash} with a limit of ${tab.status().limit} microCCD`);

// 3. Paid calls: each carries a voucher; each answer carries a receipt the SDK checks.
for (const token of ['1492', '1494', '1495']) {
  const res = await tab.fetch(`${seller}/v1/agents/${token}`);
  console.log(token, res.status, await res.text());
}

// 4. Settle everything so far: one sponsored settleTab forwards the CCD to the seller's agentWallet.
const settled = await tab.settle({ through: 'current' });
console.log(settled === null ? 'nothing due' : `settled ${settled.amount} microCCD in ${settled.txHash} (acked: ${settled.acked})`);
keyd.close();
// The gRPC channel would keep the process alive.
process.exit(0);
