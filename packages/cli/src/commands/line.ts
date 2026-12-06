/**
 * `opentab line open|status|close`.
 *
 * - `open` prints the web consent URL: the owner approves the terms there with an eligibility
 *   proof and signs openLine in Browser Wallet (the human step; nothing is signed here).
 * - `status` reads lineOf and the standing of its key.
 * - `close` sends closeLine from the owner (key file), or prints the unsigned payload.
 */
import {
  accountAddressToBase58,
  BUREAU_ENTRYPOINTS,
  decodeStandingOfResult,
  encodeCloseLineParams,
  encodeStandingOfParams,
  fromHex,
  isFlagged,
  TESTNET_GENESIS_HEX,
  toHex,
} from '@opentab/codec';
import { consentUrl, explorerTx, KeyFileOwnerSigner, submitUpdate } from '@opentab/onboard';
import { type Report, ReportBuilder } from '../report.js';
import { ccd, lineOf, sessionKeyFacts, type VerifyContext } from '../verify/common.js';
import type { CommandEnv } from './env.js';

/** `sessionKeyNamespace` is the eip155 namespace of a 33-byte EVM session key; absent for ed25519. */
export function lineOpen(env: CommandEnv, a: { tokenId: bigint; owner: string; sessionKeyHex: string; sessionKeyNamespace?: string }): Report {
  const web = env.config.webUrl;
  const rb = new ReportBuilder(`open a line for agent ${a.tokenId}`);
  const namespace = a.sessionKeyNamespace === undefined ? {} : { sessionKeyNamespace: a.sessionKeyNamespace };
  const url = consentUrl(web, { tokenId: a.tokenId, owner: a.owner, sessionKeyHex: a.sessionKeyHex, ...namespace, bureau: env.config.bureau });
  rb.check('consent URL built', true, 'the owner opens it, approves the terms and signs openLine in Browser Wallet');
  rb.fact('consent URL', url);
  return rb.build();
}

export async function lineStatus(env: CommandEnv, lineId: bigint): Promise<Report> {
  const chain = await env.verifyChain();
  const ctx: VerifyContext = { chain, bureau: env.config.bureau, anchorAccount: env.config.anchorAccount, drpAnchorAccounts: env.config.drpAnchorAccounts, genesis: fromHex(TESTNET_GENESIS_HEX, 32) };
  const rb = new ReportBuilder(`line ${lineId}`);
  const line = await lineOf(ctx, lineId);
  if (!rb.check('line exists', line !== null) || line === null) return rb.build();
  const standing = decodeStandingOfResult(await chain.bureauView(BUREAU_ENTRYPOINTS.standingOf, encodeStandingOfParams(line.standingKey)));
  rb.fact('status', line.status);
  rb.fact('owner', accountAddressToBase58(line.owner));
  rb.fact('buyer token', line.buyerToken);
  rb.fact('buyer wallet', line.buyerWallet === null ? null : accountAddressToBase58(line.buyerWallet));
  rb.fact('session key', toHex(line.sessionKey.publicKey));
  // An EVM session key (spec §1.2) is shown with its EIP-55 address too.
  for (const [name, value] of sessionKeyFacts(line.sessionKey)) if (name === 'session key address (EIP-55)') rb.fact(name, value);
  rb.fact('tier', `T${line.tier}${line.ci ? ' (CI line)' : ''}`);
  rb.fact('line limit', ccd(line.lineLimit));
  rb.fact('per-seller max', ccd(line.perSellerMax));
  rb.fact('open total', ccd(line.openTotal));
  rb.fact('open tabs', line.openTabs.join(', ') || 'none');
  rb.fact('valid until', new Date(Number(line.validUntil)).toISOString());
  rb.fact('standing', `k=${standing.k}, on-time cycles ${standing.onTimeCycles}, open defaults ${standing.openDefaults}`);
  rb.fact('flagged now', isFlagged(standing, BigInt(env.io.now())));
  return rb.build();
}

export async function lineClose(env: CommandEnv, a: { lineId: bigint; owner: string; ownerKeyFile: string | null }): Promise<Report> {
  const chain = await env.onboardChain();
  const signer = a.ownerKeyFile === null ? null : await KeyFileOwnerSigner.fromFile(a.ownerKeyFile);
  const rb = new ReportBuilder(`close line ${a.lineId}`);
  try {
    const r = await submitUpdate(
      {
        sender: signer?.address ?? a.owner,
        contract: env.config.bureau,
        receiveName: `tab_bureau.${BUREAU_ENTRYPOINTS.closeLine}`,
        parameter: encodeCloseLineParams(a.lineId),
        amount: 0n,
      },
      { chain, signer, now: () => env.io.now() },
    );
    if (r.kind === 'unsigned') {
      rb.check('dry run passed', true, 'sign and send this payload from the owner in Browser Wallet');
      rb.fact('payload', JSON.stringify(r.payload));
    } else {
      rb.check('closeLine finalized', true, r.outcome.txHash);
      rb.fact('explorer', explorerTx(r.outcome.txHash));
    }
  } finally {
    signer?.destroy();
  }
  return rb.build();
}
