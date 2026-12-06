/**
 * Base Sepolia transactions: planned (estimated, read-only) in every run, signed and sent only under
 * `--execute`. Every transaction passes an allow-list first: chain 84532, one registry as `to`, a
 * listed function, no value, and gas and fee ceilings. The exporter's allow-list is the Reputation
 * Registry's `giveFeedback` and `revokeFeedback`, at most 800k gas and 1 gwei per gas.
 */
import { bytesEqual, evmAddressEqual, evmSelector, fromHex, keccak256, toHex } from '@opentab/codec';
import { decodeCall, FUNCTIONS, type FunctionName } from './abi.js';
import { BASE_SEPOLIA_CHAIN_ID, IDENTITY_REGISTRY, POSTER_LIMITS, REPUTATION_REGISTRY } from './constants.js';
import type { EvmSigner } from './evmKey.js';
import type { EvmReader, EvmReceipt } from './rpc.js';

export interface AllowList {
  readonly name: string;
  readonly to: string;
  readonly functions: readonly FunctionName[];
  readonly maxGas: bigint;
  readonly maxFeePerGas: bigint;
}

export const POSTER_ALLOW: AllowList = Object.freeze<AllowList>({
  name: 'exporter',
  to: REPUTATION_REGISTRY,
  functions: ['giveFeedback', 'revokeFeedback'] as const,
  maxGas: POSTER_LIMITS.maxGas,
  maxFeePerGas: POSTER_LIMITS.maxFeePerGas,
});

/** The registration script: `register()` and `setAgentURI` on the Identity Registry. */
export const IDENTITY_ALLOW: AllowList = Object.freeze<AllowList>({
  name: 'registration',
  to: IDENTITY_REGISTRY,
  functions: ['register', 'setAgentURI'] as const,
  maxGas: 3_000_000n,
  maxFeePerGas: POSTER_LIMITS.maxFeePerGas,
});

export interface PlannedTx {
  readonly chainId: number;
  readonly from: string;
  readonly to: string;
  readonly data: Uint8Array;
  readonly value: bigint;
  readonly function: FunctionName;
  /** eth_estimateGas, or null when the call cannot be estimated yet (it would revert now). */
  readonly gasEstimate: bigint | null;
  /** The gas limit to send: the estimate plus 20 %, or `fallbackGas`. */
  readonly gas: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
  /** OP Stack L1 data fee upper bound for the calldata, when the oracle answers. */
  readonly l1FeeUpperBound: bigint | null;
  /** gas × maxFeePerGas + L1 fee bound: the most it can cost. */
  readonly maxCostWei: bigint;
  /** Why estimation failed (null when it did not). */
  readonly estimateError: string | null;
}

/** Problems that forbid sending `tx` under `allow` (empty: it may be sent). */
export function allowListProblems(tx: Pick<PlannedTx, 'chainId' | 'to' | 'data' | 'value' | 'gas' | 'maxFeePerGas'>, allow: AllowList): string[] {
  const problems: string[] = [];
  if (tx.chainId !== BASE_SEPOLIA_CHAIN_ID) problems.push(`chain ${tx.chainId} is not Base Sepolia`);
  if (!evmAddressEqual(tx.to, allow.to)) problems.push(`to ${tx.to} is not ${allow.to}`);
  const fn = allow.functions.find((f) => bytesEqual(evmSelector(FUNCTIONS[f].signature), tx.data.subarray(0, 4)));
  if (fn === undefined) problems.push(`selector 0x${toHex(tx.data.subarray(0, 4))} is not one of ${allow.functions.join(', ')}`);
  else {
    try {
      decodeCall(tx.data);
    } catch (e) {
      problems.push(`the calldata does not decode: ${(e as Error).message}`);
    }
  }
  if (tx.value !== 0n) problems.push('the value is not 0');
  if (tx.gas > allow.maxGas) problems.push(`gas ${tx.gas} is above ${allow.maxGas}`);
  if (tx.maxFeePerGas > allow.maxFeePerGas) problems.push(`maxFeePerGas ${tx.maxFeePerGas} is above ${allow.maxFeePerGas}`);
  return problems;
}

