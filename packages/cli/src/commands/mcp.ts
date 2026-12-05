/**
 * `opentab mcp --seller <origin> …`: the buyer's local MCP proxy over stdio (@opentab/mcp's
 * `serveStdio`, the same as its `opentab-mcp` entry). An MCP host starts it and speaks MCP on stdin
 * and stdout, so this command prints no report and logs JSON lines to stderr. It is imported only
 * when this command runs, so no other command loads it or the MCP server SDK.
 */
import type { CliIo } from '../io.js';
import { VERSION } from '../version.js';

/**
 * Serves until the host ends the session; resolves with the exit code. The proxy announces this
 * CLI's release over MCP, and `opentab mcp tab list` prints to stdout (DOC-34).
 */
export async function runMcp(argv: readonly string[], io: CliIo): Promise<number> {
  const { serveStdio } = await import('@opentab/mcp/live');
  const log = (level: string, msg: string, fields: Record<string, unknown> = {}): void => io.stderr(`${JSON.stringify({ level, msg, time: new Date(io.now()).toISOString(), ...fields })}\n`);
  return serveStdio(argv, io.env, log, (text) => io.stderr(text), VERSION, (text) => io.stdout(text));
}
