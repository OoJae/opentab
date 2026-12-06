/**
 * `opentab-keyd` command line:
 *   keygen --role <buyer|seller|attestor|ci-attestor> [--name N] [--key-type ed25519|secp256k1] [--namespace eip155:<id>] [--key-dir D]
 *   create --role <role> [--key-type ed25519|secp256k1] [--namespace eip155:<id>] [--key-dir D] <name>
 *   cis8-proof --key N --account <owner address> [--contract i,s] [--genesis hex] [--key-dir D]
 *   agent-wallet-proof --wallet <export.json> --token-id T --owner <address> --nonce N --deadline <ms> [--contract i,s] [--genesis hex]
 *   serve [--socket P] [--key-dir D] [--state-dir D] [--bureau i,s] [--init] [--restored <when>]
 *   status [--socket P]
 *   audit-verify [--log P | --state-dir D]   (the log and its sealed segments)
 * Output is JSON on stdout. Nothing secret is ever printed: keygen prints only the public key and
 * the CIS-8 ExternalKeyId (and, for a secp256k1 key, its EVM address). `create` is keygen with the
 * name as its argument. `--key-type secp256k1` makes an EVM buyer session key (buyer role only;
 * `--namespace` defaults to eip155:84532), and its `cis8-proof` is an `ethereum-personal-sign` proof.
 * `--restored` takes the restore's date and time (as KEYD_RESTORED).
 * `serve` exits 1 when keyd stops signing (a failed persist or audit append), so its supervisor
 * restarts it; `status` exits 1 while keyd reports a failure.
 */
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  cis8CanonicalMessage,
  cis8EvmCanonicalMessage,
  type ContractAddress,
  encodeCis8EvmRegisterParams,
  encodeExternalKeyId,
  evmAddress,
  encodeRegisterExternalKeyParams,
  formatContractAddress,
  fromHex,
  parseContractAddress,
  PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN,
  PROOF_SCHEME_SOLANA_ED25519,
  sessionKeyHash,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  testnetGenesis,
  toHex,
} from '@opentab/codec';
import { agentWalletProof } from './account/agentWalletProof.js';
import { destroyWallet, loadWalletExport } from './account/walletExport.js';
import { verifyAuditChain } from './audit/log.js';
import { daemonConfigFromEnv, defaultSocketPath, startDaemon } from './daemon.js';
import { KeydError } from './errors.js';
import type { LoadedKey } from './keys/key.js';
import { defaultKeyDir, generateKeyFile, keyFilePath, readKeyFile } from './keys/keyfile.js';
import { KEY_TYPES, type KeyType } from './keys/secret.js';
import type { TabDirectory } from './policy/tabs.js';
import { isKeyRole } from './roles.js';
import { KeydClient } from './rpc/client.js';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  /** How `serve` waits for a stop request (default: SIGINT or SIGTERM). */
  signals?: ServeSignals;
  /** The tab directory `serve` reads instead of the chain over gRPC (tests). */
  tabs?: TabDirectory;
}

const USAGE = `usage: opentab-keyd <keygen|create|cis8-proof|agent-wallet-proof|serve|status|audit-verify> [options]`;

function out(io: CliIo, value: unknown): void {
  io.stdout(`${JSON.stringify(value, null, 2)}\n`);
}

function required(values: Record<string, unknown>, name: string): string {
  const v = values[name];
  if (typeof v !== 'string' || v === '') throw new KeydError('invalid_params', `--${name} is required`);
  return v;
}

function u64Arg(values: Record<string, unknown>, name: string): bigint {
  const v = required(values, name);
  if (!/^(0|[1-9][0-9]{0,19})$/.test(v)) throw new KeydError('invalid_params', `--${name} must be a decimal integer`);
  return BigInt(v);
}

function address(text: string, what: string): Uint8Array {
  try {
    return accountAddressFromBase58(text);
  } catch {
    throw new KeydError('invalid_params', `${what} is not an account address`);
  }
}

function contractArg(text: string | undefined, fallback: ContractAddress, flag = '--contract'): ContractAddress {
  if (text === undefined) return fallback;
  try {
    return parseContractAddress(text);
  } catch {
    throw new KeydError('invalid_params', `${flag} must be \`index,subindex\``);
  }
}

function genesisArg(text: string | undefined): Uint8Array {
  if (text === undefined) return testnetGenesis();
  try {
    return fromHex(text, 32);
  } catch {
    throw new KeydError('invalid_params', '--genesis must be 32 bytes of hex');
  }
}

function keyTypeArg(text: string | undefined): KeyType {
  if (text === undefined) return 'ed25519';
  if (!(KEY_TYPES as readonly string[]).includes(text)) throw new KeydError('invalid_params', `--key-type must be ${KEY_TYPES.join(' or ')}`);
  return text as KeyType;
}

