/**
 * Makes a CIS-8004 badge link its agent's OpenTab session key, which is what the AAuth agent
 * provider reads before it issues the key an agent token (`aauth-check.ts`):
 *
 *   pnpm exec tsx scripts/testnet/aauth-link.ts --key ci-probe --badge 1307                       dry run (default)
 *   pnpm exec tsx scripts/testnet/aauth-link.ts --key ci-probe --badge 1307 --execute --owner-key CI_OWNER
 *     [--key-dir ~/.opentab/keyd-ci] [--keys-dir ~/opentab-keys] [--replace]
 *
 * Sends one transaction from the badge owner: CIS-8004 `setExternalReference(badge, Some({CIS-8
 * <12801,0>, Cis8, ccdtab:session-v1 / ed25519 / the key}))`. The key must already be Active in
 * CIS-8 for that owner (it is, for every key a line was opened with). A badge links one key: when
 * it already links another (Scout's badge links its ERC-8004 EVM key, which the ERC-8004 export
 * reads), the script refuses unless --replace is given.
 *
 * The dry run reads the chain, prints the update and dry-runs it; it loads no owner key. The
 * session key file is read only for its public key (its secret is wiped at once, never printed).
 */
import { join, resolve } from 'node:path';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { ed25519KeyId, sha256, TESTNET_CIS8, TESTNET_CIS8004, toHex } from '../../packages/codec/src/index.js';
import { cis8Reference, encodeSetExternalReferenceParams } from '../../packages/erc8004-export/src/ccd.js';
import { defaultKeysDir } from '../../packages/erc8004-export/src/evmKey.js';
import { keyFilePath, readKeyFile } from '../../packages/keyd/src/keys/keyfile.js';
import { explorerTx, GrpcOnboardChain, KeyFileOwnerSigner, submitUpdate, type ContractUpdate } from '../../packages/onboard/src/index.js';
import { closeGrpcClient, createTestnetGrpcClient, RegistryReader } from '../../packages/registry/src/index.js';

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      key: { type: 'string', default: 'ci-probe' },
      'key-dir': { type: 'string', default: join(os.homedir(), '.opentab', 'keyd-ci') },
      badge: { type: 'string' },
      execute: { type: 'boolean', default: false },
      'owner-key': { type: 'string' },
      'keys-dir': { type: 'string' },
      replace: { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (values.badge === undefined || !/^[0-9]{1,20}$/.test(values.badge)) throw new Error('--badge <CIS-8004 token id> is required');
  const badge = BigInt(values.badge);
  if (values.execute && values['owner-key'] === undefined) throw new Error('--execute needs --owner-key <NAME> (the badge owner, NAME.export in the keys directory)');

  const loaded = await readKeyFile(keyFilePath(values['key-dir'], values.key));
  const keyType = loaded.secret.keyType;
  const pub = loaded.secret.publicKey.slice();
  const role = loaded.role;
  loaded.secret.destroy();
  if (role !== 'buyer' || keyType !== 'ed25519') throw new Error(`key "${values.key}" is not an ed25519 buyer session key`);
  const keyId = ed25519KeyId(pub);

  const grpc = createTestnetGrpcClient({ timeoutMs: 30_000 });
  const reader = new RegistryReader(grpc);
  const chain = new GrpcOnboardChain(grpc, reader);
  try {
    await chain.assertTestnet();
    const agent = await reader.agentOf(badge);
    if (agent === null) throw new Error(`badge ${badge} does not exist`);
    if (agent.status !== 'Active') throw new Error(`badge ${badge} is ${agent.status}`);
    const reg = await reader.ownerOfKey({ namespace: keyId.namespace, keyType: keyId.keyType, publicKey: toHex(pub) });
    console.log(`badge ${badge}: owner ${agent.ownerAccount}`);
    console.log(`key "${values.key}" (${keyId.namespace} / ${keyId.keyType}): CIS-8 ${reg === null ? 'not registered' : `${reg.status}, owner ${reg.owner}`}`);
    if (reg === null || reg.status !== 'Active' || reg.owner !== agent.ownerAccount) {
      console.error('the key is not Active in CIS-8 for the badge owner: the provider would refuse it; nothing to do here');
      return 1;
    }
    const ref = agent.externalReference;
    const linked = ref !== null && ref.kind === 'Cis8' && ref.key.namespace === keyId.namespace && ref.key.keyType === keyId.keyType && ref.key.publicKey === toHex(pub);
    console.log(`external reference now: ${ref === null ? 'none' : linked ? 'this key' : `another key (${ref.key.namespace} / ${ref.key.keyType})`}`);
    if (linked) {
      console.log('already linked: nothing to send');
      return 0;
    }
    if (ref !== null && !values.replace) {
      console.error('the badge links another key; --replace drops that link (for an ERC-8004 EVM key: the export stops reading it)');
      return 1;
    }
    const update: ContractUpdate = {
      sender: agent.ownerAccount,
      contract: TESTNET_CIS8004,
      receiveName: 'CIS-8004.setExternalReference',
      parameter: encodeSetExternalReferenceParams({ tokenId: badge, externalReference: cis8Reference(keyId, TESTNET_CIS8) }),
      amount: 0n,
    };
    // The parameter holds the public key: shown by its hash only, like every key here.
    console.log('would send:');
    console.log(`  ${update.receiveName} on <${update.contract.index},${update.contract.subindex}> from ${update.sender}, amount 0 microCCD (kind Cis8)`);
    console.log(`    parameter: ${update.parameter.length} bytes, sha256 ${toHex(sha256(update.parameter)).slice(0, 16)}…`);
    const dry = await chain.dryRun(update);
    console.log(`  invokeContract dry run now: ${dry.ok ? `ok, ${dry.usedEnergy} NRG` : `rejected ${dry.reason}${dry.rejectCode === null ? '' : ` ${dry.rejectCode}`}`}`);
    if (!values.execute) {
      console.log(`\ndry run: no owner key loaded, nothing sent. Re-run with --execute --owner-key <NAME> to send.`);
      return dry.ok ? 0 : 1;
    }
    const owner = await KeyFileOwnerSigner.fromFile(join(values['keys-dir'] ?? defaultKeysDir(), `${values['owner-key']}.export`));
    try {
      const r = await submitUpdate(update, { chain, signer: owner });
      if (r.kind === 'sent') console.log(`sent setExternalReference ${explorerTx(r.outcome.txHash)}`);
    } finally {
      owner.destroy();
    }
    const after = await reader.agentOf(badge);
    const now = after?.externalReference ?? null;
    if (now === null || now.key.publicKey !== toHex(pub)) throw new Error('agentOf does not show the new external reference');
    console.log('agentOf now links this key. Next: scripts/testnet/aauth-check.ts --key ' + values.key + ' --badge ' + badge);
    return 0;
  } finally {
    closeGrpcClient(grpc);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exit(await main());
}
