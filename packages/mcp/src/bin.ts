#!/usr/bin/env node
/**
 * `opentab-mcp`: the buyer's local MCP proxy over stdio. An MCP host starts it (README: `claude mcp
 * add`); stdout carries the MCP stream, so every log line goes to stderr. When the host closes stdin
 * or stops the process, finished cycles are settled (with --settle-on-exit, the current one too)
 * before it exits.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { PROXY_USAGE, proxyConfig, runProxy, stderrLog, UsageError } from './live.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help')) {
    process.stderr.write(PROXY_USAGE);
    return;
  }
  const config = proxyConfig(argv, process.env);
  const transport = new StdioServerTransport();
  const proxy = await runProxy(config, transport);
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void proxy.close().finally(() => process.exit(0));
  };
  transport.onclose = stop;
  process.stdin.once('end', stop);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

main().catch((e: unknown) => {
  if (e instanceof UsageError) process.stderr.write(`${e.message}\n\n${PROXY_USAGE}`);
  else stderrLog('error', 'opentab-mcp failed to start', { error: e instanceof Error ? e.message : String(e) });
  process.exit(e instanceof UsageError ? 2 : 1);
});
