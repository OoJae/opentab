/**
 * A minimal MCP client over stdio (newline-delimited JSON-RPC 2.0 to a child process): the
 * `initialize` handshake and `tools/call`. Enough to drive `ccd-signer-mcp` without pulling in an
 * MCP SDK. The child is long-lived because ccd-signer unlocks its key storage per process.
 */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { z } from 'zod';
import { KeydError } from '../errors.js';

export const MCP_PROTOCOL_VERSION = '2025-06-18';

export interface McpToolResult {
  content?: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
}

/** What the ccd-signer adapter needs from an MCP connection (fakes implement this in tests). */
export interface McpToolClient {
  callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult>;
  close(): Promise<void>;
}

export interface McpStdioOptions {
  command: string;
  args?: readonly string[];
  /** Child environment (default: this process's). */
  env?: NodeJS.ProcessEnv;
  /** Per-request timeout (default 120 s, to allow a hardware-key touch). */
  timeoutMs?: number;
  /** Largest accepted stdout line (default 1 MiB). */
  maxLineBytes?: number;
}

const messageSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.number(), z.string()]).nullable().optional(),
  method: z.string().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});

const toolResultSchema = z.object({
  content: z.array(z.unknown()).optional(),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
});

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export class McpStdioClient implements McpToolClient {
  readonly #opts: McpStdioOptions;
  #child: ChildProcessWithoutNullStreams | undefined;
  #ready: Promise<void> | undefined;
  readonly #pending = new Map<number, Pending>();
  #nextId = 1;
  #stderrTail = '';

  constructor(opts: McpStdioOptions) {
    this.#opts = opts;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    await this.#start();
    const result = await this.#request('tools/call', { name, arguments: args });
    const parsed = toolResultSchema.safeParse(result);
    if (!parsed.success) throw new KeydError('unavailable', `MCP tool ${name} returned a malformed result`);
    return parsed.data as McpToolResult;
  }

  async close(): Promise<void> {
    const child = this.#child;
    this.#child = undefined;
    this.#ready = undefined;
    this.#failAll(new KeydError('unavailable', 'the MCP client was closed'));
    if (child !== undefined && child.exitCode === null) {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.stdin.end();
      child.kill('SIGTERM');
      await exited;
    }
  }

  #start(): Promise<void> {
    this.#ready ??= (async () => {
      const child = spawn(this.#opts.command, [...(this.#opts.args ?? [])], {
        env: this.#opts.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.#child = child;
      const max = this.#opts.maxLineBytes ?? 1024 * 1024;
      let buffered = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buffered += chunk;
        for (let nl = buffered.indexOf('\n'); nl >= 0; nl = buffered.indexOf('\n')) {
          const line = buffered.slice(0, nl);
          buffered = buffered.slice(nl + 1);
          this.#onLine(line);
        }
        if (buffered.length > max) {
          buffered = '';
          this.#failAll(new KeydError('unavailable', 'the MCP server sent an oversized line'));
          child.kill('SIGTERM');
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        this.#stderrTail = (this.#stderrTail + chunk).slice(-2000);
      });
      child.on('error', (err) => this.#onExit(`could not start ${this.#opts.command}: ${err.message}`));
      child.on('exit', (code, signal) => this.#onExit(`${this.#opts.command} exited (${signal ?? code})`));
      await this.#request('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'opentab-keyd', version: '0.0.0' },
      });
      this.#write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    })();
    this.#ready.catch(() => {
      this.#ready = undefined;
    });
    return this.#ready;
  }

  #onExit(reason: string): void {
    this.#child = undefined;
    this.#ready = undefined;
    const tail = this.#stderrTail.trim().split('\n').at(-1) ?? '';
    this.#failAll(new KeydError('unavailable', tail === '' ? reason : `${reason}: ${tail.slice(0, 300)}`));
  }

  #write(message: unknown): void {
    const child = this.#child;
    if (child === undefined || !child.stdin.writable) throw new KeydError('unavailable', 'the MCP server is not running');
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #request(method: string, params: unknown): Promise<unknown> {
    const id = this.#nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new KeydError('unavailable', `the MCP server did not answer ${method} in time`));
      }, this.#opts.timeoutMs ?? 120_000);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#write({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(err as Error);
      }
    });
  }

  #onLine(line: string): void {
    if (line.trim() === '') return;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      return;
    }
    const parsed = messageSchema.safeParse(json);
    if (!parsed.success) return;
    const msg = parsed.data;
    if (msg.method !== undefined) {
      // A server request (e.g. ping) or notification. Answer pings; refuse anything else.
      if (msg.id !== undefined && msg.id !== null) {
        this.#write(
          msg.method === 'ping'
            ? { jsonrpc: '2.0', id: msg.id, result: {} }
            : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } },
        );
      }
      return;
    }
    if (typeof msg.id !== 'number') return;
    const pending = this.#pending.get(msg.id);
    if (pending === undefined) return;
    this.#pending.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.error !== undefined) pending.reject(new KeydError('unavailable', `MCP error ${msg.error.code}: ${msg.error.message.slice(0, 300)}`));
    else pending.resolve(msg.result);
  }

  #failAll(err: Error): void {
    for (const [id, p] of this.#pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.#pending.delete(id);
    }
  }
}
