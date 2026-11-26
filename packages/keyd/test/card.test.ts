/**
 * signCard (spec §2.12): keyd signs an agent's A2A card with the agent's CIS-8 key. It takes the card
 * (never bytes), canonicalizes it itself, and signs under a protected header it fixes, whose kid
 * names its own key. Buyer, seller and attestor keys sign only their own kind of agent's card, and
 * only for this network and bureau; every signature and refusal is audited; the daemon client
 * fails closed on a header or signature it did not expect.
 */
import {
  ATTESTOR_KEY_NAMESPACE,
  base64urlDecode,
  cardSigningInput,
  contractAddress,
  decodeCardProtected,
  ed25519KeyId,
  ed25519Verify,
  encodeExternalKeyId,
  parseCardKid,
  SESSION_KEY_NAMESPACE,
  sha256,
  TESTNET_CAIP2,
  TESTNET_CIS8,
  toHex,
  withCardSignature,
} from '@opentab/codec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryAuditLog } from '../src/audit/log.js';
import { MAX_SIGNED_CARD_BYTES } from '../src/card.js';
import { KeydCore } from '../src/core.js';
import type { KeydError } from '../src/errors.js';
import { keyFromSeed } from '../src/keys/key.js';
import type { LocalSigners } from '../src/local.js';
import { MemoryStateStore } from '../src/policy/store.js';
import { StaticTabDirectory } from '../src/policy/tabs.js';
import { KeydClient } from '../src/rpc/client.js';
import { KeydServer } from '../src/rpc/server.js';
import type { KeydBackend } from '../src/signers.js';
import { ATTESTOR_PUB, BUREAU, BUYER_PUB, BUYER_SEED, Clock, SELLER_PUB, signersAt, tempDir } from './helpers.js';

type Card = Record<string, unknown>;

/** An OpenTab card of agent role `role` for the test bureau on testnet. */
function card(role: string, over: { network?: string; bureau?: { index: string; subindex: string } } = {}): Card {
  return {
    name: `Test ${role}`,
    description: 'A TEST-ONLY card.',
    supportedInterfaces: [{ url: 'https://agent.example.org/a2a/v1', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    version: '1.0.0',
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extensions: [
        {
          uri: 'urn:ccd-tab:v1',
          required: false,
          params: {
            binding: 'ccd-tab/v1',
            network: over.network ?? TESTNET_CAIP2,
            bureau: over.bureau ?? { index: BUREAU.index.toString(), subindex: BUREAU.subindex.toString() },
            sessionKeyNamespace: SESSION_KEY_NAMESPACE,
            assets: ['CCD'],
            role,
          },
        },
      ],
    },
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json'],
    skills: [{ id: 'a', name: 'A', description: 'A skill.', tags: ['t'] }],
    registrations: [{ agentId: 1, agentRegistry: `${TESTNET_CAIP2}:12802.0` }],
  };
}

let clock: Clock;
let s: LocalSigners;
beforeEach(async () => {
  clock = new Clock();
  s = await signersAt(clock);
});
afterEach(async () => {
  await s.keyring.close();
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as KeydError).code;
  }
  return 'ok';
}

