/**
 * An {@link AccountTxSigner} backed by @ccd-agent-kit/ccd-signer 0.0.1, which keeps treasury,
 * sponsor and agent-wallet keys in its own encrypted storage (or a YubiKey). keyd never sees those
 * keys: it calls the `sign_transaction` MCP tool of a long-lived `ccd-signer-mcp` child process
 * with the unsigned transaction hex and the role (`sender` or `sponsor`), and takes back the
 * detached `newSignature` map.
 */
import { AccountAddress, type AccountTransactionSignature } from '@concordium/web-sdk';
import { z } from 'zod';
import { KeydError } from '../errors.js';
import type { AccountTxSigner, SignableTransaction, SponsoredTransaction } from '../signer.js';
import { type McpToolClient, type McpToolResult, McpStdioClient } from './mcpStdio.js';
import { assertRole, countSignatures, type TxRole, unsignedTransactionHex } from './transaction.js';

export interface CcdSignerOptions {
  /** The account this adapter signs for (W as sender, or the sponsor S). */
  address: string;
  /** ccd-signer network name or CAIP-2 reference (default `testnet`). */
  network?: string;
  /** Executable (default `ccd-signer-mcp` on PATH). Ignored when `client` is given. */
  command?: string;
  args?: readonly string[];
  /** Child environment (default: this process's, so XDG paths and CCD_NETWORK carry over). */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** An existing MCP connection (tests inject fakes here). */
  client?: McpToolClient;
}

const index = z.string().regex(/^(0|[1-9][0-9]{0,2})$/);
const signatureMap = z.record(index, z.record(index, z.string().regex(/^[0-9a-f]{128}$/)));

/** The fields of ccd-signer's sign_transaction output this adapter relies on. */
const signOutputSchema = z.object({
  address: z.string(),
  roleSigned: z.enum(['sender', 'sponsor']),
  newSignature: signatureMap,
});

function toolError(result: McpToolResult): string {
  const first = result.content?.[0];
  const text = typeof first === 'object' && first !== null && 'text' in first ? String((first as { text: unknown }).text) : '';
  return text.slice(0, 300) || 'sign_transaction failed';
}

function structured(result: McpToolResult): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const first = result.content?.[0];
  if (typeof first === 'object' && first !== null && 'text' in first) {
    try {
      return JSON.parse(String((first as { text: unknown }).text));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export class CcdSignerAccountSigner implements AccountTxSigner {
  readonly address: string;
  readonly #network: string;
  readonly #client: McpToolClient;

  constructor(opts: CcdSignerOptions) {
    try {
      AccountAddress.fromBase58(opts.address);
    } catch {
      throw new KeydError('invalid_params', `${opts.address} is not an account address`);
    }
    this.address = opts.address;
    this.#network = opts.network ?? 'testnet';
    this.#client =
      opts.client ??
      new McpStdioClient({
        command: opts.command ?? 'ccd-signer-mcp',
        ...(opts.args === undefined ? {} : { args: opts.args }),
        ...(opts.env === undefined ? {} : { env: opts.env }),
        ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      });
  }

  signAsSender(tx: SignableTransaction): Promise<AccountTransactionSignature> {
    return this.#sign(tx, 'sender');
  }

  signAsSponsor(tx: SponsoredTransaction): Promise<AccountTransactionSignature> {
    return this.#sign(tx, 'sponsor');
  }

  /** Stops the ccd-signer child process. */
  close(): Promise<void> {
    return this.#client.close();
  }

  async #sign(tx: SignableTransaction, role: TxRole): Promise<AccountTransactionSignature> {
    const budget = assertRole(tx, role, this.address);
    const result = await this.#client.callTool('sign_transaction', {
      transactionHex: unsignedTransactionHex(tx),
      role,
      network: this.#network,
      maxSignatures: Number(budget),
      finalize: false,
    });
    if (result.isError === true) throw new KeydError('unavailable', `ccd-signer refused: ${toolError(result)}`);
    const parsed = signOutputSchema.safeParse(structured(result));
    if (!parsed.success) throw new KeydError('unavailable', 'ccd-signer returned a malformed sign_transaction result');
    const out = parsed.data;
    if (out.roleSigned !== role || out.address !== this.address) {
      throw new KeydError('unavailable', `ccd-signer signed as ${out.roleSigned} for ${out.address}, not as ${role} for ${this.address}`);
    }
    const signature: AccountTransactionSignature = {};
    for (const [cred, keys] of Object.entries(out.newSignature)) {
      const c: Record<number, string> = {};
      for (const [key, sig] of Object.entries(keys)) c[Number(key)] = sig;
      signature[Number(cred)] = c;
    }
    const n = countSignatures(signature);
    if (n === 0 || BigInt(n) > budget) throw new KeydError('unavailable', `ccd-signer returned ${n} signatures; the ${role} allows ${budget}`);
    return signature;
  }
}
