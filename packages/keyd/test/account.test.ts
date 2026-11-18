import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AccountAddress,
  AccountTransactionV0,
  AccountTransactionV1,
  CcdAmount,
  ContractAddress,
  Energy,
  Parameter,
  ReceiveName,
  SequenceNumber,
  Transaction,
  TransactionExpiry,
} from '@concordium/web-sdk';
import {
  accountAddressToBase58,
  decodeSetAgentWalletParams,
  ed25519PublicKey,
  ed25519Sign,
  ed25519Verify,
  fromHex,
  SET_AGENT_WALLET_MESSAGE_LENGTH,
  setAgentWalletMessage,
  TESTNET_CIS8004,
  toHex,
} from '@opentab/codec';
import { afterEach, describe, expect, it } from 'vitest';
import { agentWalletProof } from '../src/account/agentWalletProof.js';
import { CcdSignerAccountSigner } from '../src/account/ccdSigner.js';
import { KeyFileAccountSigner } from '../src/account/keyFileSigner.js';
import type { McpToolClient, McpToolResult } from '../src/account/mcpStdio.js';
import { transactionDigest, unsignedTransactionHex } from '../src/account/transaction.js';
import { loadWalletExport, parseWalletExport } from '../src/account/walletExport.js';
import { KeydError } from '../src/errors.js';
import type { SignableTransaction, SponsoredTransaction } from '../src/signer.js';
import { tempDir, testBytes32, testSeed } from './helpers.js';

const W_SEED = testSeed('agent wallet W');
const W2_SEED = testSeed('agent wallet W second key');
const S_SEED = testSeed('sponsor S');
const W_ADDR = accountAddressToBase58(testBytes32('W address'));
const S_ADDR = accountAddressToBase58(testBytes32('S address'));
const OWNER = testBytes32('owner address');
const FIXTURE = fileURLToPath(new URL('./fixtures/fake-ccd-signer.mjs', import.meta.url));

function exportJson(address: string, seeds: Uint8Array[], environment = 'testnet'): Record<string, unknown> {
  const keys: Record<string, unknown> = {};
  seeds.forEach((seed, i) => {
    keys[String(i)] = { signKey: toHex(seed), verifyKey: toHex(ed25519PublicKey(seed)) };
  });
  return {
    type: 'concordium-browser-wallet-account',
    v: 0,
    environment,
    value: {
      address,
      accountKeys: { keys: { '0': { keys, threshold: 1 } }, threshold: 1 },
      credentials: { '0': 'ab'.repeat(48) },
    },
  };
}

async function exportFile(json: unknown, mode = 0o600): Promise<string> {
  const file = path.join(await tempDir(), 'wallet.export');
  await fsp.writeFile(file, JSON.stringify(json), { mode });
  await fsp.chmod(file, mode);
  return file;
}

function settle(sender: string, sponsor?: string): SignableTransaction {
  const builder = Transaction.updateContract(
    {
      amount: CcdAmount.fromMicroCcd(1_500_000n),
      address: ContractAddress.create(4242n, 0n),
      receiveName: ReceiveName.fromString('tab_bureau.settleTab'),
      message: Parameter.fromHexString('0102'),
    },
    Energy.create(30_000n),
  ).addMetadata({
    sender: AccountAddress.fromBase58(sender),
    nonce: SequenceNumber.create(3n),
    expiry: TransactionExpiry.fromEpochSeconds(1_900_000_000n),
  });
  return sponsor === undefined ? builder.build() : builder.addSponsor(AccountAddress.fromBase58(sponsor)).build();
}

const sponsored = (sender = W_ADDR, sponsor = S_ADDR) => settle(sender, sponsor) as SponsoredTransaction;

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  await expect(p).rejects.toSatisfy((e: unknown) => e instanceof KeydError && e.code === code);
}

/** The block item after its kind byte, as the ArrayBuffer web-sdk's deserializers take. */
function body(item: Uint8Array): ArrayBuffer {
  return Uint8Array.from(item.subarray(1)).buffer;
}

function only(sig: Record<number, Record<number, string>>): Uint8Array {
  return fromHex(sig[0]![0]!, 64);
}

