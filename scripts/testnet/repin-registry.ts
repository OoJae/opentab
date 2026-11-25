/**
 * Re-pins tab_bureau to the CIS-8004 and CIS-8 modules the registries run, with the admin
 * `repinRegistry` entrypoint, sent by DEPLOYER (the admin). Run it only after the review in
 * docs/runbooks/registry-upgrade.md, once the repository pins name the new modules.
 *
 *   pnpm exec tsx scripts/testnet/repin-registry.ts             dry run: reads and invokes, sends nothing
 *   pnpm exec tsx scripts/testnet/repin-registry.ts --execute   sends repinRegistry from DEPLOYER
 *     [--cis8004 <module ref>] [--cis8 <module ref>]            (default: the modules the registries run)
 *
 * Both modes check that the node's genesis is the testnet genesis, read the instance and its admin
 * from docs/deployments/testnet.json, read the refs the bureau pins (`config` view) and the modules
 * the registries run (getInstanceInfo), and check them against the refs this commit pins: the
 * `@opentab/registry` and `@opentab/codec` constants and the manifest `pnpm registry:fetch` writes
 * (repin-plan.ts). They count the `check_spend` answers of the Active tabs, then invoke
 * `repinRegistry` with the admin as invoker and expect success and the bureau's
 * ParamsChanged { what: 3 }. The dry run needs no key.
 *
 * --execute also reads DEPLOYER's wallet export by path (OPENTAB_KEYS_DIR, default ~/opentab-keys;
 * never printed), sends the call when a pin changes, waits for finalization, and checks the event,
 * the new pins in `config` at that block, and that no Active tab answers RegistryChanged any more.
 * It exits 1 if any check failed. `docs/deployments/testnet.json` is not rewritten: its `config`
 * holds the init parameter, which a re-pin does not change.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  AccountAddress,
  BlockHash,
  type BlockItemSummary,
  buildAccountSigner,
  CcdAmount,
  ContractAddress,
  type ContractTraceEvent,
  Energy,
  InitName,
  type InvokeContractResult,
  ModuleReference,
  Parameter,
  parseWallet,
  ReceiveName,
  Transaction,
  TransactionEventTag,
  TransactionExpiry,
  TransactionHash,
  TransactionKindString,
  TransactionSummaryType,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import {
  BUREAU_CONTRACT_NAME,
  decodeBureauEvent,
  decodeConfigResult,
  decodeSpendDecision,
  decodeTabOfResult,
  encodeCheckSpendParams,
  encodeRepinRegistryParams,
  encodeTabOfParams,
  fromHex,
  PARAMS_CHANGED_WHAT,
  sha256,
  TESTNET_CIS8_MODULE_HEX,
  TESTNET_CIS8004_MODULE_HEX,
  TESTNET_GENESIS_HEX,
  toHex,
} from '../../packages/codec/src/index.js';
import { CIS8, CIS8004, readRegistryManifest } from '../../packages/registry/src/index.js';
import { planRepin, REGISTRIES, type RegistryLabel, type RegistryRefs } from './repin-plan.js';

const REPO = resolve(import.meta.dirname, '..', '..');
const RECORD_PATH = join(REPO, 'docs', 'deployments', 'testnet.json');
const KEYS = process.env.OPENTAB_KEYS_DIR ?? join(homedir(), 'opentab-keys');
const EXPLORER = 'https://ccdexplorer.io/testnet';
/** Upper bound on the tab ids probed (they are sequential from 0). */
const MAX_TABS = 10_000n;

const { values } = parseArgs({
  options: { execute: { type: 'boolean', default: false }, cis8004: { type: 'string' }, cis8: { type: 'string' } },
  strict: true,
});
const execute = values.execute === true;

const record = JSON.parse(readFileSync(RECORD_PATH, 'utf8')) as { instance: { index: string; subindex: string }; admin: string };
const BUREAU = ContractAddress.create(BigInt(record.instance.index), BigInt(record.instance.subindex));
const bureauText = `<${record.instance.index},${record.instance.subindex}>`;
const admin = AccountAddress.fromBase58(record.admin);

const client = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl(), { timeout: 60_000 });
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
        invoker: admin,
        ...(energy === undefined ? {} : { energy: Energy.create(energy) }),
      },
      block,
    ),
  );
}

async function view(method: string, param: Uint8Array, block: BlockHash.Type): Promise<Uint8Array> {
  const r = await invoke(method, param, block);
  if (r.tag !== 'success' || r.returnValue === undefined) throw new Error(`${method} failed: ${json(r)}`);
  return new Uint8Array(r.returnValue.buffer);
}

