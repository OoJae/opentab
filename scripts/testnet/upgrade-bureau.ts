/**
 * Moves the live tab_bureau instance to another module with the admin `upgrade` entrypoint, sent
 * by DEPLOYER (the admin), and checks that only the module changed.
 *
 *   cargo concordium verify-build --module <module.wasm.v1> --source <module.wasm.v1.tar>   (first)
 *   pnpm exec tsx scripts/testnet/upgrade-bureau.ts [<module.wasm.v1>]             dry run
 *   pnpm exec tsx scripts/testnet/upgrade-bureau.ts [<module.wasm.v1>] --execute   sends
 *
 * The default module is contracts/tab_bureau/target/verifiable-v2/tab_bureau-sourcelink.wasm.v1,
 * the verifiable build of the EVM-session-key module recorded in
 * docs/deployments/verifiable-build-v2.json (the build of the module the instance runs now stays in
 * docs/deployments/verifiable-build.json). The module must carry that build info (image and source
 * archive hash).
 *
 * Both modes check that the node's genesis is the testnet genesis. They read the instance from
 * docs/deployments/testnet.json and check that it runs the recorded module. They check that its
 * admin is DEPLOYER and that its `config` view returns the recorded init bytes. They read every
 * view: config, each line and tab, the sellers, the standing keys, capOf and check_spend. The dry
 * run calls `upgrade` with invokeContract when the module is already on chain; before it is, it
 * calls `upgrade` to the module the instance already runs (same checks: the running module's
 * `upgrade` parses the live state and accepts the admin, migrate None). It prints what --execute
 * would send. It sends nothing and reads no key file: it acts as the record's admin address.
 *
 * --execute deploys the module from DEPLOYER (skipped when it is already on chain;
 * `moduleHashAlreadyExists` is fine). It checks that the on-chain module bytes equal the local
 * file, dry-runs `upgrade` (migrate: None, the state layout is unchanged), sends it and waits for
 * finalization. Then it checks:
 *   - the transaction logged Upgraded <old> -> <new> for the instance and the contract's own
 *     ParamsChanged { what: 4 }, and moved no CCD;
 *   - every view returns the same bytes at the end of the upgrade's block (new module) as at the
 *     end of the block before it (old module);
 *   - the `config` view still returns exactly the init parameter bytes of the record;
 *   - the instance holds 0 CCD, getInstanceInfo names the new module, and the entrypoints are the same;
 *   - getModuleSource of the new module equals the local module bytes.
 * Once the upgrade has finalized and the instance runs the new module, it writes
 * docs/deployments/testnet.json and keeps every other field. It exits 1 if any check failed.
 *
 * With --execute only, DEPLOYER's wallet export is read by path at runtime (OPENTAB_KEYS_DIR,
 * default ~/opentab-keys) and never printed; its address must be the record's admin. Transaction hashes are the node's. Each one is also recomputed as SHA-256 of
 * the serialized block item (web-sdk 12's getAccountTransactionHash leaves out the kind byte).
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  AccountAddress,
  BlockHash,
  buildAccountSigner,
  CcdAmount,
  ContractAddress,
  convertEnergyToMicroCcd,
  Energy,
  getEnergyCost,
  AccountTransactionType,
  ModuleReference,
  Parameter,
  parseWallet,
  ReceiveName,
  SequenceNumber,
  Transaction,
  TransactionEventTag,
  TransactionExpiry,
  TransactionHash,
  TransactionKindString,
  TransactionSummaryType,
  type BlockItemSummary,
  type ContractTraceEvent,
  type InvokeContractResult,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import {
  accountAddressFromBase58,
  BUREAU_CONTRACT_NAME,
  bytesEqual,
  decodeBureauEvent,
  decodeConfigResult,
  decodeLineOfResult,
  decodeTabOfResult,
  encodeCapOfParams,
  encodeCheckSpendParams,
  encodeLineOfParams,
  encodeSellerOfParams,
  encodeStandingKey,
  encodeStandingOfParams,
  encodeTabOfParams,
  encodeUpgradeParams,
  fromHex,
  PARAMS_CHANGED_WHAT,
  sha256,
  type StandingKey,
  TESTNET_GENESIS_HEX,
  toHex,
} from '@opentab/codec';

const REPO = resolve(import.meta.dirname, '..', '..');
const RECORD_PATH = join(REPO, 'docs', 'deployments', 'testnet.json');
const BUILD_RECORD_FILE = 'docs/deployments/verifiable-build-v2.json';
const BUILD_RECORD_PATH = join(REPO, ...BUILD_RECORD_FILE.split('/'));
const CI_RECORD_PATH = join(REPO, 'docs', 'deployments', 'testnet-ci.json');
const DEFAULT_MODULE = join(REPO, 'contracts', 'tab_bureau', 'target', 'verifiable-v2', 'tab_bureau-sourcelink.wasm.v1');
const KEYS = process.env.OPENTAB_KEYS_DIR ?? join(homedir(), 'opentab-keys');
const EXPLORER = 'https://ccdexplorer.io/testnet';
/** Upper bound on the ids probed by lineOf / tabOf (the ids are sequential from 0). */
const MAX_IDS = 10_000n;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { execute: { type: 'boolean', default: false } },
  strict: true,
});
if (positionals.length > 1) {
  console.error('usage: upgrade-bureau.ts [<module.wasm.v1>] [--execute]');
  process.exit(2);
}
const execute = values.execute === true;
const modulePath = resolve(positionals[0] ?? DEFAULT_MODULE);

