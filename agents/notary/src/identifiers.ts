/**
 * Chain identifiers written in free text: Concordium account addresses (bare or CAIP-10), CIS-2
 * token addresses such as an agent's badge, hashes and keys in hex, and contract addresses. The
 * prose guard uses them to keep model-written text to the identifiers of the agent's own registry
 * record (`registryIdentifiers`).
 *
 * Detection is by shape, not by checksum, so a near-copy of an address counts too:
 * - a run of at least 32 hex digits, with or without `0x` → the lowercase digits;
 * - otherwise a run of Base58 characters (no `0`, `O`, `I`, `l`) of at least 40, or of at least 20
 *   that mixes digits and letters (badges are 21) → as written;
 * - `<index,subindex>` (spaces allowed), or the badge blocks' CAIP form `ccd:<chain>:<index>.<subindex>`
 *   → `<index,subindex>`;
 * - an account address written in groups (`3NhMt EpNig …`, `…-…`, one to three spaces, dashes, dots,
 *   commas, slashes, underscores or colons between them) → the address, when the groups joined hold
 *   a valid Base58Check account address (its checksum, so ordinary words never match).
 * Runs are whole words: letters and digits on either side end them. The text is read as a reader
 * sees it (`visibleText`): zero-width characters cannot split an address, full-width forms fold.
 */
import { accountCaip10, agentBadge, agentCaip19, CIS8, CIS8004, contractCaip, formatContractAddress, isAccountAddress } from '@opentab/registry';
import { visibleText } from './urls.js';

const WORD_RE = /[\p{L}\p{N}]+/gu;
const HEX_RE = /^(?:0x)?([0-9a-f]{32,})$/i;
const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{20,}$/;
const CONTRACT_RE = /<\s*([0-9]{1,20})\s*,\s*([0-9]{1,20})\s*>/g;
const CAIP_CONTRACT_RE = /\bccd:[0-9a-f]{32}:([0-9]{1,20})\.([0-9]{1,20})(?![0-9.])/gi;

/** Base58 groups with one to three separators between them: where an address written in groups hides (a match starts at a group's start, so it stays linear). */
const GROUPED_RE = /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]+(?:[\s\p{Pd}.,/_:;|]{1,3}[1-9A-HJ-NP-Za-km-z]+)+/gu;
/** A Concordium account address: 50 Base58 characters, the first `3`, `4` or `5` (version byte 1). */
const ACCOUNT_LENGTH = 50;

/** The account addresses that groups of Base58 characters spell once joined (checksums verified). */
export function groupedAccounts(text: string): Set<string> {
  const found = new Set<string>();
  for (const m of text.matchAll(GROUPED_RE)) {
    const joined = m[0].replace(/[^1-9A-HJ-NP-Za-km-z]/g, '');
    for (let i = 0; i + ACCOUNT_LENGTH <= joined.length; i++) {
      const c = joined.charAt(i);
      if (c !== '3' && c !== '4' && c !== '5') continue;
      const candidate = joined.slice(i, i + ACCOUNT_LENGTH);
      if (isAccountAddress(candidate)) found.add(candidate);
    }
  }
  return found;
}

function wordIdentifier(word: string): string | null {
  const hex = HEX_RE.exec(word);
  if (hex !== null) return (hex[1] as string).toLowerCase();
  if (!BASE58_RE.test(word)) return null;
  return word.length >= 40 || (/[0-9]/.test(word) && /[A-Za-z]/.test(word)) ? word : null;
}

/** The identifiers written in `text`. */
export function textIdentifiers(text: string): Set<string> {
  const seen = visibleText(text);
  const ids = new Set<string>();
  for (const m of seen.matchAll(WORD_RE)) {
    const id = wordIdentifier(m[0]);
    if (id !== null) ids.add(id);
  }
  for (const re of [CONTRACT_RE, CAIP_CONTRACT_RE]) for (const m of seen.matchAll(re)) ids.add(`<${BigInt(m[1] as string)},${BigInt(m[2] as string)}>`);
  for (const account of groupedAccounts(seen)) ids.add(account);
  return ids;
}

/** What the registry says about the agent being repaired. */
export interface AgentFacts {
  readonly token: bigint;
  readonly owner: string;
  readonly agentWallet: string | null;
  /** The on-chain metadata_hash, hex. */
  readonly metadataHash: string | null;
}

/**
 * The identifiers of the agent's own registry record, in every form Notary writes them: owner and
 * agentWallet (bare and CAIP-10, with the testnet genesis), the badge (bare and CAIP-19), the
 * CIS-8004 and CIS-8 registry contracts, and the on-chain metadata_hash.
 */
export function registryIdentifiers(a: AgentFacts): Set<string> {
  const forms = [
    a.owner,
    accountCaip10(a.owner),
    agentBadge(a.token),
    agentCaip19(a.token),
    formatContractAddress(CIS8004.address),
    formatContractAddress(CIS8.address),
    contractCaip(CIS8004.address),
    contractCaip(CIS8.address),
  ];
  if (a.agentWallet !== null) forms.push(a.agentWallet, accountCaip10(a.agentWallet));
  if (a.metadataHash !== null) forms.push(a.metadataHash);
  return textIdentifiers(forms.join('\n'));
}