describe('unsigned transaction hex (ccd-signer input)', () => {
  it('is kind ‖ empty signature maps ‖ header ‖ payload and parses back with the same digest', () => {
    const v1 = sponsored();
    const hex = unsignedTransactionHex(v1);
    expect(hex.startsWith('030000')).toBe(true);
    const parsed = AccountTransactionV1.deserialize(body(fromHex(hex)));
    expect(parsed.header.sender.address).toBe(W_ADDR);
    expect(parsed.header.sponsor?.address).toBe(S_ADDR);
    expect(AccountTransactionV1.signDigest(parsed)).toEqual(transactionDigest(v1));

    const v0 = settle(W_ADDR);
    const hex0 = unsignedTransactionHex(v0);
    expect(hex0.startsWith('0000')).toBe(true);
    expect(AccountTransactionV0.signDigest(AccountTransactionV0.deserialize(body(fromHex(hex0))))).toEqual(transactionDigest(v0));
  });
});

describe('KeyFileAccountSigner', () => {
  it('signs a sponsored V1 update as sender and as sponsor over the same digest, without mutating it', async () => {
    const w = await KeyFileAccountSigner.fromFile(await exportFile(exportJson(W_ADDR, [W_SEED])));
    const sp = await KeyFileAccountSigner.fromFile(await exportFile(exportJson(S_ADDR, [S_SEED])));
    const tx = sponsored();
    const before = Transaction.toJSONString(tx);
    const senderSig = await w.signAsSender(tx);
    const sponsorSig = await sp.signAsSponsor(tx);
    expect(Transaction.toJSONString(tx)).toBe(before);
    const digest = transactionDigest(tx);
    expect(ed25519Verify(only(senderSig), digest, ed25519PublicKey(W_SEED))).toBe(true);
    expect(ed25519Verify(only(sponsorSig), digest, ed25519PublicKey(S_SEED))).toBe(true);
    // the detached signatures assemble into a finalized block item
    const signed = Transaction.addSponsorSignature(Transaction.addSignature(tx, senderSig) as SponsoredTransaction, sponsorSig);
    const item = Transaction.serializeBlockItem(Transaction.finalize(signed));
    expect(item[0]).toBe(3);
    const back = AccountTransactionV1.deserialize(body(item));
    expect(back.signatures.sponsor).toEqual(sponsorSig);
  });

  it('signs an unsponsored V0 transaction as sender', async () => {
    const w = await KeyFileAccountSigner.fromFile(await exportFile(exportJson(W_ADDR, [W_SEED])));
    const tx = settle(W_ADDR);
    expect(ed25519Verify(only(await w.signAsSender(tx)), transactionDigest(tx), ed25519PublicKey(W_SEED))).toBe(true);
  });

  it('refuses to sign for another account or role', async () => {
    const w = await KeyFileAccountSigner.fromFile(await exportFile(exportJson(W_ADDR, [W_SEED])));
    await expectCode(w.signAsSender(sponsored(S_ADDR, W_ADDR)), 'role_forbidden');
    await expectCode(w.signAsSponsor(sponsored()), 'role_forbidden');
    await expectCode(w.signAsSponsor(settle(W_ADDR) as SponsoredTransaction), 'invalid_message');
  });

  it('refuses when the export holds more keys than the transaction allows', async () => {
    const w = await KeyFileAccountSigner.fromFile(await exportFile(exportJson(W_ADDR, [W_SEED, W2_SEED])));
    await expectCode(w.signAsSender(sponsored()), 'invalid_message');
  });

  it('wipes its keys on destroy', async () => {
    const w = await KeyFileAccountSigner.fromFile(await exportFile(exportJson(W_ADDR, [W_SEED])));
    const tx = sponsored();
    w.destroy();
    expect(ed25519Verify(only(await w.signAsSender(tx)), transactionDigest(tx), ed25519PublicKey(W_SEED))).toBe(false);
  });
});

