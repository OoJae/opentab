/**
 * The CIS-8004 setAgentWallet proof by hand, with @concordium/web-sdk 12 (and Browser Wallet's API
 * for the owner's send). The agentWallet guide (/guides/agent-wallet) shows this file as it is, and
 * its tests run it against @opentab/codec, the spike S1 transaction and a stand-in wallet, so the
 * code on the page is code that works.
 *
 * Steps: take the new wallet's sign key from its key export, read the wallet nonce, build the 162
 * bytes, sign them with raw ed25519, wrap the signature, dry-run the call as the owner, and send
 * `CIS-8004.setAgentWallet` from the owner in Browser Wallet.
 *
 * Steps 0 and 3 hold the new wallet's private key: run them on the machine that keeps the export,
 * in a script of your own, never in a web page, a browser console or a shared or hosted tool. Only
 * the signature (64 bytes) leaves that machine.
 */
import type { WalletApi } from '@concordium/browser-wallet-api-helpers';
import {
  AccountAddress,
  AccountTransactionType,
  buildBasicAccountSigner,
  CcdAmount,
  type ConcordiumGRPCClient,
  ContractAddress,
  Energy,
  Parameter,
  parseWallet,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
} from '@concordium/web-sdk';

/** The CIS-8004 Agent Registry on testnet, and the testnet genesis block hash. */
export const REGISTRY = ContractAddress.create(12802n, 0n);
export const GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';
/** The domain tag: 26 ASCII bytes, no length prefix. */
const TAG = 'CIS-8004/v1/setAgentWallet';

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** u64, little-endian. */
function u64(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, true);
  return out;
}

/** Hex to bytes. Refuses anything but pairs of hex digits: a `0x`, a space or a line end would add wrong bytes. */
function fromHex(hex: string): Uint8Array {
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(hex)) throw new Error('not hex: give pairs of hex digits, without 0x, spaces or line ends');
  return Uint8Array.from(hex.match(/../g) ?? [], (h) => Number.parseInt(h, 16));
}

const account = (base58: string): Uint8Array => AccountAddress.toBuffer(AccountAddress.fromBase58(base58));

/** CIS-2 `TokenIdU64`, the form parameters use: the byte 8, then the id as u64. */
const tokenIdU64 = (tokenId: bigint): Uint8Array => concat(Uint8Array.of(8), u64(tokenId));

/**
 * 0. The new wallet W's sign key, from its Browser Wallet key export (the JSON file Browser Wallet
 * saves when you export the account's private key): credential 0, key 0, as hex. The registry
 * checks the proof against that key of W's on-chain credential.
 */
export function walletSignKey(exportJson: string, newWallet: string): string {
  const exported = parseWallet(exportJson);
  if (exported.environment !== 'testnet') throw new Error(`the key export is for ${exported.environment}, not testnet`);
  if (exported.value.address !== newWallet) throw new Error(`the key export is for ${exported.value.address}, not the new wallet`);
  const key = exported.value.accountKeys.keys[0]?.keys[0];
  if (key === undefined) throw new Error('the key export has no credential 0, key 0');
  return key.signKey;
}

/**
 * 1. The nonce the message must carry: `CIS-8004.getAgentWalletNonce(token)`. The live module
 * answers `Option<u64>`: `00` when there is no such agent, else `01` and the u64.
 */
export async function walletSetNonce(client: Pick<ConcordiumGRPCClient, 'invokeContract'>, tokenId: bigint): Promise<bigint> {
  const result = await client.invokeContract({
    contract: REGISTRY,
    method: ReceiveName.fromString('CIS-8004.getAgentWalletNonce'),
    parameter: Parameter.fromBuffer(tokenIdU64(tokenId).slice().buffer),
  });
  if (result.tag !== 'success' || result.returnValue === undefined) throw new Error('getAgentWalletNonce failed');
  const answer = ReturnValue.toBuffer(result.returnValue);
  if (answer.length !== 9 || answer[0] !== 1) throw new Error(`no agent ${tokenId}`);
  return new DataView(answer.buffer, answer.byteOffset + 1, 8).getBigUint64(0, true);
}

export interface WalletMessageInput {
  readonly tokenId: bigint;
  /** The agent's current owner: the account that will send the transaction. */
  readonly owner: string;
  /** The new agent wallet W. */
  readonly newWallet: string;
  /** From {@link walletSetNonce}, read just before signing. */
  readonly nonce: bigint;
  /** Milliseconds since the epoch; the registry refuses the proof after it. */
  readonly deadlineMs: bigint;
}

