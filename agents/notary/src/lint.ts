/**
 * The deterministic card lint. Three modes:
 *
 * - `card`: an inline card on its own. Rules that need the registry record are skipped.
 * - `token`: the registered agent: its CIS-8004 record and the card fetched (SSRF-safe) from its
 *   agent_uri. The badge rules are @opentab/registry's `evaluateBadge`, the same checks as the local
 *   badge recomputation (which mirrors the hosted check-badge).
 * - `draft`: an inline card checked against a token's record; only `card.hash` is skipped, since a
 *   draft is hashed after it is hosted.
 *
 * Card content is untrusted: it is size-capped before decoding and never evaluated.
 *
 * `card.signature` (spec §2.12) reports a card as signed, unsigned, unverifiable (signed only by
 * keys outside CIS-8, which Notary cannot check) or invalid. Whether a signing key is bound to the
 * agent's owner is read by the caller (`resolveSubject` reads CIS-8 until one signer's binding
 * stands, for at most a few keys) and passed in `signers`, so the lint stays pure. The owner is the
 * registry's in token and draft modes, and the badge's `owner.account` claim for an inline card.
 */
import { createHash } from 'node:crypto';
import { AgentCardSchema, BADGE_EXTENSION_URI, BadgeParamsSchema, CCD_TAB_EXTENSION_URI, MAX_CARD_BYTES } from '@opentab/agent-kit';
import {
  acceptedVerifyUrls,
  agentBadge,
  type AgentView,
  type CardFetch,
  cardSignatureVerdict,
  checkCardSignatures,
  CIS8,
  CIS8004,
  contractCaip,
  evaluateBadge,
  type ForeignCardEntry,
  parseAgentBadge,
  parseCaip10Account,
  type SignerRegistration,
  TESTNET_CAIP2,
} from '@opentab/registry';
import { RULE_IDS, RULES, type RuleId, type RuleResult, type RuleStatus } from './rules.js';
import { cardUrls, urlProblems } from './urls.js';

export type LintMode = 'card' | 'token' | 'draft';

export interface LintReport {
  /** True when no `error` rule failed. */
  readonly pass: boolean;
  readonly mode: LintMode;
  readonly token: string | null;
  /** The linted bytes, when there were any. */
  readonly card: { readonly sha256: string; readonly size: number } | null;
  /**
   * The card's signature (`card.signature`): `signed` (one verifies with a key CIS-8 binds to the
   * owner), `unsigned`, `unverifiable` (every signature names a key outside CIS-8: not checked),
   * `invalid`, or `unchecked` (one verifies over the card, but its key's binding was not checked: no
   * owner known, or CIS-8 not read). Null without a readable card.
   */
  readonly signature: 'signed' | 'unsigned' | 'unverifiable' | 'invalid' | 'unchecked' | null;
  /** Failed `error` rules. */
  readonly failed: readonly RuleId[];
  /** Failed `warn` rules. */
  readonly warnings: readonly RuleId[];
  /** Every rule, in catalogue order. */
  readonly results: readonly RuleResult[];
}

