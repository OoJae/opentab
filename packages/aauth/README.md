# @opentab/aauth

AAuth agent tokens (AAuth Protocol draft -11) for OpenTab session keys. It is opt-in everywhere it
is used and off by default.

A buyer agent's session key is already bound on chain: Active in the CIS-8 key registry under
`ccdtab:session-v1`, owned by the line owner, and pinned in the line the tab is opened on. An AAuth
agent provider turns that binding into a standard agent identity. Concordium's provider
([concordium-aauth-provider](https://github.com/Concordium/concordium-aauth-provider), hosted on
testnet at `https://aauth-testnet.agentcards.site`) issues an agent token to a key that a live
CIS-8004 badge links, and only to the holder of that key. The agent then signs each request with the
key and presents the token. A seller's gate can verify the identity with no Concordium code: the
token's signature under the provider's published keys, and the request's signature under the key the
token confirms.

In OpenTab:

- **Buyers present it.** Scout (`AAUTH_PROVIDER`, `agents/scout/README.md`) and the MCP proxy
  (`opentab mcp --aauth-provider`, `packages/mcp/README.md`) wrap the fetch they reach sellers with
  in `aauthFetch`.
- **keyd signs it.** Every request signature is made by keyd's `signAAuthRequest`
  (`packages/keyd/README.md`, "AAuth request signatures"). It is off unless `KEYD_AAUTH_AUTHORITIES`
  names the hosts, and domain-separated from every ccd-tab/v1 message.
- **tab-gate reads it.** With `AAUTH_ISSUERS` set, tab-gate verifies the token, checks it against
  the tab's buyer and names the agent to its upstream (`services/tab-gate/README.md`, "AAuth agent
  tokens"). It never refuses a request for AAuth.

Vouchers, receipts, the handshake and the spec's wire formats are unchanged. The identity is an
addition, never a condition: a buyer that cannot get a token sends its requests unsigned, as
before.

## What the provider requires

The provider's metadata is `GET /.well-known/aauth-agent.json`. Its keys are at `jwks_uri`
(`/.well-known/aauth/jwks.json`), Ed25519 JWKs with a `kid`.

**Enrolment** is `POST /.well-known/aauth/enroll`. The agent proves its key by signing the request
with it, presenting the key inline. The request signature is RFC 9421, with the Signature Keys draft
for `Signature-Key`:

```
Content-Type:    application/json
Content-Digest:  sha-256=:<base64 SHA-256 of the body>:
Signature-Key:   sig=hwk;alg="Ed25519";kty="OKP";crv="Ed25519";x="<base64url public key>"
Signature-Input: sig=("@method" "@authority" "@path" "content-type" "content-digest" "signature-key");created=<unix s>
Signature:       sig=:<base64 ed25519 signature>:

{"nonce":"<random>","hint":{"badge":<CIS-8004 token id>,"namespace":"ccdtab:session-v1"}}
```

The provider checks the signature, `created` within 60 s and no replay; a bad signature is answered
401 with `Signature-Error`. It allows at most 10 enrolments a minute per key (429). Then it reads
the chain:

- the key must be Active in CIS-8 under the hinted namespace;
- its owner must own a live CIS-8004 badge whose external reference is exactly that key (`kind
  Cis8`, the same namespace, key type `ed25519` and public key).

Otherwise it answers 403 `not_eligible` with a `reason`: `not_bound`, `no_badge`, `hint_mismatch`,
`unsupported_key_type`, `namespace_not_allowed` or `ambiguous`. The hint matters for OpenTab
keys. Without one the provider probes only its own namespace, so an OpenTab key must name
`ccdtab:session-v1`, and the badge saves a search. No wallet signature or browser step is involved:
the key's own signature is the proof.

**The agent token** (200: `{ agent_token, token_type: "aa-agent+jwt", expires_in: 3600, agent }`)
is a JWS:

- header `{ alg: "Ed25519", typ: "aa-agent+jwt", kid }`;
- claims:
  - `iss` (the provider), `dwk: "aauth-agent.json"`;
  - `sub` (`aauth:badge-<id>@<provider host>`), `jti`, `iat`, `exp` (an hour);
  - `cnf.jwk`, the agent's key (`{ kty: "OKP", crv: "Ed25519", x, alg: "Ed25519" }`);
  - `concordium` `{ network (CAIP-2), owner, badge (CAIP-19 of the CIS-8004 token), cis8: { namespace, key_type } }`.

**Each request** to a resource carries `Signature-Key: sig=jwt;jwt="<agent token>"` and a signature
by the `cnf` key. The signature covers `@method`, `@authority`, `@path` and `signature-key`, plus
`@query` when there is one, and `content-type` and `content-digest` with a body.

## API

```ts
import { AAuthAgent, aauthFetch, AAuthVerifier, tabBinding, claimedBadge, ProviderKeys, AAuthError } from '@opentab/aauth';

// Agent side: the key stays in keyd (KeydClient.buyer(name) has signAAuthRequest).
const agent = new AAuthAgent({ provider: 'https://aauth-testnet.agentcards.site', signer: keyd.buyer('scout'), hint: { namespace: 'ccdtab:session-v1', badge: 1492n } });
const fetchWithAAuth = aauthFetch({ agent, fetch, origins: ['https://meter.useopentab.com'], log });

// Verifier side: no Concordium code, only the issuers it trusts.
const verifier = new AAuthVerifier({ issuers: ['https://aauth-testnet.agentcards.site'] });
const { token, covered } = await verifier.verifyRequest({ method, authority, path, query, headers, body });
tabBinding(token, { buyerToken, owner, sessionKey }, { network, cis8004 }); // 'match' | 'key_only' | 'mismatch'
```

**`AAuthAgent`**
- `enroll()` gets a token, and `token()` is the cached one. It renews when less than 5 minutes are
  left, one enrolment at a time. After a failure it answers that failure again for 30 s.
- Each token is checked before use: the provider's JWKS, `iss`, `exp`, and `cnf` equal to the
  signer's key.
- `sign({ method, url, contentType, body })` returns the four headers.
- `onToken` hears of each new token.

**`aauthFetch`** signs requests to the given origins only, and drops any signature headers the
caller set. It fails open: without a token the request goes out as it would have without AAuth, and
the reason is logged at most once a minute per error code.

**`AAuthVerifier`**
- `verifyToken(jwt)` and `verifyRequest(request)` check, in order:
  1. the three headers are present under one label, and the required components are covered;
  2. the body digest matches;
  3. `created` is within 60 s;
  4. the token's `typ`, `alg` and `dwk`;
  5. a trusted `iss`, and the signature under its JWKS;
  6. `exp` has not passed and `iat` is not more than 60 s ahead;
  7. `sub` and `cnf`;
  8. the request signature under `cnf`.
- Verified tokens are cached until they expire.
- Errors are `AAuthError` with a `code` (`AAUTH_ERROR_CODES`).

**`ProviderKeys`** caches an issuer's JWKS. It refetches for an unknown `kid` at most once a
minute, retries after 10 s when a fetch fails, and uses a set for 24 h at most.

**`tabBinding(token, line, registry)`** says how the token relates to a tab's buyer:
- `match`: the token's key is the line's pinned session key, its badge is the line's buyer agent,
  and the owner is the line owner;
- `key_only`: only the key is;
- `mismatch`: neither.

`claimedBadge` reads the badge id from the `concordium` claim. It is null for another network or
registry.

## Turning it on

| Where | Variable | Value |
|---|---|---|
| Scout | `AAUTH_PROVIDER` (and `AAUTH_BADGE`, default `SCOUT_TOKEN`) | `https://aauth-testnet.agentcards.site` |
| Scout's keyd | `KEYD_AAUTH_AUTHORITIES` | `aauth-testnet.agentcards.site,meter.useopentab.com,notary.useopentab.com` |
| tab-gate (Meter, Notary) | `AAUTH_ISSUERS` (and `AAUTH_AUTHORITY`, default the host of `PUBLIC_URL`) | `https://aauth-testnet.agentcards.site` |
| `opentab mcp` | `--aauth-provider` or `OPENTAB_AAUTH_PROVIDER`, plus `KEYD_AAUTH_AUTHORITIES` in the local keyd | the provider; the provider's and the seller's hosts |

The provider issues a token only once the agent's badge links its session key. For CI agent 1307
and its probe key, check where things stand, then set the link:

```sh
pnpm exec tsx scripts/testnet/aauth-check.ts --key ci-probe --badge 1307      # provider, chain, enrolment; prints no key and no token
pnpm exec tsx scripts/testnet/aauth-link.ts  --key ci-probe --badge 1307      # dry run of setExternalReference(1307 → the key)
pnpm exec tsx scripts/testnet/aauth-link.ts  --key ci-probe --badge 1307 --execute --owner-key <badge owner key name>
pnpm exec tsx scripts/testnet/aauth-check.ts --key ci-probe --badge 1307 --whoami
```

After the link, `aauth-check` enrols the key and prints the token's claims. It then verifies a
request signed with the token as a seller would, and with `--whoami` it calls
`https://whoami.aauth.dev`, the reference AAuth resource. A badge links one key. Scout's badge
links its ERC-8004 EVM key, so linking its session key needs `--replace`, and the ERC-8004 export
then stops reading the EVM key.

## Tests: what is mocked, what is live

- **Unit tests** (`test/`) run against `test/fake-provider.ts`, an in-process provider with the
  hosted one's endpoints and token shape. It verifies the enrolment signature as the provider does,
  rejects replays, and answers 403 for an unlinked key. They cover:
  - the JWKS cache;
  - every verifier refusal, by code;
  - token renewal and the retry window;
  - `aauthFetch` failing open;
  - `tabBinding`.
- **Signature bases.** `packages/codec/test/aauth.test.ts` checks the RFC 9421 base against
  RFC 9421 Appendix B.2.6 (its ed25519 example, byte for byte) and against injection.
- **keyd.** `packages/keyd/test/aauth.test.ts` checks keyd's policy and domain separation.
- **Live.** `scripts/testnet/aauth-check.ts` runs against the hosted testnet provider. It reads the
  provider and the chain, then enrols with keyd signing. On 6 Dec 2026 the provider accepted keyd's
  enrolment signature for the CI probe key and refused it on chain grounds: 403 `hint_mismatch`,
  because badge 1307 links no key yet. The token step needs the link above.
