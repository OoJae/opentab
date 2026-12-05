/**
 * The OpenTab policy layer in front of the official x402 `exact` checks (@x402/concordium 2.31.0):
 * - rule 9 in full: no facilitator account (sponsor or relay) as sender or recipient;
 * - payTo is the CIS-8004 agentWallet of the paid agent (`extra.sellerToken`);
 * - CCD only, unless a PLT is allow-listed, with a pause / allow-list / deny-list preflight;
 * - an energy cap, and at most `exactEnergyMultiple` times the transfer's standard energy;
 * - a CCD amount of at least `minExactMicroCcd` (no dust payments at the sponsor's expense);
 * - the accepted requirements equal the presented ones;
 * - a payment-identifier for idempotency;
 * - the sender signature, checked against the sender's keys on chain, so a forged payment never
 *   takes the payer's queue lane or a budget.
 */
import {
  AccountTransactionType,
  Cbor,
  CborAccountAddress,
  Energy,
  getAccountTransactionHandler,
  TokenAmount,
  Transaction,
  type Payload,
} from '@concordium/web-sdk';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { forbidden, badRequest, messageOf } from '../errors.js';
import { canonicalJson, fingerprint } from '../hash.js';
import type { Pipeline } from '../pipeline.js';

/** x402 extension key and id rules of the payment-identifier extension (@x402/extensions 2.31.0). */
export const PAYMENT_IDENTIFIER = 'payment-identifier';
const PAYMENT_ID = /^[A-Za-z0-9_-]{16,128}$/;

/** What the policy established about a payment. */
export interface ExactCheck {
  readonly payer: string;
  readonly recipient: string;
  /** Amount in the asset's smallest unit. */
  readonly amount: bigint;
  /** `CCD` or a PLT token id. */
  readonly asset: string;
  readonly totalEnergy: bigint;
  readonly paymentId: string | null;
  /** Ledger idempotency key and request fingerprint. */
  readonly requestKey: string;
  readonly requestHash: string;
}

/** The decoded transfer of an exact payment transaction. */
interface Transfer {
  readonly recipient: string;
  readonly amount: bigint;
  readonly asset: string;
}

function isCcd(asset: string): boolean {
  return asset === '' || asset.toUpperCase() === 'CCD';
}

function paymentIdOf(payload: PaymentPayload): string | null {
  const ext = payload.extensions?.[PAYMENT_IDENTIFIER];
  if (ext === undefined) return null;
  const id = (ext as { info?: { id?: unknown } } | null)?.info?.id;
  if (id === undefined) return null;
  if (typeof id !== 'string' || !PAYMENT_ID.test(id)) {
    throw badRequest('invalid_payment_identifier', 'payment id must be 16-128 characters of [A-Za-z0-9_-]');
  }
  return id;
}

function transferOf(payload: Payload.Type): Transfer {
  switch (payload.type) {
    case AccountTransactionType.Transfer:
    case AccountTransactionType.TransferWithMemo:
      return { recipient: payload.toAddress.address, amount: payload.amount.microCcdAmount, asset: 'CCD' };
    case AccountTransactionType.TokenUpdate: {
      let operations: unknown;
      try {
        operations = Cbor.decode(payload.operations, 'TokenOperation[]');
      } catch {
        throw forbidden('invalid_token_operations', 'token operations do not decode');
      }
      if (!Array.isArray(operations) || operations.length !== 1) {
        throw forbidden('unexpected_token_operations_count', 'a payment is exactly one token transfer');
      }
      const op = operations[0] as { transfer?: { recipient?: unknown; amount?: unknown } } | undefined;
      const recipient = op?.transfer?.recipient;
      const amount = op?.transfer?.amount;
      if (!CborAccountAddress.instanceOf(recipient) || !TokenAmount.instanceOf(amount)) {
        throw forbidden('unexpected_token_operation', 'a payment is exactly one token transfer to an account');
      }
      return { recipient: recipient.address.address, amount: amount.value, asset: payload.tokenId.value };
    }
    default:
      throw forbidden('unexpected_transaction_type', `transaction type ${payload.type} is not a payment`);
  }
}

