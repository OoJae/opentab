/**
 * A deterministic wording check on model-written report prose. The report speaks about readiness
 * and payment standing on testnet; prose that drifts into ratings, guarantees or endorsements is
 * dropped and replaced with a fixed sentence rather than published.
 */
import { isAccountAddress } from '@opentab/codec';

/**
 * What the run does not measure: whether cards, seller answers or lint output tried to inject
 * instructions, attack or deceive. Prose may not claim any of it was absent.
 */
const UNMEASURED = String.raw`(?:inject\w*|prompt[- ]?injections?|manipulat\w*|tamper\w*|attack\w*|malicious\w*|malware|abuse\w*|fraud\w*|exploit\w*|phishing|hostile|deceptive|scams?)`;
/** Verbs of finding. */
const FINDING = String.raw`(?:find|found|detect\w*|see|seen|saw|observe\w*|identif\w*|spot\w*|discover\w*|uncover\w*|encounter\w*|notice\w*)`;
/** Words of regulation (a readiness report on testnet claims none of it). */
const REGULATION = String.raw`(?:gdpr|mica|ccpa|psd2|aml|regulat\w*|statutory|legal\s+requirements?)`;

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
  { re: /\bcomplian(?:t|ce)\b/i, why: 'compliance claims' },
  {
    re: new RegExp(String.raw`\b${REGULATION}\b|\b(?:gdpr|mica|audit|legal|enterprise|production)[- ]ready\b|\bmeets?\s+(?:all\s+|the\s+|every\s+)?(?:\w+\s+){0,3}(?:requirements|standards?|obligations)\b`, 'i'),
    why: 'compliance claims',
  },
  {
    re: /\b(?:world'?s|industry'?s?|the very)\s+first\b|\bfirst[- ]ever\b|\bfirst[- ]of[- ]its[- ]kind\b|\bindustry[- ]first\b|\b(?:is|are|was|were|be|being|as)\s+the\s+first\b|\bthe\s+first\s+(?:credit|protocol|system|platform|registry|marketplace|network|service|implementation|buyer|agent)\b/i,
    why: 'claims of being first',
  },
  {
    re: /\b(?:un)?lock(?:s|ed|ing)?\b|\bescrow\w*|\b(?:funds?|ccd|collateral|deposits?)\b[^.;:!?]{0,30}?\b(?:held|frozen|set\s+aside)\b|\bheld\s+in\s+(?:reserve|trust|custody)\b/i,
    why: 'locking claims (a tab is credit; nothing is locked)',
  },
  // The facts count what was found, never what was not: an absence (no injected instructions, no
  // attacks) was not measured, so prose may not claim one.
  // "None of the 1,273 agents were found ..." is a counted fact: a number right after "none of the"
  // lets it through.
  {
    re: /\b(?:no|none(?!\s+of\s+(?:the\s+)?[0-9])|nothing|not\s+any|zero)\b[^.;:!?]{0,80}?\b(?:was|were|is|are|has\s+been|have\s+been|been)\s+(?:found|detected|observed|identified|seen|spotted|discovered|uncovered|present)\b|\b(?:found|detected|observed|identified|saw|discovered|uncovered)\s+(?:no|none|nothing)\b|\bno\s+(?:signs?|evidence|traces?|indications?)\s+of\s+(?:prompt\s+)?(?:injection|injected|manipulation|tampering|attacks?|abuse|fraud|malicious)/i,
    why: 'absence claims (the facts do not measure what was not found)',
  },
  // Absences of what the run does not measure, however they are put: "did not find any injected
  // instructions", "contained no injected instructions", "free of injected instructions", "no
  // prompt-injection attempts appeared".
  {
    re: new RegExp(
      [
        String.raw`\b(?:no|zero|none|nothing|not\s+(?:a\s+single|any)|free\s+(?:of|from)|clean\s+of|without\s+any)\b[^.;:!?]{0,60}?\b${UNMEASURED}`,
        String.raw`\b(?:did|does|do|could|can|has|have|had|was|were)\s*(?:not|n't)\s+(?:\w+\s+){0,2}?${FINDING}\b[^.;:!?]{0,60}?(?:\b(?:any|anything)\b|\b${UNMEASURED})`,
        String.raw`\b(?:free|clean)\s+(?:of|from)\s+(?:any|all)\b`,
      ].join('|'),
      'i',
    ),
    why: 'absence claims (the facts do not measure what was not found)',
  },
  // Whether the tab has settled is not in the report's facts: its settlement runs on its own
  // schedule, and may finish before or after the report is written. Describing how a tab settles
  // ("settles at the end of its cycle") is fine; saying it has or has not settled is not.
  { re: /\b(?:un)?settled\b/i, why: 'settlement status claims (the report does not know whether its tab has settled)' },
  { re: /<[a-z!/][^>]*>/i, why: 'markup' },
];

