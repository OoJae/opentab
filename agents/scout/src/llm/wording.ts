/**
 * A deterministic wording check on model-written report prose. The report speaks about readiness
 * and payment standing on testnet; prose that drifts into ratings, guarantees or endorsements is
 * dropped and replaced with a fixed sentence rather than published.
 */

const RULES: readonly { readonly re: RegExp; readonly why: string }[] = [
  { re: /\bcredit\s*(score|rating)s?\b/i, why: 'credit rating language' },
  { re: /\bcredit-?worth(y|iness)\b/i, why: 'creditworthiness language' },
  { re: /\btrustworthy\b|\btrustless\b/i, why: 'trust claims' },
  { re: /\bguarantee(d|s)?\b/i, why: 'guarantees' },
  { re: /\brisk[- ]free\b/i, why: 'risk-free claims' },
  { re: /\bsybil[- ]proof\b|\bunique human\b|\bone person,? one account\b/i, why: 'uniqueness claims' },
  { re: /\bkyc'?d\b|\bverified humans?\b/i, why: 'identity claims' },
  { re: /\bendorsed\b|\bapproved by\b|\bofficial(ly)?\b|\bpartnered with\b|\bcertified\b/i, why: 'endorsement claims' },
  { re: /\bzero fees?\b|\bfee-?free\b/i, why: 'fee claims' },
  { re: /\bsafe to (use|pay|trust)\b/i, why: 'safety claims' },
  { re: /<[a-z!/][^>]*>/i, why: 'markup' },
];

/** The rule a text breaks, or null when it passes. */
export function wordingProblem(text: string): string | null {
  for (const r of RULES) if (r.re.test(text)) return r.why;
  return null;
}
