/**
 * tab_bureau and CIS-8 view reads at a given block, through the {@link ChainPort}, with codec
 * parameters and strict codec decoders.
 */
import {
  BUREAU_CONTRACT_NAME,
  bytesEqual,
  BUREAU_ENTRYPOINTS,
  CIS8_CONTRACT_NAME,
  decodeCapOfResult,
  decodeLineOfResult,
  decodeOwnerOfKeyResult,
  decodeSellerOfResult,
  decodeStandingOfResult,
  decodeTabOfResult,
  decodeWith,
  encodeCapOfParams,
  encodeLineOfParams,
  encodeOwnerOfKeyParams,
  encodeSellerOfParams,
  encodeStandingOfParams,
  encodeTabOfParams,
  type ExternalKeyId,
  type LineView,
  type Registration,
  registration,
  type SellerView,
  type Standing,
  type StandingKey,
  type TabView,
  testnetGenesis,
  wire,
} from '@opentab/codec';
import type { ChainPort, ContractRef } from '../chain/types.js';

export class BureauReader {
  readonly #chain: ChainPort;
  readonly #bureau: ContractRef;

  constructor(chain: ChainPort, bureau: ContractRef) {
    this.#chain = chain;
    this.#bureau = bureau;
  }

  #view(entrypoint: string, parameter: Uint8Array, blockHash: string): Promise<Uint8Array> {
    return this.#chain.invoke(this.#bureau, `${BUREAU_CONTRACT_NAME}.${entrypoint}`, parameter, blockHash);
  }

  async sellerOf(token: bigint, blockHash: string): Promise<SellerView | null> {
    return decodeSellerOfResult(await this.#view(BUREAU_ENTRYPOINTS.sellerOf, encodeSellerOfParams(token), blockHash));
  }

  async lineOf(lineId: bigint, blockHash: string): Promise<LineView | null> {
    return decodeLineOfResult(await this.#view(BUREAU_ENTRYPOINTS.lineOf, encodeLineOfParams(lineId), blockHash));
  }

  async tabOf(tabId: bigint, blockHash: string): Promise<TabView | null> {
    return decodeTabOfResult(await this.#view(BUREAU_ENTRYPOINTS.tabOf, encodeTabOfParams(tabId), blockHash));
  }

  /** All zero for an unknown key. */
  async standingOf(key: StandingKey, blockHash: string): Promise<Standing> {
    return decodeStandingOfResult(await this.#view(BUREAU_ENTRYPOINTS.standingOf, encodeStandingOfParams(key), blockHash));
  }

  async capOf(key: StandingKey, tier: number, blockHash: string): Promise<bigint> {
    return decodeCapOfResult(await this.#view(BUREAU_ENTRYPOINTS.capOf, encodeCapOfParams({ key, tier }), blockHash));
  }
}

/** The live CIS-8 `view` result: every registration (u32 count), the genesis hash and the admin. */
export interface Cis8ViewResult {
  registrations: Registration[];
  genesis: Uint8Array;
  admin: Uint8Array | null;
}

export const cis8ViewResult = wire.struct<Cis8ViewResult>('Cis8View', [
  ['registrations', wire.vec(registration, 4)],
  ['genesis', wire.hash],
  ['admin', wire.option(wire.accountAddress)],
]);

export class Cis8Reader {
  readonly #chain: ChainPort;
  readonly #cis8: ContractRef;

  constructor(chain: ChainPort, cis8: ContractRef) {
    this.#chain = chain;
    this.#cis8 = cis8;
  }

  /** Every registration (Active and Revoked) at the end of `blockHash`; the view must be about testnet. */
  async registrations(blockHash: string): Promise<Registration[]> {
    const bytes = await this.#chain.invoke(this.#cis8, `${CIS8_CONTRACT_NAME}.view`, new Uint8Array(0), blockHash);
    const view = decodeWith(cis8ViewResult, bytes, 'CIS-8 view result');
    if (!bytesEqual(view.genesis, testnetGenesis())) throw new Error('the CIS-8 view names another genesis block');
    return view.registrations;
  }

  async ownerOfKey(key: ExternalKeyId, blockHash: string): Promise<Registration | null> {
    return decodeOwnerOfKeyResult(await this.#chain.invoke(this.#cis8, `${CIS8_CONTRACT_NAME}.ownerOfKey`, encodeOwnerOfKeyParams(key), blockHash));
  }
}
