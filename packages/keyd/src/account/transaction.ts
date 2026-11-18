/**
 * web-sdk 12 transaction helpers shared by the account signers: the signing digest, role checks,
 * and the unsigned block-item hex that @ccd-agent-kit/ccd-signer's `sign_transaction` takes.
 */
import {
  AccountAddress,
  type AccountTransactionSignature,
  AccountTransactionV0,
  AccountTransactionV1,
  BlockItemKind,
  Payload,
  Transaction,
} from '@concordium/web-sdk';
import { concatBytes, toHex } from '@opentab/codec';
import { KeydError } from '../errors.js';
import type { SignableTransaction } from '../signer.js';

export type TxRole = 'sender' | 'sponsor';

/** The digest both the sender and the sponsor sign (it covers the header, sponsor included, and the payload). */
export function transactionDigest(tx: SignableTransaction): Uint8Array {
  return tx.version === 1
    ? AccountTransactionV1.signDigest(Transaction.preFinalized(tx))
    : AccountTransactionV0.signDigest(Transaction.preFinalized(tx));
}

/** The account that must sign `tx` in `role`, and how many signatures that role may add. */
export function roleAccount(tx: SignableTransaction, role: TxRole): { address: string; numSignatures: bigint } {
  if (role === 'sender') {
    return { address: AccountAddress.toBase58(tx.header.sender), numSignatures: tx.header.numSignatures };
  }
  if (tx.version !== 1 || tx.header.sponsor === undefined) {
    throw new KeydError('invalid_message', 'sponsor signing needs a sponsored AccountTransactionV1');
  }
  return { address: AccountAddress.toBase58(tx.header.sponsor.account), numSignatures: tx.header.sponsor.numSignatures };
}

/** Fails unless `address` is the account `role` names in `tx`, and returns that role's signature budget. */
export function assertRole(tx: SignableTransaction, role: TxRole, address: string): bigint {
  const want = roleAccount(tx, role);
  if (want.address !== address) {
    throw new KeydError('role_forbidden', `the transaction's ${role} is ${want.address}, not ${address}`);
  }
  return want.numSignatures;
}

/**
 * The unsigned block item ccd-signer parses: `kind ‖ empty signature map(s) ‖ header ‖ payload`,
 * i.e. `03 00 00 ‖ V1 header ‖ payload` for a V1 transaction and `00 00 ‖ V0 header ‖ payload` for V0.
 */
export function unsignedTransactionHex(tx: SignableTransaction): string {
  // Built by hand: web-sdk 12 refuses to serialize an empty signature map.
  if (tx.version === 1) {
    const unsigned = Transaction.preFinalized(tx);
    return toHex(
      concatBytes(
        Uint8Array.of(BlockItemKind.AccountTransactionV1Kind, 0, 0),
        AccountTransactionV1.serializeHeader(unsigned.header),
        Payload.serialize(unsigned.payload),
      ),
    );
  }
  const unsigned = Transaction.preFinalized(tx);
  return toHex(
    concatBytes(
      Uint8Array.of(BlockItemKind.AccountTransactionKind, 0),
      AccountTransactionV0.serializeHeader(unsigned.header),
      Payload.serialize(unsigned.payload),
    ),
  );
}

/** Number of signatures in a signature map. */
export function countSignatures(sig: AccountTransactionSignature): number {
  return Object.values(sig).reduce((n, cred) => n + Object.keys(cred).length, 0);
}
