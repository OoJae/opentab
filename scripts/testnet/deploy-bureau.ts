/**
 * Deploys the tab_bureau module and initializes a NEW instance on testnet from the DEPLOYER account.
 * The live instance is never touched: it is upgraded with upgrade-bureau.ts instead
 * (docs/runbooks/bureau-upgrade.md).
 *
 *   cargo concordium build --out target/concordium/tab_bureau.wasm.v1   (in contracts/tab_bureau)
 *   pnpm exec tsx scripts/testnet/deploy-bureau.ts <module.wasm.v1> <attestorPubHex> <ciAttestorPubHex> --admin <address>
 *       dry run: reads no key and sends nothing
 *   pnpm exec tsx scripts/testnet/deploy-bureau.ts <module.wasm.v1> <attestorPubHex> <ciAttestorPubHex> --execute
 *       deploys the module (skipped when it is already on chain) and initializes the instance
 *     [--out <record.json>]   where the record goes (default docs/deployments/testnet.json)
 *
 * The admin is DEPLOYER (--admin, when given with --execute, must be its address). The
 * configuration follows spec/ccd-tab-v1.md section 3.2 (testnet values). Both modes check that the
 * node's genesis is the testnet genesis and refuse when the record file already names an instance:
 * docs/deployments/testnet.json holds the live instance <13064,0> and its history (upgrades,
 * agents), so a new instance goes to another file (--out). --execute reads DEPLOYER's wallet export
 * by path (OPENTAB_KEYS_DIR, default ~/opentab-keys; never printed), sends the transactions, checks
 * that the instance's `config` view returns exactly the init bytes and that the instance holds no
 * CCD, and writes the record.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  AccountAddress,
  BlockHash,
  buildAccountSigner,
  CcdAmount,
  ContractAddress,
  ContractName,
  Energy,
  ModuleReference,
  Parameter,
  parseWallet,
  ReceiveName,
  SequenceNumber,
  Transaction,
  TransactionExpiry,
  TransactionHash,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import {
  accountAddressFromBase58,
  BUREAU_CONTRACT_NAME,
  encodeInitParams,
  fromHex,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  TESTNET_CIS8004_MODULE_HEX,
  TESTNET_CIS8_MODULE_HEX,
  TESTNET_GENESIS_HEX,
  toHex,
  type BureauConfig,
} from '@opentab/codec';

const REPO = resolve(import.meta.dirname, '..', '..');
export const DEFAULT_RECORD = join(REPO, 'docs', 'deployments', 'testnet.json');
const KEYS = process.env.OPENTAB_KEYS_DIR ?? join(homedir(), 'opentab-keys');
const CCD = 1_000_000n;

// ---------------------------------------------------------------------------
// Pure parts (tested in scripts/testnet/test/deploy-bureau.test.ts)

export class UsageError extends Error {}

export const USAGE =
  'usage: deploy-bureau.ts <module.wasm.v1> <attestorPubHex> <ciAttestorPubHex> [--admin <address>] [--out <record.json>] [--execute]';

export interface DeployOptions {
  modulePath: string;
  attestorHex: string;
  ciAttestorHex: string;
  admin: string | undefined;
  out: string;
  execute: boolean;
}

const HEX32 = /^[0-9a-f]{64}$/;

export function parseDeployCli(argv: string[]): DeployOptions {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        execute: { type: 'boolean', default: false },
        admin: { type: 'string' },
        out: { type: 'string' },
      },
      strict: true,
    });
  } catch (e) {
    throw new UsageError(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`);
  }
  const [modulePath, attestorHex, ciAttestorHex, ...rest] = parsed.positionals;
  if (modulePath === undefined || attestorHex === undefined || ciAttestorHex === undefined || rest.length > 0) throw new UsageError(USAGE);
  for (const [name, hex] of [
    ['attestorPubHex', attestorHex],
    ['ciAttestorPubHex', ciAttestorHex],
  ] as const) {
    if (!HEX32.test(hex)) throw new UsageError(`${name} must be 64 lowercase hex characters (an ed25519 public key)\n${USAGE}`);
  }
  const execute = parsed.values.execute === true;
  if (!execute && parsed.values.admin === undefined) {
    throw new UsageError(`a dry run reads no key: pass --admin <DEPLOYER's address>\n${USAGE}`);
  }
  return {
    modulePath,
    attestorHex,
    ciAttestorHex,
    admin: parsed.values.admin,
    out: resolve(parsed.values.out ?? DEFAULT_RECORD),
    execute,
  };
}

/** The instance a record file names (`<index,subindex>`), or null for no file or no instance. */
export function existingInstance(recordText: string | null): string | null {
  if (recordText === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(recordText);
  } catch {
    // Not a record this script wrote; never overwrite it either.
    return '(unreadable record)';
  }
  const instance = (parsed as { instance?: { index?: unknown; subindex?: unknown } } | null)?.instance;
  if (instance === undefined || instance === null) return null;
  return `<${String(instance.index)},${String(instance.subindex)}>`;
}

