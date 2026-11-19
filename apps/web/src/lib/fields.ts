/**
 * Display of decoded codec values: bigints as decimals, byte strings as hex (account fields as
 * base58), contract addresses as `<index,subindex>`, nested structs and lists flattened to paths.
 */
import { accountAddressToBase58, formatContractAddress, toHex } from '@opentab/codec';

/** Fields that hold a 32-byte account address. */
const ACCOUNT_FIELDS: ReadonlySet<string> = new Set(['owner', 'sellerWallet', 'newWallet', 'account']);

function isContractAddress(v: unknown): v is { index: bigint; subindex: bigint } {
  return typeof v === 'object' && v !== null && typeof (v as { index?: unknown }).index === 'bigint' && typeof (v as { subindex?: unknown }).subindex === 'bigint';
}

/** Flattens a decoded message into `[path, display value]` pairs. */
export function describeFields(value: unknown, prefix = ''): [string, string][] {
  if (value instanceof Uint8Array) {
    const name = prefix.split('.').at(-1) ?? '';
    const shown = ACCOUNT_FIELDS.has(name) && value.length === 32 ? accountAddressToBase58(value) : toHex(value);
    return [[prefix, shown]];
  }
  if (typeof value === 'bigint' || typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') return [[prefix, String(value)]];
  if (isContractAddress(value)) return [[prefix, formatContractAddress(value)]];
  if (Array.isArray(value)) return value.flatMap((v, i) => describeFields(v, `${prefix}[${i}]`));
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([k, v]) => describeFields(v, prefix === '' ? k : `${prefix}.${k}`));
  }
  return [[prefix, String(value)]];
}

