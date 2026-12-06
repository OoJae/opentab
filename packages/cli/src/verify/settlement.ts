/**
 * `opentab verify settlement <txHash>`: a settleTab is checked against public chain data only.
 *
 * - the transaction is a finalized, successful `tab_bureau.settleTab` on this bureau;
 * - the close it carries is for this network and bureau, signed by the line's pinned session key
 *   (in that key's scheme, spec §2.0: ed25519, or EIP-191 secp256k1 for an EVM key), and its
 *   CloseAck (when present) by the tab's ed25519 seller key, matching `TabSettled.acked`;
 * - it logged `TabSettled` for the close's tab and cycle;
 * - the attached amount is exactly `total − settled_total` before the block, and is > 0;
 * - exactly one transfer left the bureau in it: that amount, to the tab's snapshot seller wallet;
 * - after the block the tab's settled total is the close's total and the bureau holds 0 CCD;
 * - with the bureau's module history in the context, the bureau ran the module it lists for the block.
 *
 * Who sent it is reported (`sent by`), not checked: the contract accepts a settleTab from any
 * account, since the buyer's signature and the exact amount already bind it.
 */
import {
  accountAddressToBase58,
  bytesEqual,
  closeAckFor,
  CloseVoucherV1Codec,
  contractAddressEqual,
  decodeSellerOfResult,
  decodeSettleTabParams,
  ed25519Verify,
  encodeCloseAckV1,
  encodeSellerOfParams,
} from '@opentab/codec';
import { type Report, ReportBuilder } from '../report.js';
import { attempt, bureauCall, bureauEvents, ccd, finalizedTx, lineOf, tabOf, verifyBureauModule, type VerifyContext } from './common.js';

export async function verifySettlement(ctx: VerifyContext, hash: string): Promise<Report> {
  const rb = new ReportBuilder(`settlement ${hash}`);
  const tx = await finalizedTx(ctx, hash, rb, 'settleTab');
  if (tx === null) return rb.build();
  const call = bureauCall(ctx, tx, 'settleTab');
  if (!rb.check('calls tab_bureau.settleTab on this bureau', call !== undefined, tx.calls.map((c) => c.receiveName).join(', ') || tx.type)) return rb.build();
  if (call === undefined) return rb.build();
  await verifyBureauModule(ctx, tx, rb);
  const params = attempt(rb, 'settleTab parameter decodes', () => decodeSettleTabParams(call.parameter));
  if (params === null) return rb.build();
  const { close } = params;
  rb.check('close names this network and bureau', bytesEqual(close.genesis, ctx.genesis) && contractAddressEqual(close.bureau, ctx.bureau));
  rb.fact('tab', close.tabId);
  rb.fact('cycle', close.cycle);
  rb.fact('close total', ccd(close.total));

  const events = attempt(rb, 'bureau events decode', () => bureauEvents(ctx, tx));
  const settled = events?.find((e) => e.type === 'TabSettled' && e.tabId === close.tabId);
  if (rb.check('logged TabSettled for the tab and cycle', settled?.type === 'TabSettled' && settled.cycle === close.cycle)) {
    if (settled?.type === 'TabSettled') {
      rb.fact('on time', settled.onTime);
      rb.fact('acked', settled.acked);
    }
  }

  const [before, after] = await Promise.all([tabOf(ctx, close.tabId, tx.parentBlock), tabOf(ctx, close.tabId, tx.blockHash)]);
  if (!rb.check('the tab exists before and after', before !== null && after !== null) || before === null || after === null) return rb.build();
  const due = close.total - before.settledTotal;
  rb.check('attached amount = total − settled total before', call.amount === due && due > 0n, `attached ${ccd(call.amount)}, due ${ccd(due)}`);
  rb.check('settled total after = close total', after.settledTotal === close.total);
  const wallet = accountAddressToBase58(before.sellerWallet);
  rb.fact('seller wallet (snapshot)', wallet);
  rb.check('snapshot wallet unchanged by the settlement', bytesEqual(before.sellerWallet, after.sellerWallet));
  const out = tx.transfers.filter((t) => contractAddressEqual(t.from, ctx.bureau));
  rb.check(
    'exactly the amount went to the snapshot seller wallet',
    out.length === 1 && out[0]?.to === wallet && out[0].amount === call.amount,
    out.map((t) => `${ccd(t.amount)} → ${t.to}`).join('; ') || 'no transfer',
  );
  const balance = await ctx.chain.instanceBalance(ctx.bureau, tx.blockHash);
  rb.check('bureau holds 0 CCD after the block', balance === 0n, ccd(balance));

  const line = await lineOf(ctx, before.lineId, tx.blockHash);
  if (rb.check('the tab’s line exists', line !== null) && line !== null) {
    rb.check('close signed by the line’s pinned session key', CloseVoucherV1Codec.verifySession(close, params.buyerSig, line.sessionKey));
    // The contract lets any account send a settleTab: the buyer's signed close and the attached
    // amount are what make it valid. Who sent it is reported, not checked.
    const owner = accountAddressToBase58(line.owner);
    const wallet = line.buyerWallet === null ? null : accountAddressToBase58(line.buyerWallet);
    rb.fact('sent by', tx.sender === wallet ? 'the buyer wallet' : tx.sender === owner ? 'the line owner' : 'another account (the contract accepts a settleTab from any sender)');
  }
  // The contract checks the ack against the seller's current pinned key while the seller record
  // belongs to the tab's seller owner, and against the tab's snapshot key otherwise.
  const seller = decodeSellerOfResult(await ctx.chain.bureauView('sellerOf', encodeSellerOfParams(before.sellerToken), tx.parentBlock));
  const ackKey = seller !== null && bytesEqual(seller.owner, before.sellerOwner) ? seller.sessionKey.publicKey : before.sellerKey;
  const ackValid = params.ackSig !== null && ed25519Verify(params.ackSig, encodeCloseAckV1(closeAckFor(close)), ackKey);
  if (settled?.type === 'TabSettled') rb.check('TabSettled.acked matches the seller’s CloseAck signature', settled.acked === ackValid);
  rb.fact('sender', tx.sender);
  rb.fact('sponsor', tx.sponsor);
  rb.fact('fee', ccd(tx.costMicroCcd));
  return rb.build();
}
