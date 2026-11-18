/**
 * Deploys the tab_bureau module and initializes an instance on testnet from the DEPLOYER account.
 *
 *   cargo concordium build --out target/concordium/tab_bureau.wasm.v1   (in contracts/tab_bureau)
 *   pnpm exec tsx scripts/testnet/deploy-bureau.ts <module.wasm.v1> <attestorPubHex> <ciAttestorPubHex>
 *
 * The admin is DEPLOYER. The configuration follows spec/ccd-tab-v1.md section 3.2 (testnet values).
 * Writes the result to docs/deployments/testnet.json and checks the instance's `config` view returns
 * exactly the init bytes and that the instance holds no CCD.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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

const KEYS = process.env.OPENTAB_KEYS_DIR ?? join(homedir(), 'opentab-keys');
const CCD = 1_000_000n;

const [modulePath, attestorHex, ciAttestorHex] = process.argv.slice(2);
if (!modulePath || !attestorHex || !ciAttestorHex) {
  console.error('usage: deploy-bureau.ts <module.wasm.v1> <attestorPubHex> <ciAttestorPubHex>');
  process.exit(2);
}

const client = new ConcordiumGRPCNodeClient('grpc.testnet.concordium.com', 20000, credentials.createSsl(), { timeout: 30_000 });
const wallet = parseWallet(readFileSync(join(KEYS, 'DEPLOYER.export'), 'utf8'));
const signer = buildAccountSigner(wallet);
const deployer = AccountAddress.fromBase58(wallet.value.address);

const genesis = BlockHash.toHexString((await client.getConsensusStatus()).genesisBlock);
if (genesis !== TESTNET_GENESIS_HEX) throw new Error(`not testnet: genesis ${genesis}`);

/** The fields of a finalized account-transaction summary this script reads. */
interface Outcome {
  hash: string;
  summary: {
    type?: string;
    transactionType?: string;
    contractInitialized?: { address: ContractAddress.Type };
  };
}

const json = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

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

const meta = (nonce: SequenceNumber.Type) => ({ sender: deployer, nonce, expiry: TransactionExpiry.futureMinutes(10) });

// 1. Deploy the module (skipped if this exact module is already on chain).
const source = new Uint8Array(readFileSync(modulePath));
// The module reference is the SHA-256 of the versioned module bytes.
const moduleRef = ModuleReference.fromHexString(createHash('sha256').update(source).digest('hex'));
let deployTx: string | null = null;
try {
  deployTx = (await submit((nonce) => Transaction.deployModule({ source }).addMetadata(meta(nonce)).build())).hash;
} catch (e) {
  if (!/moduleHashAlreadyExists/i.test(e instanceof Error ? e.message : String(e))) throw e;
  console.log('module already deployed');
}
console.log(`module ${ModuleReference.toHexString(moduleRef)}`);

// 2. Initialize the instance with the testnet configuration.
const config: BureauConfig = {
  genesis: fromHex(TESTNET_GENESIS_HEX, 32),
  cis8004: TESTNET_CIS8004,
  cis8004Module: fromHex(TESTNET_CIS8004_MODULE_HEX, 32),
  cis8: TESTNET_CIS8,
  cis8Module: fromHex(TESTNET_CIS8_MODULE_HEX, 32),
  admin: accountAddressFromBase58(wallet.value.address),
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

mkdirSync('docs/deployments', { recursive: true });
const record = {
  network: 'testnet',
  genesis: TESTNET_GENESIS_HEX,
  contract: BUREAU_CONTRACT_NAME,
  instance: { index: address.index.toString(), subindex: address.subindex.toString() },
  moduleRef: ModuleReference.toHexString(moduleRef),
  verifiableBuild: false,
  deployModuleTx: deployTx,
  initTx: init.hash,
  admin: wallet.value.address,
  config: {
    allowedIdps: config.allowedIdps,
    attestors: [attestorHex],
    ciAttestors: [ciAttestorHex],
    tierBaseMicroCcd: config.tierBase.map(String),
    maxSteps: config.maxSteps,
    minStepMicroCcd: config.minStep.toString(),
    maxLanes: config.maxLanes,
    settleWindowMs: config.settleWindowMs.toString(),
    flagTtlMs: config.flagTtlMs.toString(),
    initParameterHex: toHex(initBytes),
  },
  deployedAt: new Date().toISOString(),
};
writeFileSync('docs/deployments/testnet.json', JSON.stringify(record, null, 2) + '\n');
console.log('wrote docs/deployments/testnet.json');