// ---------------------------------------------------------------------------
// Records and the local module

interface DeploymentRecord {
  instance: { index: string; subindex: string };
  moduleRef: string;
  verifiableBuild: boolean;
  admin: string;
  config: { initParameterHex: string };
  previousModuleRefs?: string[];
  /** Every upgrade, oldest first; the top-level upgrade fields repeat the newest. */
  upgrades?: UpgradeEntry[];
  explorer?: Record<string, string>;
  [field: string]: unknown;
}
interface UpgradeEntry {
  from: string;
  to: string;
  upgradeDeployModuleTx: string | null;
  upgradeTx: string;
  upgradedAt: string;
}
interface BuildRecord {
  image: { reference: string; digest: string };
  sourceArchive: { sha256: string };
  module: { moduleRef: string };
}

const record = JSON.parse(readFileSync(RECORD_PATH, 'utf8')) as DeploymentRecord;
const buildRecord = JSON.parse(readFileSync(BUILD_RECORD_PATH, 'utf8')) as BuildRecord;
const ciRecord = JSON.parse(readFileSync(CI_RECORD_PATH, 'utf8')) as { sellers?: { tokenId: string }[] };

const fileBytes = new Uint8Array(readFileSync(modulePath));
const newRef = createHash('sha256').update(fileBytes).digest('hex');
/** The module the instance runs before the upgrade (after it, the record names the new one). */
const oldRef = record.moduleRef === newRef ? (record.previousModuleRefs?.at(-1) ?? record.moduleRef) : record.moduleRef;

/** The Wasm sections of a versioned module (.wasm.v1): version u32 BE, length u32 BE, Wasm. */
function wasmOfVersioned(bytes: Uint8Array): { version: number; wasm: Uint8Array } {
  if (bytes.length < 8) throw new Error('module file too short');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint32(0);
  const length = dv.getUint32(4);
  if (length !== bytes.length - 8) throw new Error(`module length field ${length} != ${bytes.length - 8}`);
  return { version, wasm: bytes.subarray(8) };
}

function customSections(wasm: Uint8Array): Map<string, Uint8Array> {
  const leb = (pos: number): [number, number] => {
    let result = 0;
    let shift = 0;
    for (;;) {
      const b = wasm[pos++];
      if (b === undefined) throw new Error('truncated Wasm');
      result += (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) return [result, pos];
      shift += 7;
    }
  };
  if (toHex(wasm.subarray(0, 8)) !== '0061736d01000000') throw new Error('not a Wasm module');
  const out = new Map<string, Uint8Array>();
  let pos = 8;
  while (pos < wasm.length) {
    const id = wasm[pos++];
    const [size, start] = leb(pos);
    const body = wasm.subarray(start, start + size);
    if (id === 0) {
      let p = 0;
      let nameLength = 0;
      let shift = 0;
      for (;;) {
        const b = body[p++];
        if (b === undefined) throw new Error('truncated custom section');
        nameLength += (b & 0x7f) * 2 ** shift;
        if ((b & 0x80) === 0) break;
        shift += 7;
      }
      out.set(new TextDecoder().decode(body.subarray(p, p + nameLength)), body.subarray(p + nameLength));
    }
    pos = start + size;
  }
  return out;
}

