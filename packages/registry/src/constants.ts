/**
 * Testnet constants (spec/ccd-tab-v1.md §1.1). OpenTab only runs on Concordium TESTNET.
 *
 * The pinned module references must equal contracts/tab_bureau/tests/fixtures/registry-modules.json;
 * test/moduleRefs.test.ts enforces that, so a re-fetch that picks up an upgraded registry fails CI
 * instead of silently moving the pin.
 */

/** Testnet genesis block hash. */
export const TESTNET_GENESIS = '4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796';

/** CAIP-2 chain id: `ccd:` + the first 16 bytes of the genesis hash. */
export const TESTNET_CAIP2 = `ccd:${TESTNET_GENESIS.slice(0, 32)}`;

export const TESTNET_GRPC_HOST = 'grpc.testnet.concordium.com';
export const TESTNET_GRPC_PORT = 20000;

export interface ContractAddr {
  readonly index: bigint;
  readonly subindex: bigint;
}

export interface RegistryContract {
  readonly label: 'cis8004' | 'cis8';
  readonly address: ContractAddr;
  /** Contract name as used in receive names (`<name>.<entrypoint>`). */
  readonly contractName: string;
  /** Pinned module reference (hex). */
  readonly moduleRef: string;
}

export const CIS8004: RegistryContract = Object.freeze({
  label: 'cis8004',
  address: Object.freeze({ index: 12802n, subindex: 0n }),
  contractName: 'CIS-8004',
  moduleRef: '0e57473715d1c2a364fa626b8783688db32b7fac9d0e2fc97043da91e1a7d3eb',
});

export const CIS8: RegistryContract = Object.freeze({
  label: 'cis8',
  address: Object.freeze({ index: 12801n, subindex: 0n }),
  contractName: 'CIS-8',
  moduleRef: '3236c12fade1b559935906df2e0e43a372234eac5d40599d6e6cb12cdd6b9afd',
});

/** The hosted Agent Registry MCP (Streamable HTTP). It defaults to mainnet, so we always pass `network`. */
export const HOSTED_MCP_URL = 'https://agent-registry-mcp.concordium.com/mcp';
/** Base URL of the hosted REST API (check-badge and friends). */
export const HOSTED_REST_BASE = 'https://agent-registry-mcp.concordium.com';
/** The only network this package will ever ask the hosted service about. */
export const HOSTED_NETWORK = 'testnet';

/** A2A extension URI of the Concordium badge block in an Agent Card. */
export const BADGE_EXTENSION_URI = 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1';
