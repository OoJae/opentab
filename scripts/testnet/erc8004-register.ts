/**
 * Registers Scout on the ERC-8004 Identity Registry (Base Sepolia) from its EVM key scout-erc8004,
 * and sets its agent URI to a `data:` registration file that links back to CIS-8004 token 1492:
 *
 *   pnpm exec tsx scripts/testnet/erc8004-register.ts               dry run (default)
 *   pnpm exec tsx scripts/testnet/erc8004-register.ts --execute     sends
 *     [--rpc URL] [--keys-dir D] [--force]
 *
 * 1. `register()` (no URI): the agent id comes from the `Registered` event;
 * 2. `setAgentURI(agentId, data:application/json;base64,…)`: the file names its own agent id, so it
 *    is a second transaction.
 * Both go to the Identity Registry only (allow-list), from scout-erc8004, with no value. --execute
 * writes docs/deployments/erc8004.json after each step, and first requires that scout-erc8004 is
 * bound in CIS-8 to Scout's owner and is Scout's external reference (bind-evm-keys.ts), unless
 * --force. A recorded agent id is never registered again. The dry run reads both chains, simulates
 * both calls (eth_call, eth_estimateGas, eth_simulateV1) and loads no private key.
 */
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { accountAddressToBase58, externalKeyIdEqual, toHex } from '../../packages/codec/src/index.js';
import { GrpcCcdReads } from '../../packages/erc8004-export/src/ccdGrpc.js';
import { DEFAULT_RPC_URL, decodeResult, encodeCall, EvmReader, httpEvmRpc, IDENTITY_REGISTRY, registeredAgentId, scoutRegistration } from '../../packages/erc8004-export/src/core.js';
import { defaultKeysDir, evmKeyPath, loadEvmSigner, readEvmKeyPublic } from '../../packages/erc8004-export/src/evmKey.js';
import { broadcast, describeTx, IDENTITY_ALLOW, allowListProblems, planTx, signPlanned, waitForReceipt } from '../../packages/erc8004-export/src/poster.js';
import { closeGrpcClient, createTestnetGrpcClient } from '../../packages/registry/src/index.js';
import { DEPLOYMENT_FILE, deploymentRecord, type Erc8004Deployment, EVM_KEYS, loadDeployment, recordedAgentId } from './erc8004-lib.js';
import { ACCOUNTS } from './register-agents.js';

