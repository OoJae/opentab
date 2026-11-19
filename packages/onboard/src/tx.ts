/**
 * One owner transaction outside a plan (the CLI's `line close`): dry run, energy = used + 20 %,
 * then either signed with a key file, sent and followed to finalization, or returned as the unsigned
 * payload a Browser Wallet page sends.
 */
import { bureauErrorName, toHex } from '@opentab/codec';
import { OnboardError } from './errors.js';
import type { UnsignedPayload } from './plan.js';
import type { ContractUpdate, OnboardChain, OwnerSigner, TxOutcome } from './ports.js';

export interface SubmitOptions {
  readonly chain: OnboardChain;
  /** null: return the unsigned payload instead of sending. */
  readonly signer: OwnerSigner | null;
  readonly now?: () => number;
  /** Seconds ahead. Default 600. */
  readonly expirySeconds?: number;
  /** Default 120 s. */
  readonly finalizationTimeoutMs?: number;
}

export type SubmitResult =
  | { readonly kind: 'sent'; readonly outcome: TxOutcome }
  | { readonly kind: 'unsigned'; readonly payload: UnsignedPayload };

const ENERGY_MARGIN_PCT = 20n;

/** Execution energy for a dry run's usage: `ceil(used × 1.2)`. */
export function energyWithMargin(used: bigint): bigint {
  return (used * (100n + ENERGY_MARGIN_PCT) + 99n) / 100n;
}

/** The payload a Browser Wallet companion page signs for `update` with `energy`. */
export function unsignedPayload(update: ContractUpdate, energy: bigint): UnsignedPayload {
  return {
    kind: 'UpdateContract',
    sender: update.sender,
    contract: { index: update.contract.index.toString(), subindex: update.contract.subindex.toString() },
    receiveName: update.receiveName,
    amountMicroCcd: update.amount.toString(),
    parameterHex: toHex(update.parameter),
    maxContractExecutionEnergy: energy.toString(),
  };
}

/** Dry-runs `update`, then sends it (key file) or returns its unsigned payload. */
export async function submitUpdate(update: ContractUpdate, o: SubmitOptions): Promise<SubmitResult> {
  if (o.signer !== null && o.signer.address !== update.sender) throw new OnboardError('invalid_input', `the key file is ${o.signer.address}, not ${update.sender}`);
  const dry = await o.chain.dryRun(update);
  if (!dry.ok) {
    const named = dry.rejectCode === null ? null : bureauErrorName(dry.rejectCode);
    throw new OnboardError('dry_run_failed', `${update.receiveName} dry run rejected: ${dry.reason}${dry.rejectCode === null ? '' : ` code ${dry.rejectCode}`}${named === null ? '' : ` ${named}`}`);
  }
  const energy = energyWithMargin(dry.usedEnergy);
  if (o.signer === null) return { kind: 'unsigned', payload: unsignedPayload(update, energy) };
  const now = o.now ?? Date.now;
  const nonce = await o.chain.nextNonce(update.sender);
  const signed = await o.signer.signUpdate(update, { energy, nonce, expiry: BigInt(Math.floor(now() / 1000) + (o.expirySeconds ?? 600)) });
  const hash = await o.chain.send(signed.blockItemHex);
  if (hash !== signed.txHash) throw new OnboardError('tx_unexpected', `the node returned hash ${hash}, expected ${signed.txHash}`);
  const outcome = await o.chain.waitForFinalization(hash, o.finalizationTimeoutMs ?? 120_000);
  if (!outcome.ok) throw new OnboardError('tx_failed', `transaction ${hash} was rejected: ${outcome.rejectReason ?? 'unknown'}${outcome.rejectCode === null ? '' : ` code ${outcome.rejectCode}`}`);
  return { kind: 'sent', outcome };
}
