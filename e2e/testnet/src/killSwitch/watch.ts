/**
 * `opentab watch --owner <account>` as a person runs it, in a child process: the CLI of this
 * repository (packages/cli/src/bin.ts) against the public indexer, its stdout kept line by line.
 * The run starts it before its line opens and stops it (SIGTERM, which the watch takes as Ctrl-C)
 * once it has printed what the run waits for or the wait runs out. It reads only; it sends nothing.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from '../expect.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const CLI_BIN = path.join(REPO_ROOT, 'packages', 'cli', 'src', 'bin.ts');
/** tsx, from e2e/testnet's own dependencies. */
const E2E_DIR = path.join(REPO_ROOT, 'e2e', 'testnet');

export interface OwnerWatch {
  /** Every stdout line so far. */
  lines(): readonly string[];
  /** Waits until `found` returns a value for the lines so far, or `timeoutMs` passes (null). */
  waitFor<T>(found: (lines: readonly string[]) => T | null, timeoutMs: number): Promise<T | null>;
  /** Stops the watch; resolves with its exit code (null when it had to be killed). */
  stop(): Promise<number | null>;
  /** The last of its stderr (its notes on the stream), for the log. */
  stderr(): string;
}

/** Starts `opentab watch --owner <owner>`. The environment passes OPENTAB_* variables through (OPENTAB_INDEXER_URL). */
export function startOwnerWatch(owner: string, env: NodeJS.ProcessEnv = process.env): OwnerWatch {
  const childEnv: Record<string, string> = { PATH: env.PATH ?? '', HOME: env.HOME ?? '' };
  for (const [k, v] of Object.entries(env)) if (k.startsWith('OPENTAB_') && v !== undefined) childEnv[k] = v;
  const child: ChildProcess = spawn(process.execPath, ['--import', 'tsx', CLI_BIN, 'watch', '--owner', owner], { cwd: E2E_DIR, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const out: string[] = [];
  let partial = '';
  let err = '';
  child.stdout?.on('data', (d: Buffer) => {
    partial += d.toString('utf8');
    const parts = partial.split('\n');
    partial = parts.pop() ?? '';
    out.push(...parts);
  });
  child.stderr?.on('data', (d: Buffer) => {
    err = (err + d.toString('utf8')).slice(-4_000);
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  return {
    lines: () => [...out],
    async waitFor(found, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const value = found(out);
        if (value !== null) return value;
        if (Date.now() > deadline || child.exitCode !== null) return null;
        await sleep(1_000);
      }
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
      child.kill('SIGTERM');
      const code = await Promise.race([exited, sleep(10_000).then(() => 'timeout' as const)]);
      if (code === 'timeout') {
        child.kill('SIGKILL');
        return null;
      }
      if (partial !== '') out.push(partial);
      return code;
    },
    stderr: () => err,
  };
}
