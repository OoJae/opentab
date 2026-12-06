/**
 * The content of /build and /guides/agent-wallet that a reader acts on: the by-hand code against the
 * codec and spike S1's transaction, the byte tables against the codec, and the files, scripts and
 * variables the pages name against the repository.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  ascii,
  decodeAccountSignatures,
  decodeSetAgentWalletParams,
  ed25519PublicKey,
  ed25519Sign,
  ed25519Verify,
  encodeSetAgentWalletParams,
  fromHex,
  setAgentWalletMessage as codecMessage,
  singleKeyAccountSignatures,
  TESTNET_CIS8004,
  testnetGenesis,
  toHex,
} from '@opentab/codec';
import { serializeTypeValue } from '@concordium/web-sdk';
import { describe, expect, it } from 'vitest';
import {
  dryRunSetAgentWallet,
  proveWallet,
  sendSetAgentWallet,
  setAgentWalletMessage,
  setAgentWalletParameter,
  walletSetNonce,
  walletSignKey,
} from '../src/guides/agentWalletByHand.js';
import { COMMANDS } from '../src/guides/commands.js';
import { agentBadge, checkBadgeUrl } from '../src/guides/links.js';
import { S1 } from '../src/guides/s1Example.js';
import { WALLET_COUNT } from '../src/guides/walletCount.js';
import { MESSAGE_FIELDS } from '../src/pages/AgentWalletGuide.js';
import { GATE_VARIABLES } from '../src/pages/BuildPage.js';

const REPO = join(import.meta.dirname, '..', '..', '..');

/** S1's 162 bytes as the testnet node's data rebuilt them on 26 Nov 2026 (the wallet key verifies them). */
const S1_MESSAGE =
  '4349532d383030342f76312f7365744167656e7457616c6c65741b0500000000000056654dded7d30eb132cedf41e2d032989f40d4f877dea37bdc476ad0508f3112ecad6e0ea7b6c1e738408aaf2230ef2be5d57e518e612ae5e7172f136d8da0470000000000000000704f3bf5a1010000023200000000000000000000000000004221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';

const seed = (n: number): Uint8Array => new Uint8Array(32).fill(n);
/** Any 32 bytes are an account address; this is their Base58Check form. */
const accountOf = (n: number): string => accountAddressToBase58(new Uint8Array(32).fill(n));

