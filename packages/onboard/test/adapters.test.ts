import { promises as fsp } from 'node:fs';
import path from 'node:path';
import {
  AccountAddress,
  AccountTransactionV0,
  BlockHash,
  ContractAddress,
  ContractEvent,
  Energy,
  RejectReasonTag,
  Transaction,
  TransactionEventTag,
  TransactionHash,
  TransactionKindString,
  TransactionStatusEnum,
  TransactionSummaryType,
  type BlockItemSummary,
} from '@concordium/web-sdk';
import {
  cis8CanonicalMessage,
  cis8EvmCanonicalMessage,
  contractAddress,
  ed25519KeyId,
  fromHex,
  PROOF_SCHEME_SOLANA_ED25519,
  secp256k1KeyId,
  toHex,
  verifyCis8EvmProof,
} from '@opentab/codec';
import { generateKeyFile } from '@opentab/keyd';
import { describe, expect, it } from 'vitest';
import { DirCardStore, SafeCardFetcher } from '../src/adapters/cards.js';
import { GrpcOnboardChain, type OnboardGrpc, outcomeOf } from '../src/adapters/grpc.js';
import { HostedRegistryMcp } from '../src/adapters/hosted.js';
import { KeydSessionKeys } from '../src/adapters/keyd.js';
import { v0TransactionHash } from '../src/adapters/keyfile.js';
import { sha256Hex } from '../src/jcs.js';
import { McpBuilders } from '../src/mcp.js';
import { accountFor, bytes32, tempDir } from './fakes.js';
import { harness, OWNER } from './harness.js';

const HASH = 'ab'.repeat(32);
const BLOCK = 'cd'.repeat(32);

function accountSummary(extra: object): BlockItemSummary {
  return {
    type: TransactionSummaryType.AccountTransaction,
    index: 0n,
    energyCost: Energy.create(10n),
    hash: TransactionHash.fromHexString(HASH),
    cost: 1n,
    sender: AccountAddress.fromBase58(OWNER),
    ...extra,
  } as unknown as BlockItemSummary;
}

describe('outcomeOf', () => {
  it('collects the logged events of every updated or interrupted contract', () => {
    const updated = {
      tag: TransactionEventTag.Updated,
      address: ContractAddress.create(12802n, 0n),
      events: [ContractEvent.fromHexString('f001'), ContractEvent.fromHexString('f002')],
    };
    const interrupted = { tag: TransactionEventTag.Interrupted, address: ContractAddress.create(12801n, 0n), events: [ContractEvent.fromHexString('e7')] };
    const transferred = { tag: TransactionEventTag.Transferred };
    const o = outcomeOf(HASH, BLOCK, accountSummary({ transactionType: TransactionKindString.Update, events: [updated, interrupted, transferred] }));
    expect(o).toMatchObject({ txHash: HASH, blockHash: BLOCK, ok: true, sender: OWNER });
    expect(o.contractEvents.map((l) => [l.contract.index, l.events.map(toHex)])).toEqual([
      [12802n, ['f001', 'f002']],
      [12801n, ['e7']],
    ]);
  });

  it('maps a rejection with its code', () => {
    const o = outcomeOf(
      HASH,
      BLOCK,
      accountSummary({ transactionType: TransactionKindString.Failed, rejectReason: { tag: RejectReasonTag.RejectedReceive, rejectReason: -7310 } }),
    );
    expect(o).toMatchObject({ ok: false, rejectReason: 'RejectedReceive', rejectCode: -7310, contractEvents: [] });
  });

  it('refuses a non-account block item', () => {
    expect(() => outcomeOf(HASH, BLOCK, { type: TransactionSummaryType.AccountCreation } as unknown as BlockItemSummary)).toThrow(
      expect.objectContaining({ code: 'tx_unexpected' }),
    );
  });
});