/** 2. The 162 bytes W signs. */
export function setAgentWalletMessage(m: WalletMessageInput): Uint8Array<ArrayBuffer> {
  return concat(
    new TextEncoder().encode(TAG), //    26  "CIS-8004/v1/setAgentWallet"
    u64(m.tokenId), //                    8  the token id as a bare u64 (not TokenIdU64)
    account(m.owner), //                 32  the current owner
    account(m.newWallet), //             32  the new wallet
    u64(m.nonce), //                      8  wallet_set_nonce
    u64(m.deadlineMs), //                 8  deadline
    u64(REGISTRY.index), //              16  the registry: index, then subindex
    u64(REGISTRY.subindex),
    fromHex(GENESIS), //                 32  the genesis block hash
  );
}

/**
 * 3. W's proof: raw ed25519 over exactly those bytes by W's credential 0, key 0. `signMessage`
 * (Browser Wallet's message signing, web-sdk's `signMessage`) signs SHA-256(account ‖ 8 zero bytes
 * ‖ message) instead, which the registry does not accept. An AccountSigner's `sign` signs the bytes
 * it is given, so it makes the right signature from W's sign key (its key export).
 */
export async function proveWallet(walletSignKeyHex: string, message: Uint8Array<ArrayBuffer>): Promise<string> {
  const signature = await buildBasicAccountSigner(walletSignKeyHex).sign(message.buffer);
  const hex = signature[0]?.[0];
  if (hex === undefined) throw new Error('no signature for credential 0, key 0');
  return hex;
}

/**
 * 4. The `setAgentWallet` parameter: token (TokenIdU64), W, the deadline, then the signature as
 * Concordium AccountSignatures (1 credential: index 0, 1 key: index 0, scheme tag 0 = Ed25519, the
 * 64 bytes) inside a u32-length byte list. The owner sends it to `CIS-8004.setAgentWallet` with no
 * CCD attached.
 */
export function setAgentWalletParameter(p: { readonly tokenId: bigint; readonly newWallet: string; readonly deadlineMs: bigint; readonly signatureHex: string }): Uint8Array<ArrayBuffer> {
  // An ed25519 signature is 64 bytes: exactly 128 hex digits (a pasted one may carry 0x or a line end).
  if (!/^[0-9a-fA-F]{128}$/.test(p.signatureHex)) throw new Error('the signature must be 64 bytes: exactly 128 hex digits');
  const accountSignatures = concat(Uint8Array.of(1, 0, 1, 0, 0), fromHex(p.signatureHex));
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, accountSignatures.length, true);
  return concat(tokenIdU64(p.tokenId), account(p.newWallet), u64(p.deadlineMs), length, accountSignatures);
}

const SET_AGENT_WALLET = ReceiveName.fromString('CIS-8004.setAgentWallet');

/**
 * 5. Dry-run the call as the owner, with no CCD attached, and take its energy with a 20% margin, as
 * onboarding does. A rejection names the registry's reject code: a proof that does not verify, a
 * stale nonce, a past deadline or a sender that is not the owner fails here, before anything is
 * signed in the wallet.
 */
export async function dryRunSetAgentWallet(client: Pick<ConcordiumGRPCClient, 'invokeContract'>, owner: string, parameter: Uint8Array<ArrayBuffer>): Promise<bigint> {
  const result = await client.invokeContract({
    contract: REGISTRY,
    invoker: AccountAddress.fromBase58(owner),
    method: SET_AGENT_WALLET,
    parameter: Parameter.fromBuffer(parameter.buffer),
    amount: CcdAmount.zero(),
  });
  if (result.tag !== 'success') {
    const reason = result.reason;
    const code = reason !== null && reason.tag === RejectReasonTag.RejectedReceive ? `, reject code ${reason.rejectReason}` : '';
    throw new Error(`setAgentWallet would be rejected (${reason?.tag ?? 'unknown reason'}${code})`);
  }
  return (result.usedEnergy.value * 120n + 99n) / 100n;
}

/**
 * 6. The owner sends it from Browser Wallet. `sendTransaction` takes a parameter as JSON plus a
 * schema, not as raw bytes; with the schema `ByteArray(n)` (type tag 30, then n as u32
 * little-endian, base64) the JSON is the hex of exactly n bytes, which the wallet sends unchanged.
 * OpenTab's onboarding companion (/init) sends owner calls the same way. Resolves to the
 * transaction hash.
 */
export async function sendSetAgentWallet(wallet: Pick<WalletApi, 'sendTransaction'>, owner: string, parameter: Uint8Array, maxEnergy: bigint): Promise<string> {
  const schema = new Uint8Array(5);
  schema[0] = 30;
  new DataView(schema.buffer).setUint32(1, parameter.length, true);
  return wallet.sendTransaction(
    AccountAddress.fromBase58(owner),
    AccountTransactionType.Update,
    { amount: CcdAmount.zero(), address: REGISTRY, receiveName: SET_AGENT_WALLET, maxContractExecutionEnergy: Energy.create(maxEnergy) },
    Array.from(parameter, (b) => b.toString(16).padStart(2, '0')).join(''),
    { type: 'parameter', value: btoa(String.fromCharCode(...schema)) },
  );
}
