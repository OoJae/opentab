/**
 * Test doubles: a fake testnet node that executes CIS-8004 / CIS-8 / tab_bureau onboarding calls
 * from real signed V0 transactions, a fake hosted MCP whose builders serialize with the live
 * modules' embedded schemas (an implementation independent of the codec), wallet export files,
 * and in-memory card hosting.
 */
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AccountAddress,
  AccountTransactionType,
  AccountTransactionV0,
  ContractName,
  EntrypointName,
  Parameter,
  ReceiveName,
  serializeUpdateContractParameters,
  Transaction,
} from '@concordium/web-sdk';
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  type ContractAddress,
  contractAddress,
  contractAddressEqual,
  decodeAccountSignatures,
  decodeRegisterExternalKeyParams,
  decodeRegisterSellerParams,
  decodeSetAgentWalletParams,
  ed25519PublicKey,
  ed25519Verify,
  encodeBureauEvent,
  encodeCis8004Event,
  encodeCis8Event,
  encodeExternalKeyId,
  type ExternalKeyId,
  fromHex,
  policyHash,
  PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN,
  type SellerView,
  setAgentWalletMessage,
  cis8CanonicalMessage,
  sha256,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  toHex,
  utf8,
  verifyCis8Canonical,
  verifyCis8EvmProof,
} from '@opentab/codec';
import { type AgentView, localBadgeFor } from './badgeHelper.js';
import { decodeRegisterAgentParams, decodeSetAgentUriParams } from '../src/cis8004.js';
import type {
  CardFetcher,
  CardStore,
  ContractEventLog,
  ContractUpdate,
  DryRunResult,
  OnboardChain,
  RegistryMcp,
  TxOutcome,
  TxStatus,
} from '../src/ports.js';
import { sha256Hex } from '../src/jcs.js';

export const BUREAU = contractAddress(13064n, 0n);

/** Deterministic 32 bytes from a label. */
export function bytes32(label: string): Uint8Array {
  return sha256(utf8(label));
}

export function accountFor(label: string): string {
  return accountAddressToBase58(bytes32(`account ${label}`));
}

export async function tempDir(prefix = 'onboard-'): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  await fsp.chmod(dir, 0o700);
  return dir;
}

/** Writes a Browser Wallet key export (mode 0600) for `address` with one key from `seed`. */
export async function walletExportFile(dir: string, name: string, address: string, seed: Uint8Array): Promise<string> {
  const file = path.join(dir, `${name}.export`);
  const json = {
    type: 'concordium-browser-wallet-account',
    v: 0,
    environment: 'testnet',
    value: {
      address,
      accountKeys: { keys: { '0': { keys: { '0': { signKey: toHex(seed), verifyKey: toHex(ed25519PublicKey(seed)) } }, threshold: 1 } }, threshold: 1 },
      credentials: { '0': 'ab'.repeat(48) },
    },
  };
  await fsp.writeFile(file, JSON.stringify(json), { mode: 0o600 });
  await fsp.chmod(file, 0o600);
  return file;
}

const FIXTURES = fileURLToPath(new URL('../../../contracts/tab_bureau/tests/fixtures/', import.meta.url));

async function schema(name: string): Promise<ArrayBuffer> {
  const buf = await fsp.readFile(path.join(FIXTURES, name));
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

export const CIS8004_SCHEMA = await schema('cis8004.schema.bin');
export const CIS8_SCHEMA = await schema('cis8.schema.bin');

/** Schema-driven serialization of a registry parameter (independent of @opentab/codec). */
export function schemaSerialize(contract: 'CIS-8004' | 'CIS-8', entrypoint: string, json: unknown): string {
  const p = serializeUpdateContractParameters(
    ContractName.fromString(contract),
    EntrypointName.fromString(entrypoint),
    json,
    contract === 'CIS-8004' ? CIS8004_SCHEMA : CIS8_SCHEMA,
  );
  return toHex(new Uint8Array(Parameter.toBuffer(p)));
}

/** CIS-2 TokenIdU64 hex as the schema JSON takes it. */
export function tokenIdHex(tokenId: bigint): string {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, tokenId, true);
  return toHex(b);
}

interface Agent {
  owner: string;
  wallet: string | null;
  uri: string | null;
  hash: Uint8Array | null;
  nonce: bigint;
}

interface Landed {
  outcome: TxOutcome;
}

type Applied = { readonly ok: true; readonly events: ContractEventLog[] } | { readonly ok: false; readonly code: number };

export interface FakeChainOptions {
  readonly now: () => number;
}

