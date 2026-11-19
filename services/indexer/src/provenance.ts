/**
 * Team-controlled accounts from docs/provenance.md: the table under "Team-controlled accounts",
 * rows of the form `| \`LABEL\` | \`ADDRESS\` | ... |`. Only labels and addresses are read. Every
 * address is checked with the codec (Base58Check, version 1); a malformed row fails startup.
 */
import { isAccountAddress } from '@opentab/codec';

export interface Provenance {
  /** Label → address, in document order. */
  readonly accounts: ReadonlyMap<string, string>;
  /** Every team-controlled address. */
  readonly addresses: ReadonlySet<string>;
}

const ROW = /^\|\s*`([A-Za-z0-9_]{1,40})`\s*\|\s*`([^`]{1,80})`\s*\|/;

export function parseProvenance(markdown: string): Provenance {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+Team-controlled accounts\s*$/.test(l.trim()));
  if (start === -1) throw new Error('provenance: no "Team-controlled accounts" section');
  const accounts = new Map<string, string>();
  for (let i = start + 1; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim();
    if (line.startsWith('## ')) break;
    const m = ROW.exec(line);
    if (m === null) continue;
    const label = m[1] as string;
    const address = (m[2] as string).trim();
    if (!isAccountAddress(address)) throw new Error(`provenance: ${label} is not a valid account address`);
    if (accounts.has(label)) throw new Error(`provenance: duplicate label ${label}`);
    accounts.set(label, address);
  }
  if (accounts.size === 0) throw new Error('provenance: the account table is empty');
  return { accounts, addresses: new Set(accounts.values()) };
}

/** The addresses whose label starts with `prefix` (for example `SPONSOR`). */
export function labelled(p: Provenance, prefix: string): string[] {
  return [...p.accounts].filter(([label]) => label.startsWith(prefix)).map(([, address]) => address);
}