export interface LintSubject {
  /** The card bytes, or null when none could be obtained. */
  readonly bytes: Uint8Array | null;
  readonly mode: LintMode;
  /** Token and registry mode: the agent's id and its record (null when not found). */
  readonly token?: bigint;
  readonly agent?: AgentView | null;
  /** Why the card could not be obtained (token mode). */
  readonly fetchError?: string;
  /**
   * What CIS-8 `ownerOfKey` answered, by kid, for the keys read (`readCardSigners`: in entry order,
   * until a binding stands); absent when CIS-8 was not read.
   */
  readonly signers?: ReadonlyMap<string, SignerRegistration | null>;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
const LEGACY_KEYS = ['url', 'preferredTransport', 'protocolVersion', 'additionalInterfaces', 'supportsAuthenticatedExtendedCard'];
const SNAKE_KEYS = ['default_input_modes', 'default_output_modes', 'supported_interfaces', 'documentation_url', 'icon_url'];
const BINDINGS = new Set(['JSONRPC', 'HTTP+JSON', 'GRPC']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const sha256Hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

class Results {
  readonly #map = new Map<RuleId, RuleResult>();

  set(id: RuleId, status: RuleStatus, message: string, paths?: readonly string[]): void {
    this.#map.set(id, { id, status, severity: RULES[id].severity, message, ...(paths === undefined || paths.length === 0 ? {} : { paths: paths.slice(0, 32) }) });
  }

  check(id: RuleId, ok: boolean, failMessage: string, paths?: readonly string[]): void {
    this.set(id, ok ? 'pass' : 'fail', ok ? 'ok' : failMessage, ok ? undefined : paths);
  }

  skip(ids: readonly RuleId[], why: string): void {
    for (const id of ids) if (!this.#map.has(id)) this.set(id, 'skip', why);
  }

  list(): RuleResult[] {
    return RULE_IDS.map((id) => this.#map.get(id) ?? { id, status: 'skip', severity: RULES[id].severity, message: 'not applicable' });
  }
}

const BADGE_RULES: readonly RuleId[] = ['badge.embedding', 'badge.well_formed', 'badge.token_address', 'badge.owner', 'badge.contracts', 'badge.verify', 'badge.verify_url', 'badge.agent_wallet'];
const CARD_RULES: readonly RuleId[] = [
  'card.size',
  'card.json',
  'card.hash',
  'a2a.schema',
  'a2a.interfaces',
  'a2a.legacy_fields',
  'a2a.skills',
  'url.valid',
  'url.https',
  'url.credentials',
  'url.public_host',
  'badge.present',
  ...BADGE_RULES,
  'ccdtab.params',
  'card.signature',
];

/** The badge extension (or legacy block) of a parsed card. */
function badgeOf(card: Record<string, unknown>): { embedding: 'extension' | 'legacy' | 'none'; params: Record<string, unknown> | null; conformant: boolean; index: number } {
  const caps = card['capabilities'];
  const exts = isRecord(caps) && Array.isArray(caps['extensions']) ? caps['extensions'] : [];
  const index = exts.findIndex((e) => isRecord(e) && e['uri'] === BADGE_EXTENSION_URI);
  if (index >= 0) {
    const ext = exts[index] as Record<string, unknown>;
    const params = isRecord(ext['params']) ? ext['params'] : null;
    return { embedding: 'extension', params, conformant: params !== null && (ext['required'] === undefined || typeof ext['required'] === 'boolean'), index };
  }
  if (isRecord(card['concordium'])) return { embedding: 'legacy', params: card['concordium'], conformant: false, index: -1 };
  return { embedding: 'none', params: null, conformant: false, index: -1 };
}

/** Rules about the card alone (schema, interfaces, URLs, extensions). */
function cardRules(r: Results, card: Record<string, unknown>): void {
  const exts = isRecord(card['capabilities']) && Array.isArray(card['capabilities']['extensions']) ? card['capabilities']['extensions'] : [];
  const uriAt = (i: unknown): unknown => (typeof i === 'number' && isRecord(exts[i]) ? exts[i]['uri'] : undefined);
  const parsed = AgentCardSchema.safeParse(card);
  const schema: string[] = [];
  const badge: string[] = [];
  const ccdTab: string[] = [];
  for (const issue of parsed.success ? [] : parsed.error.issues) {
    const p = issue.path.map(String);
    const text = `${p.join('.') || '(root)'}: ${issue.message}`;
    const inParams = p[0] === 'capabilities' && p[1] === 'extensions' && p[3] === 'params';
    const uri = inParams ? uriAt(issue.path[2]) : undefined;
    if (uri === BADGE_EXTENSION_URI) badge.push(text);
    else if (uri === CCD_TAB_EXTENSION_URI) ccdTab.push(text);
    else schema.push(text);
  }
  r.check('a2a.schema', schema.length === 0, `not an A2A v1.0 AgentCard: ${schema.slice(0, 5).join('; ')}`, schema.slice(0, 32));
  if (exts.some((e) => isRecord(e) && e['uri'] === CCD_TAB_EXTENSION_URI)) r.check('ccdtab.params', ccdTab.length === 0, `the ccd-tab/v1 extension is malformed: ${ccdTab.slice(0, 3).join('; ')}`);
  else r.set('ccdtab.params', 'skip', 'no ccd-tab/v1 extension');

  const ifaces = Array.isArray(card['supportedInterfaces']) ? card['supportedInterfaces'] : [];
  const v1 = ifaces.some(
    (i) => isRecord(i) && typeof i['protocolBinding'] === 'string' && BINDINGS.has(i['protocolBinding']) && typeof i['protocolVersion'] === 'string' && /^1\.\d+(\.\d+)?$/.test(i['protocolVersion']),
  );
  r.check('a2a.interfaces', v1, 'no supportedInterfaces entry speaks A2A 1.x over JSONRPC, HTTP+JSON or GRPC', ['supportedInterfaces']);
  const legacy = [...LEGACY_KEYS, ...SNAKE_KEYS].filter((k) => k in card);
  r.check('a2a.legacy_fields', legacy.length === 0, `A2A v0.3 fields present: ${legacy.join(', ')}`, legacy);
  r.check('a2a.skills', Array.isArray(card['skills']) && card['skills'].length > 0, 'the card lists no skills', ['skills']);

  const urls = cardUrls(card);
  const by = (problem: string) => urls.filter((u) => urlProblems(u.url).includes(problem as never)).map((u) => u.path);
  const invalid = by('invalid');
  r.check('url.valid', invalid.length === 0, 'some URL fields are not absolute URLs', invalid);
  const http = by('not_https');
  r.check('url.https', http.length === 0, 'some URLs are not https', http);
  const creds = by('credentials');
  r.check('url.credentials', creds.length === 0, 'some URLs carry a user name or password', creds);
  const hosts = [...by('ip_literal'), ...by('private_host')];
  r.check('url.public_host', hosts.length === 0, 'some URLs name an IP address or a private host', hosts);

  const b = badgeOf(card);
  r.check('badge.present', b.embedding !== 'none', 'the card has no Concordium badge', ['capabilities.extensions']);
  if (b.embedding === 'none') r.skip(BADGE_RULES, 'no badge');
  if (b.embedding !== 'none') {
    r.check('badge.embedding', b.embedding === 'extension', 'the badge uses the legacy top-level `concordium` block', ['concordium']);
    const shape = BadgeParamsSchema.safeParse(b.params);
    const missingWallet = b.params !== null && b.params['agentWallet'] === undefined;
    r.check('badge.well_formed', shape.success && badge.length === 0 && b.conformant && !missingWallet, 'the badge block is malformed or incomplete', [`capabilities.extensions.${b.index}.params`]);
  }
}

/** Badge rules for an inline card without a registry record. */
function cardOnlyBadgeRules(r: Results, card: Record<string, unknown>): void {
  const b = badgeOf(card);
  if (b.params === null) return r.skip(BADGE_RULES, 'no badge block');
  const p = b.params;
  const at = `capabilities.extensions.${b.index}.params`;
  const prefix = `${TESTNET_CAIP2}/cis-2:`;
  let tokenId: bigint | null = null;
  if (typeof p['tokenAddress'] === 'string' && p['tokenAddress'].startsWith(prefix)) {
    try {
      tokenId = parseAgentBadge(p['tokenAddress'].slice(prefix.length));
    } catch {
      tokenId = null;
    }
  }
  r.check('badge.token_address', tokenId !== null, 'tokenAddress is not a testnet CIS-8004 agent', [`${at}.tokenAddress`]);
  const contracts = p['contracts'];
  r.check(
    'badge.contracts',
    isRecord(contracts) && contracts['cis8004'] === contractCaip(CIS8004.address, TESTNET_CAIP2) && contracts['cis8'] === contractCaip(CIS8.address, TESTNET_CAIP2),
    'contracts do not name the testnet registries',
    [`${at}.contracts`],
  );
  const verification = p['verification'];
  r.check('badge.verify', typeof p['verify'] === 'string' && p['verify'].length > 0 && isRecord(verification), 'the verify text or the verification block is missing', [`${at}.verify`]);
  if (tokenId === null) r.set('badge.verify_url', 'skip', 'needs a valid tokenAddress');
  else r.check('badge.verify_url', isRecord(verification) && typeof verification['verifyUrl'] === 'string' && acceptedVerifyUrls(agentBadge(tokenId)).has(verification['verifyUrl']), 'verifyUrl is not the hosted check-badge URL of this badge', [`${at}.verification.verifyUrl`]);
  const owner = isRecord(p['owner']) ? parseCaip10Account(p['owner']['account']) : null;
  if (owner === null) r.set('badge.owner', 'fail', 'owner.account is not a testnet CAIP-10 account', [`${at}.owner.account`]);
  else r.set('badge.owner', 'skip', 'compared with the registry when linted by token');
  if (parseCaip10Account(p['agentWallet']) === null) r.set('badge.agent_wallet', 'fail', 'agentWallet is missing or not a testnet CAIP-10 account', [`${at}.agentWallet`]);
  else r.set('badge.agent_wallet', 'skip', 'compared with the registry when linted by token');
}

/** Registry and badge rules against the agent's record (`evaluateBadge`). */
function registryRules(r: Results, s: LintSubject, card: Record<string, unknown> | null): void {
  const agent = s.agent ?? null;
  r.check('registry.agent', agent !== null && agent.status === 'Active', agent === null ? 'no such agent in the CIS-8004 registry' : 'the agent is revoked');
  if (agent === null) return;
  const uri = agent.agentUri;
  const uriOk = uri !== null && uri.length > 0 && (uri.startsWith('data:') || urlProblems(uri).length === 0);
  r.check('registry.agent_uri', uriOk, uri === null ? 'the agent has no agent_uri' : 'agent_uri is not https on a public host, nor a data: URI');
  r.check('registry.wallet', agent.agentWallet !== null && agent.agentWallet !== agent.ownerAccount, agent.agentWallet === null ? 'the registry has no agentWallet' : 'the agentWallet is the owner account');
  if (s.bytes === null || card === null) return;
  const fetch: CardFetch = { ok: true, uri: uri ?? 'inline', body: s.bytes };
  const v = evaluateBadge(s.token ?? agent.tokenId, agent, fetch);
  if (s.mode === 'draft') r.set('card.hash', 'skip', 'a draft is hashed after it is hosted');
  else r.check('card.hash', v.checks.hash_matches_on_chain, 'the card bytes do not hash to the on-chain metadata_hash');
  if (!v.checks.badge_present) return;
  const c = v.checks;
  r.check('badge.token_address', c.token_address_matches, 'tokenAddress does not name this agent');
  r.check('badge.owner', c.owner_matches, 'owner.account is not the on-chain owner');
  r.check('badge.contracts', c.contracts_match, 'contracts do not name the testnet registries');
  r.check('badge.verify', c.verify_present && c.verification_present, 'the verify text or the verification block is missing');
  r.check('badge.verify_url', c.verify_url_matches, 'verifyUrl is not the hosted check-badge URL of this badge');
  r.check('badge.agent_wallet', c.wallet_matches, 'agentWallet is not the registry agentWallet');
}

const shortKey = (hex: string): string => `${hex.slice(0, 8)}…`;

/** The account a card's signer must be bound to: the registry's owner, else the badge's claim. */
export function signerOwner(s: Pick<LintSubject, 'mode' | 'agent'>, card: Record<string, unknown>): string | null {
  if (s.mode !== 'card' && s.agent !== undefined && s.agent !== null) return s.agent.ownerAccount;
  const p = badgeOf(card).params;
  return p !== null && isRecord(p['owner']) ? parseCaip10Account(p['owner']['account']) : null;
}

/** `card.signature` (module comment); returns the report's `signature`. */
function signatureRule(r: Results, s: LintSubject, card: Record<string, unknown>): Exclude<LintReport['signature'], null> {
  const scan = checkCardSignatures(card);
  if (scan.status === 'unsigned') {
    r.set('card.signature', 'skip', 'unsigned: the card carries no signatures (A2A makes them optional)');
    return 'unsigned';
  }
  const foreignText = (fs: readonly ForeignCardEntry[]): string => fs.map((f) => `signature ${f.index}: ${f.alg ?? 'no alg'}, kid ${f.kid ?? 'none'}`).join('; ');
  if (scan.status === 'unverifiable') {
    r.set('card.signature', 'skip', `unverifiable: every signature names a key outside CIS-8, which Notary does not check (${foreignText(scan.foreign)})`);
    return 'unverifiable';
  }
  const listed = (ps: readonly { index: number; code: string }[]): string => ps.map((p) => `${p.index < 0 ? 'signatures' : `signature ${p.index}`}: ${p.code}`).join('; ');
  const first = scan.verified[0];
  if (first === undefined) {
    r.set('card.signature', 'fail', `no signature verifies: ${listed(scan.problems)}`, ['signatures']);
    return 'invalid';
  }
  const owner = signerOwner(s, card);
  if (owner === null || s.signers === undefined) {
    const why = owner === null ? 'no owner is known (lint by token, or give the card its badge)' : 'CIS-8 was not read';
    r.set('card.signature', 'skip', `signature ${first.index} verifies over the card, but its key's CIS-8 binding is not checked: ${why}`);
    return 'unchecked';
  }
  const signers = s.signers;
  const v = cardSignatureVerdict(scan, owner, (e) => signers.get(e.kid));
  if (v.status === 'valid') {
    const key = v.signer.ref.keyId;
    // An inline card's owner is the one its badge claims; only lint by token reads it from the registry.
    const bound = s.mode === 'card' ? 'bound Active in CIS-8 to the owner the badge claims (lint by token to check that owner)' : 'bound Active to the owner in CIS-8';
    // The signature covers the A2A members only (spec §2.12); the others are pinned by metadata_hash alone.
    const outside = v.unsignedMembers.length === 0 ? '' : `; not covered by the signature: ${v.unsignedMembers.join(', ')} (outside A2A v1.0)`;
    r.set('card.signature', 'pass', `signed: EdDSA by ${key.namespace} key ${shortKey(Buffer.from(key.publicKey).toString('hex'))}, ${bound}${outside}`);
    return 'signed';
  }
  r.set('card.signature', 'fail', `no signature stands: ${v.status === 'invalid' ? listed(v.problems) : v.status}`, ['signatures']);
  return 'invalid';
}

/** Lints one subject. Pure: the caller resolves the registry record, the card bytes and the signers' CIS-8 bindings. */
export function lintSubject(s: LintSubject): LintReport {
  const r = new Results();
  const tokenMode = s.mode !== 'card';
  if (s.mode === 'token') r.check('card.fetched', s.bytes !== null, `the card could not be fetched: ${s.fetchError ?? 'unknown error'}`);
  else r.set('card.fetched', 'skip', 'inline card');
  let card: Record<string, unknown> | null = null;
  if (s.bytes !== null) {
    r.check('card.size', s.bytes.length <= MAX_CARD_BYTES, `the card is ${s.bytes.length} bytes, over ${MAX_CARD_BYTES}`);
    if (s.bytes.length <= MAX_CARD_BYTES) {
      try {
        const json: unknown = JSON.parse(UTF8.decode(s.bytes));
        if (isRecord(json)) card = json;
      } catch {
        card = null;
      }
      r.check('card.json', card !== null, 'the card is not a UTF-8 JSON object');
    }
  }
  if (card !== null) cardRules(r, card);
  const signature = card === null ? null : signatureRule(r, s, card);
  if (tokenMode) registryRules(r, s, card);
  else r.skip(['registry.agent', 'registry.agent_uri', 'registry.wallet', 'card.hash'], 'lint by token to check the registry record');
  if (card !== null && (!tokenMode || s.agent === null || s.agent === undefined)) cardOnlyBadgeRules(r, card);
  r.skip(CARD_RULES, s.bytes === null ? 'no card' : 'the card is not readable JSON');
  const results = r.list();
  const failedBy = (sev: 'error' | 'warn') => results.filter((x) => x.status === 'fail' && x.severity === sev).map((x) => x.id);
  const failed = failedBy('error');
  return {
    pass: failed.length === 0,
    mode: s.mode,
    token: s.token === undefined ? null : s.token.toString(),
    card: s.bytes === null ? null : { sha256: sha256Hex(s.bytes), size: s.bytes.length },
    signature,
    failed,
    warnings: failedBy('warn'),
    results,
  };
}