/** The rule a text breaks, or null when it passes. */
export function wordingProblem(text: string): string | null {
  for (const r of RULES) if (r.re.test(text)) return r.why;
  return null;
}

export const LINK_REMOVED = '[link removed]';
export const ADDRESS_REMOVED = '[address removed]';

/** Characters a host name label is written with (letters, digits, marks, `_`, `-`). */
const L = String.raw`[\p{L}\p{N}\p{M}_-]`;
/** Characters a URL runs on with, up to white space, quotes or markup. */
const TAIL = String.raw`[^\s<>"'\x60]*`;
/** Characters a URL scheme is written with. */
const SCHEME = '[a-z0-9+.-]';
/**
 * A pattern's match, and in its named group `keep` (when it took part) the text the match starts
 * with that is not part of the link: it stays in the output.
 */
const PATTERNS: readonly { readonly re: RegExp; readonly marker: string }[] = [
  // URLs of any scheme (`hxxps://` included), and the schemes that need no `//`. The scheme is the
  // run of scheme characters before `://`, from its first word start (`\b[a-z]`). Trying that at
  // every word start rescans the run each time, quadratic in its length when no `://` follows
  // (`a-b.c+a-b.c+…`), so a match starts only where a run starts, after one look ahead for its
  // `://`, and `keep` holds the run's characters before the scheme. It removes what
  // `\b[a-z][a-z0-9+.-]*:\/\/…` removes.
  {
    re: new RegExp(
      String.raw`(?<!${SCHEME})(?=${SCHEME}*:\/\/)(?<keep>${SCHEME}*?)\b[a-z]${SCHEME}*:\/\/${TAIL}|\b(?:mailto|javascript|vbscript|data|file|tel|sms):[^\s<>"'\x60]+`,
      'giu',
    ),
    marker: LINK_REMOVED,
  },
  // CAIP-10 account ids (`ccd:<genesis>:<address>`, `eip155:1:0x…`).
  { re: /\b[a-z][a-z0-9-]{2,7}:[A-Za-z0-9-]{1,32}:[A-Za-z0-9]{20,}\b/g, marker: ADDRESS_REMOVED },
  // E-mail addresses and dotted host names whose last label is a word (a TLD shape), with any port and path.
  {
    re: new RegExp(String.raw`(?:(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@)?(?<![\p{L}\p{N}\p{M}_.-])(?:${L}+\.)+(?:\p{L}[\p{L}\p{M}]+|xn--[a-z0-9-]+)(?!${L}|\.[\p{L}\p{N}])(?::[0-9]{1,5})?(?:[/?#]${TAIL})?`, 'giu'),
    marker: LINK_REMOVED,
  },
  // IPv4 addresses, with any port and path.
  { re: new RegExp(String.raw`(?<![\p{N}.])(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?![\p{N}]|\.[0-9])(?::[0-9]{1,5})?(?:[/?#]${TAIL})?`, 'gu'), marker: LINK_REMOVED },
  // Hex identifiers of 32 digits or more (EVM addresses, hashes, keys).
  { re: /(?<![\p{L}\p{N}])(?:0x)?[0-9a-f]{32,}(?![\p{L}\p{N}])/giu, marker: ADDRESS_REMOVED },
];
/** Base58 runs (no `0`, `O`, `I`, `l`): account addresses and their parts. */
const BASE58_RE = /(?<![\p{L}\p{N}])[1-9A-HJ-NP-Za-km-z]{20,}(?![\p{L}\p{N}])/gu;

/** Where in {@link PATTERNS} addresses written in groups are removed: after URLs and CAIP-10 ids. */
const GROUPED_AFTER = 2;
/** Base58 groups with one to three separators between them: where an address written in groups hides (a match starts at a group's start, so it stays linear). */
const GROUPED_RE = /(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]+(?:[\s\p{Pd}.,/_:;|]{1,3}[1-9A-HJ-NP-Za-km-z]+)+/gu;
const BASE58_GROUP_RE = /[1-9A-HJ-NP-Za-km-z]+/g;
/** A Concordium account address: 50 Base58 characters, the first `3`, `4` or `5` (version byte 1). */
const ACCOUNT_LENGTH = 50;

/**
 * Replaces the groups that spell an account address once joined (`3NhMt EpNig …`, `…-…`; its
 * Base58Check checksum verified, so ordinary words never match) with {@link ADDRESS_REMOVED}.
 */