describe('wallet export loading', () => {
  it('refuses exposed files, other networks, mismatched keys and junk', async () => {
    await expectCode(loadWalletExport(await exportFile(exportJson(W_ADDR, [W_SEED]), 0o644)), 'insecure_permissions');
    await expectCode(loadWalletExport(await exportFile(exportJson(W_ADDR, [W_SEED], 'mainnet'))), 'wrong_network');
    expect(parseWalletExport(exportJson(W_ADDR, [W_SEED], 'mainnet'), { environment: 'mainnet' }).address).toBe(W_ADDR);
    const mismatched = exportJson(W_ADDR, [W_SEED]);
    ((mismatched.value as { accountKeys: { keys: Record<string, { keys: Record<string, { verifyKey: string }> }> } }).accountKeys.keys['0']!.keys['0']!).verifyKey = toHex(
      ed25519PublicKey(S_SEED),
    );
    expect(() => parseWalletExport(mismatched)).toThrow(KeydError);
    expect(() => parseWalletExport(exportJson('not-an-address', [W_SEED]))).toThrow(KeydError);
    expect(() => parseWalletExport({ hello: 1 })).toThrow(KeydError);
    const noKeys = exportJson(W_ADDR, []);
    expect(() => parseWalletExport(noKeys)).toThrow(KeydError);
    const junk = path.join(await tempDir(), 'junk');
    await fsp.writeFile(junk, 'nope', { mode: 0o600 });
    await expectCode(loadWalletExport(junk), 'key_file_invalid');
  });
});

describe('agent wallet proof (162-byte setAgentWallet message)', () => {
  it('raw-signs the codec message with W credential 0 key 0 and builds the parameter', () => {
    const wallet = parseWalletExport(exportJson(W_ADDR, [W_SEED]));
    const input = { tokenId: 1004n, owner: OWNER, walletSetNonce: 2n, deadline: 1_900_000_000_000n };
    const proof = agentWalletProof(wallet, input);
    expect(proof.newWallet).toBe(W_ADDR);
    expect(proof.message).toHaveLength(SET_AGENT_WALLET_MESSAGE_LENGTH);
    expect(proof.message).toEqual(
      setAgentWalletMessage({ ...input, newWallet: wallet.addressBytes, contract: TESTNET_CIS8004 }),
    );
    expect(ed25519Verify(proof.signature, proof.message, ed25519PublicKey(W_SEED))).toBe(true);
    expect(toHex(proof.accountSignatures)).toBe(`0100010000${toHex(proof.signature)}`);
    const params = decodeSetAgentWalletParams(proof.parameter);
    expect(params).toMatchObject({ tokenId: 1004n, deadline: 1_900_000_000_000n });
    expect(params.newWallet).toEqual(wallet.addressBytes);
    expect(params.signature).toEqual(proof.accountSignatures);
  });

  it('needs credential 0 key 0', () => {
    const json = exportJson(W_ADDR, [W_SEED]);
    const keys = (json.value as { accountKeys: { keys: Record<string, unknown> } }).accountKeys.keys;
    keys['1'] = keys['0'];
    delete keys['0'];
    expect(() => agentWalletProof(parseWalletExport(json), { tokenId: 1n, owner: OWNER, walletSetNonce: 0n, deadline: 1n })).toThrow(
      KeydError,
    );
  });
});