describe('the by-hand code (agentWalletByHand.ts)', () => {
  const input = { tokenId: 42n, owner: accountOf(1), newWallet: accountOf(2), nonce: 3n, deadlineMs: 1_795_000_000_000n };

  it('builds the codec’s 162 bytes', () => {
    const mine = setAgentWalletMessage(input);
    const codec = codecMessage({ tokenId: 42n, owner: accountAddressFromBase58(input.owner), newWallet: accountAddressFromBase58(input.newWallet), walletSetNonce: 3n, deadline: input.deadlineMs });
    expect(mine.length).toBe(162);
    expect(toHex(mine)).toBe(toHex(codec));
  });

  it('rebuilds S1’s message from its transaction, and the wallet key verifies it', () => {
    const p = decodeSetAgentWalletParams(fromHex(S1.parameterHex));
    const mine = setAgentWalletMessage({ tokenId: p.tokenId, owner: S1.agent.owner, newWallet: S1.agent.wallet, nonce: S1.walletSetNonce, deadlineMs: p.deadline });
    expect(toHex(mine)).toBe(S1_MESSAGE);
    const signature = decodeAccountSignatures(p.signature)[0]!.signature;
    expect(ed25519Verify(signature, mine, fromHex(S1.walletVerifyKey))).toBe(true);
    // The nonce is part of what is signed: the same signature does not verify for the next nonce.
    expect(ed25519Verify(signature, setAgentWalletMessage({ tokenId: p.tokenId, owner: S1.agent.owner, newWallet: S1.agent.wallet, nonce: 1n, deadlineMs: p.deadline }), fromHex(S1.walletVerifyKey))).toBe(false);
  });

  it('signs raw ed25519 with the wallet key, as the codec does', async () => {
    const message = setAgentWalletMessage(input);
    const signatureHex = await proveWallet(toHex(seed(7)), message);
    expect(signatureHex).toBe(toHex(ed25519Sign(message, seed(7))));
    expect(ed25519Verify(fromHex(signatureHex), message, ed25519PublicKey(seed(7)))).toBe(true);
  });

  it('builds the parameter the codec builds, and S1’s on-chain parameter byte for byte', () => {
    const signatureHex = 'ab'.repeat(64);
    const mine = setAgentWalletParameter({ tokenId: 42n, newWallet: input.newWallet, deadlineMs: input.deadlineMs, signatureHex });
    const codec = encodeSetAgentWalletParams({ tokenId: 42n, newWallet: accountAddressFromBase58(input.newWallet), deadline: input.deadlineMs, signature: singleKeyAccountSignatures(fromHex(signatureHex)) });
    expect(toHex(mine)).toBe(toHex(codec));
    expect(mine.length).toBe(9 + 32 + 8 + 4 + 69);
    const p = decodeSetAgentWalletParams(fromHex(S1.parameterHex));
    const s1 = setAgentWalletParameter({ tokenId: p.tokenId, newWallet: S1.agent.wallet, deadlineMs: p.deadline, signatureHex: toHex(decodeAccountSignatures(p.signature)[0]!.signature) });
    expect(toHex(s1)).toBe(S1.parameterHex);
  });

  it.each([
    ['a 0x prefix', `0x${'ab'.repeat(64)}`],
    ['a trailing line end', `${'ab'.repeat(64)}\r\n`],
    ['a space inside', `${'ab'.repeat(32)} ${'ab'.repeat(32)}`],
    ['63 bytes', 'ab'.repeat(63)],
    ['65 bytes', 'ab'.repeat(65)],
    ['an odd digit', `${'ab'.repeat(63)}a`],
    ['a non-hex digit', `${'ab'.repeat(63)}zz`],
  ])('refuses a signature with %s instead of building a wrong parameter', (_name, signatureHex) => {
    expect(() => setAgentWalletParameter({ tokenId: 42n, newWallet: input.newWallet, deadlineMs: input.deadlineMs, signatureHex })).toThrow('the signature must be 64 bytes: exactly 128 hex digits');
  });

  it('takes a signature in upper-case hex', () => {
    const lower = setAgentWalletParameter({ tokenId: 42n, newWallet: input.newWallet, deadlineMs: input.deadlineMs, signatureHex: 'ab'.repeat(64) });
    expect(toHex(setAgentWalletParameter({ tokenId: 42n, newWallet: input.newWallet, deadlineMs: input.deadlineMs, signatureHex: 'AB'.repeat(64) }))).toBe(toHex(lower));
  });

  it('reads the nonce as Option<u64>, with the token as TokenIdU64', async () => {
    const asked: string[] = [];
    const client = (answer: string) => ({
      invokeContract: async (q: { method: unknown; parameter?: unknown }) => {
        asked.push(`${String(q.method)} ${toHex(new Uint8Array((q.parameter as { buffer: ArrayBuffer }).buffer))}`);
        return { tag: 'success', returnValue: { buffer: fromHex(answer) } } as never;
      },
    });
    // The live module's answer for agent 0 (packages/codec/test/fixtures/testnet-registry.json).
    expect(await walletSetNonce(client('010000000000000000'), 0n)).toBe(0n);
    expect(await walletSetNonce(client('010500000000000000'), 1307n)).toBe(5n);
    await expect(walletSetNonce(client('00'), 9n)).rejects.toThrow(/no agent 9/);
    expect(asked[1]).toBe('CIS-8004.getAgentWalletNonce 081b05000000000000');
  });

  it('takes credential 0, key 0 from the new wallet’s testnet key export, and its signature verifies', async () => {
    // A Browser Wallet key export's shape (web-sdk WalletExportFormat), for a made-up key.
    const exported = (environment: string, address: string) =>
      JSON.stringify({
        type: 'concordium-browser-wallet-account',
        v: 0,
        environment,
        value: {
          address,
          accountKeys: { keys: { 0: { keys: { 0: { signKey: toHex(seed(9)), verifyKey: toHex(ed25519PublicKey(seed(9))) } }, threshold: 1 } }, threshold: 1 },
          credentials: { 0: 'ab'.repeat(48) },
        },
      });
    const key = walletSignKey(exported('testnet', input.newWallet), input.newWallet);
    expect(key).toBe(toHex(seed(9)));
    const message = setAgentWalletMessage(input);
    expect(ed25519Verify(fromHex(await proveWallet(key, message)), message, ed25519PublicKey(seed(9)))).toBe(true);
    expect(() => walletSignKey(exported('mainnet', input.newWallet), input.newWallet)).toThrow(/for mainnet, not testnet/);
    expect(() => walletSignKey(exported('testnet', input.owner), input.newWallet)).toThrow(/not the new wallet/);
  });

  it('dry-runs the call as the owner with no CCD, and adds onboarding’s 20% energy margin', async () => {
    const asked: { invoker: string; method: string; parameter: string; amount: bigint }[] = [];
    const client = (answer: object) => ({
      invokeContract: async (q: { invoker?: unknown; method: unknown; parameter?: unknown; amount?: unknown }) => {
        asked.push({
          invoker: String(q.invoker),
          method: String(q.method),
          parameter: toHex(new Uint8Array((q.parameter as { buffer: ArrayBuffer }).buffer)),
          amount: (q.amount as { microCcdAmount: bigint }).microCcdAmount,
        });
        return answer as never;
      },
    });
    const parameter = fromHex(S1.parameterHex) as Uint8Array<ArrayBuffer>;
    expect(await dryRunSetAgentWallet(client({ tag: 'success', usedEnergy: { value: 1001n } }), S1.agent.owner, parameter)).toBe(1202n);
    expect(asked[0]).toEqual({ invoker: S1.agent.owner, method: 'CIS-8004.setAgentWallet', parameter: S1.parameterHex, amount: 0n });
    const rejected = { tag: 'failure', usedEnergy: { value: 500n }, reason: { tag: 'RejectedReceive', rejectReason: -3 } };
    await expect(dryRunSetAgentWallet(client(rejected), S1.agent.owner, parameter)).rejects.toThrow('setAgentWallet would be rejected (RejectedReceive, reject code -3)');
  });

  it('sends the parameter from Browser Wallet byte for byte, through a ByteArray schema', async () => {
    const calls: unknown[][] = [];
    const wallet = { sendTransaction: async (...args: unknown[]) => (calls.push(args), 'ab'.repeat(32)) };
    expect(await sendSetAgentWallet(wallet as never, S1.agent.owner, fromHex(S1.parameterHex), 1202n)).toBe('ab'.repeat(32));
    const [sender, type, payload, json, schema] = calls[0] as [unknown, number, Record<string, unknown>, string, { type: string; value: string }];
    expect(String(sender)).toBe(S1.agent.owner);
    expect(type).toBe(2); // AccountTransactionType.Update
    expect((payload.amount as { microCcdAmount: bigint }).microCcdAmount).toBe(0n);
    expect(payload.address).toMatchObject({ index: 12802n, subindex: 0n });
    expect(String(payload.receiveName)).toBe('CIS-8004.setAgentWallet');
    expect((payload.maxContractExecutionEnergy as { value: bigint }).value).toBe(1202n);
    // What the wallet makes of the JSON and the schema is S1's on-chain parameter.
    expect(schema.type).toBe('parameter');
    const schemaBytes = Uint8Array.from(Buffer.from(schema.value, 'base64'));
    expect(toHex(new Uint8Array(serializeTypeValue(json, schemaBytes.buffer).buffer))).toBe(S1.parameterHex);
  });
});