async function bureauPins(block: BlockHash.Type): Promise<RegistryRefs & { admin: Uint8Array }> {
  const config = decodeConfigResult(await view('config', new Uint8Array(), block));
  return { cis8004: toHex(config.cis8004Module), cis8: toHex(config.cis8Module), admin: config.admin };
}

async function liveModules(block: BlockHash.Type): Promise<RegistryRefs> {
  const out: Record<RegistryLabel, string> = { cis8004: '', cis8: '' };
  for (const [label, c] of [
    ['cis8004', CIS8004],
    ['cis8', CIS8],
  ] as const) {
    const info = await read(() => client.getInstanceInfo(ContractAddress.create(c.address.index, c.address.subindex), block));
    const name = InitName.toString(info.name);
    if (name !== `init_${c.contractName}`) throw new Error(`${label} <${c.address.index},${c.address.subindex}> is ${name}, not init_${c.contractName}`);
    out[label] = ModuleReference.toHexString(info.sourceModule);
  }
  return out;
}

/** `check_spend` of every Active tab at its settled total, counted by answer. */
async function spendAnswers(block: BlockHash.Type): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (let id = 0n; id < MAX_TABS; id++) {
    const tab = decodeTabOfResult(await view('tabOf', encodeTabOfParams(id), block));
    if (tab === null) break;
    if (tab.status !== 'Active') continue;
    const d = decodeSpendDecision(await view('check_spend', encodeCheckSpendParams({ tabId: id, amountAfter: tab.settledTotal }), block));
    const answer = d.go ? 'Go' : d.reason;
    counts.set(answer, (counts.get(answer) ?? 0) + 1);
  }
  return counts;
}

const describeCounts = (c: Map<string, number>): string => (c.size === 0 ? 'no Active tab' : [...c].map(([k, n]) => `${k} ×${n}`).join(', '));
const traceEvents = (events: readonly (ContractTraceEvent | null | undefined)[]): ContractTraceEvent[] =>
  events.filter((e): e is ContractTraceEvent => e !== null && e !== undefined);

/** The trace of a repin (dry run or finalized): one Updated of tab_bureau.repinRegistry with 0 CCD, logging ParamsChanged { what: 3 }. */
function checkRepinTrace(events: ContractTraceEvent[], label: string): void {
  const updated = events.filter((e) => e.tag === TransactionEventTag.Updated);
  const only = updated[0];
  check(
    updated.length === 1 &&
      only?.tag === TransactionEventTag.Updated &&
      ContractAddress.equals(only.address, BUREAU) &&
      ReceiveName.toString(only.receiveName) === `${BUREAU_CONTRACT_NAME}.repinRegistry` &&
      only.amount.microCcdAmount === 0n,
    `${label}: one Updated of ${bureauText} tab_bureau.repinRegistry with 0 CCD`,
  );
  const logged = only?.tag === TransactionEventTag.Updated ? only.events.map((ev) => decodeBureauEvent(new Uint8Array(ev.buffer))) : [];
  check(
    logged.length === 1 && logged[0]?.type === 'ParamsChanged' && logged[0].what === PARAMS_CHANGED_WHAT.repinRegistry,
    `${label}: the bureau logged exactly ParamsChanged { what: ${PARAMS_CHANGED_WHAT.repinRegistry} } (${json(logged)})`,
  );
  check(!events.some((e) => e.tag === TransactionEventTag.Transferred), `${label}: no CCD transferred`);
}

// ---------------------------------------------------------------------------
// 1. Reads and the plan

console.log(`mode: ${execute ? 'EXECUTE (sends repinRegistry)' : 'dry run (sends nothing; --execute to send)'}`);
const consensus = await read(() => client.getConsensusStatus());
const genesis = BlockHash.toHexString(consensus.genesisBlock);
if (genesis !== TESTNET_GENESIS_HEX) throw new Error(`not testnet: genesis ${genesis}`);
const start = consensus.lastFinalizedBlock;
console.log(`node genesis is testnet; reading ${bureauText} at ${BlockHash.toHexString(start)}`);

const pins = await bureauPins(start);
check(toHex(pins.admin) === toHex(AccountAddress.toBuffer(admin)), `the bureau admin is the record's admin ${record.admin}`);
const live = await liveModules(start);
const manifest = readRegistryManifest();
const target: RegistryRefs = { cis8004: values.cis8004 ?? live.cis8004, cis8: values.cis8 ?? live.cis8 };
const plan = planRepin({
  bureau: pins,
  live,
  target,
  repo: {
    '@opentab/registry constants': { cis8004: CIS8004.moduleRef, cis8: CIS8.moduleRef },
    '@opentab/codec constants': { cis8004: TESTNET_CIS8004_MODULE_HEX, cis8: TESTNET_CIS8_MODULE_HEX },
    'contracts/tab_bureau/tests/fixtures/registry-modules.json': { cis8004: manifest.cis8004.moduleRef, cis8: manifest.cis8.moduleRef },
  },
});
for (const line of plan.lines) console.log(`     ${line}`);
for (const b of plan.blockers) check(false, b);
console.log(`check_spend of the Active tabs before: ${describeCounts(await spendAnswers(start))}`);

