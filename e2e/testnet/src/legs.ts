/**
 * The optional legs' parts that do not need the whole run: the openLine sent to be refused, the
 * local Bureau (agents/bureau) with its DRP-1 route, the claimant's DRP-1 case and pack files, and
 * `drp verify` (services/drp's command line).
 *
 * Nothing here holds a key: the refused openLine is signed by the owner's key file inside onboard's
 * `KeyFileOwnerSigner`, the CI attestation and the DRP-1 request by keyd, and the Bureau reads the
 * anchor account's key file itself (`DRP_ANCHOR_KEY_FILE`, a path).
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { formatContractAddress } from '@opentab/codec';
import type { DrpCase } from '@opentab/drp';
import type { AttestorSigner } from '@opentab/keyd';
import { GrpcOnboardChain, KeyFileOwnerSigner } from '@opentab/onboard';
import { RegistryReader } from '@opentab/registry';
import { ACCOUNTS, BUREAU, FLAGGED_REJECT_CODE, REFUSED_OPEN_LINE_ENERGY } from './config.js';
import { expectEqual, expectThat, log, sleep } from './expect.js';
import { privateDir } from './keyd.js';
import { ciOpenLineParameter, type LineSpec } from './setup.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const BUREAU_DIR = path.join(REPO_ROOT, 'agents', 'bureau');
const DRP_BIN = path.join(REPO_ROOT, 'services', 'drp', 'bin', 'drp.mjs');

/**
 * Sends openLine for `spec` from its owner, without the dry-run gate `submitUpdate` applies, and
 * waits for it to finalize. It is meant to be refused: the owner is flagged, so the bureau must
 * reject it with `Flagged`. A dry run first must give exactly that code, so a transaction that would
 * fail for any other reason is never sent. Returns the finalized, failed transaction's hash.
 */
export async function sendRefusedOpenLine(o: {
  readonly grpc: ConcordiumGRPCNodeClient;
  readonly attestor: AttestorSigner;
  readonly ownerKeyFile: string;
  readonly spec: LineSpec;
  readonly now?: () => number;
}): Promise<string> {
  const now = o.now ?? Date.now;
  const sender = ACCOUNTS[o.spec.owner];
  const { parameter } = await ciOpenLineParameter(o.spec, o.attestor, BigInt(now()));
  const update = { sender, contract: BUREAU, receiveName: 'tab_bureau.openLine', parameter, amount: 0n } as const;
  const chain = new GrpcOnboardChain(o.grpc, new RegistryReader(o.grpc));
  const dry = await chain.dryRun(update);
  expectThat(!dry.ok && dry.rejectCode === FLAGGED_REJECT_CODE, `the dry run of the refused openLine gave ${dry.ok ? 'success' : `${dry.reason} ${dry.rejectCode ?? ''}`}, expected Flagged (${FLAGGED_REJECT_CODE})`);
  const signer = await KeyFileOwnerSigner.fromFile(o.ownerKeyFile);
  try {
    expectEqual(signer.address, sender, 'refused openLine: the owner key file');
    const nonce = await chain.nextNonce(sender);
    const signed = await signer.signUpdate(update, { energy: REFUSED_OPEN_LINE_ENERGY, nonce, expiry: BigInt(Math.floor(now() / 1000) + 600) });
    const hash = await chain.send(signed.blockItemHex);
    expectEqual(hash, signed.txHash, 'refused openLine: the hash the node returned');
    const outcome = await chain.waitForFinalization(hash, 180_000);
    expectThat(!outcome.ok && outcome.rejectCode === FLAGGED_REJECT_CODE, `openLine ${hash} finalized ${outcome.ok ? 'successfully' : `rejected ${outcome.rejectReason ?? ''} ${outcome.rejectCode ?? ''}`}, expected Flagged (${FLAGGED_REJECT_CODE})`);
    return hash;
  } finally {
    signer.destroy();
  }
}

/** The claimant's DRP-1 case: seller `sellerToken` and the DefaultReported transactions it rests on. */
export function drpCase(sellerToken: string, reports: readonly { readonly tabId: bigint; readonly reportTx: string }[]): DrpCase {
  return { format: 'DRP-1/case', claimantSellerToken: sellerToken, defaults: reports.map((r) => ({ tabId: r.tabId.toString(), reportTx: r.reportTx })) };
}

/**
 * The local Bureau's environment: only what it needs, never the runner's whole environment (so no
 * API key or other secret reaches it). Model drafts stay off; the indexer URL is a placeholder the
 * DRP-1 route never uses.
 */
export function bureauEnv(o: { readonly port: number; readonly nonceDb: string; readonly anchorKeyFile: string; readonly home: string; readonly path: string }): Record<string, string> {
  return {
    PATH: o.path,
    HOME: o.home,
    PORT: String(o.port),
    PUBLIC_BASE_URL: `http://127.0.0.1:${o.port}`,
    INDEXER_URL: 'http://127.0.0.1:9',
    BUREAU: formatContractAddress(BUREAU),
    LLM_DRAFTS: 'off',
    DRP_NONCE_DB: o.nonceDb,
    DRP_ANCHOR_KEY_FILE: o.anchorKeyFile,
    DRP_ANCHOR_ACCOUNT: ACCOUNTS.ANCHOR,
    LOG_LEVEL: 'info',
  };
}