/**
 * Total energy of `signable` at the SDK's execution energy for its payload type (what
 * `Transaction.transfer` and `Transaction.tokenUpdate` set), signatures and size included: what
 * the transfer costs when built the standard way.
 */
export function standardEnergy(signable: Transaction.Signable): bigint {
  const handler = getAccountTransactionHandler(signable.payload.type) as { getBaseEnergyCost(payload: unknown): bigint };
  const execution = handler.getBaseEnergyCost(signable.payload);
  return Transaction.preFinalized({ ...signable, header: { ...signable.header, executionEnergyAmount: Energy.create(execution) } } as Transaction.Signable)
    .header.energyAmount.value;
}

/** The idempotency key and fingerprint of a payment (no chain reads). */
export interface PaymentKey {
  readonly paymentId: string | null;
  readonly requestKey: string;
  readonly requestHash: string;
}

/** Derives the payment's ledger key: its payment id, or the fingerprint when it has none. */
export function paymentKey(payload: PaymentPayload): PaymentKey {
  const paymentId = paymentIdOf(payload);
  const requestHash = fingerprint(canonicalJson(payload.payload), canonicalJson(payload.accepted));
  return { paymentId, requestHash, requestKey: paymentId === null ? `exact-tx:${requestHash}` : `exact:${paymentId}` };
}

/**
 * The checks of the presented requirements that read no chain state: the scheme and network we
 * serve, the buyer accepted exactly these requirements (network, asset, amount, payTo), our
 * sponsor pays the fee, no facilitator account is paid, and `extra.sellerToken` is a u64.
 * `/verify` runs them before it reports a recorded settlement, so a settlement is reported only to
 * the requirements it paid.
 */
export function checkRequirements(pipeline: Pipeline, payload: PaymentPayload, requirements: PaymentRequirements): void {
  const { policy, sponsor } = pipeline.deps;
  if (requirements.scheme !== 'exact' || payload.accepted.scheme !== 'exact') {
    throw badRequest('unsupported_scheme', 'only the exact scheme is served');
  }
  if (requirements.network !== policy.network) throw badRequest('unsupported_network', `only ${policy.network} is served`);
  const a = payload.accepted;
  if (
    a.network !== requirements.network ||
    a.asset !== requirements.asset ||
    a.amount !== requirements.amount ||
    a.payTo !== requirements.payTo
  ) {
    throw badRequest('accepted_mismatch', 'the accepted requirements differ from the presented ones');
  }
  if (requirements.extra['feePayer'] !== sponsor.address) throw forbidden('fee_payer_mismatch', 'extra.feePayer is not our sponsor');
  if (pipeline.isOurAccount(requirements.payTo)) throw forbidden('sponsor_as_payee', 'a facilitator account cannot be paid');
  const sellerToken = requirements.extra['sellerToken'];
  if (sellerToken === undefined) throw badRequest('missing_seller_token', 'extra.sellerToken names the paid agent');
  if (typeof sellerToken !== 'string' || !/^\d{1,20}$/.test(sellerToken) || BigInt(sellerToken) >= 1n << 64n) {
    throw badRequest('invalid_seller_token', 'extra.sellerToken must be a u64 decimal string');
  }
}

