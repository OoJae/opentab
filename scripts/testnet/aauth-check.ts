/**
 * Live check of AAuth against the hosted testnet AAuth agent provider, for one OpenTab buyer
 * session key held in a keyd key directory:
 *
 *   pnpm exec tsx scripts/testnet/aauth-check.ts [--key ci-probe] [--key-dir ~/.opentab/keyd-ci]
 *     [--badge 1307] [--provider https://aauth-testnet.agentcards.site] [--whoami]
 *     [--seller https://meter.useopentab.com ...] [--seller-path /v1/meter] [--seller-post]
 *
 * 1. reads the provider's metadata and JWKS;
 * 2. reads the chain (public): the key's CIS-8 binding under `ccdtab:session-v1`, and with
 *    --badge that badge's owner and external reference;
 * 3. enrols the key: keyd (in process, with this key only, AAuth on for the provider's host) signs
 *    the RFC 9421 enrolment request, with the hint `{namespace: ccdtab:session-v1, badge}`;
 * 4. with a token: checks it as a seller would (JWKS signature, issuer, expiry, cnf = this key),
 *    signs a request with it and verifies that too; with --whoami also calls https://whoami.aauth.dev;
 * 5. with --seller (repeatable): sends that seller's tab-gate one request presenting the token, an
 *    unpaid call of a paid route (answered 402, nothing is paid): GET --seller-path, or with
 *    --seller-post a POST of `{}` (its content-digest signed too), e.g. Notary's POST /v1/lint/bulk.
 *    A gate with AAUTH_ISSUERS naming the provider verifies it and logs one line, "AAuth agent" with
 *    this agent and result "verified".
 *
 * Prints no key and not the token (only its claims and length). A 403 from the provider means it
 * verified keyd's signature and refused on chain grounds (the reason says which): exit 2. Any
 * other failure: exit 1. Sends no transaction; `aauth-link.ts` makes a badge link a session key.
 */
import os from 'node:os';
import path, { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  contractAddress,
  KEY_TYPE_ED25519,
  SESSION_KEY_NAMESPACE,
  TESTNET_CAIP2,
  TESTNET_CIS8004,
  toHex,
} from '../../packages/codec/src/index.js';
import { AAuthAgent, AAuthError, aauthFetch, AAuthVerifier, claimedBadge, ProviderKeys } from '../../packages/aauth/src/index.js';
import { MemoryAuditLog } from '../../packages/keyd/src/audit/log.js';
import { KeydCore } from '../../packages/keyd/src/core.js';
import { keyFilePath, readKeyFile } from '../../packages/keyd/src/keys/keyfile.js';
import { MemoryStateStore } from '../../packages/keyd/src/policy/store.js';
import { StaticTabDirectory } from '../../packages/keyd/src/policy/tabs.js';
import { bindBuyer } from '../../packages/keyd/src/signers.js';
import { closeGrpcClient, createTestnetGrpcClient, RegistryReader } from '../../packages/registry/src/index.js';