const indexOf = (haystack: Uint8Array, needle: Uint8Array): number => {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
};

const local = wasmOfVersioned(fileBytes);
if (local.version !== 1) throw new Error(`module version ${local.version}, expected 1`);
const buildInfo = customSections(local.wasm).get('concordium-build-info');
if (buildInfo === undefined) throw new Error(`${modulePath} carries no concordium-build-info section: not a verifiable build`);
if (buildRecord.module.moduleRef !== newRef) {
  throw new Error(`docs/deployments/verifiable-build.json records module ${buildRecord.module.moduleRef}, the file is ${newRef}`);
}
if (indexOf(buildInfo, new TextEncoder().encode(buildRecord.image.reference)) < 0) {
  throw new Error(`the module's build info does not name the image ${buildRecord.image.reference}`);
}
if (indexOf(buildInfo, fromHex(buildRecord.sourceArchive.sha256, 32)) < 0) {
  throw new Error(`the module's build info does not carry the archive hash ${buildRecord.sourceArchive.sha256}`);
}

// ---------------------------------------------------------------------------
// Node, account, reads

const client = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl(), { timeout: 60_000 });
const BUREAU = ContractAddress.create(BigInt(record.instance.index), BigInt(record.instance.subindex));
const bureauText = `<${record.instance.index},${record.instance.subindex}>`;

const json = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const arrayBuffer = (b: Uint8Array): ArrayBuffer => {
  const copy = new Uint8Array(b.length);
  copy.set(b);
  return copy.buffer;
};

/** Read-only node calls are asked again after a transport error; sends never are. */
async function read<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const text = `${(e as { code?: unknown } | null)?.code ?? ''} ${e instanceof Error ? e.message : String(e)}`;
      const transient = /UNAVAILABLE|DEADLINE_EXCEEDED|RESOURCE_EXHAUSTED|No connection established|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|RST_STREAM/i.test(text);
      if (!transient || attempt >= 6) throw e;
      await sleep(2_000 * attempt);
    }
  }
}

const genesis = BlockHash.toHexString((await read(() => client.getConsensusStatus())).genesisBlock);
if (genesis !== TESTNET_GENESIS_HEX) throw new Error(`not testnet: genesis ${genesis}`);
console.log(`node genesis is testnet (${genesis.slice(0, 8)}…)`);

// The dry run acts as the record's admin address and reads no key; --execute loads DEPLOYER's
// wallet export and requires it to be that address.
const deployerBase58 = record.admin;
const deployer = AccountAddress.fromBase58(deployerBase58);
let signer: ReturnType<typeof buildAccountSigner> | null = null;
if (execute) {
  const wallet = parseWallet(readFileSync(join(KEYS, 'DEPLOYER.export'), 'utf8'));
  if (wallet.value.address !== record.admin) throw new Error(`DEPLOYER.export is ${wallet.value.address}, the record's admin is ${record.admin}`);
  signer = buildAccountSigner(wallet);
}

const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures.push(what);
};

