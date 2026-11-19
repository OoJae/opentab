/**
 * Key-file signers: the owner's Browser Wallet key export signs UpdateContract transactions
 * (keyd's `KeyFileAccountSigner`), and the agent wallet's export makes the one-time raw
 * setAgentWallet proof (keyd's `agentWalletProof`). Key files are loaded by path at runtime, never
 * printed, and wiped with `destroy()`.
 */
import {
  AccountAddress,
  AccountTransactionV0,
  CcdAmount,
  ContractAddress as SdkContractAddress,
  Energy,
  Parameter,
  ReceiveName,
  SequenceNumber,
  Transaction,
  TransactionExpiry,
} from '@concordium/web-sdk';
import { sha256, toHex } from '@opentab/codec';
import {
  type AgentWalletProof,
  type AgentWalletProofInput,
  agentWalletProof,
  destroyWallet,
  KeyFileAccountSigner,
  type LoadedWallet,
  loadWalletExport,
} from '@opentab/keyd';
import { OnboardError } from '../errors.js';
import type { ContractUpdate, OwnerSigner, SignedBlockItem, WalletProver } from '../ports.js';

function buffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * The hash the node gives a V0 account transaction: SHA-256 of the block item, i.e. the block item
 * kind byte (0) followed by the serialized transaction. web-sdk 12.0.2's
 * `AccountTransactionV0.getAccountTransactionHash` leaves the kind byte out, so its hash never
 * matches the node's; this is the value checked on testnet (spike S1).
 */
export function v0TransactionHash(tx: AccountTransactionV0.Type): string {
  return toHex(sha256(Transaction.serializeBlockItem(tx)));
}

/** Signs owner transactions with an exported Browser Wallet key file. */
export class KeyFileOwnerSigner implements OwnerSigner {
  readonly address: string;
  readonly #signer: KeyFileAccountSigner;

  constructor(signer: KeyFileAccountSigner) {
    this.#signer = signer;
    this.address = signer.address;
  }

  /** Loads the export at `file` (owner-only permissions, outside the repository). */
  static async fromFile(file: string): Promise<KeyFileOwnerSigner> {
    return new KeyFileOwnerSigner(await KeyFileAccountSigner.fromFile(file));
  }

  async signUpdate(u: ContractUpdate, opts: { energy: bigint; nonce: bigint; expiry: bigint }): Promise<SignedBlockItem> {
    if (u.sender !== this.address) throw new OnboardError('invalid_input', `this key file signs for ${this.address}, not ${u.sender}`);
    const signable = Transaction.updateContract(
      {
        amount: CcdAmount.fromMicroCcd(u.amount),
        address: SdkContractAddress.create(u.contract.index, u.contract.subindex),
        receiveName: ReceiveName.fromString(u.receiveName),
        message: Parameter.fromBuffer(buffer(u.parameter)),
      },
      Energy.create(opts.energy),
    )
      .addMetadata({
        sender: AccountAddress.fromBase58(u.sender),
        nonce: SequenceNumber.create(opts.nonce),
        expiry: TransactionExpiry.fromEpochSeconds(opts.expiry),
      })
      .build();
    const signature = await this.#signer.signAsSender(signable);
    const finalized = Transaction.finalize(Transaction.addSignature(signable, signature));
    if (finalized.version !== 0) throw new OnboardError('tx_unexpected', 'expected a version 0 transaction');
    return { txHash: v0TransactionHash(finalized), blockItemHex: toHex(AccountTransactionV0.serialize(finalized)) };
  }

  /** Wipes the key from memory. */
  destroy(): void {
    this.#signer.destroy();
  }
}

/** Makes the wallet's raw ed25519 setAgentWallet proof from its exported key file. */
export class KeyFileWalletProver implements WalletProver {
  readonly address: string;
  readonly #wallet: LoadedWallet;

  constructor(wallet: LoadedWallet) {
    this.#wallet = wallet;
    this.address = wallet.address;
  }

  static async fromFile(file: string): Promise<KeyFileWalletProver> {
    return new KeyFileWalletProver(await loadWalletExport(file));
  }

  async prove(input: AgentWalletProofInput): Promise<AgentWalletProof> {
    return agentWalletProof(this.#wallet, input);
  }

  destroy(): void {
    destroyWallet(this.#wallet);
  }
}