/** A free TCP port on 127.0.0.1. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export interface BureauHandle {
  readonly url: string;
  /** The Bureau's DRP-1 route. */
  readonly drpUrl: string;
  /** The Bureau's log lines (JSON; they carry codes, counts and keyed roots only). */
  readonly logs: string[];
  stop(): Promise<void>;
}

/**
 * Starts agents/bureau (`src/main.ts` through tsx) on 127.0.0.1 with its DRP-1 nonce store at
 * `nonceDb` (its directory is created 0700) and the anchor account's key file, and waits for
 * `/healthz`.
 */
export async function startBureau(o: { readonly nonceDb: string; readonly anchorKeyFile: string; readonly readyTimeoutMs?: number }): Promise<BureauHandle> {
  await privateDir(path.dirname(o.nonceDb));
  const port = await freePort();
  const env = bureauEnv({ port, nonceDb: o.nonceDb, anchorKeyFile: o.anchorKeyFile, home: process.env.HOME ?? '', path: process.env.PATH ?? '' });
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], { cwd: BUREAU_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs: string[] = [];
  const keep = (d: Buffer): void => {
    for (const line of d.toString('utf8').split('\n')) if (line.trim() !== '') logs.push(line.slice(0, 2_000));
    if (logs.length > 500) logs.splice(0, logs.length - 500);
  };
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + (o.readyTimeoutMs ?? 90_000);
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`the Bureau exited before it was ready: ${logs.slice(-5).join(' | ')}`);
    try {
      const res = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(2_000) });
      await res.arrayBuffer();
      if (res.ok) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) {
      child.kill('SIGTERM');
      throw new Error(`the Bureau was not ready within ${Math.round((o.readyTimeoutMs ?? 90_000) / 1000)} s: ${logs.slice(-5).join(' | ')}`);
    }
    await sleep(500);
  }
  log('bureau listening', { url, nonceDb: o.nonceDb });
  return {
    url,
    drpUrl: `${url}/v1/drp/packs`,
    logs,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((r) => child.once('exit', () => r()));
        child.kill('SIGTERM');
        await Promise.race([exited, sleep(5_000)]);
      }
    },
  };
}

/**
 * Keeps a pack and its key where only the claimant reads them (`<dir>/<runId>/`, 0700; files 0600,
 * never overwritten). They hold the CI test identities' public credential data and the pack key,
 * so they are not copied into the repository.
 */
export async function savePack(dir: string, runId: string, pack: Uint8Array, keyHex: string): Promise<{ packFile: string; keyFile: string }> {
  await privateDir(dir);
  const runDir = path.join(dir, runId);
  await privateDir(runDir);
  const packFile = path.join(runDir, 'pack.json');
  const keyFile = path.join(runDir, 'key.hex');
  for (const [file, data] of [
    [packFile, pack],
    [keyFile, `${keyHex}\n`],
  ] as const) {
    const h = await fsp.open(file, 'wx', 0o600);
    try {
      await h.writeFile(data);
      await h.sync();
    } finally {
      await h.close();
    }
  }
  return { packFile, keyFile };
}

export interface DrpVerifyOutcome {
  readonly exitCode: number;
  readonly ok: boolean;
  readonly root: string | null;
  readonly issues: readonly string[];
  /** The command line, without the machine-local paths of the pack and the key. */
  readonly command: string;
}

/** The command `drp verify` runs, as the evidence shows it (paths replaced by names). */
export function drpVerifyCommand(root: string, anchorSender: string): string {
  return `pnpm --dir services/drp drp verify ${root} --pack <pack.json> --key <key.hex> --check-anchor --anchor-sender ${anchorSender}`;
}

/**
 * Runs services/drp's `drp verify <root> --pack --key --check-anchor --anchor-sender` as its own
 * process (testnet reads only) and parses its JSON answer.
 */
export async function runDrpVerify(o: { readonly root: string; readonly packFile: string; readonly keyFile: string; readonly anchorSender: string }): Promise<DrpVerifyOutcome> {
  const args = [DRP_BIN, 'verify', o.root, '--pack', o.packFile, '--key', o.keyFile, '--check-anchor', '--anchor-sender', o.anchorSender];
  const child = spawn(process.execPath, args, { cwd: REPO_ROOT, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', BUREAU: formatContractAddress(BUREAU) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d: Buffer) => {
    out += d.toString('utf8');
  });
  child.stderr.on('data', (d: Buffer) => {
    err = (err + d.toString('utf8')).slice(-2_000);
  });
  const exitCode = await new Promise<number>((resolve) => child.once('close', (code) => resolve(code ?? 1)));
  let parsed: { ok?: unknown; root?: unknown; issues?: unknown } = {};
  try {
    parsed = JSON.parse(out) as typeof parsed;
  } catch {
    throw new Error(`drp verify printed no JSON (exit ${exitCode}): ${err.trim().slice(0, 300)}`);
  }
  return {
    exitCode,
    ok: parsed.ok === true,
    root: typeof parsed.root === 'string' ? parsed.root : null,
    issues: Array.isArray(parsed.issues) ? parsed.issues.map(String) : [],
    command: drpVerifyCommand(o.root, o.anchorSender),
  };
}