function removeGroupedAccounts(text: string): { readonly text: string; readonly removed: number } {
  let removed = 0;
  const out = text.replace(GROUPED_RE, (run) => {
    const groups = [...run.matchAll(BASE58_GROUP_RE)].map((g) => ({ start: g.index, end: g.index + g[0].length, text: g[0] }));
    const groupOf: number[] = [];
    for (const [gi, g] of groups.entries()) for (let k = 0; k < g.text.length; k++) groupOf.push(gi);
    const joined = groups.map((g) => g.text).join('');
    const hit = new Array<boolean>(groups.length).fill(false);
    for (let i = 0; i + ACCOUNT_LENGTH <= joined.length; i++) {
      const c = joined.charAt(i);
      if ((c !== '3' && c !== '4' && c !== '5') || !isAccountAddress(joined.slice(i, i + ACCOUNT_LENGTH))) continue;
      for (let g = groupOf[i] as number; g <= (groupOf[i + ACCOUNT_LENGTH - 1] as number); g++) hit[g] = true;
      i += ACCOUNT_LENGTH - 1;
    }
    let result = '';
    let pos = 0;
    for (let g = 0; g < groups.length; g++) {
      if (hit[g] !== true) continue;
      let last = g;
      while (hit[last + 1] === true) last++;
      result += run.slice(pos, (groups[g] as { start: number }).start) + ADDRESS_REMOVED;
      pos = (groups[last] as { end: number }).end;
      removed += 1;
      g = last;
    }
    return result + run.slice(pos);
  });
  return { text: out, removed };
}

/** The `keep` group of a match (see {@link PATTERNS}), from the replacer's last argument: its named groups, when the pattern has any. */
function keptPrefix(groups: unknown): string {
  if (typeof groups !== 'object' || groups === null) return '';
  const keep = (groups as { readonly keep?: unknown }).keep;
  return typeof keep === 'string' ? keep : '';
}

const OPENERS: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{' };

/** Sentence punctuation that ends a matched link but belongs to the text around it (a closing bracket only when the link did not open it). */
function trailingPunctuation(link: string): string {
  let end = link.length;
  for (;;) {
    const c = link.charAt(end - 1);
    const opener = OPENERS[c];
    const count = (ch: string): number => link.slice(0, end).split(ch).length - 1;
    if (c !== '' && ('.,;:!?'.includes(c) || (opener !== undefined && count(c) > count(opener)))) end -= 1;
    else return link.slice(end);
  }
}

/** Text as a reader sees it: invisible format characters removed, NFKC-folded, ideographic, defanged, worded and spaced-out dots read as dots. */
function asDisplayed(text: string): string {
  return text
    .replace(/\p{Cf}/gu, '')
    .normalize('NFKC')
    .replace(/[。｡]/g, '.')
    .replace(/\s*(?:\[\.\]|\(\.\)|\{\.\}|\[dot\]|\(dot\)|\{dot\})\s*/gi, '.')
    // A dot written as a word or set apart by spaces between two words (`evil dot example`, `evil . example`).
    .replace(/(?<=[\p{L}\p{N}])\s+(?:dot|\.)\s+(?=[\p{L}\p{N}])/giu, '.');
}

/**
 * Removes links and account addresses from model-written text before it is published:
 * URLs of any scheme, e-mail addresses, dotted host names whose last label is a word (`evil.example`,
 * `Node.js` too: over-removal is the safe side), IPv4 addresses, CAIP-10 account ids, hex
 * identifiers of 32 digits or more, Base58 runs of 40 characters or more, or of 20 or more
 * that mix digits and letters (a Concordium address is 50; half of one is still removed), and an
 * account address written in groups (spaces, dashes, dots and the like between them; found by its
 * checksum). Each is replaced with `[link removed]` or `[address removed]`.
 *
 * The text is read as it displays (zero-width and other invisible characters dropped, full-width
 * forms folded, `。`, `[.]`, `(dot)`, ` dot ` and ` . ` read as dots), so those cannot hide a link. Text with nothing
 * to remove is returned exactly as given; otherwise the returned text is the displayed form.
 */
export function redactLinksAndAddresses(text: string): string {
  let out = asDisplayed(text);
  let removed = 0;
  // URLs and CAIP-10 ids go whole first; then addresses written in groups; then the other shapes.
  for (const [i, p] of PATTERNS.entries()) {
    if (i === GROUPED_AFTER) {
      const grouped = removeGroupedAccounts(out);
      out = grouped.text;
      removed += grouped.removed;
    }
    out = out.replace(p.re, (match: string, ...rest: unknown[]) => {
      removed += 1;
      const keep = keptPrefix(rest.at(-1));
      return keep + p.marker + trailingPunctuation(match.slice(keep.length));
    });
  }
  out = out.replace(BASE58_RE, (run) => {
    if (run.length < 40 && !(/[0-9]/.test(run) && /[A-Za-z]/.test(run))) return run;
    removed += 1;
    return ADDRESS_REMOVED;
  });
  return removed === 0 ? text : out;
}