describe('signCard', () => {
  it("signs a buyer's card with the buyer key, under the fixed header naming its CIS-8 key on testnet <12801,0>", async () => {
    const c = card('buyer');
    const sig = await s.buyer.signCard(c);
    expect(decodeCardProtected(sig.protected)).toEqual({ alg: 'EdDSA', kid: expect.any(String), typ: 'JOSE' });
    const kid = parseCardKid(decodeCardProtected(sig.protected)['kid'] as string);
    expect(kid.chain).toBe(TESTNET_CAIP2);
    expect(kid.cis8).toEqual(TESTNET_CIS8);
    expect(toHex(encodeExternalKeyId(kid.keyId))).toBe(toHex(encodeExternalKeyId(ed25519KeyId(BUYER_PUB, SESSION_KEY_NAMESPACE))));
    expect(ed25519Verify(base64urlDecode(sig.signature), cardSigningInput(sig.protected, c), BUYER_PUB, { strict: true })).toBe(true);
  });

  it("signs a seller's card with the seller key and the operator's with the attestor key (attestor-v1 kid)", async () => {
    const seller = await s.seller.signCard(card('seller'));
    expect(ed25519Verify(base64urlDecode(seller.signature), cardSigningInput(seller.protected, card('seller')), SELLER_PUB)).toBe(true);
    const op = await s.attestor.signCard(card('operator'));
    const kid = parseCardKid(decodeCardProtected(op.protected)['kid'] as string);
    expect(kid.keyId.namespace).toBe(ATTESTOR_KEY_NAMESPACE);
    expect(ed25519Verify(base64urlDecode(op.signature), cardSigningInput(op.protected, card('operator')), ATTESTOR_PUB)).toBe(true);
  });

  it('is deterministic, and ignores the signatures a card already carries (they are not signed)', async () => {
    const c = card('buyer');
    const first = await s.buyer.signCard(c);
    expect(await s.buyer.signCard(withCardSignature(c, first))).toEqual(first);
    // Members outside the A2A schema are not signed (spec §2.12): the signature does not change.
    expect(await s.buyer.signCard({ ...c, registrations: [] })).toEqual(first);
    expect(await s.buyer.signCard({ ...c, name: 'Another' })).not.toEqual(first);
  });

  it('names the configured CIS-8 instance', async () => {
    const core = await KeydCore.open({
      keys: [keyFromSeed('b', 'buyer', BUYER_SEED)],
      bureau: BUREAU,
      tabs: new StaticTabDirectory(),
      store: new MemoryStateStore(),
      audit: new MemoryAuditLog(),
      cis8: contractAddress(9n, 1n),
      now: clock.fn,
    });
    try {
      const sig = await core.signCard('b', card('buyer'));
      expect(parseCardKid(decodeCardProtected(sig.protected)['kid'] as string).cis8).toEqual(contractAddress(9n, 1n));
    } finally {
      await core.close();
    }
  });

  it('refuses another role, another network or bureau, a card that is not a complete A2A card, and an oversized one', async () => {
    const core = s.keyring.core;
    expect(await code(core.signCard('buyer', card('seller')))).toBe('role_forbidden');
    expect(await code(core.signCard('seller', card('buyer')))).toBe('role_forbidden');
    expect(await code(core.signCard('attestor', card('buyer')))).toBe('role_forbidden');
    expect(await code(core.signCard('ci-attestor', card('operator')))).toBe('role_forbidden');
    const noRole = card('buyer');
    delete ((noRole['capabilities'] as Card)['extensions'] as Card[])[0]!['params' as never];
    expect(await code(core.signCard('buyer', noRole))).toBe('invalid_message');
    expect(await code(core.signCard('buyer', card('buyer', { network: 'ccd:00000000000000000000000000000000' })))).toBe('wrong_network');
    expect(await code(core.signCard('buyer', card('buyer', { bureau: { index: '1', subindex: '0' } })))).toBe('wrong_bureau');
    expect(await code(core.signCard('buyer', { ...card('buyer'), capabilities: {} }))).toBe('invalid_message');
    expect(await code(core.signCard('buyer', { ...card('buyer'), skills: [] }))).toBe('invalid_message');
    expect(await code(core.signCard('buyer', { ...card('buyer'), skills: [{ id: 'a', name: 'A', description: 'd', tags: [] }] }))).toBe('invalid_message');
    expect(await code(core.signCard('buyer', { ...card('buyer'), description: '' }))).toBe('invalid_message');
    expect(await code(core.signCard('buyer', { ...card('buyer'), name: 7 }))).toBe('invalid_message');
    expect(await code(core.signCard('buyer', [] as unknown as Card))).toBe('invalid_message');
    expect(await code(core.signCard('buyer', { ...card('buyer'), description: 'x'.repeat(MAX_SIGNED_CARD_BYTES) }))).toBe('invalid_message');
    const twice = card('buyer');
    const exts = (twice['capabilities'] as Card)['extensions'] as Card[];
    exts.push({ ...exts[0], description: 'again' });
    expect(await code(core.signCard('buyer', twice))).toBe('invalid_message');
  });

  it('audits each signature and refusal with the signing input hash, and no key material', async () => {
    const audit = s.keyring.audit as MemoryAuditLog;
    const before = audit.entries().length;
    const c = card('buyer');
    const sig = await s.buyer.signCard(c);
    await code(s.keyring.core.signCard('buyer', card('seller')));
    await code(s.keyring.core.signCard('seller', card('seller', { bureau: { index: '1', subindex: '0' } })));
    const added = audit.entries().slice(before);
    expect(added.map((e) => [e.method, e.keyName, e.outcome, e.error ?? null])).toEqual([
      ['signCard', 'buyer', 'signed', null],
      ['signCard', 'buyer', 'refused', 'role_forbidden'],
      ['signCard', 'seller', 'refused', 'wrong_bureau'],
    ]);
    expect(added[0]!.messageHash).toBe(toHex(sha256(cardSigningInput(sig.protected, c))));
    expect(JSON.stringify(added)).not.toContain(toHex(BUYER_PUB));
  });
});

describe('signCard over the daemon socket', () => {
  it('returns the signature the client verified; roles and card checks hold there', async () => {
    const socketPath = `${await tempDir()}/run/keyd.sock`;
    const server = await KeydServer.listen({ socketPath, backend: s.keyring.backend() });
    const client = new KeydClient({ socketPath });
    try {
      const c = card('seller');
      expect(await client.seller('seller').signCard(c)).toEqual(await s.seller.signCard(c));
      expect(await code(client.signCard('buyer', c))).toBe('role_forbidden');
      expect(await code(client.signCard('seller', card('seller', { bureau: { index: '1', subindex: '0' } })))).toBe('wrong_bureau');
    } finally {
      client.close();
      await server.close();
    }
  });

  it('fails closed when the daemon answers another header, another key or a signature that does not verify', async () => {
    const real = s.keyring.backend();
    const c = card('buyer');
    const good = await real.signCard('buyer', c);
    const other = await real.signCard('seller', card('seller'));
    const answers = [
      { ...good, signature: other.signature },
      { ...good, protected: other.protected },
      { ...good, protected: Buffer.from('{"alg":"EdDSA","typ":"JOSE"}').toString('base64url') },
    ];
    for (const answer of answers) {
      const socketPath = `${await tempDir()}/run/keyd.sock`;
      const backend: KeydBackend = { ...real, signCard: async () => answer };
      const server = await KeydServer.listen({ socketPath, backend });
      const client = new KeydClient({ socketPath });
      try {
        expect(await code(client.signCard('buyer', c))).toBe('internal');
      } finally {
        client.close();
        await server.close();
      }
    }
  });
});
