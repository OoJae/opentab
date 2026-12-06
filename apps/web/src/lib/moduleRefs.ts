/**
 * Module-reference checks in the browser, as the CLI makes them before its registry reads
 * (`verify agents`: @opentab/registry's `assertRegistryModules`, whose module needs Node): the live
 * `sourceModule` and init name of the CIS-8004 `<12802,0>` and CIS-8 `<12801,0>` instances (gRPC
 * GetInstanceInfo) must be the pinned ones (@opentab/registry/browser `CIS8004`, `CIS8`). A mismatch
 * means a registry was upgraded and its byte layouts can no longer be trusted until a human re-pins
 * them; every registry read then fails with {@link RegistryChangedError}.
 *
 * And the bureau: `tab_bureau` as docs/deployments/testnet.json records it (its instance, not the
 * site's `config.json`), whose live module the verify page reads from the node and compares with
 * the verifiable build ({@link bureauModuleVerdict}).
 */
import { type ContractAddress, contractAddress, formatContractAddress } from '@opentab/codec';
import { CIS8, CIS8004, type RegistryContract } from '@opentab/registry/browser';
import deployment from '../../../../docs/deployments/testnet.json' with { type: 'json' };

/** The module a contract instance runs and its init name (gRPC GetInstanceInfo). */
export interface InstanceModule {
  /** The module reference, lowercase hex. */
  readonly moduleRef: string;
  /** `init_<contract name>`. */
  readonly name: string;
}

/** Reads an instance's module at the end of `blockHash` (default: the last finalized block). */
export type InstanceModuleRead = (contract: ContractAddress, blockHash?: string) => Promise<InstanceModule>;

export interface ModuleRefStatus {
  readonly label: RegistryContract['label'];
  readonly address: string;
  readonly expectedModule: string;
  readonly actualModule: string;
  readonly expectedName: string;
  readonly actualName: string;
  readonly ok: boolean;
}

/** The pinned registries, as @opentab/registry pins them (its PINNED_REGISTRIES). */
export const PINNED_REGISTRIES: readonly RegistryContract[] = [CIS8004, CIS8];

/** Thrown by {@link assertRegistryModules} when a registry runs another module than its pin. */
export class RegistryChangedError extends Error {
  override readonly name = 'RegistryChangedError';
  readonly changed: readonly ModuleRefStatus[];
  constructor(changed: readonly ModuleRefStatus[]) {
    super(
      `a registry was upgraded since it was pinned, so its reads are not trusted: ${changed
        .map((c) => `${c.label} ${c.address} runs ${c.actualName} ${c.actualModule}, pinned ${c.expectedName} ${c.expectedModule}`)
        .join('; ')}`,
    );
    this.changed = changed;
  }
}

/** Both registries' modules and init names against their pins. */
export async function checkRegistryModules(read: InstanceModuleRead, blockHash?: string): Promise<readonly ModuleRefStatus[]> {
  return Promise.all(
    PINNED_REGISTRIES.map(async (c): Promise<ModuleRefStatus> => {
      const actual = await read(contractAddress(c.address.index, c.address.subindex), blockHash);
      const expectedName = `init_${c.contractName}`;
      return {
        label: c.label,
        address: formatContractAddress(c.address),
        expectedModule: c.moduleRef,
        actualModule: actual.moduleRef,
        expectedName,
        actualName: actual.name,
        ok: actual.moduleRef === c.moduleRef && actual.name === expectedName,
      };
    }),
  );
}

/** Like {@link checkRegistryModules}, but throws {@link RegistryChangedError} on any mismatch. */
export async function assertRegistryModules(read: InstanceModuleRead, blockHash?: string): Promise<void> {
  const report = await checkRegistryModules(read, blockHash);
  const changed = report.filter((c) => !c.ok);
  if (changed.length > 0) throw new RegistryChangedError(changed);
}

/** tab_bureau as docs/deployments/testnet.json records it: the instance the verify page checks. */
export const DEPLOYED_BUREAU: ContractAddress = contractAddress(BigInt(deployment.instance.index), BigInt(deployment.instance.subindex));
/** The bureau's contract name, as its instance's init name carries it (`init_tab_bureau`). */
export const BUREAU_INIT_NAME = `init_${deployment.contract}`;

export interface BureauModuleVerdict {
  readonly kind: 'ok' | 'bad';
  readonly text: string;
}

/**
 * What the page says of the bureau module it read from the node: the instance must be a tab_bureau
 * and run `expected` (the verifiable build's module).
 */
export function bureauModuleVerdict(read: InstanceModule, expected: string, bureau: ContractAddress = DEPLOYED_BUREAU): BureauModuleVerdict {
  const where = formatContractAddress(bureau);
  if (read.name !== BUREAU_INIT_NAME) return { kind: 'bad', text: `✗ ${where} is not a tab_bureau instance: it was created with ${read.name}.` };
  if (read.moduleRef === expected) return { kind: 'ok', text: `✓ Read from the node in this browser: tab_bureau ${where} runs the verifiable build.` };
  return { kind: 'bad', text: `✗ Read from the node in this browser: tab_bureau ${where} runs module ${read.moduleRef}, not the verifiable build ${expected}.` };
}
