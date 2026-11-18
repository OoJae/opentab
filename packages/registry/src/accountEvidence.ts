/**
 * Credential evidence from `getAccountInfo`: for each credential on an account, its registration id,
 * identity provider, policy dates, the anonymity revokers' encrypted shares of `IdCredPub`, and the
 * revocation threshold; plus whether the account is an initial account (created by the identity
 * provider itself, so not a fresh, owner-created account).
 *
 * This is the public, on-chain half of the evidence used for line consent re-checks and for the
 * DRP-1 complaint pack. It contains nothing that is not already public on chain.
 */
import { AccountAddress, type AccountInfo } from '@concordium/web-sdk';
import { RegistryParseError } from './errors.js';

export interface ArShare {
  /** Anonymity revoker identity. */
  readonly arIdentity: number;
  /** The AR's ElGamal share of `IdCredPub`, hex. */
  readonly encIdCredPubShare: string;
}

export interface CredentialEvidence {
  /** Index of the credential on the account (0 created the account). */
  readonly index: number;
  readonly type: 'initial' | 'normal';
  /** Credential registration id (for an initial credential, its `regId`), lowercase hex. */
  readonly credId: string;
  readonly ipIdentity: number;
  /** `YYYYMM` strings as recorded in the credential policy. */
  readonly policy: { readonly createdAt: string; readonly validTo: string };
  /** Anonymity revocation threshold; `null` for initial credentials, which carry no AR data. */
  readonly revocationThreshold: number | null;
  /** Encrypted `IdCredPub` shares, ordered by AR identity; empty for initial credentials. */
  readonly arData: readonly ArShare[];
}

export interface AccountEvidence {
  readonly address: string;
  readonly accountIndex: bigint;
  readonly accountThreshold: number;
  /** True when credential 0 is an initial credential (the account was created by the IdP). */
  readonly isInitialAccount: boolean;
  /** Ordered by credential index. */
  readonly credentials: readonly CredentialEvidence[];
}

const YM_RE = /^([0-9]{4})(0[1-9]|1[0-2])$/;
const CRED_ID_RE = /^[0-9a-f]{96}$/;
const HEX_RE = /^(?:[0-9a-f]{2})+$/;

function fail(msg: string): never {
  throw new RegistryParseError(`getAccountInfo: ${msg}`);
}

function checkYm(v: unknown, what: string): string {
  if (typeof v !== 'string' || !YM_RE.test(v)) fail(`${what} is not YYYYMM: ${String(v)}`);
  return v;
}

function checkNat(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) fail(`${what} is not a natural number`);
  return v;
}

/** Extract credential evidence from a web-sdk `AccountInfo`. Fails closed on anything unexpected. */
export function accountEvidenceFromInfo(info: AccountInfo): AccountEvidence {
  const credentials: CredentialEvidence[] = [];
  for (const [key, versioned] of Object.entries(info.accountCredentials)) {
    if (!/^(?:0|[1-9][0-9]*)$/.test(key)) fail(`bad credential index ${key}`);
    const index = Number(key);
    const cred = versioned.value;
    const c = cred.contents;
    const policy = {
      createdAt: checkYm(c.policy.createdAt, `credential ${index} createdAt`),
      validTo: checkYm(c.policy.validTo, `credential ${index} validTo`),
    };
    const ipIdentity = checkNat(c.ipIdentity, `credential ${index} ipIdentity`);
    if (cred.type === 'initial') {
      const credId = String(cred.contents.regId).toLowerCase();
      if (!CRED_ID_RE.test(credId)) fail(`credential ${index} regId is not 48 bytes of hex`);
      credentials.push({ index, type: 'initial', credId, ipIdentity, policy, revocationThreshold: null, arData: [] });
    } else if (cred.type === 'normal') {
      const n = cred.contents;
      const credId = String(n.credId).toLowerCase();
      if (!CRED_ID_RE.test(credId)) fail(`credential ${index} credId is not 48 bytes of hex`);
      const revocationThreshold = checkNat(n.revocationThreshold, `credential ${index} revocationThreshold`);
      const arData: ArShare[] = [];
      for (const [ar, share] of Object.entries(n.arData)) {
        if (!/^[1-9][0-9]*$/.test(ar)) fail(`credential ${index} has a bad AR identity ${ar}`);
        const enc = String(share.encIdCredPubShare).toLowerCase();
        if (!HEX_RE.test(enc)) fail(`credential ${index} AR ${ar} share is not hex`);
        arData.push({ arIdentity: Number(ar), encIdCredPubShare: enc });
      }
      arData.sort((a, b) => a.arIdentity - b.arIdentity);
      if (revocationThreshold < 1 || revocationThreshold > arData.length) {
        fail(`credential ${index} revocation threshold ${revocationThreshold} does not fit ${arData.length} ARs`);
      }
      credentials.push({ index, type: 'normal', credId, ipIdentity, policy, revocationThreshold, arData });
    } else {
      fail(`credential ${index} has unknown type`);
    }
  }
  credentials.sort((a, b) => a.index - b.index);
  const first = credentials[0];
  if (!first || first.index !== 0) fail('account has no credential 0');
  return {
    address: AccountAddress.toBase58(info.accountAddress),
    accountIndex: info.accountIndex,
    accountThreshold: info.accountThreshold,
    isInitialAccount: first.type === 'initial',
    credentials,
  };
}

/** True when `credId` (hex, any case) is one of the account's current credentials. */
export function hasCredential(evidence: AccountEvidence, credId: string): boolean {
  const id = credId.toLowerCase();
  return evidence.credentials.some((c) => c.credId === id);
}

/**
 * The UTC instants bounding a `YYYYMM` policy month: `start` is its first millisecond and
 * `endExclusive` the first millisecond of the next month. A credential with `validTo = YYYYMM` is
 * valid through the whole of that month.
 */
export function yearMonthBounds(ym: string): { start: number; endExclusive: number } {
  const m = YM_RE.exec(ym);
  if (!m) throw new RegistryParseError(`not a YYYYMM value: ${ym}`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  return { start: Date.UTC(year, month - 1, 1), endExclusive: Date.UTC(year, month, 1) };
}

/** True when every credential's policy is still valid at `atMs` (and was created at or before it). */
export function allCredentialsValidAt(evidence: AccountEvidence, atMs: number): boolean {
  return evidence.credentials.every((c) => {
    const created = yearMonthBounds(c.policy.createdAt);
    const valid = yearMonthBounds(c.policy.validTo);
    return created.start <= atMs && atMs < valid.endExclusive;
  });
}
