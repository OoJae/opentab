/**
 * The deterministic part of a repair: field names, the A2A v0.3 → v1.0 upgrade, URLs,
 * supportedInterfaces, required fields and the badge block. No transform changes a host: URLs are
 * upgraded to https and lose credentials, and a URL whose host is unsafe is left for the owner.
 */
import { BADGE_EXTENSION_URI } from '@opentab/agent-kit';
import type { Badge } from '@opentab/onboard';
import { CIS8004, contractCaip, TESTNET_CAIP2 } from '@opentab/registry';
import { cardUrls, urlProblems } from '../urls.js';

export interface TransformResult {
  readonly card: Record<string, unknown>;
  /** What was changed, for the owner. */
  readonly notes: readonly string[];
  /** Problems left for the owner (they would need a host change or a decision). */
  readonly unfixable: readonly string[];
}

const RENAMES: Readonly<Record<string, string>> = {
  default_input_modes: 'defaultInputModes',
  default_output_modes: 'defaultOutputModes',
  supported_interfaces: 'supportedInterfaces',
  documentation_url: 'documentationUrl',
  icon_url: 'iconUrl',
  protocol_binding: 'protocolBinding',
  protocol_version: 'protocolVersion',
  input_modes: 'inputModes',
  output_modes: 'outputModes',
  push_notifications: 'pushNotifications',
  extended_agent_card: 'extendedAgentCard',
  security_schemes: 'securitySchemes',
  security_requirements: 'securityRequirements',
};
const BINDINGS: Readonly<Record<string, string>> = { jsonrpc: 'JSONRPC', 'json-rpc': 'JSONRPC', 'http+json': 'HTTP+JSON', rest: 'HTTP+JSON', grpc: 'GRPC' };
const A2A_VERSION = '1.0';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function rename(o: Record<string, unknown>, where: string, notes: string[]): void {
  for (const [from, to] of Object.entries(RENAMES)) {
    if (from in o && !(to in o)) {
      o[to] = o[from];
      delete o[from];
      notes.push(`${where}${from} renamed to ${to}`);
    }
  }
}

function binding(v: unknown): string {
  return typeof v === 'string' ? (BINDINGS[v.toLowerCase()] ?? v) : 'JSONRPC';
}

