/**
 * The `drp` command line:
 *
 * ```
 * drp build <case.json> --out <pack.json> --key-out <key.hex> [--min-accounts <n>]
 * drp verify <root> --pack <pack.json> --key <key.hex> [--check-anchor] [--anchor-sender <address>]
 * ```
 *
 * `build` reads public testnet data only and writes the pack and its key (owner-only, never
 * overwriting). Standard output carries a summary without personal data: root, counts, readiness
 * and the anchor payload. `verify` exits 0 only when the pack matches the root and the key.
 */
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { type ContractAddress, fromHex, toHex } from '@opentab/codec';
import { buildPack } from './build.js';
import { parseCase } from './case.js';
import { PACK_KEY_LENGTH } from './constants.js';
import { DrpError } from './errors.js';
import type { AnchorReader, DrpChain } from './ports.js';
import { verifyPack } from './verify.js';

export interface CliDeps {
  /** Opens the chain (testnet gRPC in production). */
  readonly chain: () => DrpChain & AnchorReader;
  readonly bureau: ContractAddress;
  readonly readFile: (path: string) => Promise<Uint8Array>;
  /** Creates `path` with owner-only permissions; fails if it exists. */
  readonly writeNewFile: (path: string, data: Uint8Array | string) => Promise<void>;
  readonly out: (line: string) => void;
  readonly now?: () => number;
  readonly newKey?: () => Uint8Array;
}

const USAGE = [
  'usage:',
  '  drp build <case.json> --out <pack.json> --key-out <key.hex> [--min-accounts <n>]',
  '  drp verify <root> --pack <pack.json> --key <key.hex> [--check-anchor] [--anchor-sender <address>]',
].join('\n');

function emit(deps: CliDeps, value: unknown): void {
  deps.out(JSON.stringify(value, null, 2));
}

async function build(args: string[], deps: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { out: { type: 'string' }, 'key-out': { type: 'string' }, 'min-accounts': { type: 'string' } },
  });
  const [casePath] = positionals;
  if (casePath === undefined || positionals.length !== 1 || values.out === undefined || values['key-out'] === undefined) {
    deps.out(USAGE);
    return 2;
  }
  const minAccounts = values['min-accounts'] === undefined ? undefined : Number(values['min-accounts']);
  const c = parseCase(await deps.readFile(casePath));
  const key = (deps.newKey ?? (() => new Uint8Array(randomBytes(PACK_KEY_LENGTH))))();
  const built = await buildPack(c, {
    chain: deps.chain(),
    key,
    bureau: deps.bureau,
    ...(deps.now === undefined ? {} : { now: deps.now }),
    ...(minAccounts === undefined ? {} : { patternMinAccounts: minAccounts }),
  });
  await deps.writeNewFile(values['key-out'], `${toHex(key)}\n`);
  await deps.writeNewFile(values.out, built.bytes);
  emit(deps, {
    format: built.pack.format,
    root: built.root,
    readyForAuthority: built.pack.readyForAuthority,
    defaultedTabs: built.pack.pattern.defaultedTabs,
    ownerAccounts: built.pack.pattern.ownerAccounts,
    notMet: built.pack.legalBasis.filter((i) => i.status === 'not_met').map((i) => i.id),
    toConfirm: built.pack.legalBasis.filter((i) => i.status === 'claimant_to_confirm').map((i) => i.id),
    anchorPayload: built.pack.integrity.anchor.payload,
  });
  return 0;
}

async function verify(args: string[], deps: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { pack: { type: 'string' }, key: { type: 'string' }, 'check-anchor': { type: 'boolean' }, 'anchor-sender': { type: 'string' } },
  });
  const [root] = positionals;
  if (root === undefined || positionals.length !== 1 || values.pack === undefined || values.key === undefined || !/^[0-9a-fA-F]{64}$/.test(root)) {
    deps.out(USAGE);
    return 2;
  }
  const keyText = new TextDecoder().decode(await deps.readFile(values.key)).trim();
  if (!/^[0-9a-f]{64}$/.test(keyText)) throw new DrpError('invalid_key', 'the key file must hold 32 bytes of lowercase hex');
  const result = await verifyPack(await deps.readFile(values.pack), fromHex(keyText, PACK_KEY_LENGTH), {
    expectedRoot: root,
    ...(values['check-anchor'] === true ? { anchors: deps.chain() } : {}),
    ...(values['anchor-sender'] === undefined ? {} : { anchorSender: values['anchor-sender'] }),
  });
  emit(deps, { ok: result.ok, root: result.root, issues: result.issues, readyForAuthority: result.pack?.readyForAuthority ?? null });
  return result.ok ? 0 : 1;
}

/** Runs one command; returns the exit code. Errors print `{ error, message }` (no personal data). */
export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === 'build') return await build(rest, deps);
    if (command === 'verify') return await verify(rest, deps);
    deps.out(USAGE);
    return 2;
  } catch (e) {
    if (e instanceof DrpError) {
      emit(deps, { error: e.code, message: e.message });
      return 1;
    }
    if (e instanceof RangeError || (e instanceof TypeError && (e as { code?: unknown }).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION')) {
      emit(deps, { error: 'invalid_arguments', message: e.message });
      return 2;
    }
    throw e;
  }
}
