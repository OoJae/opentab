import { BlockHash } from '@concordium/web-sdk';
import { describe, expect, it } from 'vitest';
import {
  externalKeyId,
  RegistryChangedError,
  RegistryInvokeError,
  RegistryReader,
  serializeAgentTokenId,
  sessionKeyId,
  toHex,
  WrongNetworkError,
} from '../src/index.js';
import { chainFixture, FixtureGrpcClient } from './helpers.js';

const KEY_882 = externalKeyId('solana:devnet', 'ed25519', '34857e4061edfd2199c57641842cc08e73133691a71f2f2ead12777ea215c846');
const OWNER_882 = '4XvKUB5DupfotZED6ZCP1a1tVg3KCM65fsfq6cGUzGtX3TWsnX';

function reader(opts: ConstructorParameters<typeof RegistryReader>[1] = {}) {
  const client = new FixtureGrpcClient();
  return { client, reader: new RegistryReader(client, opts) };
}

describe('RegistryReader over recorded testnet responses', () => {
  it('reads agents, wallets, nonces and metadata with hand-serialized parameters', async () => {
    const { reader: r, client } = reader();
    const a = await r.agentOf(1004n);
    expect(a?.ownerAccount).toBe('4dWn8miA4PB7qE7mQpAPtG71JNWz5BBsNJPuq98znRF5evZg4d');
    expect(await r.agentOf('999999999')).toBeNull();
    expect(await r.getAgentWallet(882)).toBe('3TQPM3BmXjumRmj27ZFAApWJzfqJojrL2jUzX86EtjBcbggRta');
    expect(await r.getAgentWallet(48n)).toBeNull();
    expect(await r.getAgentWalletNonce(882n)).toBe(1n);
    expect(await r.getAgentWalletNonce(999999999n)).toBeNull();
    expect(await r.getMetadata(44n, 'topic')).toBe(toHex(new TextEncoder().encode('technology')));
    expect(await r.getMetadata(44n, 'not-set')).toBeNull();
    // The exact parameter bytes were matched against the recording.
    expect(client.calls.find((c) => c.method === 'invokeContract')?.detail).toBe(`CIS-8004.agentOf|${toHex(serializeAgentTokenId(1004n))}`);
  });

  it('reads CIS-8 registrations and runs the displacement check', async () => {
    const { reader: r } = reader();
    const reg = await r.ownerOfKey(KEY_882);
    expect(reg?.owner).toBe(OWNER_882);
    expect(await r.isKeyBoundTo(OWNER_882, KEY_882)).toBe(true);
    expect(await r.isKeyBoundTo('3TQPM3BmXjumRmj27ZFAApWJzfqJojrL2jUzX86EtjBcbggRta', KEY_882)).toBe(false);
    expect(await r.ownerOfKey(sessionKeyId(new Uint8Array(32)))).toBeNull();
    const revoked = externalKeyId('fetchai', 'secp256k1-compressed', '02218027c1fb12cba3a21a4110843b4e79ff56564458742d2a7c780de0d7c99afa');
    const revokedReg = await r.ownerOfKey(revoked);
    expect(await r.isKeyBoundTo(revokedReg!.owner, revoked)).toBe(false);
  });

  it('surfaces contract rejections with their code', async () => {
    const { reader: r } = reader();
    await expect(r.invokeRaw(r.cis8004, 'agentOf', Uint8Array.of(4, 0xec, 0x03, 0, 0))).rejects.toMatchObject({
      name: 'RegistryInvokeError',
      rejectCode: -2147483648,
    });
  });

  it('treats a spec-style AgentNotFound (-7200) rejection as not found', async () => {
    const { reader: r, client } = reader();
    const param = toHex(serializeAgentTokenId(5n));
    client.invokeOverride.set(`CIS-8004.agentOf|${param}`, {
      note: 'synthetic',
      contract: '<12802,0>',
      method: 'CIS-8004.agentOf',
      parameter: param,
      outcome: 'failure',
      rejectReason: -7200,
    });
    expect(await r.agentOf(5n)).toBeNull();
    client.invokeOverride.set(`CIS-8004.agentOf|${param}`, { ...client.invokeOverride.get(`CIS-8004.agentOf|${param}`)!, rejectReason: -7201 });
    await expect(r.agentOf(5n)).rejects.toBeInstanceOf(RegistryInvokeError);
  });

  it('checks the pinned module refs before reading, cached per block', async () => {
    let now = 0;
    const { reader: r, client } = reader({ now: () => now, moduleCheckTtlMs: 1000 });
    await r.agentOf(1004n);
    await r.agentOf(882n);
    expect(client.count('getInstanceInfo')).toBe(2); // both registries, once
    now = 1500;
    await r.agentOf(1004n);
    expect(client.count('getInstanceInfo')).toBe(4);
    await r.agentOf(1004n, { blockHash: chainFixture.block });
    expect(client.count('getInstanceInfo')).toBe(6); // a pinned block is checked at that block
    expect(client.calls.filter((c) => c.method === 'getInstanceInfo').at(-1)?.blockHash).toBe(chainFixture.block);
  });

  it('fails closed with RegistryChanged when a registry module differs', async () => {
    const { reader: r, client } = reader();
    client.moduleOverride.set('<12801,0>', 'ff'.repeat(32));
    await expect(r.agentOf(1004n)).rejects.toBeInstanceOf(RegistryChangedError);
    await expect(r.agentOf(1004n)).rejects.toThrow(/cis8 <12801,0> expected init_CIS-8 3236c12f/);
    expect(client.count('invokeContract')).toBe(0);
  });

  it('can skip or force the module check', async () => {
    const off = reader({ moduleCheck: 'off' });
    off.client.moduleOverride.set('<12802,0>', 'ff'.repeat(32));
    expect(await off.reader.agentOf(1004n)).not.toBeNull();
    const always = reader({ moduleCheck: 'always' });
    await always.reader.agentOf(1004n);
    await always.reader.agentOf(1004n);
    expect(always.client.count('getInstanceInfo')).toBe(4);
  });

  it('reads credential evidence', async () => {
    const { reader: r } = reader();
    const e = await r.accountEvidence('3sPayiQEQHrJUpwYUAnYCLWUTkk3JvEW5x6Vn6mD4raBgPAuSp');
    expect(e.isInitialAccount).toBe(true);
    await expect(r.accountEvidence('not-an-address')).rejects.toThrow();
  });

  it('verifies the network', async () => {
    const { reader: r, client } = reader();
    await expect(r.assertTestnet()).resolves.toBeUndefined();
    client.getConsensusStatus = async () =>
      ({ genesisBlock: BlockHash.fromHexString('00'.repeat(32)) }) as unknown as Awaited<ReturnType<FixtureGrpcClient['getConsensusStatus']>>;
    await expect(r.assertTestnet()).rejects.toBeInstanceOf(WrongNetworkError);
  });
});