/** The public description of a new key (an EVM key adds its type and address). */
function keyReport(key: LoadedKey, file: string): Record<string, unknown> {
  return {
    name: key.name,
    role: key.role,
    file,
    publicKey: toHex(key.secret.publicKey),
    ...(key.secret.keyType === 'secp256k1' ? { keyType: key.secret.keyType, address: evmAddress(key.secret.publicKey) } : {}),
    externalKeyId: { namespace: key.keyId.namespace, keyType: key.keyId.keyType, publicKey: toHex(key.keyId.publicKey) },
    externalKeyIdHex: toHex(encodeExternalKeyId(key.keyId)),
    sessionKeyHash: toHex(sessionKeyHash(key.keyId)),
  };
}

/** `keygen` (the name by `--name`, default the role) and `create` (the name as the one argument). */
async function keygen(args: string[], io: CliIo, nameArgument = false): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: nameArgument,
    options: {
      role: { type: 'string' },
      ...(nameArgument ? {} : { name: { type: 'string' } }),
      'key-type': { type: 'string' },
      namespace: { type: 'string' },
      'key-dir': { type: 'string' },
    },
  });
  const role = required(values, 'role');
  if (!isKeyRole(role)) throw new KeydError('invalid_params', '--role must be buyer, seller, attestor or ci-attestor');
  if (nameArgument && positionals.length !== 1) throw new KeydError('invalid_params', 'create takes exactly one key name');
  const dir = values['key-dir'] ?? defaultKeyDir(io.env);
  const named = (values as { name?: string }).name;
  const name = nameArgument ? (positionals[0] as string) : (named ?? role);
  const keyType = keyTypeArg(values['key-type']);
  const key = await generateKeyFile(dir, name, role, { keyType, ...(values.namespace === undefined ? {} : { namespace: values.namespace }) });
  try {
    out(io, keyReport(key, keyFilePath(dir, name)));
  } finally {
    key.secret.destroy();
  }
}

async function cis8Proof(args: string[], io: CliIo): Promise<void> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      key: { type: 'string' },
      account: { type: 'string' },
      contract: { type: 'string' },
      genesis: { type: 'string' },
      'key-dir': { type: 'string' },
    },
  });
  const dir = values['key-dir'] ?? defaultKeyDir(io.env);
  const key = await readKeyFile(keyFilePath(dir, required(values, 'key')));
  try {
    const account = address(required(values, 'account'), '--account');
    const contract = contractArg(values.contract, TESTNET_CIS8);
    if (key.secret.keyType === 'secp256k1') {
      // An EVM key: the `ethereum-personal-sign` proof, 65 bytes r‖s‖v (spec §1.2).
      const canonical = cis8EvmCanonicalMessage({ account, externalKey: key.keyId, contract, genesis: genesisArg(values.genesis) });
      const signature = key.secret.signCis8Proof(canonical);
      out(io, {
        account: accountAddressToBase58(account),
        contract: formatContractAddress(contract),
        externalKey: { namespace: key.keyId.namespace, keyType: key.keyId.keyType, publicKey: toHex(key.keyId.publicKey) },
        address: evmAddress(key.secret.publicKey),
        proofScheme: PROOF_SCHEME_ETHEREUM_PERSONAL_SIGN,
        canonicalBytes: toHex(canonical),
        signature: toHex(signature),
        registerExternalKeyParameter: toHex(encodeCis8EvmRegisterParams(key.keyId, signature)),
      });
      return;
    }
    const input = { account, externalKey: key.keyId, proofScheme: PROOF_SCHEME_SOLANA_ED25519, contract, genesis: genesisArg(values.genesis) };
    const canonical = cis8CanonicalMessage(input);
    const signature = key.secret.sign(canonical);
    out(io, {
      account: accountAddressToBase58(account),
      contract: formatContractAddress(contract),
      externalKey: { namespace: key.keyId.namespace, keyType: key.keyId.keyType, publicKey: toHex(key.keyId.publicKey) },
      proofScheme: PROOF_SCHEME_SOLANA_ED25519,
      canonicalBytes: toHex(canonical),
      signature: toHex(signature),
      registerExternalKeyParameter: toHex(
        encodeRegisterExternalKeyParams({
          externalKey: key.keyId,
          proof: { scheme: PROOF_SCHEME_SOLANA_ED25519, signature },
          metadata: [],
        }),
      ),
    });
  } finally {
    key.secret.destroy();
  }
}

async function walletProof(args: string[], io: CliIo): Promise<void> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      wallet: { type: 'string' },
      'token-id': { type: 'string' },
      owner: { type: 'string' },
      nonce: { type: 'string' },
      deadline: { type: 'string' },
      contract: { type: 'string' },
      genesis: { type: 'string' },
      environment: { type: 'string' },
    },
  });
  const wallet = await loadWalletExport(path.resolve(required(values, 'wallet')), { environment: values.environment ?? 'testnet' });
  try {
    const proof = agentWalletProof(wallet, {
      tokenId: u64Arg(values, 'token-id'),
      owner: address(required(values, 'owner'), '--owner'),
      walletSetNonce: u64Arg(values, 'nonce'),
      deadline: u64Arg(values, 'deadline'),
      contract: contractArg(values.contract, TESTNET_CIS8004),
      genesis: genesisArg(values.genesis),
    });
    out(io, {
      newWallet: proof.newWallet,
      message: toHex(proof.message),
      signature: toHex(proof.signature),
      accountSignatures: toHex(proof.accountSignatures),
      setAgentWalletParameter: toHex(proof.parameter),
    });
  } finally {
    destroyWallet(wallet);
  }
}

