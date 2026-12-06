/** AAuth in Scout (opt-in, `AAUTH_PROVIDER`): its client's requests to the sellers present an agent token. */
import { silentLogger } from '@opentab/agent-kit';
import { ed25519PublicKey, sha256, utf8 } from '@opentab/codec';
import { describe, expect, it } from 'vitest';
import { loadRunEnv } from '../src/config.js';
import { aauthClientFetch } from '../src/wiring.js';

const BASE = { INDEXER_URL: 'https://indexer.opentab.example/' };
const seed = sha256(utf8('opentab scout TEST-ONLY seed: aauth'));

describe('AAUTH_PROVIDER', () => {
  it('is off by default; set, it is an https issuer, and the badge hint defaults to SCOUT_TOKEN', () => {
    expect(loadRunEnv(BASE).AAUTH_PROVIDER).toBeUndefined();
    const env = loadRunEnv({ ...BASE, AAUTH_PROVIDER: 'https://aauth-testnet.agentcards.site', SCOUT_TOKEN: '1492' });
    expect(env.AAUTH_PROVIDER).toBe('https://aauth-testnet.agentcards.site');
    expect(env.AAUTH_BADGE).toBeUndefined();
    expect(loadRunEnv({ ...BASE, AAUTH_BADGE: '7' }).AAUTH_BADGE).toBe(7n);
    for (const bad of ['http://aauth.example', 'https://aauth.example/', 'aauth.example']) expect(() => loadRunEnv({ ...BASE, AAUTH_PROVIDER: bad })).toThrow();
  });

  it('leaves the client fetch as it is when off', () => {
    const inner = (() => Promise.resolve(new Response('x'))) as unknown as typeof fetch;
    const signer = { publicKey: () => Promise.resolve(ed25519PublicKey(seed)), signAAuthRequest: () => Promise.reject(new Error('unused')) };
    expect(aauthClientFetch(loadRunEnv(BASE), signer, ['https://meter.example'], inner, silentLogger)).toBe(inner);
  });

  it('sends a request unsigned, and says why, when keyd does not sign AAuth requests', async () => {
    const seen: Request[] = [];
    const inner = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(new Request(input, init));
      return new Response('ok');
    }) as typeof fetch;
    const logs: { msg: string; fields?: Readonly<Record<string, unknown>> }[] = [];
    const signer = {
      publicKey: () => Promise.resolve(ed25519PublicKey(seed)),
      signAAuthRequest: () => Promise.reject(Object.assign(new Error('this keyd does not sign AAuth requests'), { code: 'method_disabled' })),
    };
    const env = loadRunEnv({ ...BASE, AAUTH_PROVIDER: 'https://aauth.example', SCOUT_TOKEN: '1492' });
    const f = aauthClientFetch(env, signer, ['https://meter.example'], inner, (_l, msg, fields) => logs.push({ msg, ...(fields === undefined ? {} : { fields }) }));
    const res = await f('https://meter.example/v1/quote');
    expect(await res.text()).toBe('ok');
    expect(seen[0]!.headers.get('signature-key')).toBeNull();
    expect(logs.map((l) => l.msg)).toEqual(['AAuth on: presenting an agent token to the sellers', 'AAuth: request sent without an agent token']);
    expect(logs[1]!.fields).toMatchObject({ code: 'signer_refused' });
    expect(String(logs[1]!.fields?.['message'])).toContain('method_disabled');
  });
});