const param = encodeRepinRegistryParams({ cis8004Module: fromHex(plan.target.cis8004, 32), cis8Module: fromHex(plan.target.cis8, 32) });
console.log(`repinRegistry parameter ${toHex(param)}`);
const dry = await invoke('repinRegistry', param, start, 100_000n);
if (dry.tag === 'success') {
  checkRepinTrace(traceEvents(dry.events), 'dry run');
  console.log(`repinRegistry dry run: success, ${dry.usedEnergy.value} NRG`);
} else {
  check(false, `repinRegistry dry run as the admin: ${json(dry)}`);
}

if (!execute) {
  console.log(failures.length === 0 ? `dry run: all checks passed (${plan.changes.length === 0 ? 'nothing to re-pin' : `would re-pin ${plan.changes.join(' and ')}`}); nothing was sent` : `dry run: ${failures.length} check(s) failed`);
  process.exit(failures.length === 0 ? 0 : 1);
}
if (failures.length > 0) throw new Error(`stopping before repinRegistry: ${failures.join('; ')}`);
if (plan.changes.length === 0 || dry.tag !== 'success') {
  console.log('the bureau already pins the modules the registries run; nothing to send');
  process.exit(0);
}

// ---------------------------------------------------------------------------
// 2. Send repinRegistry from DEPLOYER

const wallet = parseWallet(readFileSync(join(KEYS, 'DEPLOYER.export'), 'utf8'));
if (wallet.value.address !== record.admin) throw new Error(`DEPLOYER.export is ${wallet.value.address}, the record's admin is ${record.admin}`);
const signer = buildAccountSigner(wallet);
const used = dry.usedEnergy.value;
const maxEnergy = used * 2n > used + 10_000n ? used * 2n : used + 10_000n;
const { nonce } = await read(() => client.getNextAccountNonce(admin));
const tx = Transaction.updateContract(
  {
    amount: CcdAmount.zero(),
    address: BUREAU,
    receiveName: ReceiveName.fromString(`${BUREAU_CONTRACT_NAME}.repinRegistry`),
    message: Parameter.fromBuffer(arrayBuffer(param)),
  },
  Energy.create(maxEnergy),
)
  .addMetadata({ sender: admin, nonce, expiry: TransactionExpiry.futureMinutes(10) })
  .build();
const finalized = await Transaction.signAndFinalize(tx, signer);
// web-sdk 12's getAccountTransactionHash leaves out the kind byte; the node hashes the block item.
const localHash = toHex(sha256(Transaction.serializeBlockItem(finalized)));
const hash = TransactionHash.toHexString(await client.sendTransaction(finalized));
console.log(`repinRegistry: sent ${hash} (${EXPLORER}/transaction/${hash})`);
check(hash === localHash, `node hash equals SHA-256 of the serialized block item (${localHash.slice(0, 8)}…)`);
const outcome = await read(() => client.waitForTransactionFinalization(TransactionHash.fromHexString(hash), 600_000));
const s = outcome.summary as BlockItemSummary;
if (s.type !== TransactionSummaryType.AccountTransaction) throw new Error(`repinRegistry: unexpected summary ${json(s)}`);
if (s.transactionType !== TransactionKindString.Update) throw new Error(`repinRegistry failed: ${json(s)}`);
console.log(`repinRegistry: finalized in block ${BlockHash.toHexString(outcome.blockHash)}, ${s.energyCost.value} NRG, fee ${Number(s.cost) / 1e6} CCD`);
checkRepinTrace(traceEvents(s.events), 'repinRegistry');

// ---------------------------------------------------------------------------
// 3. After the re-pin

const after = await bureauPins(outcome.blockHash);
for (const r of REGISTRIES) check(after[r] === plan.target[r], `${r}: the bureau now pins ${after[r]}`);
const answers = await spendAnswers(outcome.blockHash);
console.log(`check_spend of the Active tabs after: ${describeCounts(answers)}`);
check(!answers.has('RegistryChanged'), 'no Active tab answers RegistryChanged');
console.log(failures.length === 0 ? 'repinRegistry: all checks passed' : `repinRegistry: ${failures.length} check(s) failed: ${failures.join('; ')}`);
process.exit(failures.length === 0 ? 0 : 1);