describe('GrpcOnboardChain', () => {
  function client(over: Partial<Record<keyof OnboardGrpc, unknown>>): OnboardGrpc {
    return over as unknown as OnboardGrpc;
  }
  const registry = { assertTestnet: async () => undefined } as never;

  it('maps block item statuses, NOT_FOUND to absent', async () => {
    const statuses = [TransactionStatusEnum.Finalized, TransactionStatusEnum.Committed, TransactionStatusEnum.Received];
    let i = 0;
    const chain = new GrpcOnboardChain(client({ getBlockItemStatus: async () => ({ status: statuses[i++] }) }), registry);
    expect([await chain.status(HASH), await chain.status(HASH), await chain.status(HASH)]).toEqual(['finalized', 'committed', 'received']);
    const missing = new GrpcOnboardChain(
      client({
        getBlockItemStatus: async () => {
          throw Object.assign(new Error('not found'), { name: 'RpcError', code: 'NOT_FOUND', methodName: 'x', serviceName: 'y' });
        },
      }),
      registry,
    );
    expect(await missing.status(HASH)).toBe('absent');
  });

  it('reads a balance, and names an address that is no account', async () => {
    const address = '3bo3GZpLcA5mNakdq8uBndAR2JMk2rxYVAryTa3eh1pUYryBNP';
    const funded = new GrpcOnboardChain(client({ getAccountInfo: async () => ({ accountAvailableBalance: { microCcdAmount: 12_000_000n } }) }), registry);
    expect(await funded.balance(address)).toBe(12_000_000n);
    const none = new GrpcOnboardChain(
      client({
        getAccountInfo: async () => {
          throw Object.assign(new Error('account or block not found.'), { name: 'RpcError', code: 'NOT_FOUND', methodName: 'GetAccountInfo', serviceName: 'Queries' });
        },
      }),
      registry,
    );
    await expect(none.balance(address)).rejects.toMatchObject({ code: 'no_account', message: expect.stringContaining(`${address} is not an account on this chain`) });
    const down = new GrpcOnboardChain(
      client({
        getAccountInfo: async () => {
          throw Object.assign(new Error('unavailable'), { code: 'UNAVAILABLE' });
        },
      }),
      registry,
    );
    await expect(down.balance(address)).rejects.toThrow('unavailable');
  });

  it('dry-runs with the sender as invoker and maps rejections', async () => {
    const seen: unknown[] = [];
    const chain = new GrpcOnboardChain(
      client({
        invokeContract: async (req: unknown) => {
          seen.push(req);
          return seen.length === 1
            ? { tag: 'success', usedEnergy: Energy.create(777n) }
            : { tag: 'failure', usedEnergy: Energy.create(1n), reason: { tag: RejectReasonTag.RejectedReceive, rejectReason: -7212 } };
        },
      }),
      registry,
    );
    const u = { sender: OWNER, contract: contractAddress(12802n, 0n), receiveName: 'CIS-8004.register', parameter: fromHex('00'), amount: 0n };
    expect(await chain.dryRun(u)).toEqual({ ok: true, usedEnergy: 777n });
    expect(await chain.dryRun(u)).toEqual({ ok: false, rejectCode: -7212, reason: 'RejectedReceive' });
    expect(AccountAddress.toBase58((seen[0] as { invoker: AccountAddress.Type }).invoker)).toBe(OWNER);
  });

  it('sends recorded V0 bytes as the same transaction', async () => {
    const h = await harness('seller');
    const signed = await h.ownerSigner.signUpdate(
      { sender: OWNER, contract: contractAddress(12802n, 0n), receiveName: 'CIS-8004.register', parameter: fromHex('0000'), amount: 0n },
      { energy: 1200n, nonce: 3n, expiry: 1_800_000_000n },
    );
    let sent: AccountTransactionV0.Type | undefined;
    const chain = new GrpcOnboardChain(
      client({
        sendTransaction: async (tx: AccountTransactionV0.Type) => {
          sent = tx;
          return TransactionHash.fromHexString(signed.txHash);
        },
      }),
      registry,
    );
    expect(await chain.send(signed.blockItemHex)).toBe(signed.txHash);
    expect(sent?.header.nonce.value).toBe(3n);
  });

  it('reports a wrong network as wrong_network', async () => {
    const chain = new GrpcOnboardChain(client({}), { assertTestnet: async () => Promise.reject(new Error('genesis differs')) } as never);
    await expect(chain.assertTestnet()).rejects.toThrow(expect.objectContaining({ code: 'wrong_network' }));
  });

  it('matches ownerOfKey on the exact key id only', async () => {
    const pub = bytes32('k');
    const key = ed25519KeyId(pub);
    const reg = (publicKey: string) => ({ owner: OWNER, status: 'Active', externalKey: { namespace: key.namespace, keyType: 'ed25519', publicKey } });
    const exact = new GrpcOnboardChain(client({}), { ownerOfKey: async () => reg(toHex(pub)) } as never);
    expect(await exact.ownerOfKey(key)).toEqual({ owner: OWNER, status: 'Active' });
    const other = new GrpcOnboardChain(client({}), { ownerOfKey: async () => reg('00'.repeat(32)) } as never);
    expect(await other.ownerOfKey(key)).toBeNull();
  });

  it('reads balances, nonces and block finalization', async () => {
    const chain = new GrpcOnboardChain(
      client({
        getAccountInfo: async () => ({ accountAvailableBalance: { microCcdAmount: 42n } }),
        getNextAccountNonce: async () => ({ nonce: { value: 9n } }),
        waitForTransactionFinalization: async () => ({
          blockHash: BlockHash.fromHexString(BLOCK),
          summary: accountSummary({ transactionType: TransactionKindString.Update, events: [] }),
        }),
      }),
      registry,
    );
    expect(await chain.balance(OWNER)).toBe(42n);
    expect(await chain.nextNonce(OWNER)).toBe(9n);
    expect((await chain.waitForFinalization(HASH, 1000)).blockHash).toBe(BLOCK);
  });
});