/** The testnet configuration of spec/ccd-tab-v1.md section 3.2, with `admin` as the admin. */
export function testnetBureauConfig(admin: Uint8Array, attestorHex: string, ciAttestorHex: string): BureauConfig {
  return {
    genesis: fromHex(TESTNET_GENESIS_HEX, 32),
    cis8004: TESTNET_CIS8004,
    cis8004Module: fromHex(TESTNET_CIS8004_MODULE_HEX, 32),
    cis8: TESTNET_CIS8,
    cis8Module: fromHex(TESTNET_CIS8_MODULE_HEX, 32),
    admin,
    allowedIdps: [0, 3, 4, 5],
    attestors: [fromHex(attestorHex, 32)],
    ciAttestors: [fromHex(ciAttestorHex, 32)],
    tierBase: [500n * CCD, 2_000n * CCD, 5_000n * CCD],
    maxSteps: 7,
    minStep: 100n * CCD,
    maxLanes: 16,
    settleWindowMs: 600_000n,
    flagTtlMs: 86_400_000n,
    minIdentityAgeMs: [0n, 0n, 0n],
  };
}

export interface DeploymentFacts {
  index: bigint;
  subindex: bigint;
  moduleRef: string;
  deployModuleTx: string | null;
  initTx: string;
  admin: string;
  config: BureauConfig;
  attestorHex: string;
  ciAttestorHex: string;
  deployedAt: string;
}

/** The record this script writes for a new instance. */
export function deploymentRecord(f: DeploymentFacts): Record<string, unknown> {
  return {
    network: 'testnet',
    genesis: TESTNET_GENESIS_HEX,
    contract: BUREAU_CONTRACT_NAME,
    instance: { index: f.index.toString(), subindex: f.subindex.toString() },
    moduleRef: f.moduleRef,
    verifiableBuild: false,
    deployModuleTx: f.deployModuleTx,
    initTx: f.initTx,
    admin: f.admin,
    config: {
      allowedIdps: f.config.allowedIdps,
      attestors: [f.attestorHex],
      ciAttestors: [f.ciAttestorHex],
      tierBaseMicroCcd: f.config.tierBase.map(String),
      maxSteps: f.config.maxSteps,
      minStepMicroCcd: f.config.minStep.toString(),
      maxLanes: f.config.maxLanes,
      settleWindowMs: f.config.settleWindowMs.toString(),
      flagTtlMs: f.config.flagTtlMs.toString(),
      initParameterHex: toHex(encodeInitParams(f.config)),
    },
    deployedAt: f.deployedAt,
  };
}

// ---------------------------------------------------------------------------
// The run

const json = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

/** The fields of a finalized account-transaction summary this script reads. */
interface Outcome {
  hash: string;
  summary: {
    type?: string;
    transactionType?: string;
    contractInitialized?: { address: ContractAddress.Type };
  };
}

