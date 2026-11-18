/**
 * Registry module-reference checks: compare the live `sourceModule` of each registry instance
 * (gRPC `GetInstanceInfo`) with the pinned references, as `tab_bureau` does on chain with
 * `contract_module_reference` (spec §3.4). A mismatch means the registry was upgraded and its
 * byte layouts can no longer be trusted until a human re-pins them.
 */
import { readFileSync } from 'node:fs';
import { BlockHash, ContractAddress, InitName, ModuleReference } from '@concordium/web-sdk';
import { formatContractAddress, parseContractAddress } from './address.js';
import { CIS8, CIS8004, type RegistryContract } from './constants.js';
import { InvalidInputError, RegistryChangedError } from './errors.js';
import type { RegistryGrpcClient } from './grpc.js';

export interface PinnedRegistries {
  readonly cis8004: RegistryContract;
  readonly cis8: RegistryContract;
}

export const PINNED_REGISTRIES: PinnedRegistries = Object.freeze({ cis8004: CIS8004, cis8: CIS8 });

export interface ModuleRefStatus {
  readonly label: 'cis8004' | 'cis8';
  readonly address: string;
  readonly expectedModule: string;
  readonly actualModule: string;
  readonly expectedName: string;
  readonly actualName: string;
  readonly ok: boolean;
}

export interface ModuleRefReport {
  readonly ok: boolean;
  readonly contracts: readonly ModuleRefStatus[];
}

/** Read both registry instances and compare module refs and contract names with the pins. */
export async function checkRegistryModules(
  client: Pick<RegistryGrpcClient, 'getInstanceInfo'>,
  pinned: PinnedRegistries = PINNED_REGISTRIES,
  blockHash?: string,
): Promise<ModuleRefReport> {
  const block = blockHash === undefined ? undefined : BlockHash.fromHexString(blockHash);
  const contracts = await Promise.all(
    [pinned.cis8004, pinned.cis8].map(async (c): Promise<ModuleRefStatus> => {
      const info = await client.getInstanceInfo(ContractAddress.create(c.address.index, c.address.subindex), block);
      const actualModule = ModuleReference.toHexString(info.sourceModule);
      const actualName = InitName.toString(info.name);
      const expectedName = `init_${c.contractName}`;
      return {
        label: c.label,
        address: formatContractAddress(c.address),
        expectedModule: c.moduleRef,
        actualModule,
        expectedName,
        actualName,
        ok: actualModule === c.moduleRef && actualName === expectedName,
      };
    }),
  );
  return { ok: contracts.every((c) => c.ok), contracts };
}

/** Like {@link checkRegistryModules} but throws {@link RegistryChangedError} on any mismatch. */
export async function assertRegistryModules(
  client: Pick<RegistryGrpcClient, 'getInstanceInfo'>,
  pinned: PinnedRegistries = PINNED_REGISTRIES,
  blockHash?: string,
): Promise<ModuleRefReport> {
  const report = await checkRegistryModules(client, pinned, blockHash);
  if (!report.ok) {
    throw new RegistryChangedError(
      report.contracts
        .filter((c) => !c.ok)
        .map((c) => ({
          contract: `${c.label} ${c.address}`,
          expected: `${c.expectedName} ${c.expectedModule}`,
          actual: `${c.actualName} ${c.actualModule}`,
        })),
    );
  }
  return report;
}

const HASH_RE = /^[0-9a-f]{64}$/;

function manifestEntry(raw: unknown, label: 'cis8004' | 'cis8'): RegistryContract {
  if (typeof raw !== 'object' || raw === null) throw new InvalidInputError(`manifest: missing ${label}`);
  const r = raw as Record<string, unknown>;
  if (typeof r.address !== 'string' || typeof r.moduleRef !== 'string' || typeof r.contractName !== 'string') {
    throw new InvalidInputError(`manifest: ${label} needs address, moduleRef and contractName strings`);
  }
  if (!HASH_RE.test(r.moduleRef)) throw new InvalidInputError(`manifest: ${label} moduleRef is not a hash`);
  if (!r.contractName.startsWith('init_')) throw new InvalidInputError(`manifest: ${label} contractName must start with init_`);
  return Object.freeze({
    label,
    address: Object.freeze(parseContractAddress(r.address)),
    contractName: r.contractName.slice('init_'.length),
    moduleRef: r.moduleRef,
  });
}

/**
 * Parse the registry manifest written by `pnpm registry:fetch`
 * (contracts/tab_bureau/tests/fixtures/registry-modules.json).
 */
export function parseRegistryManifest(json: unknown): PinnedRegistries & { readonly genesis: string } {
  if (typeof json !== 'object' || json === null) throw new InvalidInputError('manifest: not an object');
  const m = json as Record<string, unknown>;
  if (m.network !== 'testnet') throw new InvalidInputError('manifest: network is not testnet');
  if (typeof m.genesisBlock !== 'string' || !HASH_RE.test(m.genesisBlock)) {
    throw new InvalidInputError('manifest: bad genesisBlock');
  }
  const contracts = m.contracts as Record<string, unknown> | undefined;
  return {
    genesis: m.genesisBlock,
    cis8004: manifestEntry(contracts?.cis8004, 'cis8004'),
    cis8: manifestEntry(contracts?.cis8, 'cis8'),
  };
}

/** Where `pnpm registry:fetch` writes the manifest, relative to this file in the monorepo. */
export const REGISTRY_MANIFEST_URL = new URL('../../../contracts/tab_bureau/tests/fixtures/registry-modules.json', import.meta.url);

/** Read and validate the registry manifest (default: the monorepo copy). */
export function readRegistryManifest(path: string | URL = REGISTRY_MANIFEST_URL): PinnedRegistries & { readonly genesis: string } {
  return parseRegistryManifest(JSON.parse(readFileSync(path, 'utf8')));
}

export interface ModuleRefMonitor {
  stop(): void;
}

/**
 * Poll the registries' module refs and report every result; `onChange` fires when the overall
 * status flips (including the first failing check). Meant for a long-running service's alerting.
 */
export function watchRegistryModules(
  client: Pick<RegistryGrpcClient, 'getInstanceInfo'>,
  opts: {
    readonly intervalMs?: number;
    readonly pinned?: PinnedRegistries;
    readonly onReport?: (report: ModuleRefReport) => void;
    readonly onChange: (report: ModuleRefReport) => void;
    readonly onError?: (error: unknown) => void;
  },
): ModuleRefMonitor {
  let lastOk: boolean | undefined;
  let stopped = false;
  const tick = async (): Promise<void> => {
    try {
      const report = await checkRegistryModules(client, opts.pinned ?? PINNED_REGISTRIES);
      if (stopped) return;
      opts.onReport?.(report);
      if (lastOk === undefined ? !report.ok : lastOk !== report.ok) opts.onChange(report);
      lastOk = report.ok;
    } catch (e) {
      if (!stopped) opts.onError?.(e);
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), opts.intervalMs ?? 60_000);
  timer.unref();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