const save = (d: Erc8004Deployment): void => writeFileSync(DEPLOYMENT_FILE, `${JSON.stringify(d, null, 2)}\n`);

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { execute: { type: 'boolean', default: false }, rpc: { type: 'string' }, 'keys-dir': { type: 'string' }, force: { type: 'boolean', default: false } }, strict: true });
  const def = EVM_KEYS.find((k) => k.slug === 'scout')!;
  const key = await readEvmKeyPublic(evmKeyPath(def.keyName, values['keys-dir'] ?? defaultKeysDir()));
  const evm = new EvmReader(httpEvmRpc(values.rpc ?? process.env.ERC8004_RPC_URL ?? DEFAULT_RPC_URL));
  const versions = await evm.assertRegistries();
  console.log(`Base Sepolia chain ${versions.chainId}; IdentityRegistry ${IDENTITY_REGISTRY} getVersion() ${versions.identityVersion}`);
  console.log(`signer scout-erc8004 ${key.address}: balance ${await evm.balance(key.address)} wei, nonce ${await evm.nonce(key.address, 'latest')}`);

  // The link back: scout-erc8004 must be bound to Scout's owner and be Scout's external reference.
  const grpc = createTestnetGrpcClient({ timeoutMs: 30_000 });
  let linked: string[];
  try {
    const ccd = new GrpcCcdReads(grpc);
    const tip = await ccd.finalizedBlock();
    const [agent, reg] = await Promise.all([ccd.agentOf(def.token, tip.hash), ccd.ownerOfKey(key.keyId, tip.hash)]);
    linked = [];
    if (agent === null || accountAddressToBase58(agent.ownerAccount) !== ACCOUNTS.O2) linked.push(`agent 1492 is not owned by O2`);
    if (reg === null || reg.status !== 'Active' || accountAddressToBase58(reg.owner) !== ACCOUNTS.O2) linked.push('scout-erc8004 is not bound in CIS-8 to O2 yet');
    if (agent?.externalReference === null || agent?.externalReference === undefined || !externalKeyIdEqual(agent.externalReference.key, key.keyId)) linked.push("scout-erc8004 is not Scout's external_reference yet");
  } finally {
    closeGrpcClient(grpc);
  }
  console.log(`Concordium link: ${linked.length === 0 ? 'scout-erc8004 is bound to O2 and is 1492’s external reference' : linked.join('; ')}`);

  const deployment = loadDeployment();
  const recorded = recordedAgentId(deployment, 'scout');
  const registerData = encodeCall('register');
  let agentId: bigint;
  if (recorded !== null) {
    agentId = recorded;
    console.log(`1. register(): skipped, agent ${agentId} is recorded in docs/deployments/erc8004.json`);
  } else {
    // eth_call from the signer returns the id register() would assign now (if nobody registers first).
    agentId = decodeResult('register', await evm.call(IDENTITY_REGISTRY, registerData, { from: key.address }))[0] as bigint;
    const tx = await planTx(evm, key.address, IDENTITY_REGISTRY, registerData, 300_000n);
    console.log(`1. would send register() (selector 0x${toHex(registerData)}): would get agent id ${agentId} if sent now`);
    console.log(`   ${describeTx(tx)}`);
    const problems = allowListProblems(tx, IDENTITY_ALLOW);
    if (problems.length > 0) console.log(`   allow-list: ${problems.join('; ')}`);
  }
  const registration = scoutRegistration(agentId, key.keyId);
  const uriData = encodeCall('setAgentURI', [agentId, registration.uri]);
  console.log(`2. would send setAgentURI(${agentId}, data:application/json;base64,… ${registration.uri.length} characters)`);
  console.log(`   registration file (${registration.bytes.length} bytes, keccak256 0x${registration.keccak256}):`);
  console.log(`   ${new TextDecoder().decode(registration.bytes)}`);
  const uriTx = await planTx(evm, key.address, IDENTITY_REGISTRY, uriData, 2_000_000n);
  if (recorded === null) {
    const sim = await evm.simulate([
      { from: key.address, to: IDENTITY_REGISTRY, data: registerData },
      { from: key.address, to: IDENTITY_REGISTRY, data: uriData },
    ]);
    console.log(
      `   eth_simulateV1 of register() then setAgentURI() from ${key.address}: ${sim === null ? 'not supported by the RPC' : sim.map((s, i) => `${i === 0 ? 'register' : 'setAgentURI'} ${s.ok ? 'ok' : 'REVERTS'}, ${s.gasUsed} gas`).join('; ')}`,
    );
  }
  console.log(`   ${describeTx(uriTx)}`);

  if (!values.execute) {
    console.log('dry run: no private key loaded, nothing sent, docs/deployments/erc8004.json not written. Re-run with --execute.');
    return 0;
  }
  if (linked.length > 0 && !values.force) {
    console.error(`refusing --execute: ${linked.join('; ')}. Run bind-evm-keys.ts --execute first (or pass --force).`);
    return 2;
  }
  const signer = await loadEvmSigner(key.file);
  let record = deployment;
  if (recorded === null) {
    const tx = await planTx(evm, key.address, IDENTITY_REGISTRY, registerData, 300_000n);
    const signed = await signPlanned(evm, signer, tx, IDENTITY_ALLOW);
    await broadcast(evm, signed.raw, signed.hash);
    console.log(`sent register() ${signed.hash}`);
    const receipt = await waitForReceipt(evm, signed.hash);
    if (receipt === null || receipt.status !== 'success') throw new Error(`register() ${signed.hash} did not succeed`);
    const ids = receipt.logs.filter((l) => l.address.toLowerCase() === IDENTITY_REGISTRY.toLowerCase()).map(registeredAgentId).filter((x) => x !== null);
    if (ids.length !== 1) throw new Error('register() logged no single Registered event');
    agentId = ids[0]!;
    record = deploymentRecord(record, { slug: 'scout', concordiumToken: '1492', agentId: agentId.toString(), owner: key.address, registerTx: signed.hash, setAgentUriTx: null, registrationKeccak256: null, registeredAt: new Date().toISOString() });
    save(record);
    console.log(`agent id ${agentId}; written to docs/deployments/erc8004.json`);
  }
  const owner = await evm.ownerOf(agentId);
  if (owner === null || owner.toLowerCase() !== key.address.toLowerCase()) throw new Error(`agent ${agentId} is owned by ${owner}, not ${key.address}`);
  const finalReg = scoutRegistration(agentId, key.keyId);
  const tx = await planTx(evm, key.address, IDENTITY_REGISTRY, encodeCall('setAgentURI', [agentId, finalReg.uri]), 2_000_000n);
  const signed = await signPlanned(evm, signer, tx, IDENTITY_ALLOW);
  await broadcast(evm, signed.raw, signed.hash);
  console.log(`sent setAgentURI ${signed.hash}`);
  const receipt = await waitForReceipt(evm, signed.hash);
  if (receipt === null || receipt.status !== 'success') throw new Error(`setAgentURI ${signed.hash} did not succeed`);
  if ((await evm.tokenURI(agentId)) !== finalReg.uri) throw new Error('tokenURI does not return the registration file');
  const prev = record?.agents.find((a) => a.slug === 'scout');
  save(deploymentRecord(record, { slug: 'scout', concordiumToken: '1492', agentId: agentId.toString(), owner: key.address, registerTx: prev?.registerTx ?? '', setAgentUriTx: signed.hash, registrationKeccak256: finalReg.keccak256, registeredAt: prev?.registeredAt ?? new Date().toISOString() }));
  console.log(`agent ${agentId}: https://testnet.8004scan.io/agents/base-sepolia/${agentId}`);
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exit(await main());
}
