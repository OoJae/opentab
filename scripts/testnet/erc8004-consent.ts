/**
 * Scout's owner (O2) opts in to, or out of, the ERC-8004 export: CIS-8004
 * `setMetadata(1492, "opentab.erc8004/v1", value)` on testnet.
 *
 *   pnpm exec tsx scripts/testnet/erc8004-consent.ts                    dry run (default)
 *   pnpm exec tsx scripts/testnet/erc8004-consent.ts --execute          sends
 *   pnpm exec tsx scripts/testnet/erc8004-consent.ts --withdraw [--execute]
 *     [--agent-id N] [--not-after 2027-03-31T00:00:00Z] [--sellers 1494,1495] [--no-mcp] [--keys-dir D]
 *
 * The value is JCS JSON naming the owner, Scout's ERC-8004 identity (agent id from
 * docs/deployments/erc8004.json or --agent-id), the Reputation Registry, the sellers that may post
 * and an end date (packages/erc8004-export/src/consent.ts). `--withdraw` writes
 * `{"revoked":true,"v":1}`, which stops every export at once. --execute requires a known agent id
 * owned on Base by scout-erc8004, loads O2.export and sends; the dry run loads no key, cross-checks
 * the parameter with the hosted MCP's build_set_metadata and dry-runs the update on the node.
 */
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { accountAddressToBase58, toHex } from '../../packages/codec/src/index.js';
import { GrpcCcdReads } from '../../packages/erc8004-export/src/ccdGrpc.js';
import {
  buildConsentValue,
  CONSENT_KEY,
  consentValueSha256,
  DEFAULT_RPC_URL,
  decodeResult,
  encodeCall,
  EvmReader,
  evmReferenceOf,
  httpEvmRpc,
  IDENTITY_REGISTRY,
  parseConsentValue,
  WITHDRAWN_VALUE,
} from '../../packages/erc8004-export/src/core.js';
import { defaultKeysDir, evmKeyPath, readEvmKeyPublic } from '../../packages/erc8004-export/src/evmKey.js';
import { explorerTx, GrpcOnboardChain, KeyFileOwnerSigner, submitUpdate } from '../../packages/onboard/src/index.js';
import { closeGrpcClient, createTestnetGrpcClient, HostedRegistry, RegistryReader } from '../../packages/registry/src/index.js';
import { consentUpdate, DEFAULT_NOT_AFTER, describeUpdate, loadDeployment, recordedAgentId } from './erc8004-lib.js';
import { ACCOUNTS } from './register-agents.js';

