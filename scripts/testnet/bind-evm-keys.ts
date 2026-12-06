/**
 * Binds each ERC-8004 EVM key in CIS-8 to its agent's owner and makes it the agent's CIS-8004
 * external reference (kind Cis8 only: tab_bureau's agentOf parser accepts nothing else):
 *
 *   pnpm exec tsx scripts/testnet/bind-evm-keys.ts [--only meter,notary,scout]             dry run (default)
 *   pnpm exec tsx scripts/testnet/bind-evm-keys.ts [--only …] --execute                     sends
 *     [--no-mcp] [--keys-dir D]
 *
 * Per key (meter-erc8004 → Meter 1494 by O1, notary-erc8004 → Notary 1495 by O1, scout-erc8004 →
 * Scout 1492 by O2):
 *   1. CIS-8 `registerExternalKey` from the owner: key id (eip155:84532, secp256k1-compressed, pk33),
 *      proof `ethereum-personal-sign` = the EVM key's EIP-191 signature over the 217 canonical bytes;
 *   2. CIS-8004 `setExternalReference(token, Some({CIS-8 <12801,0>, Cis8, key id}))` from the owner.
 * A step already true on chain is skipped. The dry run reads the chain and the hosted MCP's
 * builders (read-only), dry-runs what can be dry-run without the proof, and loads no key: the
 * proof is shown as 65 zero bytes. --execute loads the EVM key file (to sign the canonical bytes)
 * and the owner's <O1|O2>.export, and sends one transaction at a time (O1's two keys share its nonce).
 */
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { accountAddressToBase58, evmAddressEqual, evmAddressOfKeyId, externalKeyIdEqual, toHex } from '../../packages/codec/src/index.js';
import { GrpcCcdReads } from '../../packages/erc8004-export/src/ccdGrpc.js';
import { cis8Reference } from '../../packages/erc8004-export/src/core.js';
import { defaultKeysDir, evmKeyPath, loadEvmSigner, readEvmKeyPublic, recoverPersonalSignAddress } from '../../packages/erc8004-export/src/evmKey.js';
import { explorerTx, GrpcOnboardChain, HostedRegistryMcp, KeyFileOwnerSigner, McpBuilders, submitUpdate } from '../../packages/onboard/src/index.js';
import { closeGrpcClient, createTestnetGrpcClient, HostedRegistry, RegistryReader } from '../../packages/registry/src/index.js';
import { bindPlan, describeUpdate, selectKeys } from './erc8004-lib.js';

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: { only: { type: 'string' }, execute: { type: 'boolean', default: false }, 'no-mcp': { type: 'boolean', default: false }, 'keys-dir': { type: 'string' } },
    strict: true,
  });
  const keysDir = values['keys-dir'] ?? defaultKeysDir();
  const defs = selectKeys(values.only);
  const grpc = createTestnetGrpcClient({ timeoutMs: 30_000 });
  const ccd = new GrpcCcdReads(grpc);
  const chain = new GrpcOnboardChain(grpc, new RegistryReader(grpc));
  const hosted = values['no-mcp'] ? null : new HostedRegistry();
  const mcp = hosted === null ? null : new McpBuilders(new HostedRegistryMcp(hosted));
  let failures = 0;
  try {
    await chain.assertTestnet();
    for (const def of defs) {
      const pub = await readEvmKeyPublic(evmKeyPath(def.keyName, keysDir));
      const plan = bindPlan(def, pub.keyId);
      const tip = await ccd.finalizedBlock();
      const agent = await ccd.agentOf(def.token, tip.hash);
      const reg = await ccd.ownerOfKey(pub.keyId, tip.hash);
      console.log(`\n${def.keyName} → ${def.slug} (agent ${def.token}), ${pub.address}, owner ${def.owner} ${plan.ownerAddress}`);
      if (agent === null || accountAddressToBase58(agent.ownerAccount) !== plan.ownerAddress) {
        console.error(`  agent ${def.token} is not owned by ${plan.ownerAddress} (${agent === null ? 'no agent' : accountAddressToBase58(agent.ownerAccount)}); skipped`);
        failures++;
        continue;
      }
      if (!evmAddressEqual(evmAddressOfKeyId(pub.keyId), pub.address)) throw new Error('key id and address disagree');
      const bound = reg !== null && reg.status === 'Active' && accountAddressToBase58(reg.owner) === plan.ownerAddress && externalKeyIdEqual(reg.externalKey, pub.keyId);
      const ref = agent.externalReference;
      const referenced = ref !== null && ref.kind === 'Cis8' && externalKeyIdEqual(ref.key, pub.keyId) && ref.contract.index === 12801n;
      console.log(`  now: CIS-8 ${reg === null ? 'not registered' : `${reg.status}, owner ${accountAddressToBase58(reg.owner)}`}; external_reference ${ref === null ? 'none' : `${ref.key.namespace} / ${ref.key.keyType} ${toHex(ref.key.publicKey).slice(0, 16)}…`}`);
      console.log(`  canonical bytes (${plan.canonical.length}): ${toHex(plan.canonical)}`);
      console.log(`  EIP-191 digest the EVM key signs: 0x${toHex(plan.digest)}`);
      if (mcp !== null) {
        const theirs = await mcp.cis8CanonicalBytes({ account: plan.ownerAddress, namespace: pub.keyId.namespace, keyType: pub.keyId.keyType, publicKeyHex: toHex(pub.keyId.publicKey), proofScheme: 'ethereum-personal-sign' });
        const same = theirs === toHex(plan.canonical);
        console.log(`  hosted MCP build_cis8_canonical_bytes: ${same ? 'identical' : 'DIFFERENT'}`);
        if (!same) throw new Error('the hosted MCP builds other canonical bytes; nothing sent');
        const refParam = await hosted!.callTool(
          'build_set_external_reference',
          {
            network: 'testnet',
            token_id: def.token.toString(),
            sender: plan.ownerAddress,
            external_reference: { contract_address: { index: 12801, subindex: 0 }, kind: 'Cis8', key: { namespace: pub.keyId.namespace, key_type: pub.keyId.keyType, public_key_hex: toHex(pub.keyId.publicKey) } },
          },
          { cache: false },
        );
        const hex = (refParam as { parameter_hex?: unknown } | null)?.parameter_hex;
        const refSame = typeof hex === 'string' && hex.toLowerCase() === toHex(plan.reference.parameter);
        console.log(`  hosted MCP build_set_external_reference: ${refSame ? 'identical' : `DIFFERENT (${String(hex).slice(0, 40)}…)`}`);
        if (!refSame) throw new Error('the hosted MCP builds another setExternalReference parameter; nothing sent');
      }
      console.log(bound ? '  1. registerExternalKey: already bound to the owner, skipped' : '  1. would send:');
      if (!bound) console.log(describeUpdate(plan.register, values.execute ? 'proof signed below' : 'dry run: the 65-byte proof shown as zeros; the EVM key is not loaded').join('\n'));
      console.log(referenced ? '  2. setExternalReference: already this key, skipped' : '  2. would send:');
      if (!referenced) {
        console.log(describeUpdate(plan.reference, 'kind Cis8').join('\n'));
        const dry = await chain.dryRun(plan.reference);
        console.log(`    invokeContract dry run now: ${dry.ok ? `ok, ${dry.usedEnergy} NRG` : `rejected ${dry.reason}${dry.rejectCode === null ? '' : ` ${dry.rejectCode}`}${bound ? '' : ' (expected until step 1 is final)'}`}`);
      }
      if (!values.execute || (bound && referenced)) continue;

      // --execute: the EVM key signs the canonical bytes; the owner's key file signs the updates.
      const owner = await KeyFileOwnerSigner.fromFile(join(keysDir, `${def.owner}.export`));
      try {
        if (!bound) {
          const evm = await loadEvmSigner(pub.file);
          const signature = await evm.signMessageRaw(plan.canonical);
          if (!evmAddressEqual(await recoverPersonalSignAddress(plan.canonical, signature), pub.address)) throw new Error('the proof does not recover the key address');
          const signed = bindPlan(def, pub.keyId, signature);
          if (mcp !== null) {
            const theirs = await mcp.buildCis8Register({ sender: plan.ownerAddress, namespace: pub.keyId.namespace, keyType: pub.keyId.keyType, publicKeyHex: toHex(pub.keyId.publicKey), scheme: 'ethereum-personal-sign', signatureHex: toHex(signature) });
            if (theirs !== toHex(signed.register.parameter)) throw new Error('the hosted MCP builds another registerExternalKey parameter; nothing sent');
          }
          const r = await submitUpdate(signed.register, { chain, signer: owner });
          if (r.kind === 'sent') console.log(`  sent registerExternalKey ${explorerTx(r.outcome.txHash)}`);
          const after = await ccd.ownerOfKey(pub.keyId, (await ccd.finalizedBlock()).hash);
          if (after?.status !== 'Active' || accountAddressToBase58(after.owner) !== plan.ownerAddress) throw new Error('ownerOfKey does not show the key Active for the owner');
        }
        if (!referenced) {
          const r = await submitUpdate(bindPlan(def, pub.keyId).reference, { chain, signer: owner });
          if (r.kind === 'sent') console.log(`  sent setExternalReference ${explorerTx(r.outcome.txHash)}`);
          const after = await ccd.agentOf(def.token, (await ccd.finalizedBlock()).hash);
          if (after?.externalReference === null || after?.externalReference === undefined || !externalKeyIdEqual(after.externalReference.key, cis8Reference(pub.keyId).key)) {
            throw new Error('agentOf does not show the new external reference');
          }
        }
      } finally {
        owner.destroy();
      }
    }
  } finally {
    await hosted?.close();
    closeGrpcClient(grpc);
  }
  if (!values.execute) console.log('\ndry run: no private key loaded, nothing sent. Re-run with --execute to send.');
  return failures === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exit(await main());
}
