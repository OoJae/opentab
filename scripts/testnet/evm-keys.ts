/**
 * The EVM keys of the ERC-8004 export (`opentab-evm-key/v1` files, mode 0600):
 *
 *   pnpm exec tsx scripts/testnet/evm-keys.ts address <name>             public fields and the CIS-8 key id
 *   pnpm exec tsx scripts/testnet/evm-keys.ts b64 <name>                 dry run: what --execute would emit
 *   pnpm exec tsx scripts/testnet/evm-keys.ts b64 <name> --execute | railway variable set SECRET_FILE__ERC8004_KEY_FILE --stdin …
 *
 * Keys live in <OPENTAB_KEYS_DIR or ~/opentab-keys>/<name>.evm.json (meter-erc8004,
 * notary-erc8004, scout-erc8004). `address` and the dry run read the public fields only and never
 * print the private key. `b64 --execute` writes the base64 of the whole file (the
 * `SECRET_FILE__ERC8004_KEY_FILE` value infra/entrypoint.mjs turns back into a 0600 file) to stdout
 * only when stdout is a pipe, never to a terminal.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { BASE_SEPOLIA_CAIP2, encodeExternalKeyId, toHex } from '../../packages/codec/src/index.js';
import { defaultKeysDir, evmKeyPath, readEvmKeyPublic } from '../../packages/erc8004-export/src/evmKey.js';
import { EVM_KEYS } from './erc8004-lib.js';

export const SECRET_VARIABLE = 'SECRET_FILE__ERC8004_KEY_FILE';

/** The lines `address <name>` prints (public fields only). */
export function addressLines(pub: { name: string; file: string; address: string; publicKeyCompressed: Uint8Array; keyId: Parameters<typeof encodeExternalKeyId>[0] }): string[] {
  const def = EVM_KEYS.find((k) => k.keyName === pub.name);
  return [
    `${pub.name}${def === undefined ? '' : ` (${def.role}; agent ${def.token}, bound by ${def.owner})`}`,
    `  file                 ${pub.file}`,
    `  chain                ${BASE_SEPOLIA_CAIP2}`,
    `  address              ${pub.address}`,
    `  publicKeyCompressed  0x${toHex(pub.publicKeyCompressed)}`,
    `  CIS-8 key id         ${toHex(encodeExternalKeyId(pub.keyId))}`,
  ];
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({ options: { execute: { type: 'boolean', default: false }, 'keys-dir': { type: 'string' } }, allowPositionals: true, strict: true });
  const [cmd, name] = positionals;
  if ((cmd !== 'address' && cmd !== 'b64') || name === undefined || positionals.length !== 2) {
    console.error('usage: evm-keys.ts address <name> | b64 <name> [--execute] [--keys-dir D]');
    return 2;
  }
  const file = evmKeyPath(name, values['keys-dir'] ?? defaultKeysDir());
  // Checks the mode, the format, and that the address is the public key's; the private key is not read out.
  const pub = await readEvmKeyPublic(file);
  if (cmd === 'address') {
    console.log(addressLines(pub).join('\n'));
    return 0;
  }
  if (!values.execute) {
    console.log(`dry run: b64 --execute would write the base64 of ${file} (${pub.name}, ${pub.address}) to stdout, for ${SECRET_VARIABLE}.`);
    console.log('It refuses a terminal: pipe it, e.g. into `railway variable set SECRET_FILE__ERC8004_KEY_FILE --stdin --service meter --skip-deploys`.');
    console.log('Nothing printed here comes from the private key.');
    return 0;
  }
  if (process.stdout.isTTY) {
    console.error('refusing to write a secret to a terminal: pipe the output');
    return 2;
  }
  process.stdout.write(Buffer.from(await readFile(file)).toString('base64'));
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exit(await main());
}
