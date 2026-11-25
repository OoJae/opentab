/**
 * The review tool's real adapters: tab_bureau views and dry runs over the public testnet node, and
 * the admin's key file. The key file is read by path only when `--execute` sends, wrapped by
 * @opentab/onboard's `KeyFileOwnerSigner` (keyd's key-file signer), and wiped after the one send.
 */
import { homedir } from 'node:os';
import path from 'node:path';
import { ContractAddress as SdkContractAddress, Energy, Parameter, ReceiveName } from '@concordium/web-sdk';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import {
  accountAddressToBase58,
  BUREAU_CONTRACT_NAME,
  type ContractAddress,
  contractAddressEqual,
  decodeBureauEvent,
  decodeConfigResult,
  decodeLineOfResult,
  decodeStandingOfResult,
  decodeTabOfResult,
  encodeLineOfParams,
  encodeStandingOfParams,
  encodeTabOfParams,
  type LineView,
  type Standing,
  type StandingKey,
  type TabView,
} from '../../../packages/codec/src/index.js';
import { GrpcOnboardChain, KeyFileOwnerSigner, submitUpdate } from '../../../packages/onboard/src/index.js';
import { RegistryReader } from '../../../packages/registry/src/index.js';
import type { AdminSender, BureauUpdate, ReviewChain } from './review.js';

const copy = (b: Uint8Array): ArrayBuffer => {
  const out = new Uint8Array(b.length);
  out.set(b);
  return out.buffer;
};

export class GrpcReviewChain implements ReviewChain {
  readonly onboard: GrpcOnboardChain;
  readonly #client: ConcordiumGRPCNodeClient;
  readonly #bureau: ContractAddress;

  constructor(client: ConcordiumGRPCNodeClient, bureau: ContractAddress) {
    this.#client = client;
    this.#bureau = bureau;
    this.onboard = new GrpcOnboardChain(client, new RegistryReader(client));
  }

  assertTestnet(): Promise<void> {
    return this.onboard.assertTestnet();
  }

  async #view(entrypoint: string, parameter: Uint8Array): Promise<Uint8Array> {
    const r = await this.#client.invokeContract({
      contract: SdkContractAddress.create(this.#bureau.index, this.#bureau.subindex),
      method: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.${entrypoint}`),
      parameter: Parameter.fromBuffer(copy(parameter)),
      energy: Energy.create(100_000n),
    });
    if (r.tag !== 'success' || r.returnValue === undefined) throw new Error(`tab_bureau.${entrypoint} view failed`);
    return new Uint8Array(r.returnValue.buffer);
  }

  async admin(): Promise<string> {
    return accountAddressToBase58(decodeConfigResult(await this.#view('config', new Uint8Array())).admin);
  }

  async standingOf(key: StandingKey): Promise<Standing> {
    return decodeStandingOfResult(await this.#view('standingOf', encodeStandingOfParams(key)));
  }

  async tabOf(tabId: bigint): Promise<TabView | null> {
    return decodeTabOfResult(await this.#view('tabOf', encodeTabOfParams(tabId)));
  }

  async lineOf(lineId: bigint): Promise<LineView | null> {
    return decodeLineOfResult(await this.#view('lineOf', encodeLineOfParams(lineId)));
  }

  dryRun(update: BureauUpdate) {
    return this.onboard.dryRun(update);
  }
}

/** The admin key file: `--admin-key`, else `DEPLOYER_KEY_FILE`, else `<OPENTAB_KEYS_DIR or ~/opentab-keys>/DEPLOYER.export`. */
export function adminKeyFile(flag: string | undefined, env: NodeJS.ProcessEnv): string {
  if (flag !== undefined && flag !== '') return flag;
  const set = env.DEPLOYER_KEY_FILE;
  if (set !== undefined && set !== '') return set;
  return path.join(env.OPENTAB_KEYS_DIR ?? path.join(homedir(), 'opentab-keys'), 'DEPLOYER.export');
}

/** Opens the admin's key file as a one-shot sender (dry run, sign, send, wait; bureau events decoded). */
export async function keyFileAdminSender(file: string, chain: GrpcReviewChain, bureau: ContractAddress): Promise<AdminSender> {
  const signer = await KeyFileOwnerSigner.fromFile(file);
  return {
    address: signer.address,
    async send(update) {
      const r = await submitUpdate(update, { chain: chain.onboard, signer, finalizationTimeoutMs: 180_000 });
      if (r.kind !== 'sent') throw new Error(`${update.receiveName} was not sent`);
      const events = r.outcome.contractEvents.filter((c) => contractAddressEqual(c.contract, bureau)).flatMap((c) => c.events.map((e) => decodeBureauEvent(e)));
      return { txHash: r.outcome.txHash, events };
    },
    close: () => signer.destroy(),
  };
}
