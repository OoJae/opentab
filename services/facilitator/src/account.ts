/**
 * Account identity: a Concordium account has 2^24 aliases that share the first 29 bytes of the
 * address. Budgets and per-account queues are keyed on that prefix, so every alias of one account
 * shares one budget and one queue.
 */
import { accountAddressFromBase58, accountAddressToBase58, bytesEqual } from '@opentab/codec';

/** Bytes every alias of an account shares. */
export const ALIAS_PREFIX_BYTES = 29;

/**
 * The account's canonical key: its address with the 3 alias bytes zeroed (itself an alias of the
 * same account). A string that is not an account address is returned unchanged.
 */
export function canonicalAccount(address: string): string {
  let raw: Uint8Array;
  try {
    raw = accountAddressFromBase58(address);
  } catch {
    return address;
  }
  const canonical = new Uint8Array(raw.length);
  canonical.set(raw.subarray(0, ALIAS_PREFIX_BYTES));
  return accountAddressToBase58(canonical);
}

/** Whether two addresses are aliases of one account; a malformed address matches nothing but itself. */
export function sameAccount(a: string, b: string): boolean {
  if (a === b) return true;
  let x: Uint8Array;
  let y: Uint8Array;
  try {
    x = accountAddressFromBase58(a);
    y = accountAddressFromBase58(b);
  } catch {
    return false;
  }
  return bytesEqual(x.subarray(0, ALIAS_PREFIX_BYTES), y.subarray(0, ALIAS_PREFIX_BYTES));
}