describe('CcdSignerAccountSigner', () => {
  /** An in-process stand-in for ccd-signer's sign_transaction tool. */
  class FakeSigner implements McpToolClient {
    calls: Record<string, unknown>[] = [];
    reply: ((args: Record<string, unknown>) => McpToolResult) | undefined;
    async callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
      expect(name).toBe('sign_transaction');
      this.calls.push(args);
      if (this.reply !== undefined) return this.reply(args);
      const bytes = fromHex(String(args.transactionHex));
      const tx = AccountTransactionV1.deserialize(body(bytes));
      const seed = args.role === 'sender' ? W_SEED : S_SEED;
      const address = args.role === 'sender' ? tx.header.sender.address : tx.header.sponsor!.address;
      const sig = toHex(ed25519Sign(AccountTransactionV1.signDigest(tx), seed));
      return { structuredContent: { address, roleSigned: args.role, newSignature: { '0': { '0': sig } }, isFullySigned: false } };
    }
    async close(): Promise<void> {}
  }

  it('asks sign_transaction for the role and returns a verifying detached signature', async () => {
    const fake = new FakeSigner();
    const w = new CcdSignerAccountSigner({ address: W_ADDR, client: fake });
    const sp = new CcdSignerAccountSigner({ address: S_ADDR, client: fake });
    const tx = sponsored();
    const digest = transactionDigest(tx);
    expect(ed25519Verify(only(await w.signAsSender(tx)), digest, ed25519PublicKey(W_SEED))).toBe(true);
    expect(ed25519Verify(only(await sp.signAsSponsor(tx)), digest, ed25519PublicKey(S_SEED))).toBe(true);
    expect(fake.calls[0]).toMatchObject({ role: 'sender', network: 'testnet', maxSignatures: 1, finalize: false, transactionHex: unsignedTransactionHex(tx) });
    expect(fake.calls[1]).toMatchObject({ role: 'sponsor' });
  });

  it('checks the role locally before calling, and validates the answer', async () => {
    const fake = new FakeSigner();
    const w = new CcdSignerAccountSigner({ address: W_ADDR, client: fake });
    await expectCode(w.signAsSender(sponsored(S_ADDR, W_ADDR)), 'role_forbidden');
    expect(fake.calls).toHaveLength(0);

    fake.reply = () => ({ content: [{ type: 'text', text: 'Address is not managed' }], isError: true });
    await expect(w.signAsSender(sponsored())).rejects.toThrow(/not managed/);
    fake.reply = () => ({ structuredContent: { address: W_ADDR, roleSigned: 'sponsor', newSignature: { '0': { '0': 'ab'.repeat(64) } } } });
    await expectCode(w.signAsSender(sponsored()), 'unavailable');
    fake.reply = () => ({ structuredContent: { address: S_ADDR, roleSigned: 'sender', newSignature: { '0': { '0': 'ab'.repeat(64) } } } });
    await expectCode(w.signAsSender(sponsored()), 'unavailable');
    fake.reply = () => ({ structuredContent: { address: W_ADDR, roleSigned: 'sender', newSignature: { '0': { '0': 'zz' } } } });
    await expectCode(w.signAsSender(sponsored()), 'unavailable');
    fake.reply = () => ({ structuredContent: { address: W_ADDR, roleSigned: 'sender', newSignature: {} } });
    await expectCode(w.signAsSender(sponsored()), 'unavailable');
    fake.reply = () => ({
      structuredContent: { address: W_ADDR, roleSigned: 'sender', newSignature: { '0': { '0': 'ab'.repeat(64), '1': 'cd'.repeat(64) } } },
    });
    await expectCode(w.signAsSender(sponsored()), 'unavailable');
    // a text-only result is parsed as JSON
    fake.reply = () => ({ content: [{ type: 'text', text: JSON.stringify({ address: W_ADDR, roleSigned: 'sender', newSignature: { '0': { '0': 'ab'.repeat(64) } } }) }] });
    expect(only(await w.signAsSender(sponsored()))).toHaveLength(64);
    expect(() => new CcdSignerAccountSigner({ address: 'bogus', client: fake })).toThrow(KeydError);
  });

  describe('over stdio with a child process', () => {
    const signers: CcdSignerAccountSigner[] = [];
    afterEach(async () => {
      for (const s of signers.splice(0)) await s.close();
    });

    function child(address: string, seed: Uint8Array, mode = 'ok'): CcdSignerAccountSigner {
      const s = new CcdSignerAccountSigner({
        address,
        command: process.execPath,
        args: [FIXTURE],
        env: { ...process.env, FAKE_SIGNER_SEED: toHex(seed), FAKE_SIGNER_ADDRESS: address, FAKE_SIGNER_MODE: mode },
        timeoutMs: 10_000,
      });
      signers.push(s);
      return s;
    }

    it('initializes, answers the server ping, and signs as sender then sponsor on one process', async () => {
      const w = child(W_ADDR, W_SEED);
      const tx = sponsored();
      const digest = transactionDigest(tx);
      expect(ed25519Verify(only(await w.signAsSender(tx)), digest, ed25519PublicKey(W_SEED))).toBe(true);
      expect(ed25519Verify(only(await w.signAsSender(sponsored(W_ADDR, W_ADDR))), transactionDigest(sponsored(W_ADDR, W_ADDR)), ed25519PublicKey(W_SEED))).toBe(true);
      const sp = child(S_ADDR, S_SEED);
      expect(ed25519Verify(only(await sp.signAsSponsor(tx)), digest, ed25519PublicKey(S_SEED))).toBe(true);
    });

    it('surfaces tool errors, wrong answers and a dead process as errors', async () => {
      const wrong = child(W_ADDR, W_SEED, 'wrong-role');
      await expectCode(wrong.signAsSender(sponsored()), 'unavailable');
      const crash = child(W_ADDR, W_SEED, 'crash');
      await expectCode(crash.signAsSender(sponsored()), 'unavailable');
      const missing = new CcdSignerAccountSigner({ address: W_ADDR, command: path.join(await tempDir(), 'no-such-binary') });
      signers.push(missing);
      await expectCode(missing.signAsSender(sponsored()), 'unavailable');
    });
  });
});