/** The value to write: the consent, or the withdrawal. */
export function consentValue(o: { withdraw: boolean; agentId: bigint; sellers: readonly string[]; notAfter: string; owner?: string }): Uint8Array {
  if (o.withdraw) return WITHDRAWN_VALUE;
  return buildConsentValue({ owner: o.owner ?? ACCOUNTS.O2, agentId: o.agentId.toString(), sellers: o.sellers, notAfter: o.notAfter });
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      execute: { type: 'boolean', default: false },
      withdraw: { type: 'boolean', default: false },
      'agent-id': { type: 'string' },
      'not-after': { type: 'string', default: DEFAULT_NOT_AFTER },
      sellers: { type: 'string', default: '1494,1495' },
      'no-mcp': { type: 'boolean', default: false },
      'keys-dir': { type: 'string' },
      rpc: { type: 'string' },
    },
    strict: true,
  });
  const keysDir = values['keys-dir'] ?? defaultKeysDir();
  const sellers = values.sellers.split(',');
  const evm = new EvmReader(httpEvmRpc(values.rpc ?? process.env.ERC8004_RPC_URL ?? DEFAULT_RPC_URL));
  await evm.assertRegistries();
  const scoutKey = await readEvmKeyPublic(evmKeyPath('scout-erc8004', keysDir));
  const deployment = loadDeployment();
  let agentId = values['agent-id'] === undefined ? recordedAgentId(deployment, 'scout') : BigInt(values['agent-id']);
  let provisional = false;
  if (agentId === null) {
    agentId = decodeResult('register', await evm.call(IDENTITY_REGISTRY, encodeCall('register'), { from: scoutKey.address }))[0] as bigint;
    provisional = true;
  }
  const erc8004Owner = await evm.ownerOf(agentId);
  console.log(`Scout's ERC-8004 agent id: ${agentId}${provisional ? ' (provisional: the id register() would assign now; not registered yet)' : ''}; ownerOf on Base: ${erc8004Owner ?? 'none'}`);

  const grpc = createTestnetGrpcClient({ timeoutMs: 30_000 });
  const ccd = new GrpcCcdReads(grpc);
  const chain = new GrpcOnboardChain(grpc, new RegistryReader(grpc));
  const hosted = values['no-mcp'] ? null : new HostedRegistry();
  try {
    await chain.assertTestnet();
    const tip = await ccd.finalizedBlock();
    const agent = await ccd.agentOf(1492n, tip.hash);
    const owner = agent === null ? null : accountAddressToBase58(agent.ownerAccount);
    if (owner !== ACCOUNTS.O2) {
      console.error(`agent 1492 is owned by ${owner}, not O2 ${ACCOUNTS.O2}`);
      return 1;
    }
    const current = await ccd.getMetadata(1492n, CONSENT_KEY, tip.hash);
    const parsed = parseConsentValue(current);
    console.log(`now: ${CONSENT_KEY} on 1492 is ${parsed.kind}${current === null || current.length === 0 ? '' : `: ${new TextDecoder().decode(current)}`}`);
    const ref = evmReferenceOf(agent);
    console.log(`1492's external_reference: ${typeof ref === 'string' ? ref : `${ref.address} (${ref.address === scoutKey.address ? 'scout-erc8004' : 'another key'})`}`);
    const value = consentValue({ withdraw: values.withdraw, agentId, sellers, notAfter: values['not-after'] });
    console.log(`${values.withdraw ? 'withdrawal' : 'consent'} value (${value.length} bytes, sha256 ${consentValueSha256(value)}): ${new TextDecoder().decode(value)}`);
    const update = consentUpdate(value, ACCOUNTS.O2);
    console.log('would send:');
    console.log(describeUpdate(update, 'O2, the owner of 1492').join('\n'));
    if (hosted !== null) {
      const r = await hosted.callTool('build_set_metadata', { network: 'testnet', token_id: '1492', key: CONSENT_KEY, value_hex: toHex(value), sender: ACCOUNTS.O2 }, { cache: false });
      const hex = (r as { parameter_hex?: unknown } | null)?.parameter_hex;
      const same = typeof hex === 'string' && hex.toLowerCase() === toHex(update.parameter);
      console.log(`  hosted MCP build_set_metadata: ${same ? 'identical' : `DIFFERENT (${String(hex).slice(0, 40)}…)`}`);
      if (!same) throw new Error('the hosted MCP builds another setMetadata parameter; nothing sent');
    }
    const dry = await chain.dryRun(update);
    console.log(`  invokeContract dry run now (invoker O2): ${dry.ok ? `ok, ${dry.usedEnergy} NRG` : `rejected ${dry.reason} ${dry.rejectCode ?? ''}`}`);
    if (!values.execute) {
      console.log('dry run: no key loaded, nothing sent. Re-run with --execute.');
      return 0;
    }
    if (!values.withdraw && (provisional || erc8004Owner?.toLowerCase() !== scoutKey.address.toLowerCase())) {
      console.error(`refusing --execute: ERC-8004 agent ${agentId} is not registered to scout-erc8004 yet (run erc8004-register.ts --execute first)`);
      return 2;
    }
    const signer = await KeyFileOwnerSigner.fromFile(join(keysDir, 'O2.export'));
    try {
      const r = await submitUpdate(update, { chain, signer });
      if (r.kind === 'sent') console.log(`sent setMetadata ${explorerTx(r.outcome.txHash)}`);
    } finally {
      signer.destroy();
    }
    const after = await ccd.getMetadata(1492n, CONSENT_KEY, (await ccd.finalizedBlock()).hash);
    if (after === null || toHex(after) !== toHex(value)) throw new Error('getMetadata does not return the value written');
    console.log(`${CONSENT_KEY} on 1492 is now ${parseConsentValue(after).kind}`);
    return 0;
  } finally {
    await hosted?.close();
    closeGrpcClient(grpc);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exit(await main());
}