async function main(argv: string[]): Promise<number> {
  let opts: DeployOptions;
  try {
    opts = parseDeployCli(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(e.message);
      return 2;
    }
    throw e;
  }

  const existing = existingInstance(existsSync(opts.out) ? readFileSync(opts.out, 'utf8') : null);
  if (existing !== null) {
    console.error(
      `${opts.out} already names instance ${existing}; a new deployment would replace that record. ` +
        'Upgrade the live instance with upgrade-bureau.ts, or pass --out <another file> for a new instance.',
    );
    return 1;
  }

  const client = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl(), { timeout: 30_000 });
  const genesis = BlockHash.toHexString((await client.getConsensusStatus()).genesisBlock);
  if (genesis !== TESTNET_GENESIS_HEX) throw new Error(`not testnet: genesis ${genesis}`);

  const source = new Uint8Array(readFileSync(opts.modulePath));
  // The module reference is the SHA-256 of the versioned module bytes.
  const moduleRef = ModuleReference.fromHexString(createHash('sha256').update(source).digest('hex'));
  let onChain = true;
  try {
    await client.getModuleSource(moduleRef);
  } catch (e) {
    if (!/NOT_FOUND|not found/i.test(`${(e as { code?: unknown } | null)?.code ?? ''} ${e instanceof Error ? e.message : String(e)}`)) throw e;
    onChain = false;
  }
  console.log(`mode: ${opts.execute ? 'EXECUTE (sends transactions)' : 'dry run (reads no key, sends nothing; --execute to send)'}`);
  console.log(`module ${ModuleReference.toHexString(moduleRef)} (${source.length} bytes): ${onChain ? 'already on chain' : 'not on chain yet'}`);

  if (!opts.execute) {
    const config = testnetBureauConfig(accountAddressFromBase58(opts.admin as string), opts.attestorHex, opts.ciAttestorHex);
    console.log(`admin ${opts.admin}; init parameter ${toHex(encodeInitParams(config))}`);
    console.log(`--execute would ${onChain ? '' : 'deploy the module, then '}initialize a new instance and write ${opts.out}`);
    return 0;
  }

  // Only now: DEPLOYER's key.
  const wallet = parseWallet(readFileSync(join(KEYS, 'DEPLOYER.export'), 'utf8'));
  if (opts.admin !== undefined && opts.admin !== wallet.value.address) throw new Error(`--admin ${opts.admin} is not DEPLOYER (${wallet.value.address})`);
  const signer = buildAccountSigner(wallet);
  const deployer = AccountAddress.fromBase58(wallet.value.address);
  const meta = (nonce: SequenceNumber.Type) => ({ sender: deployer, nonce, expiry: TransactionExpiry.futureMinutes(10) });

  async function submit(build: (nonce: SequenceNumber.Type) => Transaction.Signable): Promise<Outcome> {
    const { nonce } = await client.getNextAccountNonce(deployer);
    const finalized = await Transaction.signAndFinalize(build(nonce), signer);
    const hash = await client.sendTransaction(finalized);
    console.log(`sent ${TransactionHash.toHexString(hash)}`);
    const outcome = await client.waitForTransactionFinalization(hash);
    const summary = outcome.summary as unknown as Outcome['summary'] | null;
    if (!summary || summary.type !== 'accountTransaction' || summary.transactionType === 'failed') {
      throw new Error(`transaction failed: ${json(outcome.summary)}`);
    }
    return { hash: TransactionHash.toHexString(hash), summary };
  }

  // 1. Deploy the module (skipped if this exact module is already on chain).
  let deployTx: string | null = null;
  if (!onChain) {
    try {
      deployTx = (await submit((nonce) => Transaction.deployModule({ source }).addMetadata(meta(nonce)).build())).hash;
    } catch (e) {
      if (!/moduleHashAlreadyExists/i.test(e instanceof Error ? e.message : String(e))) throw e;
      console.log('module already deployed');
    }
  }

  // 2. Initialize the instance with the testnet configuration.
  const config = testnetBureauConfig(accountAddressFromBase58(wallet.value.address), opts.attestorHex, opts.ciAttestorHex);
  const initBytes = encodeInitParams(config);
  const init = await submit((nonce) =>
    Transaction.initContract(
      {
        amount: CcdAmount.zero(),
        moduleRef,
        initName: ContractName.fromString(BUREAU_CONTRACT_NAME),
        param: Parameter.fromBuffer(initBytes.buffer.slice(initBytes.byteOffset, initBytes.byteOffset + initBytes.byteLength) as ArrayBuffer),
      },
      Energy.create(30_000n),
    )
      .addMetadata(meta(nonce))
      .build(),
  );
  const address = init.summary.contractInitialized?.address;
  if (init.summary.transactionType !== 'initContract' || !address) throw new Error(`unexpected init summary: ${json(init.summary)}`);
  console.log(`instance <${address.index},${address.subindex}>`);

  // 3. Check the instance: config view equals the init bytes, and it holds no CCD.
  const view = await client.invokeContract({
    contract: address,
    method: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.config`),
    invoker: deployer,
  });
  if (view.tag !== 'success' || !view.returnValue) throw new Error(`config view failed: ${json(view)}`);
  const returned = toHex(new Uint8Array(view.returnValue.buffer));
  if (returned !== toHex(initBytes)) throw new Error('config view does not match the init parameter');
  const info = await client.getInstanceInfo(ContractAddress.create(address.index, address.subindex));
  if (info.amount.microCcdAmount !== 0n) throw new Error(`instance holds ${info.amount.microCcdAmount} microCCD`);
  console.log('config view matches init parameter; instance balance 0');

  const record = deploymentRecord({
    index: address.index,
    subindex: address.subindex,
    moduleRef: ModuleReference.toHexString(moduleRef),
    deployModuleTx: deployTx,
    initTx: init.hash,
    admin: wallet.value.address,
    config,
    attestorHex: opts.attestorHex,
    ciAttestorHex: opts.ciAttestorHex,
    deployedAt: new Date().toISOString(),
  });
  // Checked again: the file may have been written while the transactions finalized.
  const meanwhile = existingInstance(existsSync(opts.out) ? readFileSync(opts.out, 'utf8') : null);
  if (meanwhile !== null) {
    console.error(`${opts.out} now names instance ${meanwhile}; not overwritten. The new instance's record:\n${JSON.stringify(record, null, 2)}`);
    return 1;
  }
  mkdirSync(dirname(opts.out), { recursive: true });
  writeFileSync(opts.out, JSON.stringify(record, null, 2) + '\n');
  console.log(`wrote ${opts.out}`);
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exit(await main(process.argv.slice(2)));
}
