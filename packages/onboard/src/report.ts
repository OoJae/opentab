/**
 * Read-only views of a plan: the funding check run before any transaction (the faucet prompt) and
 * a step-by-step summary for dry runs and status output. Neither touches a key.
 */
import { agentBadge } from '@opentab/registry';
import { explorerAccount } from './explorer.js';
import { type Plan, STEP_NAMES } from './plan.js';
import type { OnboardChain } from './ports.js';

/** The testnet faucet drop the account scripts request. */
export const FAUCET_HINT = 'Request testnet CCD for this account from the Concordium testnet faucet (Browser Wallet or Concordium Wallet: "Request CCD").';

/** Fees for the owner's onboarding transactions stay well under this (microCCD). */
export const MIN_OWNER_BALANCE = 10_000_000n;

export interface FundingStatus {
  readonly address: string;
  readonly balance: bigint;
  readonly required: bigint;
  readonly ok: boolean;
  readonly explorer: string;
}

/** The owner's available balance against what its onboarding transactions need. */
export async function checkFunding(chain: Pick<OnboardChain, 'balance'>, plan: Plan, required: bigint = MIN_OWNER_BALANCE): Promise<FundingStatus> {
  const address = plan.spec.owner;
  const balance = await chain.balance(address);
  return { address, balance, required, ok: balance >= required, explorer: explorerAccount(address) };
}

/** One line per step: status, transaction and explorer link, plus the facts a reader needs. */
export function planSummary(plan: Plan): string[] {
  const { spec } = plan;
  const lines = [
    `agent ${spec.name} (${spec.role}${spec.staged ? ', STAGED' : ''})`,
    `  owner ${spec.owner}`,
    `  agentWallet ${spec.agentWallet}`,
    `  session key ${spec.sessionKey.name} (${spec.sessionKey.role}${spec.sessionKey.mustExist ? ', must exist' : ''})`,
    `  cards served under ${spec.publicBaseUrl}/cards/`,
  ];
  if (plan.tokenId !== null) lines.push(`  token ${plan.tokenId} (badge ${agentBadge(BigInt(plan.tokenId))})`);
  if (spec.seller !== null) {
    const p = spec.seller.policy;
    lines.push(
      `  seller policy: max tab ${p.maxTabLimit} microCCD, min tier T${p.minBuyerTier}, min k ${p.minBuyerK}, ${p.maxNewTabsPerDay} new tabs/day, admit badge-invalid ${p.admitBadgeInvalid}`,
    );
  }
  for (const name of STEP_NAMES) {
    const r = plan.steps[name];
    const tx = r.txHash === null ? '' : ` tx ${r.txHash}`;
    const err = r.error === null ? '' : ` (${r.error.code}: ${r.error.message})`;
    lines.push(`  ${name.padEnd(15)}${r.status}${tx}${err}`);
    if (r.explorer !== null) lines.push(`  ${''.padEnd(15)}${r.explorer}`);
    if (r.data.consentUrl !== undefined) lines.push(`  ${''.padEnd(15)}consent: ${r.data.consentUrl}`);
    if (r.data.hosting !== undefined) lines.push(`  ${''.padEnd(15)}hosting: ${r.data.hosting}`);
  }
  return lines;
}