async function invoke(method: string, param: Uint8Array, block: BlockHash.Type, energy?: bigint): Promise<InvokeContractResult> {
  return read(() =>
    client.invokeContract(
      {
        contract: BUREAU,
        method: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.${method}`),
        parameter: Parameter.fromBuffer(arrayBuffer(param)),
        invoker: deployer,
        ...(energy === undefined ? {} : { energy: Energy.create(energy) }),
      },
      block,
    ),
  );
}

async function view(method: string, param: Uint8Array, block: BlockHash.Type): Promise<string> {
  const r = await invoke(method, param, block);
  if (r.tag !== 'success' || r.returnValue === undefined) throw new Error(`${method} failed at ${BlockHash.toHexString(block)}: ${json(r)}`);
  return toHex(new Uint8Array(r.returnValue.buffer));
}

/** Every view's raw return value at the end of `block`, keyed by the call. */
async function snapshot(block: BlockHash.Type): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  out.set('config()', await view('config', new Uint8Array(), block));
  const standingKeys = new Map<string, { key: StandingKey; tiers: Set<number> }>();
  const addKey = (key: StandingKey, tier: number): void => {
    const id = toHex(encodeStandingKey(key));
    const entry = standingKeys.get(id) ?? { key, tiers: new Set<number>([0, 1, 2]) };
    entry.tiers.add(tier);
    standingKeys.set(id, entry);
  };
  for (let id = 0n; id < MAX_IDS; id++) {
    const hex = await view('lineOf', encodeLineOfParams(id), block);
    out.set(`lineOf(${id})`, hex);
    const line = decodeLineOfResult(fromHex(hex));
    if (line === null) break;
    addKey(line.standingKey, line.tier);
    addKey({ kind: 'account', account: line.owner }, line.tier);
  }
  const sellers = new Set<bigint>((ciRecord.sellers ?? []).map((s) => BigInt(s.tokenId)));
  for (let id = 0n; id < MAX_IDS; id++) {
    const hex = await view('tabOf', encodeTabOfParams(id), block);
    out.set(`tabOf(${id})`, hex);
    const tab = decodeTabOfResult(fromHex(hex));
    if (tab === null) break;
    sellers.add(tab.sellerToken);
    out.set(`check_spend(${id}, ${tab.settledTotal})`, await view('check_spend', encodeCheckSpendParams({ tabId: id, amountAfter: tab.settledTotal }), block));
  }
  for (const token of [...sellers].sort((a, b) => (a < b ? -1 : 1))) {
    out.set(`sellerOf(${token})`, await view('sellerOf', encodeSellerOfParams(token), block));
  }
  for (const [id, { key, tiers }] of standingKeys) {
    out.set(`standingOf(${id})`, await view('standingOf', encodeStandingOfParams(key), block));
    for (const tier of [...tiers].sort()) {
      out.set(`capOf(${id}, ${tier})`, await view('capOf', encodeCapOfParams({ key, tier }), block));
    }
  }
  return out;
}

function differences(a: Map<string, string>, b: Map<string, string>): string[] {
  const keys = new Set([...a.keys(), ...b.keys()]);
  return [...keys].filter((k) => a.get(k) !== b.get(k)).map((k) => `${k}: ${a.get(k) ?? '(not read)'} -> ${b.get(k) ?? '(not read)'}`);
}

async function moduleOnChain(ref: string, block?: BlockHash.Type): Promise<Uint8Array | null> {
  try {
    const source = await read(() => client.getModuleSource(ModuleReference.fromHexString(ref), block));
    if (source.version !== 1) throw new Error(`module ${ref} is version ${source.version}`);
    return new Uint8Array(source.source);
  } catch (e) {
    if (/NOT_FOUND|not found/i.test(`${(e as { code?: unknown } | null)?.code ?? ''} ${e instanceof Error ? e.message : String(e)}`)) return null;
    throw e;
  }
}

const traceEvents = (events: readonly (ContractTraceEvent | null | undefined)[]): ContractTraceEvent[] =>
  events.filter((e): e is ContractTraceEvent => e !== null && e !== undefined);

/** Checks the trace of an upgrade (dry run or finalized): Interrupted with ParamsChanged(4), Upgraded old -> new, Resumed, Updated. */
function checkUpgradeTrace(events: ContractTraceEvent[], label: string): void {
  const isBureau = (a: ContractAddress.Type): boolean => ContractAddress.equals(a, BUREAU);
  const upgraded = events.filter((e) => e.tag === TransactionEventTag.Upgraded);
  check(
    upgraded.length === 1 &&
      upgraded[0]?.tag === TransactionEventTag.Upgraded &&
      isBureau(upgraded[0].address) &&
      upgraded[0].from === oldRef &&
      upgraded[0].to === newRef,
    `${label}: Upgraded ${bureauText} ${oldRef.slice(0, 8)}… -> ${newRef.slice(0, 8)}… (${json(upgraded.map((e) => (e.tag === TransactionEventTag.Upgraded ? { from: e.from, to: e.to } : null)))})`,
  );
  const logged = events.flatMap((e) =>
    (e.tag === TransactionEventTag.Interrupted || e.tag === TransactionEventTag.Updated) && isBureau(e.address)
      ? e.events.map((ev) => decodeBureauEvent(new Uint8Array(ev.buffer)))
      : [],
  );
  check(
    logged.length === 1 && logged[0]?.type === 'ParamsChanged' && logged[0].what === PARAMS_CHANGED_WHAT.upgrade,
    `${label}: the bureau logged exactly ParamsChanged { what: ${PARAMS_CHANGED_WHAT.upgrade} } (${json(logged)})`,
  );
  const resumed = events.find((e) => e.tag === TransactionEventTag.Resumed);
  check(resumed?.tag === TransactionEventTag.Resumed && resumed.success, `${label}: Resumed with success after the upgrade`);
  const updated = events.filter((e) => e.tag === TransactionEventTag.Updated);
  check(
    updated.length === 1 &&
      updated[0]?.tag === TransactionEventTag.Updated &&
      isBureau(updated[0].address) &&
      ReceiveName.toString(updated[0].receiveName) === `${BUREAU_CONTRACT_NAME}.upgrade` &&
      updated[0].amount.microCcdAmount === 0n &&
      updated[0].instigator.type === 'AddressAccount' &&
      AccountAddress.toBase58(updated[0].instigator.address) === deployerBase58,
    `${label}: Updated tab_bureau.upgrade by DEPLOYER with 0 CCD`,
  );
  check(!events.some((e) => e.tag === TransactionEventTag.Transferred), `${label}: no CCD transferred`);
}

interface Sent {
  hash: string;
  blockHash: BlockHash.Type;
  summary: BlockItemSummary;
}

async function submit(label: string, build: (nonce: SequenceNumber.Type) => Transaction.Signable): Promise<Sent> {
  const { nonce } = await read(() => client.getNextAccountNonce(deployer));
  if (signer === null) throw new Error('internal: no signer outside --execute');
  const finalized = await Transaction.signAndFinalize(build(nonce), signer);
  const localHash = toHex(sha256(Transaction.serializeBlockItem(finalized)));
  const hash = TransactionHash.toHexString(await client.sendTransaction(finalized));
  console.log(`${label}: sent ${hash}`);
  check(hash === localHash, `${label}: node hash equals SHA-256 of the serialized block item (${localHash.slice(0, 8)}…)`);
  const outcome = await read(() => client.waitForTransactionFinalization(TransactionHash.fromHexString(hash), 600_000));
  console.log(`${label}: finalized in block ${BlockHash.toHexString(outcome.blockHash)}`);
  return { hash, blockHash: outcome.blockHash, summary: outcome.summary as BlockItemSummary };
}

const meta = (nonce: SequenceNumber.Type) => ({ sender: deployer, nonce, expiry: TransactionExpiry.futureMinutes(10) });

// ---------------------------------------------------------------------------
// 1. Preconditions

console.log(`mode: ${execute ? 'EXECUTE (sends transactions)' : 'dry run (sends nothing; --execute to send)'}`);
console.log(`instance ${bureauText}; module before the upgrade ${oldRef}; record names ${record.moduleRef}`);
console.log(`local module ${modulePath}: ${newRef} (${fileBytes.length} bytes, build info: image ${buildRecord.image.reference}, archive ${buildRecord.sourceArchive.sha256})`);

const status = await read(() => client.getConsensusStatus());
const startBlock = status.lastFinalizedBlock;
const infoBefore = await read(() => client.getInstanceInfo(BUREAU, startBlock));
const runningRef = ModuleReference.toHexString(infoBefore.sourceModule);
if (runningRef === newRef) {
  const source = await moduleOnChain(newRef, startBlock);
  const same = source !== null && bytesEqual(source, local.wasm);
  console.log(`the instance already runs ${newRef}; on-chain module bytes ${same ? 'equal' : 'DIFFER FROM'} the local module; nothing to send`);
  process.exit(same ? 0 : 1);
}
if (runningRef !== oldRef) throw new Error(`the instance runs ${runningRef}, the record says ${oldRef}`);
check(infoBefore.amount.microCcdAmount === 0n, `instance balance before: ${infoBefore.amount.microCcdAmount} microCCD`);
const configHex = await view('config', new Uint8Array(), startBlock);
check(configHex === record.config.initParameterHex, 'config view equals the recorded init parameter bytes (before)');
const admin = decodeConfigResult(fromHex(configHex)).admin;
if (!bytesEqual(admin, accountAddressFromBase58(deployerBase58))) throw new Error('the bureau admin is not DEPLOYER');
console.log(`admin is DEPLOYER ${deployerBase58}`);

const before = await snapshot(startBlock);
console.log(`read ${before.size} views at ${BlockHash.toHexString(startBlock)}`);
for (const [k, v] of before) console.log(`  ${k} = ${v.length > 80 ? `${v.slice(0, 80)}… (${v.length / 2} bytes)` : v}`);

const balance = (await read(() => client.getAccountInfo(deployer))).accountAmount.microCcdAmount;
const chainParameters = await read(() => client.getBlockChainParameters());
const deployEnergy = getEnergyCost(AccountTransactionType.DeployModule, { source: fileBytes });
console.log(
  `DEPLOYER balance ${Number(balance) / 1e6} CCD; deploying the module costs ${deployEnergy.value} NRG = ${Number(convertEnergyToMicroCcd(deployEnergy, chainParameters).microCcdAmount) / 1e6} CCD`,
);

const upgradeParam = encodeUpgradeParams({ module: fromHex(newRef, 32), migrate: null });
console.log(`upgrade parameter ${toHex(upgradeParam)}`);

async function dryRun(block: BlockHash.Type): Promise<bigint> {
  const r = await invoke('upgrade', upgradeParam, block, 500_000n);
  if (r.tag !== 'success') throw new Error(`upgrade dry run failed: ${json(r)}`);
  checkUpgradeTrace(traceEvents(r.events), 'dry run');
  console.log(`upgrade dry run: success, ${r.usedEnergy.value} NRG`);
  return r.usedEnergy.value;
}

/** `upgrade` to the module the instance already runs (dry run only): the running module's upgrade path on live state. */
async function dryRunSameModule(block: BlockHash.Type): Promise<void> {
  const param = encodeUpgradeParams({ module: fromHex(oldRef, 32), migrate: null });
  const r = await invoke('upgrade', param, block, 500_000n);
  if (r.tag !== 'success') {
    check(false, `upgrade to the running module ${oldRef.slice(0, 8)}… as the admin: ${json(r)}`);
    return;
  }
  const events = traceEvents(r.events);
  const upgraded = events.filter((e) => e.tag === TransactionEventTag.Upgraded);
  check(
    upgraded.length === 1 && upgraded[0]?.tag === TransactionEventTag.Upgraded && upgraded[0].from === oldRef && upgraded[0].to === oldRef,
    `upgrade to the running module ${oldRef.slice(0, 8)}… as the admin (migrate None): success, ${r.usedEnergy.value} NRG, Upgraded ${oldRef.slice(0, 8)}… -> ${oldRef.slice(0, 8)}…`,
  );
  check(!events.some((e) => e.tag === TransactionEventTag.Transferred), 'that dry run moves no CCD');
  const asStranger = await read(() =>
    client.invokeContract(
      {
        contract: BUREAU,
        method: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.upgrade`),
        parameter: Parameter.fromBuffer(arrayBuffer(param)),
        invoker: ContractAddress.create(0n, 0n),
        energy: Energy.create(500_000n),
      },
      block,
    ),
  );
  check(asStranger.tag === 'failure', `upgrade invoked by another sender is refused (${asStranger.tag})`);
}