/** Plans a transaction: gas estimate (+20 %), EIP-1559 fees (2 × base fee + tip) and the L1 data fee bound. */
export async function planTx(evm: EvmReader, from: string, to: string, data: Uint8Array, fallbackGas: bigint): Promise<PlannedTx> {
  const decoded = decodeCall(data);
  if (decoded === null) throw new Error('unknown function selector');
  let gasEstimate: bigint | null = null;
  let estimateError: string | null = null;
  try {
    gasEstimate = await evm.estimateGas({ from, to, data });
  } catch (e) {
    estimateError = (e as Error).message;
  }
  const gas = gasEstimate === null ? fallbackGas : (gasEstimate * 120n + 99n) / 100n;
  const fees = await evm.fees();
  const maxPriorityFeePerGas = fees.maxPriorityFeePerGas;
  const maxFeePerGas = fees.baseFeePerGas * 2n + maxPriorityFeePerGas;
  // An EIP-1559 transaction is about calldata + ~120 bytes once signed.
  const l1FeeUpperBound = await evm.l1FeeUpperBound(data.length + 120);
  return {
    chainId: BASE_SEPOLIA_CHAIN_ID,
    from,
    to,
    data,
    value: 0n,
    function: decoded.name,
    gasEstimate,
    gas,
    maxFeePerGas,
    maxPriorityFeePerGas,
    l1FeeUpperBound,
    maxCostWei: gas * maxFeePerGas + (l1FeeUpperBound ?? 0n),
    estimateError,
  };
}

/** Wei as ETH, exact, trailing zeros trimmed ("0.000001437 ETH"). */
export function eth(wei: bigint): string {
  const whole = wei / 10n ** 18n;
  const frac = (wei % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '');
  return `${whole}${frac === '' ? '' : `.${frac}`} ETH`;
}

/** A one-line summary of a planned transaction (no calldata). */
export function describeTx(tx: PlannedTx): string {
  const gas = tx.gasEstimate === null ? `gas limit ${tx.gas} (not estimable now: ${tx.estimateError ?? 'unknown'})` : `gas estimate ${tx.gasEstimate}, limit ${tx.gas}`;
  return `${tx.function} from ${tx.from} to ${tx.to}, value 0, ${tx.data.length} bytes calldata, ${gas}, maxFeePerGas ${tx.maxFeePerGas} wei (tip ${tx.maxPriorityFeePerGas}), L1 data fee ≤ ${tx.l1FeeUpperBound === null ? 'unknown' : eth(tx.l1FeeUpperBound)}, at most ${eth(tx.maxCostWei)}`;
}

/**
 * Signs a planned transaction after the allow-list check: the raw transaction and its hash (known
 * before it is sent, so a state file can record it first). Callers reach this only under `--execute`.
 */
export async function signPlanned(evm: EvmReader, signer: EvmSigner, tx: PlannedTx, allow: AllowList): Promise<{ raw: string; hash: string }> {
  if (!evmAddressEqual(signer.address, tx.from)) throw new Error(`the signer is ${signer.address}, not ${tx.from}`);
  const problems = allowListProblems(tx, allow);
  if (problems.length > 0) throw new Error(`refused by the ${allow.name} allow-list: ${problems.join('; ')}`);
  const chainId = await evm.chainId();
  if (chainId !== BASE_SEPOLIA_CHAIN_ID) throw new Error(`the RPC is chain ${chainId}`);
  const nonce = await evm.nonce(tx.from, 'pending');
  const raw = await signer.signTransaction({ chainId, nonce, to: tx.to, data: tx.data, value: 0n, gas: tx.gas, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas });
  return { raw, hash: `0x${toHex(keccak256(fromHex(raw)))}` };
}

/** Sends a signed raw transaction; returns the node's hash, which must equal `expectedHash`. */
export async function broadcast(evm: EvmReader, raw: string, expectedHash: string): Promise<string> {
  const hash = await evm.rpc.request('eth_sendRawTransaction', [raw]);
  if (typeof hash !== 'string' || hash.toLowerCase() !== expectedHash) throw new Error(`eth_sendRawTransaction returned ${String(hash)}, expected ${expectedHash}`);
  return expectedHash;
}

/** Polls for a receipt until `timeoutMs`; null when none arrived. */
export async function waitForReceipt(evm: EvmReader, hash: string, timeoutMs = 120_000, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<EvmReceipt | null> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const r = await evm.receipt(hash);
    if (r !== null) return r;
    if (Date.now() > until) return null;
    await sleep(2_000);
  }
}

