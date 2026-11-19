/**
 * The real {@link AnchorSigner}: RegisterData transactions from the ANCHOR account, signed with
 * `KeyFileAccountSigner` from @opentab/keyd (the key file path comes from configuration and lives
 * outside the repository). Never used in tests.
 */
import {
  AccountAddress,
  type ConcordiumGRPCClient,
  DataBlob,
  SequenceNumber,
  Transaction,
  TransactionExpiry,
} from '@concordium/web-sdk';
import { sha256, toHex } from '@opentab/codec';
import { KeyFileAccountSigner } from '@opentab/keyd';
import type { AnchorSigner, PreparedAnchor } from './anchor.js';

export type AnchorGrpcClient = Pick<ConcordiumGRPCClient, 'getNextAccountNonce' | 'sendTransaction'>;

/** RegisterData accepts at most 256 bytes. */
const MAX_DATA = 256;
const EXPIRY_SECONDS = 300;

export async function keyFileAnchorSigner(grpc: AnchorGrpcClient, keyFile: string, expectedAddress: string | null): Promise<AnchorSigner> {
  const signer = await KeyFileAccountSigner.fromFile(keyFile);
  if (expectedAddress !== null && signer.address !== expectedAddress) {
    signer.destroy();
    throw new Error(`the anchor key file is for ${signer.address}, expected ${expectedAddress}`);
  }
  const sender = AccountAddress.fromBase58(signer.address);
  return {
    address: signer.address,
    async prepare(data: Uint8Array): Promise<PreparedAnchor> {
      if (data.length > MAX_DATA) throw new Error(`RegisterData holds at most ${MAX_DATA} bytes`);
      const nonce = (await grpc.getNextAccountNonce(sender)).nonce;
      const expiresAtMs = (Math.floor(Date.now() / 1000) + EXPIRY_SECONDS) * 1000;
      const signable = Transaction.registerData({ data: new DataBlob(Uint8Array.from(data).buffer) })
        .addMetadata({ sender, nonce: SequenceNumber.create(nonce.value), expiry: TransactionExpiry.fromEpochSeconds(BigInt(expiresAtMs / 1000)) })
        .build();
      const finalized = Transaction.finalize(Transaction.addSignature(signable, await signer.signAsSender(signable)));
      // The node's hash covers the block-item kind byte, which web-sdk's getAccountTransactionHash omits.
      const txHash = toHex(sha256(Transaction.serializeBlockItem(finalized)));
      return {
        txHash,
        expiresAtMs,
        submit: async () => {
          await grpc.sendTransaction(finalized);
        },
      };
    },
  };
}