/** The A2A v0.3 → v1.0 interface upgrade. */
function upgradeInterfaces(card: Record<string, unknown>, notes: string[]): void {
  const listed = Array.isArray(card['supportedInterfaces']) ? card['supportedInterfaces'].filter(isRecord) : [];
  const ifaces: Record<string, unknown>[] = listed.map((i) => ({ ...i }));
  if (ifaces.length === 0 && typeof card['url'] === 'string') {
    ifaces.push({ url: card['url'], protocolBinding: binding(card['preferredTransport']), protocolVersion: A2A_VERSION });
    notes.push('supportedInterfaces built from the v0.3 url and preferredTransport');
  }
  if (Array.isArray(card['additionalInterfaces']) && listed.length === 0) {
    for (const a of card['additionalInterfaces'].filter(isRecord)) {
      if (typeof a['url'] === 'string') ifaces.push({ url: a['url'], protocolBinding: binding(a['transport']), protocolVersion: A2A_VERSION });
    }
  }
  for (const i of ifaces) {
    rename(i, 'supportedInterfaces: ', notes);
    const b = binding(i['protocolBinding']);
    if (i['protocolBinding'] !== b) {
      i['protocolBinding'] = b;
      notes.push(`protocolBinding set to ${b}`);
    }
    if (typeof i['protocolVersion'] !== 'string' || !/^1\.\d+(\.\d+)?$/.test(i['protocolVersion'])) {
      i['protocolVersion'] = A2A_VERSION;
      notes.push('interface protocolVersion set to 1.0 (the agent must serve A2A 1.0 there)');
    }
  }
  const seen = new Set<string>();
  const unique = ifaces.filter((i) => {
    const k = `${String(i['url'])} ${String(i['protocolBinding'])}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (unique.length > 0) card['supportedInterfaces'] = unique;
  for (const k of ['url', 'preferredTransport', 'additionalInterfaces', 'protocolVersion']) {
    if (k in card) {
      delete card[k];
      notes.push(`v0.3 field ${k} removed`);
    }
  }
  if ('supportsAuthenticatedExtendedCard' in card) {
    const caps = isRecord(card['capabilities']) ? card['capabilities'] : {};
    if (typeof card['supportsAuthenticatedExtendedCard'] === 'boolean' && !('extendedAgentCard' in caps)) caps['extendedAgentCard'] = card['supportsAuthenticatedExtendedCard'];
    card['capabilities'] = caps;
    delete card['supportsAuthenticatedExtendedCard'];
    notes.push('supportsAuthenticatedExtendedCard moved to capabilities.extendedAgentCard');
  }
}

/**
 * https and no credentials, same host, port and path; the original text when nothing needs to
 * change; null when it cannot be parsed.
 */
function fixUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.username === '' && u.password === '') return raw.trim();
  if (u.protocol === 'http:') u.protocol = 'https:';
  u.username = '';
  u.password = '';
  return u.toString();
}

/** Writes `value` at a dotted `path` of `root` (paths come from {@link cardUrls}). */
function setAt(root: Record<string, unknown>, path: string, value: string): void {
  const keys = path.split('.');
  let node: unknown = root;
  for (const k of keys.slice(0, -1)) node = Array.isArray(node) ? node[Number(k)] : isRecord(node) ? node[k] : undefined;
  const last = keys[keys.length - 1] as string;
  if (Array.isArray(node)) node[Number(last)] = value;
  else if (isRecord(node)) node[last] = value;
}

function fixUrls(card: Record<string, unknown>, notes: string[], unfixable: string[]): void {
  for (const { path, url, badge } of cardUrls(card)) {
    if (badge) continue;
    const fixed = fixUrl(url);
    if (fixed === null) {
      unfixable.push(`${path} is not a URL`);
      continue;
    }
    if (fixed !== url) {
      setAt(card, path, fixed);
      notes.push(`${path} upgraded to https without credentials`);
    }
    const problems = urlProblems(fixed);
    if (problems.includes('not_https')) unfixable.push(`${path} is not an http(s) URL`);
    const left = problems.filter((p) => p === 'ip_literal' || p === 'private_host');
    if (left.length > 0) unfixable.push(`${path} names ${left[0] === 'ip_literal' ? 'an IP address' : 'a private host'}; move it to a public https host (Notary never changes hosts)`);
  }
}

function requiredFields(card: Record<string, unknown>, notes: string[], unfixable: string[]): void {
  if (typeof card['name'] !== 'string' || card['name'].length === 0) unfixable.push('the card has no name');
  if (typeof card['version'] !== 'string' || card['version'].length === 0) {
    card['version'] = '1.0.0';
    notes.push('version set to 1.0.0');
  }
  for (const k of ['defaultInputModes', 'defaultOutputModes']) {
    if (!Array.isArray(card[k]) || card[k].length === 0) {
      card[k] = ['application/json'];
      notes.push(`${k} set to ["application/json"]`);
    }
  }
  if (!isRecord(card['capabilities'])) {
    card['capabilities'] = {};
    notes.push('capabilities added');
  } else rename(card['capabilities'], 'capabilities: ', notes);
  if (!Array.isArray(card['skills'])) {
    card['skills'] = [];
    notes.push('skills added (empty)');
  }
  for (const s of (card['skills'] as unknown[]).filter(isRecord)) {
    rename(s, 'skills: ', notes);
    if (!Array.isArray(s['tags'])) {
      s['tags'] = [];
      notes.push(`skill ${String(s['id'])}: tags added`);
    }
    if ((typeof s['name'] !== 'string' || s['name'].length === 0) && typeof s['id'] === 'string') {
      s['name'] = s['id'];
      notes.push(`skill ${s['id']}: name set to its id`);
    }
    if ((typeof s['description'] !== 'string' || s['description'].length === 0) && typeof s['name'] === 'string') {
      s['description'] = s['name'];
      notes.push(`skill ${String(s['id'])}: description set to its name`);
    }
  }
  if ((typeof card['description'] !== 'string' || card['description'].length === 0) && typeof card['name'] === 'string') {
    card['description'] = card['name'];
    notes.push('description set to the name');
  }
}

/** Replaces any badge (extension or legacy block) and the registry's registrations entry. */
function setBadge(card: Record<string, unknown>, badge: Badge, notes: string[]): void {
  if ('concordium' in card) {
    delete card['concordium'];
    notes.push('legacy top-level concordium badge removed');
  }
  const caps = card['capabilities'] as Record<string, unknown>;
  const exts = Array.isArray(caps['extensions']) ? caps['extensions'] : [];
  caps['extensions'] = [...exts.filter((e) => !(isRecord(e) && e['uri'] === BADGE_EXTENSION_URI)), structuredClone(badge.extension)];
  const registry = contractCaip(CIS8004.address, TESTNET_CAIP2);
  const regs = Array.isArray(card['registrations']) ? card['registrations'] : [];
  card['registrations'] = [...regs.filter((r) => !(isRecord(r) && r['agentRegistry'] === registry)), ...structuredClone(badge.registrations)];
  notes.push('Concordium badge block set (agentWallet = the registry agentWallet)');
}

/** Applies every deterministic transform to a copy of `original`. */
export function transformCard(original: Record<string, unknown>, badge: Badge): TransformResult {
  const card = structuredClone(original);
  const notes: string[] = [];
  const unfixable: string[] = [];
  rename(card, '', notes);
  upgradeInterfaces(card, notes);
  fixUrls(card, notes, unfixable);
  requiredFields(card, notes, unfixable);
  setBadge(card, badge, notes);
  if ('signatures' in card) {
    delete card['signatures'];
    notes.push('signatures removed: they signed the old bytes');
  }
  return { card, notes, unfixable };
}
