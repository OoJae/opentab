/**
 * Classifies an `agent_uri` value. A card should be served over https from a public host name, so
 * anyone (and badge recomputation) can fetch it and nobody on the path can swap it.
 */
import { isIpLiteral, isPublicIp } from '@opentab/registry';
import type { CheckResult } from './types.js';

const MAX_URI_CHARS = 2048;
const NON_PUBLIC_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home', '.corp', '.intranet', '.test', '.invalid', '.example'];
const SECRET_PARAM_RE = /(^|[?&])(token|access_token|api[_-]?key|key|secret|sig|signature|password|auth)=/i;

/** The `agent_uri` check: `fail` for unsafe values, `warn` for fragile ones. */
export function checkAgentUri(uri: string | null): CheckResult {
  const id = 'agent_uri_safety';
  if (uri === null || uri === '') return { id, status: 'fail', facts: ['no agent_uri is registered'] };
  if (uri.length > MAX_URI_CHARS) return { id, status: 'fail', facts: [`agent_uri is longer than ${MAX_URI_CHARS} characters`] };
  if (/[\x00-\x20\x7f-\x9f]/.test(uri)) return { id, status: 'fail', facts: ['agent_uri contains whitespace or control characters'] };
  if (uri.startsWith('data:')) return { id, status: 'warn', facts: ['agent_uri is an inline data: URI; the card cannot be updated without a new setAgentURI'] };
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return { id, status: 'fail', facts: ['agent_uri is not an absolute URL'] };
  }
  if (u.protocol === 'ipfs:' || u.protocol === 'ar:') return { id, status: 'warn', facts: [`agent_uri uses ${u.protocol} and needs a gateway to fetch`] };
  if (u.protocol === 'http:') return { id, status: 'fail', facts: ['agent_uri uses plain http; the card can be swapped in transit'] };
  if (u.protocol !== 'https:') return { id, status: 'fail', facts: [`agent_uri uses the ${u.protocol} scheme`] };
  if (u.username !== '' || u.password !== '') return { id, status: 'fail', facts: ['agent_uri embeds credentials'] };
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const fails: string[] = [];
  const warns: string[] = [];
  if (isIpLiteral(host)) {
    if (isPublicIp(host)) warns.push('agent_uri uses an IP address instead of a host name');
    else fails.push('agent_uri points at a private or reserved address');
  } else if (host === 'localhost' || !host.includes('.') || NON_PUBLIC_SUFFIXES.some((s) => host.endsWith(s))) {
    fails.push('agent_uri uses a non-public host name');
  }
  if (host.split('.').some((label) => label.startsWith('xn--'))) warns.push('agent_uri uses an internationalized (punycode) host name');
  if (u.port !== '' && u.port !== '443') warns.push(`agent_uri uses port ${u.port}`);
  if (SECRET_PARAM_RE.test(u.search)) warns.push('agent_uri carries a credential-like query parameter');
  if (fails.length > 0) return { id, status: 'fail', facts: [...fails, ...warns] };
  if (warns.length > 0) return { id, status: 'warn', facts: warns };
  return { id, status: 'pass', facts: ['https on a public host name'] };
}