/** Runs the policy; throws a `FacilitatorError` whose code becomes the x402 invalid reason. */
export async function checkExactPolicy(
  pipeline: Pipeline,
  payload: PaymentPayload,
  requirements: PaymentRequirements,
): Promise<ExactCheck> {
  const { policy, sponsor, chain } = pipeline.deps;
  checkRequirements(pipeline, payload, requirements);
  const sellerToken = requirements.extra['sellerToken'] as string;
  const { paymentId, requestKey, requestHash } = paymentKey(payload);
  if (paymentId === null && policy.requirePaymentId) {
    throw badRequest('missing_payment_identifier', `extensions["${PAYMENT_IDENTIFIER}"].info.id is required`);
  }

  const raw = payload.payload['signedTransaction'];
  let signable: Transaction.Signable;
  try {
    signable = Transaction.signableFromJSON(raw);
  } catch (e) {
    throw badRequest('invalid_transaction_format', `signedTransaction does not parse: ${messageOf(e)}`);
  }
  if (signable.version !== 1) throw badRequest('invalid_transaction_version', 'a sponsored version 1 transaction is required');
  const sponsorDetails = signable.header.sponsor;
  if (sponsorDetails?.account.address !== sponsor.address) {
    throw forbidden('not_sponsored_by_us', 'the transaction names a different sponsor');
  }
  if (sponsorDetails.numSignatures !== 1n) throw forbidden('invalid_sponsor_signature_count', 'the sponsor signs once');
  const payer = signable.header.sender.address;
  if (pipeline.isOurAccount(payer)) throw forbidden('sponsor_as_sender', 'a facilitator account cannot be the sender');

  const transfer = transferOf(signable.payload);
  if (pipeline.isOurAccount(transfer.recipient)) throw forbidden('sponsor_as_payee', 'a facilitator account cannot be paid');
  if (transfer.recipient !== requirements.payTo) throw forbidden('recipient_mismatch', 'the transfer does not pay payTo');
  if (isCcd(requirements.asset)) {
    if (transfer.asset !== 'CCD') throw forbidden('asset_type_mismatch', 'CCD requirements need a CCD transfer');
    if (transfer.amount < policy.minExactMicroCcd) {
      throw forbidden('amount_below_minimum', `exact payments below ${policy.minExactMicroCcd} microCCD are not sponsored`);
    }
  } else {
    if (!policy.pltAllowList.includes(requirements.asset)) {
      throw forbidden('asset_not_allowed', `asset ${requirements.asset} is not allow-listed`);
    }
    if (transfer.asset !== requirements.asset) throw forbidden('asset_type_mismatch', 'the transfer moves another token');
    await pltPreflight(pipeline, requirements.asset, payer, transfer.recipient);
  }

  const wallet = await chain.getAgentWallet(BigInt(sellerToken));
  if (wallet === null) throw forbidden('agent_has_no_wallet', `agent ${sellerToken} has no agentWallet`);
  if (wallet !== requirements.payTo) throw forbidden('payto_not_agent_wallet', `payTo is not the agentWallet of agent ${sellerToken}`);

  const totalEnergy = Transaction.preFinalized(signable).header.energyAmount.value;
  pipeline.checkEnergyCap(totalEnergy);
  // The reservation is the declared energy: keep it near what the transfer really costs.
  let standard: bigint;
  try {
    standard = standardEnergy(signable);
  } catch {
    throw forbidden('invalid_token_operations', 'the transfer energy cannot be computed');
  }
  const most = standard * policy.exactEnergyMultiple;
  if (totalEnergy > most) {
    throw forbidden('energy_over_margin', `energy ${totalEnergy} exceeds ${policy.exactEnergyMultiple} times the transfer's standard ${standard} NRG`);
  }

  await verifySender(pipeline, signable, payer);
  return { payer, recipient: transfer.recipient, amount: transfer.amount, asset: transfer.asset, totalEnergy, paymentId, requestKey, requestHash };
}

/** The sender signature against the sender's keys on chain (403 `invalid_sender_signature`). */
async function verifySender(pipeline: Pipeline, signable: Extract<Transaction.Signable, { version: 1 }>, payer: string): Promise<void> {
  const info = await pipeline.senderAccount(payer);
  let valid: boolean;
  try {
    valid = await Transaction.verifySignature(signable, signable.signatures.sender, info);
  } catch {
    valid = false;
  }
  if (!valid) throw forbidden('invalid_sender_signature', 'the sender signature does not verify');
}

/** PLT preflight: the token is known and not paused; neither party is denied or missing from an allow list. */
async function pltPreflight(pipeline: Pipeline, tokenId: string, sender: string, recipient: string): Promise<void> {
  const { chain } = pipeline.deps;
  const token = await chain.getTokenState(tokenId);
  if (token === null) throw forbidden('unknown_token', `token ${tokenId} does not exist`);
  if (token.paused) throw forbidden('token_paused', `token ${tokenId} is paused`);
  for (const account of [sender, recipient]) {
    const state = await chain.getAccountTokenState(account, tokenId);
    if (token.hasDenyList && state?.denyListed === true) throw forbidden('account_denied', `${account} is on the deny list`);
    if (token.hasAllowList && state?.allowListed !== true) throw forbidden('account_not_allowed', `${account} is not on the allow list`);
  }
}
