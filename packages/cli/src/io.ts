/**
 * The CLI's window on the process: output streams, environment, files, network, clock and the
 * interactive prompt. Commands only touch the outside world through this, so tests can run every
 * command in-process.
 */
import { promises as fsp } from 'node:fs';
import { createInterface } from 'node:readline/promises';

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Reads a local file (bounded by the caller). */
  readFile(path: string): Promise<Uint8Array>;
  /** Writes a new local file (never overwrites). */
  writeFile(path: string, bytes: Uint8Array): Promise<void>;
  readonly fetch: typeof fetch;
  now(): number;
  /** Asks one question on the terminal; resolves with the answer (empty when not interactive). */
  prompt(question: string): Promise<string>;
}

/** The real process. */
export function processIo(): CliIo {
  return {
    stdout: (t) => void process.stdout.write(t),
    stderr: (t) => void process.stderr.write(t),
    env: process.env,
    readFile: async (p) => new Uint8Array(await fsp.readFile(p)),
    writeFile: async (p, bytes) => fsp.writeFile(p, bytes, { flag: 'wx', mode: 0o644 }),
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    prompt: async (question) => {
      if (!process.stdin.isTTY) return '';
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
  };
}