/** A fake testnet node with the three contracts onboarding touches. */
export class FakeChain implements OnboardChain {
  readonly agents = new Map<bigint, Agent>();
  readonly keys = new Map<string, { owner: string; status: 'Active' | 'Revoked' }>();
  readonly sellers = new Map<bigint, SellerView>();
  readonly balances = new Map<string, bigint>();
  readonly nonces = new Map<string, bigint>();
  /** Public keys of wallet accounts (to check setAgentWallet proofs like the contract does). */
  readonly walletKeys = new Map<string, Uint8Array>();
  readonly landed = new Map<string, Landed>();
  /** Every send call, resends included. */
  readonly sends: string[] = [];
  /** The parameter of every transaction that reached the chain, by entrypoint. */
  readonly #landedParams: { receiveName: string; parameter: Uint8Array }[] = [];
  readonly dryRuns: string[] = [];
  nextToken = 100n;
  testnet = true;
  /** Next send throws; `landed` decides whether the transaction reached the node first. */
  failNextSend: 'none' | 'not-landed' | 'landed' = 'none';
  /** waitForFinalization throws this many times (the transaction itself has landed). */
  failWaits = 0;
  readonly rejectDryRun = new Map<string, number>();
  readonly rejectOnChain = new Map<string, number>();
  readonly #now: () => number;

  constructor(opts: FakeChainOptions) {
    this.#now = opts.now;
  }

  async assertTestnet(): Promise<void> {
    if (!this.testnet) throw new Error('not testnet');
  }

  async agentOf(tokenId: bigint): Promise<AgentView | null> {
    const a = this.agents.get(tokenId);
    if (a === undefined) return null;
    return {
      tokenId,
      ownerAccount: a.owner,
      agentUri: a.uri,
      metadataHash: a.hash === null ? null : toHex(a.hash),
      externalReference: null,
      agentWallet: a.wallet,
      status: 'Active',
      registeredAt: 0n,
      revokedAt: null,
      revocationReason: null,
      onChainMetadata: [],
    };
  }

  async agentWalletNonce(tokenId: bigint): Promise<bigint | null> {
    return this.agents.get(tokenId)?.nonce ?? null;
  }

  async ownerOfKey(key: ExternalKeyId): Promise<{ owner: string; status: 'Active' | 'Revoked' } | null> {
    return this.keys.get(toHex(encodeExternalKeyId(key))) ?? null;
  }

  async sellerOf(bureau: ContractAddress, tokenId: bigint): Promise<SellerView | null> {
    if (!contractAddressEqual(bureau, BUREAU)) throw new Error('unknown bureau');
    return this.sellers.get(tokenId) ?? null;
  }

  async balance(address: string): Promise<bigint> {
    return this.balances.get(address) ?? 0n;
  }

  async nextNonce(address: string): Promise<bigint> {
    return this.nonces.get(address) ?? 1n;
  }

  async dryRun(u: ContractUpdate): Promise<DryRunResult> {
    this.dryRuns.push(u.receiveName);
    const forced = this.rejectDryRun.get(u.receiveName);
    if (forced !== undefined) return { ok: false, rejectCode: forced, reason: 'RejectedReceive' };
    const r = this.#apply(u.sender, u.contract, u.receiveName, u.parameter, false);
    return r.ok ? { ok: true, usedEnergy: 1000n } : { ok: false, rejectCode: r.code, reason: 'RejectedReceive' };
  }

  async send(hex: string): Promise<string> {
    this.sends.push(hex);
    const tx = AccountTransactionV0.deserialize(Uint8Array.from(fromHex(hex)).buffer);
    const hash = toHex(sha256(Transaction.serializeBlockItem(tx)));
    const failure = this.failNextSend;
    this.failNextSend = 'none';
    if (failure === 'not-landed') throw new Error('UNAVAILABLE: connection reset');
    if (!this.landed.has(hash)) this.#land(hash, tx);
    if (failure === 'landed') throw new Error('DEADLINE_EXCEEDED');
    return hash;
  }

  async status(txHash: string): Promise<TxStatus> {
    return this.landed.has(txHash) ? 'finalized' : 'absent';
  }

  async waitForFinalization(txHash: string): Promise<TxOutcome> {
    if (this.failWaits > 0) {
      this.failWaits--;
      throw new Error('timed out waiting for finalization');
    }
    const l = this.landed.get(txHash);
    if (l === undefined) throw new Error(`unknown transaction ${txHash}`);
    return l.outcome;
  }