export const DEFAULT_PROVIDER = 'https://aauth-testnet.agentcards.site';
const WHOAMI = 'https://whoami.aauth.dev';
/** A host no request is sent to: the local verify step signs a request for it. */
const CHECK_HOST = 'aauth-check.invalid';

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      key: { type: 'string', default: 'ci-probe' },
      'key-dir': { type: 'string', default: path.join(os.homedir(), '.opentab', 'keyd-ci') },
      badge: { type: 'string' },
      provider: { type: 'string', default: DEFAULT_PROVIDER },
      whoami: { type: 'boolean', default: false },
      seller: { type: 'string', multiple: true, default: [] },
      'seller-path': { type: 'string', default: '/v1/meter' },
      'seller-post': { type: 'boolean', default: false },
    },
    strict: true,
  });
  const provider = values.provider;
  const badge = values.badge === undefined ? undefined : BigInt(values.badge);
  const sellers = values.seller.map((s) => {
    const u = new URL(s);
    if (u.protocol !== 'https:' || u.pathname !== '/' || u.search !== '' || u.hash !== '') throw new Error(`--seller ${s}: an https origin, e.g. https://meter.useopentab.com`);
    return u.origin;
  });
  const sellerPath = values['seller-path'];
  if (!sellerPath.startsWith('/')) throw new Error('--seller-path must start with /');

  // 1. The provider's published keys.
  const keys = await new ProviderKeys(provider).describe();
  console.log(`provider ${provider}\n  jwks_uri ${keys.jwksUri}\n  signing keys: ${keys.kids.join(', ') || 'none'}`);

  // keyd in process: this one key, AAuth on for the provider (and the local check host, and whoami).
  const key = await readKeyFile(keyFilePath(values['key-dir'], values.key));
  if (key.role !== 'buyer' || key.secret.keyType !== 'ed25519') throw new Error(`key "${key.name}" is not an ed25519 buyer key`);
  const core = await KeydCore.open({
    keys: [key],
    bureau: contractAddress(0n),
    tabs: new StaticTabDirectory(),
    store: new MemoryStateStore(),
    audit: new MemoryAuditLog(),
    aauthAuthorities: [new URL(provider).host, CHECK_HOST, ...(values.whoami ? [new URL(WHOAMI).host] : []), ...sellers.map((o) => new URL(o).host)],
  });
  const signer = bindBuyer(core.backend(), key.name);
  const pub = await signer.publicKey();
  console.log(`key "${key.name}": buyer, ed25519, ${SESSION_KEY_NAMESPACE} (not printed)`);

  // 2. The chain, read only.
  const grpc = createTestnetGrpcClient({ timeoutMs: 30_000 });
  try {
    const reader = new RegistryReader(grpc);
    const reg = await reader.ownerOfKey({ namespace: SESSION_KEY_NAMESPACE, keyType: KEY_TYPE_ED25519, publicKey: toHex(pub) });
    console.log(`chain: CIS-8 binding under ${SESSION_KEY_NAMESPACE}: ${reg === null ? 'none' : `${reg.status}, owner ${reg.owner}`}`);
    if (badge !== undefined) {
      const agent = await reader.agentOf(badge);
      const ref = agent?.externalReference ?? null;
      const what =
        ref === null
          ? 'none'
          : ref.key.publicKey === toHex(pub) && ref.key.namespace === SESSION_KEY_NAMESPACE
            ? `this key (${ref.key.namespace} / ${ref.key.keyType})`
            : `another key (${ref.key.namespace} / ${ref.key.keyType})`;
      console.log(`chain: badge ${badge}: ${agent === null ? 'does not exist' : `${agent.status}, owner ${agent.ownerAccount}, external reference: ${what}`}`);
    }
  } finally {
    closeGrpcClient(grpc);
  }

  // 3. Enrolment.
  const agent = new AAuthAgent({ provider, signer, hint: { namespace: SESSION_KEY_NAMESPACE, ...(badge === undefined ? {} : { badge }) } });
  let token: Awaited<ReturnType<AAuthAgent['enroll']>>;
  try {
    token = await agent.enroll();
  } catch (e) {
    await core.close();
    if (e instanceof AAuthError && e.code === 'enrol_refused' && e.status === 403) {
      console.log(`enrolment: 403 not_eligible (${e.reason ?? 'no reason'})\n  ${e.message}`);
      console.log('  The provider verified keyd\'s RFC 9421 signature (a bad one is answered 401) and refused on chain grounds.');
      if (e.reason === 'no_badge' || e.reason === 'hint_mismatch' || e.reason === 'not_bound' || e.reason === 'unsupported_key_type') {
        console.log(`  Next: a badge must link this key: scripts/testnet/aauth-link.ts --key ${key.name} --badge <id> (dry run first).`);
      }
      return 2;
    }
    console.error(`enrolment failed: ${e instanceof AAuthError ? `${e.code}: ` : ''}${(e as Error).message}`);
    return 1;
  }
  const c = token.claims;
  console.log(`enrolment: 200, agent token (${token.token.length} chars, not printed)`);
  console.log(`  sub ${c.agent}\n  iss ${c.issuer}\n  iat ${new Date(c.issuedAt * 1000).toISOString()}  exp ${new Date(c.expiresAt * 1000).toISOString()}`);
  console.log(`  cnf.jwk: this key; jti ${c.jti?.slice(0, 8) ?? 'none'}…`);
  if (c.concordium !== null) {
    const b = claimedBadge(c, { network: TESTNET_CAIP2, cis8004: TESTNET_CIS8004 });
    console.log(`  concordium: badge ${b ?? c.concordium.badge}, owner ${c.concordium.owner}, ${c.concordium.cis8?.namespace ?? '?'} / ${c.concordium.cis8?.keyType ?? '?'}`);
  }

  // 4. A request presenting the token, verified as a seller verifies it.
  const verifier = new AAuthVerifier({ issuers: [provider] });
  const url = new URL(`https://${CHECK_HOST}/v1/probe?aauth=1`);
  const body = new TextEncoder().encode('{"probe":true}');
  const headers = new Headers(await agent.sign({ method: 'POST', url, contentType: 'application/json', body }));
  headers.set('content-type', 'application/json');
  const v = await verifier.verifyRequest({ method: 'POST', authority: url.host, path: url.pathname, query: 'aauth=1', headers, body });
  console.log(`signed request: verifies (covers ${v.covered.join(' ')}), agent ${v.token.agent}`);

  if (values.whoami) {
    const f = aauthFetch({ agent, fetch, origins: [WHOAMI] });
    const res = await f(`${WHOAMI}/`, { headers: { accept: 'application/json' } });
    console.log(`whoami.aauth.dev: ${res.status} ${(await res.text()).slice(0, 300)}`);
  }

  // 5. The sellers' gates: one unpaid request each, presenting the token (the gate logs what it verified).
  for (const origin of sellers) {
    const f = aauthFetch({ agent, fetch, origins: [origin] });
    const init: RequestInit = values['seller-post']
      ? { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: '{}' }
      : { headers: { accept: 'application/json' } };
    const res = await f(`${origin}${sellerPath}`, init);
    const text = (await res.text()).slice(0, 200);
    console.log(`${init.method ?? 'GET'} ${origin}${sellerPath}: ${res.status} ${text}`);
    console.log(`  sent at ${new Date().toISOString()}: the gate's log line "AAuth agent" names ${c.agent} with result "verified" when it verifies the token`);
  }
  await core.close();
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exit(await main());
}
