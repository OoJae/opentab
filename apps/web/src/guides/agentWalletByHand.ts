/**
 * The CIS-8004 setAgentWallet proof by hand, with @concordium/web-sdk 12 and nothing else. The
 * agentWallet guide (/guides/agent-wallet) shows this file as it is, and its tests run it against
 * @opentab/codec and the spike S1 transaction, so the code on the page is code that works.
 *
 * Steps: read the wallet nonce, build the 162 bytes, have the new wallet's account key sign them
 * with raw ed25519, wrap the signature, and send `CIS-8004.setAgentWallet` from the owner.
 */
import { AccountAddress, buildBasicAccountSigner, type ConcordiumGRPCClient, ContractAddress, Parameter, ReceiveName, ReturnValue } from '@concordium/web-sdk';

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

function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (h) => Number.parseInt(h, 16));
}

const account = (base58: string): Uint8Array => AccountAddress.toBuffer(AccountAddress.fromBase58(base58));

/** CIS-2 `TokenIdU64`, the form parameters use: the byte 8, then the id as u64. */
const tokenIdU64 = (tokenId: bigint): Uint8Array => concat(Uint8Array.of(8), u64(tokenId));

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
  const accountSignatures = concat(Uint8Array.of(1, 0, 1, 0, 0), fromHex(p.signatureHex));
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, accountSignatures.length, true);
  return concat(tokenIdU64(p.tokenId), account(p.newWallet), u64(p.deadlineMs), length, accountSignatures);
}