  /** The parameters of the transactions that reached the chain calling `receiveName`. */
  sentParams(receiveName: string): Uint8Array[] {
    return this.#landedParams.filter((l) => l.receiveName === receiveName).map((l) => l.parameter);
  }

  /** Count of distinct transactions that reached the chain. */
  get txCount(): number {
    return this.landed.size;
  }

  #land(hash: string, tx: AccountTransactionV0.Type): void {
    const sender = AccountAddress.toBase58(tx.header.sender);
    const want = this.nonces.get(sender) ?? 1n;
    if (tx.header.nonce.value !== want) throw new Error(`nonce ${tx.header.nonce.value}, expected ${want}`);
    if (BigInt(Math.floor(this.#now() / 1000)) > tx.header.expiry.expiryEpochSeconds) throw new Error('expired');
    this.nonces.set(sender, want + 1n);
    const p = tx.payload;
    if (p.type !== AccountTransactionType.Update) throw new Error('only UpdateContract');
    const receiveName = ReceiveName.toString(p.receiveName);
    const contract = contractAddress(p.address.index, p.address.subindex);
    const param = new Uint8Array(Parameter.toBuffer(p.message));
    this.#landedParams.push({ receiveName, parameter: param });
    const base = { txHash: hash, blockHash: toHex(bytes32(`block ${hash}`)), sender };
    const forced = this.rejectOnChain.get(receiveName);
    const r: Applied = forced === undefined ? this.#apply(sender, contract, receiveName, param, true) : { ok: false, code: forced };
    this.landed.set(hash, {
      outcome: r.ok
        ? { ...base, ok: true, rejectReason: null, rejectCode: null, contractEvents: r.events }
        : { ...base, ok: false, rejectReason: 'RejectedReceive', rejectCode: r.code, contractEvents: [] },
    });
  }

  /** The three contracts' onboarding entrypoints, with the checks the live ones make. */
  #apply(sender: string, contract: ContractAddress, receiveName: string, param: Uint8Array, commit: boolean): Applied {
    const now = BigInt(this.#now());
    const senderBytes = accountAddressFromBase58(sender);
    try {
      if (contractAddressEqual(contract, TESTNET_CIS8004)) {
        if (receiveName === 'CIS-8004.register') {
          const p = decodeRegisterAgentParams(param);
          const tokenId = this.nextToken;
          if (commit) {
            this.nextToken++;
            this.agents.set(tokenId, { owner: sender, wallet: null, uri: p.agentUri, hash: p.metadataHash, nonce: 0n });
          }
          const ev = encodeCis8004Event({
            type: 'Registered',
            tokenId,
            ownerAccount: senderBytes,
            agentUri: p.agentUri,
            metadataHash: p.metadataHash,
            externalReference: null,
            registeredAt: now,
          });
          const mint = encodeCis8004Event({ type: 'Mint', tokenId, amount: 1n, owner: { kind: 'account', address: senderBytes } });
          return { ok: true, events: [{ contract, events: [mint, ev] }] };
        }
        if (receiveName === 'CIS-8004.setAgentWallet') {
          const p = decodeSetAgentWalletParams(param);
          const a = this.agents.get(p.tokenId);
          if (a === undefined) return { ok: false, code: -7200 };
          if (a.owner !== sender) return { ok: false, code: -7201 };
          if (p.deadline < now) return { ok: false, code: -7213 };
          const wallet = accountAddressToBase58(p.newWallet);
          const pub = this.walletKeys.get(wallet);
          const msg = setAgentWalletMessage({ tokenId: p.tokenId, owner: senderBytes, newWallet: p.newWallet, walletSetNonce: a.nonce, deadline: p.deadline });
          const sigs = decodeAccountSignatures(p.signature);
          if (pub === undefined || sigs.length !== 1 || !ed25519Verify(sigs[0]!.signature, msg, pub)) return { ok: false, code: -7212 };
          if (commit) {
            a.wallet = wallet;
            a.nonce++;
          }
          return { ok: true, events: [{ contract, events: [encodeCis8004Event({ type: 'AgentWalletSet', tokenId: p.tokenId, newWallet: p.newWallet, updatedAt: now })] }] };
        }
        if (receiveName === 'CIS-8004.setAgentURI') {
          const p = decodeSetAgentUriParams(param);
          const a = this.agents.get(p.tokenId);
          if (a === undefined) return { ok: false, code: -7200 };
          if (a.owner !== sender) return { ok: false, code: -7201 };
          if (commit) {
            a.uri = p.agentUri;
            a.hash = p.metadataHash;
          }
          return {
            ok: true,
            events: [{ contract, events: [encodeCis8004Event({ type: 'URIUpdated', tokenId: p.tokenId, agentUri: p.agentUri, metadataHash: p.metadataHash, updatedAt: now })] }],
          };
        }
      }
      if (contractAddressEqual(contract, TESTNET_CIS8) && receiveName === 'CIS-8.registerExternalKey') {
        const p = decodeRegisterExternalKeyParams(param);
        // As the module does: the proof scheme picks the check (an EVM key's r||s||v over EIP-191, or ed25519).
        const proofInput = { account: senderBytes, externalKey: p.externalKey };
        const verified =
          p.proof.scheme === PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN
            ? verifyCis8EvmProof(proofInput, p.proof.signature)
            : verifyCis8Canonical({ ...proofInput, proofScheme: p.proof.scheme }, p.proof.signature);
        if (!verified) return { ok: false, code: -1 };
        const id = toHex(encodeExternalKeyId(p.externalKey));
        if (this.keys.get(id)?.status === 'Active') return { ok: false, code: -2 };
        if (commit) this.keys.set(id, { owner: sender, status: 'Active' });
        const ev = encodeCis8Event({ type: 'ExternalKeyRegistered', owner: senderBytes, externalKey: p.externalKey, proofScheme: p.proof.scheme, metadata: p.metadata });
        return { ok: true, events: [{ contract, events: [ev] }] };
      }
      if (contractAddressEqual(contract, BUREAU) && receiveName === 'tab_bureau.registerSeller') {
        const p = decodeRegisterSellerParams(param);
        const a = this.agents.get(p.sellerToken);
        if (a === undefined || a.owner !== sender) return { ok: false, code: -7308 };
        if (a.wallet === null) return { ok: false, code: -7309 };
        if (this.keys.get(toHex(encodeExternalKeyId(p.sessionKey)))?.owner !== sender) return { ok: false, code: -7310 };
        if (commit) {
          this.sellers.set(p.sellerToken, {
            owner: senderBytes,
            wallet: accountAddressFromBase58(a.wallet),
            idp: 0,
            createdAt: 0n,
            sessionKey: p.sessionKey,
            policy: p.policy,
            registeredAt: now,
            day: 0n,
            tabsToday: 0,
          });
        }
        return { ok: true, events: [{ contract, events: [encodeBureauEvent({ type: 'SellerRegistered', tokenId: p.sellerToken, policyHash: policyHash(p.policy) })] }] };
      }
    } catch {
      return { ok: false, code: -7300 };
    }
    return { ok: false, code: -3 };
  }
}

/** The hosted MCP: builders serialize with the live schemas; `mode` makes it lie or fail. */
export class FakeMcp implements RegistryMcp {
  readonly calls: string[] = [];
  mode: 'honest' | 'lying' | 'down' = 'honest';
  /** `owner` makes build_agent_badge name the owner as the wallet (the MCP's default). */
  badgeWallet: 'agent' | 'owner' = 'agent';
  /** When set, `build_agent_badge` answers with this badge description (text outside the checked fields). */
  badgeDescription: string | null = null;
  hostedBadgeValid = true;
  readonly #chain: FakeChain;

  constructor(chain: FakeChain) {
    this.#chain = chain;
  }

  async call(tool: string, args: Readonly<Record<string, unknown>>): Promise<unknown> {
    this.calls.push(tool);
    if (this.mode === 'down') throw new Error('fetch failed: ECONNREFUSED');
    const a = args as Record<string, string | number | null | Record<string, string> | unknown[]>;
    const lie = (hex: string): string => (this.mode === 'lying' ? `${hex.slice(0, -2)}${hex.endsWith('00') ? '01' : '00'}` : hex);
    switch (tool) {
      case 'build_register':
        return {
          network: 'testnet',
          parameter_hex: lie(
            schemaSerialize('CIS-8004', 'register', {
              agent_uri: a.agent_uri === null ? { None: [] } : { Some: [a.agent_uri] },
              metadata_hash: a.metadata_hash_hex === null ? { None: [] } : { Some: [Array.from(fromHex(String(a.metadata_hash_hex)))] },
              external_reference: { None: [] },
              initial_metadata: [],
            }),
          ),
        };
      case 'set_agent_wallet_canonical_bytes': {
        const tokenId = BigInt(String(a.token_id));
        const agent = this.#chain.agents.get(tokenId);
        if (agent === undefined) throw new Error('no agent');
        const bytes = setAgentWalletMessage({
          tokenId,
          owner: accountAddressFromBase58(agent.owner),
          newWallet: accountAddressFromBase58(String(a.new_wallet)),
          walletSetNonce: agent.nonce,
          deadline: BigInt(Number(a.deadline_unix_ms)),
        });
        return { network: 'testnet', byte_length: 162, bytes_hex: lie(toHex(bytes)), owner_account: agent.owner, wallet_set_nonce: Number(agent.nonce) };
      }
      case 'build_set_agent_wallet':
        return {
          network: 'testnet',
          parameter_hex: lie(
            schemaSerialize('CIS-8004', 'setAgentWallet', {
              token_id: tokenIdHex(BigInt(String(a.token_id))),
              new_wallet: a.new_wallet,
              deadline: new Date(Number(a.deadline_unix_ms)).toISOString(),
              signature: [1, 0, 1, 0, 0, ...fromHex(String(a.signature_hex))],
            }),
          ),
        };
      case 'build_cis8_canonical_bytes': {
        const bytes = cis8CanonicalMessage({
          account: accountAddressFromBase58(String(a.concordium_account)),
          externalKey: { namespace: String(a.external_key_namespace), keyType: String(a.external_key_type), publicKey: fromHex(String(a.external_public_key_hex)) },
          proofScheme: String(a.proof_scheme),
        });
        return { network: 'testnet', bytes_hex: lie(toHex(bytes)) };
      }
      case 'build_cis8_register': {
        const key = a.external_key as Record<string, string>;
        const proof = a.proof as Record<string, string>;
        return {
          network: 'testnet',
          parameter_hex: lie(
            schemaSerialize('CIS-8', 'registerExternalKey', {
              external_key: { namespace: key.namespace, key_type: key.key_type, public_key: Array.from(fromHex(String(key.public_key_hex))) },
              proof: { scheme: proof.scheme, signature: Array.from(fromHex(String(proof.signature_hex))) },
              metadata: [],
            }),
          ),
        };
      }
      case 'build_set_agent_uri':
        return {
          network: 'testnet',
          parameter_hex: lie(
            schemaSerialize('CIS-8004', 'setAgentURI', {
              token_id: tokenIdHex(BigInt(String(a.token_id))),
              agent_uri: { Some: [a.agent_uri] },
              metadata_hash: { Some: [Array.from(fromHex(String(a.metadata_hash_hex)))] },
            }),
          ),
        };
      case 'build_agent_badge': {
        const card = JSON.parse(String(a.card_json)) as Record<string, unknown>;
        const owner = String(a.owner_account);
        const wallet = this.badgeWallet === 'owner' ? owner : String(a.agent_wallet);
        const local = localBadgeFor(BigInt(String(a.token_id)), owner, wallet);
        const badge = this.badgeDescription === null ? local : { ...local, extension: { ...local.extension, description: this.badgeDescription } };
        const caps = (card.capabilities ?? {}) as Record<string, unknown>;
        const exts = Array.isArray(caps.extensions) ? caps.extensions : [];
        card.capabilities = { ...caps, extensions: [badge.extension, ...exts] };
        card.registrations = badge.registrations;
        return { network: 'testnet', action: 'created', agent_card_json: JSON.stringify(card, null, 2) };
      }
      default:
        throw new Error(`unexpected tool ${tool}`);
    }
  }

  async checkBadge(): Promise<{ badgeValid: boolean; issues: readonly string[] }> {
    if (this.mode === 'down') throw new Error('fetch failed');
    return { badgeValid: this.hostedBadgeValid, issues: this.hostedBadgeValid ? [] : ['card not fetched'] };
  }
}

/** Card hosting in memory: `put` stores, `host` publishes at a URL, the fetcher serves it. */
export class MemoryCards implements CardStore, CardFetcher {
  readonly stored = new Map<string, Uint8Array>();
  readonly served = new Map<string, Uint8Array>();

  async put(sha: string, bytes: Uint8Array): Promise<string> {
    if (sha256Hex(bytes) !== sha) throw new Error('hash mismatch');
    this.stored.set(sha, bytes);
    return `memory:${sha}`;
  }

  /** Serves every stored card under `<base>/cards/<sha>.json`. */
  hostAll(base: string): void {
    for (const [sha, bytes] of this.stored) this.served.set(`${base}/cards/${sha}.json`, bytes);
  }

  async fetch(url: string): Promise<{ ok: true; body: Uint8Array } | { ok: false; error: string }> {
    const body = this.served.get(url);
    return body === undefined ? { ok: false, error: 'HTTP 404' } : { ok: true, body };
  }
}
