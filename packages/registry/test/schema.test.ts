/**
 * Cross-check: the hand-written strict parsers must agree with the registries' own embedded schemas
 * (decoded by the web-sdk) on every recorded testnet return value. The schemas come from the live
 * modules, fetched by `pnpm registry:fetch`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ContractName, EntrypointName, deserializeReceiveReturnValue } from '@concordium/web-sdk';
import { describe, expect, it } from 'vitest';
import {
  fromHex,
  parseAgentOfResponse,
  parseGetAgentWalletNonceResponse,
  parseGetAgentWalletResponse,
  parseGetMetadataResponse,
  parseOwnerOfKeyResponse,
  toHex,
} from '../src/index.js';
import { chainFixture } from './helpers.js';

const MODULES = join(import.meta.dirname, '..', '..', '..', 'contracts', 'tab_bureau', 'tests', 'fixtures');
const schemas: Record<string, Uint8Array> = {
  'CIS-8004': readFileSync(join(MODULES, 'cis8004.schema.bin')),
  'CIS-8': readFileSync(join(MODULES, 'cis8.schema.bin')),
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const ab = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const opt = (o: Any): Any => ('Some' in o ? o.Some[0] : null);
const bytes = (arr: Any[]): string => toHex(Uint8Array.from(arr.map((x) => Number(x))));
const ts = (iso: string): bigint => BigInt(Date.parse(iso));
const tag = (o: Any): string => Object.keys(o)[0] as string;
const key = (k: Any) => ({ namespace: k.namespace, keyType: k.key_type, publicKey: bytes(k.public_key) });

function schemaAgent(v: Any) {
  const s = opt(v);
  if (!s) return null;
  const ref = opt(s.external_reference);
  const hash = opt(s.metadata_hash);
  const revokedAt = opt(s.revoked_at);
  return {
    tokenId: new DataView(fromHex(s.token_id).buffer).getBigUint64(0, true),
    ownerAccount: s.owner_account,
    agentUri: opt(s.agent_uri),
    metadataHash: hash ? bytes(hash) : null,
    externalReference: ref
      ? { contract: { index: ref.contract_address.index, subindex: ref.contract_address.subindex }, kind: tag(ref.kind), key: key(ref.kind.Cis8[0]) }
      : null,
    agentWallet: opt(s.agent_wallet),
    status: tag(s.status),
    registeredAt: ts(s.registered_at),
    revokedAt: revokedAt ? ts(revokedAt) : null,
    revocationReason: opt(s.revocation_reason),
    onChainMetadata: s.on_chain_metadata.map((e: Any) => ({ key: e.key, value: bytes(e.value) })),
  };
}

function schemaRegistration(v: Any) {
  const s = opt(v);
  if (!s) return null;
  return {
    owner: s.owner,
    externalKey: key(s.external_key),
    proofScheme: s.proof_scheme,
    metadata: s.metadata.map((e: Any) => ({ key: e.key, value: e.value })),
    status: tag(s.status),
    lastUpdated: ts(s.last_updated),
  };
}

const successes = chainFixture.invocations.filter((i) => i.outcome === 'success' && i.returnValue);

describe('hand parsers agree with the live modules embedded schemas', () => {
  it.each(successes.map((i) => [`${i.method} ${i.note}`, i] as const))('%s', (_name, inv) => {
    const [contract, entrypoint] = inv.method.split('.') as [string, string];
    const raw = fromHex(inv.returnValue as string);
    const viaSchema = deserializeReceiveReturnValue(
      ab(raw),
      ab(schemas[contract] as Uint8Array),
      ContractName.fromString(contract),
      EntrypointName.fromString(entrypoint),
    );
    switch (inv.method) {
      case 'CIS-8004.agentOf':
        expect(parseAgentOfResponse(raw)).toEqual(schemaAgent(viaSchema));
        break;
      case 'CIS-8004.getAgentWallet':
        expect(parseGetAgentWalletResponse(raw)).toEqual(opt(viaSchema));
        break;
      case 'CIS-8004.getAgentWalletNonce': {
        const n = opt(viaSchema);
        expect(parseGetAgentWalletNonceResponse(raw)).toEqual(n === null ? null : BigInt(n));
        break;
      }
      case 'CIS-8004.getMetadata': {
        const m = opt(viaSchema);
        expect(parseGetMetadataResponse(raw)).toEqual(m === null ? null : bytes(m));
        break;
      }
      case 'CIS-8.ownerOfKey':
        expect(parseOwnerOfKeyResponse(raw)).toEqual(schemaRegistration(viaSchema));
        break;
      default:
        throw new Error(`no cross-check for ${inv.method}`);
    }
  });

  it('covers every read entrypoint we parse', () => {
    const methods = new Set(successes.map((i) => i.method));
    for (const m of ['CIS-8004.agentOf', 'CIS-8004.getAgentWallet', 'CIS-8004.getAgentWalletNonce', 'CIS-8004.getMetadata', 'CIS-8.ownerOfKey']) {
      expect(methods.has(m), m).toBe(true);
    }
  });
});