describe('v0TransactionHash', () => {
  it('is the hash the testnet node returned for the live S1 register transaction', async () => {
    const vector = JSON.parse(await fsp.readFile(new URL('./fixtures/s1-register-tx.json', import.meta.url), 'utf8')) as {
      transactionHex: string;
      nodeHash: string;
      webSdkHash: string;
    };
    const tx = AccountTransactionV0.deserialize(Uint8Array.from(fromHex(vector.transactionHex)).buffer);
    expect(v0TransactionHash(tx)).toBe(vector.nodeHash);
    // web-sdk 12.0.2 hashes without the block item kind byte and gets another value.
    expect(toHex(Transaction.getAccountTransactionHash(tx))).toBe(vector.webSdkHash);
    expect(vector.webSdkHash).not.toBe(vector.nodeHash);
  });
});

describe('card adapters', () => {
  it('stores content-addressed cards once and refuses mismatches', async () => {
    const dir = await tempDir();
    const store = new DirCardStore(path.join(dir, 'cards'));
    const bytes = new TextEncoder().encode('{"a":1}');
    const sha = sha256Hex(bytes);
    const file = await store.put(sha, bytes);
    expect(file).toBe(path.join(dir, 'cards', `${sha}.json`));
    expect(await store.put(sha, bytes)).toBe(file);
    await expect(store.put('00'.repeat(32), bytes)).rejects.toThrow(expect.objectContaining({ code: 'card_invalid' }));
    await fsp.writeFile(file, 'other');
    await expect(store.put(sha, bytes)).rejects.toThrow(expect.objectContaining({ code: 'card_invalid' }));
  });

  it('only fetches https cards, never private addresses', async () => {
    const fetcher = new SafeCardFetcher({ resolve: async () => [{ address: '127.0.0.1', family: 4 }] });
    expect(await fetcher.fetch('http://opentab.example/cards/x.json')).toEqual({ ok: false, error: 'card URLs must be https' });
    const r = await fetcher.fetch('https://opentab.example/cards/x.json');
    expect(r.ok).toBe(false);
  });
});

describe('HostedRegistryMcp and McpBuilders', () => {
  it('calls uncached and normalizes check-badge issues', async () => {
    const calls: unknown[] = [];
    const hosted = {
      callTool: async (name: string, args: unknown, opts: unknown) => {
        calls.push([name, args, opts]);
        return { parameter_hex: 'ABCD' };
      },
      checkBadge: async () => ({ badgeValid: false, issues: ['x', { code: 'y' }] }),
    };
    const mcp = new HostedRegistryMcp(hosted as never);
    expect(await new McpBuilders(mcp).buildRegister({ sender: OWNER, agentUri: null, metadataHashHex: null })).toBe('abcd');
    expect(calls[0]).toEqual(['build_register', { sender: OWNER, agent_uri: null, metadata_hash_hex: null }, { cache: false }]);
    expect(await mcp.checkBadge('x')).toEqual({ badgeValid: false, issues: ['x', '{"code":"y"}'] });
  });

  it('refuses malformed builder answers as a mismatch', async () => {
    const answers: unknown[] = [{ parameter_hex: 'xyz' }, { bytes_hex: 'ab' }, { agent_card_json: 5 }, null];
    const b = new McpBuilders({ call: async () => answers.shift(), checkBadge: async () => ({ badgeValid: true, issues: [] }) });
    await expect(b.buildRegister({ sender: OWNER, agentUri: null, metadataHashHex: null })).rejects.toThrow(expect.objectContaining({ code: 'mcp_mismatch' }));
    await expect(b.setAgentWalletBytes({ tokenId: 1n, newWallet: OWNER, deadline: 1n })).rejects.toThrow(expect.objectContaining({ code: 'mcp_mismatch' }));
    await expect(b.buildAgentBadge({ cardJson: '{}', owner: OWNER, tokenId: 1n, agentWallet: OWNER })).rejects.toThrow(expect.objectContaining({ code: 'mcp_mismatch' }));
    await expect(b.buildSetAgentUri({ tokenId: 1n, agentUri: 'x', metadataHashHex: '00', sender: OWNER })).rejects.toThrow(expect.objectContaining({ code: 'mcp_mismatch' }));
  });
});