let onChain = await moduleOnChain(newRef);
if (!execute) {
  console.log('--execute would send, from DEPLOYER (the admin):');
  console.log(
    onChain === null
      ? `  1. deployModule: ${fileBytes.length} bytes, module ${newRef}, ${deployEnergy.value} NRG`
      : `  1. (no deployModule: ${newRef} is already on chain)`,
  );
  console.log(`  2. updateContract ${bureauText} tab_bureau.upgrade, 0 CCD, parameter ${toHex(upgradeParam)} (module ${newRef}, migrate None)`);
  if (onChain === null) {
    console.log(`module ${newRef} is not on chain yet: --execute deploys it first, then dry-runs and sends upgrade`);
    await dryRunSameModule(startBlock);
  } else {
    check(bytesEqual(onChain, local.wasm), 'on-chain module bytes equal the local module');
    await dryRun(startBlock);
  }
  console.log(failures.length === 0 ? 'dry run: all checks passed; nothing was sent' : `dry run: ${failures.length} check(s) failed`);
  process.exit(failures.length === 0 ? 0 : 1);
}

if (failures.length > 0) throw new Error(`preconditions failed: ${failures.join('; ')}`);

// ---------------------------------------------------------------------------
// 2. Deploy the module (skipped when already on chain)

let deployTx: string | null = null;
let deployFee: { energy: string; microCcd: string } | null = null;
if (onChain === null) {
  const sent = await submit('deployModule', (nonce) => Transaction.deployModule({ source: fileBytes }).addMetadata(meta(nonce)).build());
  const s = sent.summary;
  if (s.type !== TransactionSummaryType.AccountTransaction) throw new Error(`deployModule: unexpected summary ${json(s)}`);
  if (s.transactionType === TransactionKindString.Failed) {
    if (!/moduleHashAlreadyExists/i.test(json(s.rejectReason))) throw new Error(`deployModule rejected: ${json(s.rejectReason)}`);
    console.log('deployModule: moduleHashAlreadyExists (deployed by someone else meanwhile)');
  } else if (s.transactionType === TransactionKindString.DeployModule) {
    check(s.moduleDeployed.contents === newRef, `deployModule logged module ${s.moduleDeployed.contents}`);
    deployTx = sent.hash;
  } else {
    throw new Error(`deployModule: unexpected transaction type ${s.transactionType}`);
  }
  deployFee = { energy: s.energyCost.value.toString(), microCcd: s.cost.toString() };
  console.log(`deployModule: ${s.energyCost.value} NRG, fee ${Number(s.cost) / 1e6} CCD`);
  onChain = await moduleOnChain(newRef);
}
if (onChain === null) throw new Error(`module ${newRef} is still not on chain`);
check(bytesEqual(onChain, local.wasm), 'on-chain module bytes equal the local module (after deploy)');
if (failures.length > 0) throw new Error(`stopping before the upgrade: ${failures.join('; ')}`);