describe('the guide’s byte tables', () => {
  it('lists the message fields in the codec’s order and sizes', () => {
    expect(MESSAGE_FIELDS.reduce((n, f) => n + f.size, 0)).toBe(162);
    const message = fromHex(S1_MESSAGE);
    const at = (name: string): Uint8Array => {
      let start = 0;
      for (const f of MESSAGE_FIELDS) {
        if (f.name === name) return message.subarray(start, start + f.size);
        start += f.size;
      }
      throw new Error(name);
    };
    expect(at('tag')).toEqual(ascii('CIS-8004/v1/setAgentWallet'));
    expect(new DataView(at('token_id').slice().buffer).getBigUint64(0, true)).toBe(S1.agent.tokenId);
    expect(at('owner')).toEqual(accountAddressFromBase58(S1.agent.owner));
    expect(at('new_wallet')).toEqual(accountAddressFromBase58(S1.agent.wallet));
    expect(new DataView(at('wallet_set_nonce').slice().buffer).getBigUint64(0, true)).toBe(0n);
    expect(toHex(at('contract_address'))).toBe(`${toHex(new Uint8Array([2, 0x32, 0, 0, 0, 0, 0, 0]))}${'00'.repeat(8)}`);
    expect(TESTNET_CIS8004.index).toBe(12802n);
    expect(at('genesis_hash')).toEqual(testnetGenesis());
  });

  it('names S1 as the spikes record does', () => {
    const spikes = JSON.parse(readFileSync(join(REPO, 'docs/deployments/testnet-spikes.json'), 'utf8')) as { agent: { tokenId: string; badge: string; owner: string }; S1: { setAgentWallet: { txHash: string }; confirmed: { agentOfWallet: string } } };
    expect(S1.setAgentWalletTx).toBe(spikes.S1.setAgentWallet.txHash);
    expect(agentBadge(S1.agent.tokenId)).toBe(spikes.agent.badge);
    expect(S1.agent.wallet).toBe(spikes.S1.confirmed.agentOfWallet);
    // At its register block the agent's wallet was its owner; S1 then set another account.
    expect(S1.walletAtRegister).toBe(spikes.agent.owner);
    expect(S1.agent.wallet).not.toBe(S1.agent.owner);
    expect(checkBadgeUrl(1492n)).toBe('https://agent-registry-mcp.concordium.com/v1/check-badge/JyP9XtTXRhLajMtEAWF3L?network=testnet');
  });

  it('states a count whose parts add up, of one block', () => {
    const c = WALLET_COUNT;
    expect(c.separateOurs + c.separateOthers).toBe(c.separate);
    expect(c.separate + c.walletIsOwner + c.noWallet).toBe(c.active);
    expect(c.active).toBeLessThanOrEqual(c.registered);
    expect(c.separateOtherOwners).toBeLessThanOrEqual(c.separateOthers);
    expect(c.blockHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Number.isNaN(Date.parse(c.countedAt))).toBe(false);
    // The census script the guide links to is in the repository.
    expect(existsSync(join(REPO, 'scripts/testnet/count-agent-wallets.ts'))).toBe(true);
  });
});

/** The `opentab` commands are parsed with the CLI's own options in packages/cli/test/webCommands.test.ts. */
describe('every command the pages show', () => {
  const entries = Object.entries(COMMANDS) as [string, { text: string; unreleased?: boolean; checkout?: boolean }][];

  it('runs what a checkout has', () => {
    const keyd = JSON.parse(readFileSync(join(REPO, 'packages/keyd/package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(keyd.scripts['keyd']).toBeDefined();
    expect(existsSync(join(REPO, 'services/tab-gate/Dockerfile'))).toBe(true);
    expect(existsSync(join(REPO, 'packages/client/examples/buyer.ts'))).toBe(true);
    for (const [name, c] of entries.filter(([, x]) => x.checkout === true)) {
      expect(/pnpm --dir (packages|services)\/|docker build -f services\//.test(c.text), name).toBe(true);
    }
  });

  it('names tab-gate variables tab-gate has', () => {
    const example = readFileSync(join(REPO, 'services/tab-gate/.env.example'), 'utf8');
    for (const [names] of GATE_VARIABLES) for (const name of names.split(', ')) expect(example, name).toMatch(new RegExp(`^#? ?${name}=`, 'm'));
  });
});