describe('KeydSessionKeys', () => {
  it('generates once, then loads the same key; refuses another role', async () => {
    const dir = await tempDir();
    const keys = new KeydSessionKeys(path.join(dir, 'keyd'));
    const a = await keys.ensure('scout', 'buyer', { mustExist: false });
    const b = await keys.ensure('scout', 'buyer', { mustExist: true });
    expect(toHex(b.publicKey)).toBe(toHex(a.publicKey));
    expect(a.keyId.namespace).toBe('ccdtab:session-v1');
    await expect(keys.ensure('scout', 'seller', { mustExist: false })).rejects.toThrow(expect.objectContaining({ code: 'key_mismatch' }));
    await expect(keys.ensure('nobody', 'buyer', { mustExist: true })).rejects.toThrow(expect.objectContaining({ code: 'key_mismatch' }));
  });

  it('signs only CIS-8 canonical messages', async () => {
    const dir = await tempDir();
    const keys = new KeydSessionKeys(path.join(dir, 'keyd'));
    await keys.ensure('k', 'seller', { mustExist: false });
    await expect(keys.signCis8('k', new TextEncoder().encode('CCD-TAB/v1/voucher....'))).rejects.toThrow(expect.objectContaining({ code: 'invalid_input' }));
    const sig = await keys.signCis8('k', new TextEncoder().encode('CIS-8/v1/canonical' + 'x'.repeat(10)));
    expect(sig).toHaveLength(64);
  });

  describe('an EVM buyer session key (spec §1.2)', () => {
    const NS = 'eip155:84532';
    const evm = { mustExist: false, keyType: 'secp256k1', namespace: NS } as const;
    const account = bytes32('owner');

    it('generates a secp256k1 key under its namespace once, then loads the same key', async () => {
      const keys = new KeydSessionKeys(path.join(await tempDir(), 'keyd'));
      const a = await keys.ensure('scout-evm', 'buyer', evm);
      expect(a.publicKey).toHaveLength(33);
      expect([2, 3]).toContain(a.publicKey[0]);
      expect(a.keyId).toEqual(secp256k1KeyId(a.publicKey, NS));
      const b = await keys.ensure('scout-evm', 'buyer', { ...evm, mustExist: true });
      expect(toHex(b.publicKey)).toBe(toHex(a.publicKey));
    });

    it('reuses a key keyd created, and signs its own binding with a 65-byte ethereum-personal-sign proof', async () => {
      const dir = path.join(await tempDir(), 'keyd');
      await generateKeyFile(dir, 'scout-evm', 'buyer', { keyType: 'secp256k1', namespace: NS });
      const keys = new KeydSessionKeys(dir);
      const key = await keys.ensure('scout-evm', 'buyer', { ...evm, mustExist: true });
      const input = { account, externalKey: key.keyId };
      const sig = await keys.signCis8('scout-evm', cis8EvmCanonicalMessage(input));
      expect(sig).toHaveLength(65);
      expect([27, 28]).toContain(sig[64]);
      expect(verifyCis8EvmProof(input, sig)).toBe(true);
      expect(verifyCis8EvmProof({ account: bytes32('other'), externalKey: key.keyId }, sig)).toBe(false);
    });

    it('signs nothing but its own ethereum-personal-sign binding', async () => {
      const keys = new KeydSessionKeys(path.join(await tempDir(), 'keyd'));
      const key = await keys.ensure('scout-evm', 'buyer', evm);
      const other = await keys.ensure('other-evm', 'buyer', evm);
      // Another EVM key's binding, the same key under another chain, and its own key under the ed25519 scheme.
      for (const canonical of [
        cis8EvmCanonicalMessage({ account, externalKey: other.keyId }),
        cis8EvmCanonicalMessage({ account, externalKey: secp256k1KeyId(key.publicKey, 'eip155:1') }),
        cis8CanonicalMessage({ account, externalKey: key.keyId, proofScheme: PROOF_SCHEME_SOLANA_ED25519 }),
      ]) {
        await expect(keys.signCis8('scout-evm', canonical)).rejects.toThrow(expect.objectContaining({ code: 'key_mismatch', message: expect.stringContaining('signs only its own') }));
      }
      await expect(keys.signCis8('scout-evm', new TextEncoder().encode('CIS-8/v1/canonical' + 'x'.repeat(10)))).rejects.toThrow(expect.objectContaining({ code: 'invalid_input' }));
      await expect(keys.signCis8('scout-evm', new TextEncoder().encode('CCD-TAB/v1/voucher....'))).rejects.toThrow(expect.objectContaining({ code: 'invalid_input' }));
    });

    it('refuses a key file of the other type, or under another namespace, by name', async () => {
      const dir = path.join(await tempDir(), 'keyd');
      await generateKeyFile(dir, 'scout-evm', 'buyer', { keyType: 'secp256k1', namespace: NS });
      await generateKeyFile(dir, 'scout', 'buyer');
      const keys = new KeydSessionKeys(dir);
      await expect(keys.ensure('scout-evm', 'buyer', { mustExist: true })).rejects.toThrow(
        expect.objectContaining({ code: 'key_mismatch', message: expect.stringContaining(`is an EVM (secp256k1) key under ${NS}, not the ed25519 key asked for`) }),
      );
      await expect(keys.ensure('scout-evm', 'buyer', { mustExist: true })).rejects.toThrow(expect.objectContaining({ message: expect.stringContaining(`--key-type secp256k1 --namespace ${NS}`) }));
      await expect(keys.ensure('scout', 'buyer', { ...evm, mustExist: true })).rejects.toThrow(
        expect.objectContaining({ code: 'key_mismatch', message: expect.stringContaining('is an ed25519 key, not the EVM (secp256k1) key asked for') }),
      );
      await expect(keys.ensure('scout-evm', 'buyer', { ...evm, namespace: 'eip155:1' })).rejects.toThrow(
        expect.objectContaining({ code: 'key_mismatch', message: expect.stringContaining(`bound under ${NS}, not eip155:1`) }),
      );
    });

    it.each([
      ['a seller key', 'seller', evm, 'only a buyer session key may be an EVM'],
      ['an attestor key', 'attestor', evm, 'only a buyer session key may be an EVM'],
      ['no namespace', 'buyer', { mustExist: false, keyType: 'secp256k1' }, 'needs its eip155:<chain id> namespace'],
      ['eip155:0', 'buyer', { ...evm, namespace: 'eip155:0' }, 'needs its eip155:<chain id> namespace'],
      ['a chain id with a leading 0', 'buyer', { ...evm, namespace: 'eip155:084532' }, 'needs its eip155:<chain id> namespace'],
      ['the ed25519 namespace', 'buyer', { ...evm, namespace: 'ccdtab:session-v1' }, 'needs its eip155:<chain id> namespace'],
      ['a namespace for an ed25519 key', 'buyer', { mustExist: false, namespace: NS }, 'only for an EVM (secp256k1) key'],
    ] as const)('refuses an EVM request with %s, and makes no key', async (_n, role, opts, words) => {
      const dir = path.join(await tempDir(), 'keyd');
      const keys = new KeydSessionKeys(dir);
      await expect(keys.ensure('k', role, opts)).rejects.toThrow(expect.objectContaining({ code: 'invalid_input', message: expect.stringContaining(words) }));
      await expect(fsp.readdir(dir)).rejects.toThrow();
    });
  });

  it('refuses a key directory with group or world access', async () => {
    const dir = await tempDir();
    const open = path.join(dir, 'open');
    await fsp.mkdir(open, { mode: 0o755 });
    await fsp.chmod(open, 0o755);
    await expect(new KeydSessionKeys(open).ensure('k', 'buyer', { mustExist: false })).rejects.toThrow();
    expect(accountFor('x')).not.toBe(OWNER);
  });
});