// ---------------------------------------------------------------------------
// 3. Dry run, then send `upgrade`

const preBlock = (await read(() => client.getConsensusStatus())).lastFinalizedBlock;
const used = await dryRun(preBlock);
if (failures.length > 0) throw new Error(`stopping before the upgrade: ${failures.join('; ')}`);
const maxEnergy = used * 2n > used + 10_000n ? used * 2n : used + 10_000n;
const upgrade = await submit('upgrade', (nonce) =>
  Transaction.updateContract(
    {
      amount: CcdAmount.zero(),
      address: BUREAU,
      receiveName: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.upgrade`),
      message: Parameter.fromBuffer(arrayBuffer(upgradeParam)),
    },
    Energy.create(maxEnergy),
  )
    .addMetadata(meta(nonce))
    .build(),
);
const us = upgrade.summary;
if (us.type !== TransactionSummaryType.AccountTransaction) throw new Error(`upgrade: unexpected summary ${json(us)}`);
if (us.transactionType !== TransactionKindString.Update) throw new Error(`upgrade failed: ${json(us)}`);
console.log(`upgrade: ${us.energyCost.value} NRG, fee ${Number(us.cost) / 1e6} CCD`);
checkUpgradeTrace(traceEvents(us.events), 'upgrade');

// ---------------------------------------------------------------------------
// 4. After the upgrade

const block = await read(() => client.getBlockInfo(upgrade.blockHash));
const infoAfter = await read(() => client.getInstanceInfo(BUREAU, upgrade.blockHash));
const upgraded = ModuleReference.toHexString(infoAfter.sourceModule) === newRef;
check(upgraded, `getInstanceInfo at the upgrade block: sourceModule ${ModuleReference.toHexString(infoAfter.sourceModule)}`);

const atParent = await snapshot(block.blockParent);
const atUpgrade = await snapshot(upgrade.blockHash);
const changed = differences(atParent, atUpgrade);
check(changed.length === 0, `all ${atUpgrade.size} views return the same bytes after the upgrade (block ${BlockHash.toHexString(upgrade.blockHash).slice(0, 8)}…) as before it (block ${BlockHash.toHexString(block.blockParent).slice(0, 8)}…)`);
for (const d of changed) console.log(`  changed: ${d}`);
const meanwhile = differences(before, atParent);
console.log(meanwhile.length === 0 ? 'no view changed between the first read and the upgrade' : `views changed between the first read and the upgrade (other transactions): ${meanwhile.length}`);
for (const d of meanwhile) console.log(`  meanwhile: ${d}`);

const latest = (await read(() => client.getConsensusStatus())).lastFinalizedBlock;
check((await view('config', new Uint8Array(), latest)) === record.config.initParameterHex, 'config view equals the recorded init parameter bytes (after)');
const infoLatest = await read(() => client.getInstanceInfo(BUREAU, latest));
check(ModuleReference.toHexString(infoLatest.sourceModule) === newRef, `getInstanceInfo (last finalized): sourceModule ${ModuleReference.toHexString(infoLatest.sourceModule)}`);
check(infoAfter.amount.microCcdAmount === 0n && infoLatest.amount.microCcdAmount === 0n, `instance balance 0 (upgrade block ${infoAfter.amount.microCcdAmount}, last finalized ${infoLatest.amount.microCcdAmount})`);
const methods = (i: typeof infoBefore): string => i.methods.map((m) => ReceiveName.toString(m)).sort().join(',');
check(methods(infoLatest) === methods(infoBefore) && infoLatest.name.value === infoBefore.name.value, `same contract name and ${infoLatest.methods.length} entrypoints`);
const sourceAfter = await moduleOnChain(newRef, latest);
check(sourceAfter !== null && bytesEqual(sourceAfter, local.wasm), 'getModuleSource of the new module equals the local module bytes');

// ---------------------------------------------------------------------------
// 5. Record (only once the instance runs the new module)

if (upgraded) {
  const previous = Array.isArray(record.previousModuleRefs) ? record.previousModuleRefs : [];
  // Append this upgrade to the history; the top-level fields below name only the newest, so a
  // record from before `upgrades` existed keeps its one earlier upgrade as the first entry.
  const earlier: UpgradeEntry[] = Array.isArray(record.upgrades)
    ? record.upgrades
    : typeof record.upgradeTx === 'string' && previous.length > 0
      ? [
          {
            from: previous[0] as string,
            to: oldRef,
            upgradeDeployModuleTx: typeof record.upgradeDeployModuleTx === 'string' ? record.upgradeDeployModuleTx : null,
            upgradeTx: record.upgradeTx,
            upgradedAt: typeof record.upgradedAt === 'string' ? record.upgradedAt : '',
          },
        ]
      : [];
  const entry: UpgradeEntry = { from: oldRef, to: newRef, upgradeDeployModuleTx: deployTx, upgradeTx: upgrade.hash, upgradedAt: block.blockSlotTime.toISOString() };
  const upgrades = earlier.some((u) => u.upgradeTx === entry.upgradeTx) ? earlier : [...earlier, entry];
  const updated = {
    ...record,
    moduleRef: newRef,
    verifiableBuild: true,
    explorer: {
      ...(record.explorer ?? {}),
      module: `${EXPLORER}/module/${newRef}`,
      ...(deployTx === null ? {} : { upgradeDeployModuleTx: `${EXPLORER}/transaction/${deployTx}` }),
      upgradeTx: `${EXPLORER}/transaction/${upgrade.hash}`,
    },
    previousModuleRefs: previous.includes(oldRef) ? previous : [...previous, oldRef],
    upgradeDeployModuleTx: deployTx,
    upgradeTx: upgrade.hash,
    upgradedAt: block.blockSlotTime.toISOString(),
    upgrades,
    verifiableBuildImage: buildRecord.image.reference,
    verifiableBuildImageDigest: buildRecord.image.digest,
    verifiableBuildSourceArchiveSha256: buildRecord.sourceArchive.sha256,
    verifiableBuildRecord: BUILD_RECORD_FILE,
  };
  writeFileSync(RECORD_PATH, JSON.stringify(updated, null, 2) + '\n');
  console.log(`wrote ${RECORD_PATH}`);
}

console.log(
  json({
    instance: bureauText,
    from: oldRef,
    to: newRef,
    deployModuleTx: deployTx,
    deployFee,
    upgradeTx: upgrade.hash,
    upgradeBlock: BlockHash.toHexString(upgrade.blockHash),
    upgradeBlockHeight: block.blockHeight,
    upgradedAt: block.blockSlotTime.toISOString(),
    upgradeEnergy: us.energyCost.value,
    upgradeFeeMicroCcd: us.cost,
    viewsCompared: atUpgrade.size,
    failures,
  }),
);
process.exit(failures.length === 0 ? 0 : 1);
