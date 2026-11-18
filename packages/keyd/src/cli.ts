/**
 * `opentab-keyd` command line:
 *   keygen --role <buyer|seller|attestor|ci-attestor> [--name N] [--key-dir D]
 *   cis8-proof --key N --account <owner address> [--contract i,s] [--genesis hex] [--key-dir D]
 *   agent-wallet-proof --wallet <export.json> --token-id T --owner <address> --nonce N --deadline <ms> [--contract i,s] [--genesis hex]
 *   serve [--socket P] [--key-dir D] [--state-dir D] [--bureau i,s] [--restored]
 *   status [--socket P]
 *   audit-verify [--log P]
 * Output is JSON on stdout. Nothing secret is ever printed: keygen prints only the public key and
 * the CIS-8 ExternalKeyId.
 */
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  accountAddressFromBase58,
  accountAddressToBase58,
  cis8CanonicalMessage,
  type ContractAddress,
  encodeExternalKeyId,
  encodeRegisterExternalKeyParams,
  formatContractAddress,
  fromHex,
  parseContractAddress,
  PROOF_SCHEME_SOLANA_ED25519,
  sessionKeyHash,
  TESTNET_CIS8,
  TESTNET_CIS8004,
  testnetGenesis,
  toHex,
} from '@opentab/codec';
import { agentWalletProof } from './account/agentWalletProof.js';
import { destroyWallet, loadWalletExport } from './account/walletExport.js';
import { verifyAuditLog } from './audit/log.js';
import { daemonConfigFromEnv, defaultSocketPath, startDaemon } from './daemon.js';
import { KeydError } from './errors.js';
import { defaultKeyDir, generateKeyFile, keyFilePath, readKeyFile } from './keys/keyfile.js';
import { isKeyRole } from './roles.js';
import { KeydClient } from './rpc/client.js';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
}

const USAGE = `usage: opentab-keyd <keygen|cis8-proof|agent-wallet-proof|serve|status|audit-verify> [options]`;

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

async function keygen(args: string[], io: CliIo): Promise<void> {
  const { values } = parseArgs({ args, strict: true, options: { role: { type: 'string' }, name: { type: 'string' }, 'key-dir': { type: 'string' } } });
  const role = required(values, 'role');
  if (!isKeyRole(role)) throw new KeydError('invalid_params', '--role must be buyer, seller, attestor or ci-attestor');
  const dir = values['key-dir'] ?? defaultKeyDir(io.env);
  const name = values.name ?? role;
  const key = await generateKeyFile(dir, name, role);
  try {
    out(io, {
      name: key.name,
      role: key.role,
      file: keyFilePath(dir, name),
      publicKey: toHex(key.secret.publicKey),
      externalKeyId: { namespace: key.keyId.namespace, keyType: key.keyId.keyType, publicKey: toHex(key.keyId.publicKey) },
      externalKeyIdHex: toHex(encodeExternalKeyId(key.keyId)),
      sessionKeyHash: toHex(sessionKeyHash(key.keyId)),
    });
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

async function serve(args: string[], io: CliIo): Promise<void> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      socket: { type: 'string' },
      'key-dir': { type: 'string' },
      'state-dir': { type: 'string' },
      bureau: { type: 'string' },
      restored: { type: 'boolean' },
    },
  });
  const cfg = daemonConfigFromEnv(io.env, {
    ...(values.socket === undefined ? {} : { socketPath: values.socket }),
    ...(values['key-dir'] === undefined ? {} : { keyDir: values['key-dir'] }),
    ...(values['state-dir'] === undefined ? {} : { stateDir: values['state-dir'] }),
    ...(values.bureau === undefined ? {} : { bureau: contractArg(values.bureau, TESTNET_CIS8, '--bureau') }),
    ...(values.restored === true ? { restored: true } : {}),
  });
  const daemon = await startDaemon(cfg);
  const status = daemon.core.status();
  out(io, {
    listening: daemon.server.socketPath,
    bureau: formatContractAddress(cfg.bureau),
    keys: status.keys.map((k) => ({ name: k.name, role: k.role, publicKey: k.publicKey })),
    restored: status.restored,
    restoreReason: status.restoreReason,
  });
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      resolve();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
  await daemon.close();
}

async function status(args: string[], io: CliIo): Promise<void> {
  const { values } = parseArgs({ args, strict: true, options: { socket: { type: 'string' } } });
  const client = new KeydClient({ socketPath: values.socket ?? defaultSocketPath(io.env) });
  try {
    out(io, await client.status());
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
  const result = await verifyAuditLog(log);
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
      case 'cis8-proof':
        await cis8Proof(args, io);
        return 0;
      case 'agent-wallet-proof':
        await walletProof(args, io);
        return 0;
      case 'serve':
        await serve(args, io);
        return 0;
      case 'status':
        await status(args, io);
        return 0;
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