/** After keyd stopped signing, how long `serve` keeps the socket open so refusals in flight reach their clients. */
const FAILURE_DRAIN_MS = 1_000;
/** How long `serve` then waits for a clean close before it exits anyway. */
const FAILURE_CLOSE_MS = 5_000;

async function serve(args: string[], io: CliIo, signals: ServeSignals): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      socket: { type: 'string' },
      'key-dir': { type: 'string' },
      'state-dir': { type: 'string' },
      bureau: { type: 'string' },
      init: { type: 'boolean' },
      restored: { type: 'string' },
    },
  });
  const cfg = daemonConfigFromEnv(io.env, {
    ...(values.socket === undefined ? {} : { socketPath: values.socket }),
    ...(values['key-dir'] === undefined ? {} : { keyDir: values['key-dir'] }),
    ...(values['state-dir'] === undefined ? {} : { stateDir: values['state-dir'] }),
    ...(values.bureau === undefined ? {} : { bureau: contractArg(values.bureau, TESTNET_CIS8, '--bureau') }),
    ...(values.init === true ? { init: true } : {}),
    ...(values.restored === undefined ? {} : { restoreFlag: values.restored }),
  });
  const daemon = await startDaemon(cfg, io.tabs, { log: (line) => io.stderr(`${line}\n`) });
  const status = daemon.core.status();
  out(io, {
    listening: daemon.server.socketPath,
    bureau: formatContractAddress(cfg.bureau),
    keys: status.keys.map((k) => ({ name: k.name, role: k.role, publicKey: k.publicKey })),
    restored: status.restored,
    restoreReason: status.restoreReason,
    warnings: status.warnings ?? [],
  });
  for (const w of status.warnings ?? []) io.stderr(`keyd warning: ${w}\n`);
  const stopped = await Promise.race([signals.wait().then(() => null), daemon.failure]);
  if (stopped === null) {
    await daemon.close();
    return 0;
  }
  // keyd stopped signing for good in this process: exit so the supervisor restarts it from disk.
  io.stderr(`opentab-keyd serve: keyd stopped signing: ${stopped}; exiting so it can be restarted\n`);
  signals.release();
  await new Promise((r) => setTimeout(r, FAILURE_DRAIN_MS));
  await Promise.race([daemon.close().catch(() => undefined), new Promise((r) => setTimeout(r, FAILURE_CLOSE_MS).unref())]);
  return 1;
}

/** How `serve` learns it was asked to stop (SIGINT/SIGTERM in the process; injectable for tests). */
export interface ServeSignals {
  /** Resolves once a stop is requested. */
  wait(): Promise<void>;
  /** Stops listening (serve is exiting for another reason). */
  release(): void;
}

function processSignals(): ServeSignals {
  let stop: (() => void) | undefined;
  const release = (): void => {
    if (stop === undefined) return;
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    stop = undefined;
  };
  return {
    wait: () =>
      new Promise<void>((resolve) => {
        stop = (): void => {
          release();
          resolve();
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
      }),
    release,
  };
}

async function status(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({ args, strict: true, options: { socket: { type: 'string' } } });
  const client = new KeydClient({ socketPath: values.socket ?? defaultSocketPath(io.env) });
  try {
    const s = await client.status();
    out(io, s);
    // A health check can run `status`: it fails while keyd refuses to sign.
    return s.failure === null ? 0 : 1;
  } finally {
    client.close();
  }
}

async function auditVerify(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({ args, strict: true, options: { log: { type: 'string' }, 'state-dir': { type: 'string' } } });
  const stateDir = values['state-dir'] ?? io.env.KEYD_STATE_DIR;
  const log =
    values.log ?? io.env.KEYD_AUDIT_LOG ?? (stateDir === undefined ? undefined : path.join(stateDir, 'audit.jsonl'));
  if (log === undefined) throw new KeydError('invalid_params', '--log (or KEYD_AUDIT_LOG / KEYD_STATE_DIR) is required');
  // The log and the segments keyd sealed beside it, with every link between them.
  const result = await verifyAuditChain(log);
  out(io, result);
  return result.ok ? 0 : 1;
}

/** Runs one CLI command; returns the process exit code. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const [command, ...args] = argv;
  try {
    switch (command) {
      case 'keygen':
        await keygen(args, io);
        return 0;
      case 'create':
        await keygen(args, io, true);
        return 0;
      case 'cis8-proof':
        await cis8Proof(args, io);
        return 0;
      case 'agent-wallet-proof':
        await walletProof(args, io);
        return 0;
      case 'serve':
        return await serve(args, io, io.signals ?? processSignals());
      case 'status':
        return await status(args, io);
      case 'audit-verify':
        return await auditVerify(args, io);
      default:
        io.stderr(`${USAGE}\n`);
        return 2;
    }
  } catch (err) {
    const code = err instanceof KeydError ? err.code : 'error';
    io.stderr(`opentab-keyd ${command ?? ''}: ${code}: ${(err as Error).message}\n`);
    return 1;
  }
}
