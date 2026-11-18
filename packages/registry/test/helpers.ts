/**
 * Test helpers: recorded testnet fixtures and a gRPC client that replays them.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AccountAddress,
  BlockHash,
  CcdAmount,
  Energy,
  InitName,
  ModuleReference,
  Parameter,
  ReceiveName,
  RejectReasonTag,
  ReturnValue,
  type AccountInfo,
  type ConsensusStatus,
  type ContractAddress,
  type ContractContext,
  type InstanceInfo,
  type InvokeContractResult,
} from '@concordium/web-sdk';
import { fromHex, type RegistryGrpcClient } from '../src/index.js';

const FIXTURES = join(import.meta.dirname, 'fixtures');

export function fixture<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as T;
}

export interface RecordedInvocation {
  note: string;
  contract: string;
  method: string;
  parameter: string;
  outcome: 'success' | 'failure';
  returnValue?: string | null;
  rejectReason?: number | null;
}

export interface RecordedInstance {
  address: string;
  version: number;
  sourceModule: string;
  name: string;
  owner: string;
  methods: string[];
}

export interface RecordedAccount {
  accountAddress: string;
  accountIndex: string;
  accountThreshold: number;
  accountCredentials: Record<string, unknown>;
}

export interface ChainFixture {
  genesis: string;
  block: string;
  invocations: RecordedInvocation[];
  instances: RecordedInstance[];
  accounts: RecordedAccount[];
}

export const chainFixture = fixture<ChainFixture>('testnet-chain.json');
export const hostedFixture = fixture<{ rest: Record<string, unknown>; mcp: Record<string, unknown> }>('testnet-hosted.json');
export const cardsFixture = fixture<{ cards: { tokenId: string; uri: string; status: number; bodyBase64: string }[] }>(
  'testnet-cards.json',
);

/** Return value bytes of a recorded invocation, by method and note. */
export function recorded(method: string, note: string): Uint8Array {
  const inv = chainFixture.invocations.find((i) => i.method === method && i.note === note);
  if (!inv || inv.outcome !== 'success' || !inv.returnValue) throw new Error(`no recorded success for ${method} ${note}`);
  return fromHex(inv.returnValue);
}

export function cardBytes(tokenId: string): Uint8Array {
  const c = cardsFixture.cards.find((x) => x.tokenId === tokenId);
  if (!c) throw new Error(`no card for ${tokenId}`);
  return Uint8Array.from(Buffer.from(c.bodyBase64, 'base64'));
}

function addrKey(a: ContractAddress.Type): string {
  return `<${a.index},${a.subindex}>`;
}

/** A RegistryGrpcClient that replays testnet-chain.json. Unknown requests throw. */
export class FixtureGrpcClient implements RegistryGrpcClient {
  readonly calls: { method: string; detail: string; blockHash: string | undefined }[] = [];
  /** Override the module ref reported for an instance, e.g. to simulate a registry upgrade. */
  readonly moduleOverride = new Map<string, string>();
  /** Extra or replacement invocations, keyed by `method|parameterHex`. */
  readonly invokeOverride = new Map<string, RecordedInvocation>();

  async invokeContract(context: ContractContext, blockHash?: BlockHash.Type): Promise<InvokeContractResult> {
    const method = ReceiveName.toString(context.method);
    const parameter = context.parameter ? Parameter.toHexString(context.parameter) : '';
    this.calls.push({ method: 'invokeContract', detail: `${method}|${parameter}`, blockHash: blockHash && BlockHash.toHexString(blockHash) });
    const inv =
      this.invokeOverride.get(`${method}|${parameter}`) ??
      chainFixture.invocations.find((i) => i.method === method && i.parameter === parameter);
    if (!inv) throw new Error(`fixture: no recorded invocation for ${method} ${parameter}`);
    if (inv.outcome === 'success') {
      return {
        tag: 'success',
        usedEnergy: Energy.create(600n),
        events: [],
        ...(inv.returnValue ? { returnValue: ReturnValue.fromHexString(inv.returnValue) } : {}),
      };
    }
    return {
      tag: 'failure',
      usedEnergy: Energy.create(600n),
      reason: {
        tag: RejectReasonTag.RejectedReceive,
        contractAddress: context.contract,
        receiveName: context.method,
        rejectReason: inv.rejectReason ?? -1,
        parameter: context.parameter ?? Parameter.empty(),
      },
    } as InvokeContractResult;
  }

  async getInstanceInfo(address: ContractAddress.Type, blockHash?: BlockHash.Type): Promise<InstanceInfo> {
    const key = addrKey(address);
    this.calls.push({ method: 'getInstanceInfo', detail: key, blockHash: blockHash && BlockHash.toHexString(blockHash) });
    const inst = chainFixture.instances.find((i) => i.address === key);
    if (!inst) throw new Error(`fixture: no instance ${key}`);
    return {
      version: 1,
      amount: CcdAmount.zero(),
      sourceModule: ModuleReference.fromHexString(this.moduleOverride.get(key) ?? inst.sourceModule),
      owner: AccountAddress.fromBase58(inst.owner),
      methods: inst.methods.map((m) => ReceiveName.fromString(m)),
      name: InitName.fromString(inst.name),
    };
  }

  async getAccountInfo(id: unknown, blockHash?: BlockHash.Type): Promise<AccountInfo> {
    const address = AccountAddress.toBase58(id as AccountAddress.Type);
    this.calls.push({ method: 'getAccountInfo', detail: address, blockHash: blockHash && BlockHash.toHexString(blockHash) });
    const acc = chainFixture.accounts.find((a) => a.accountAddress === address);
    if (!acc) throw new Error(`fixture: no account ${address}`);
    return {
      accountAddress: AccountAddress.fromBase58(acc.accountAddress),
      accountIndex: BigInt(acc.accountIndex),
      accountThreshold: acc.accountThreshold,
      accountCredentials: structuredClone(acc.accountCredentials),
    } as unknown as AccountInfo;
  }

  async getConsensusStatus(): Promise<ConsensusStatus> {
    return {
      genesisBlock: BlockHash.fromHexString(chainFixture.genesis),
      lastFinalizedBlock: BlockHash.fromHexString(chainFixture.block),
    } as unknown as ConsensusStatus;
  }

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }
}
