#!/usr/bin/env tsx
/** Process entry point for `opentab` (see cli.ts). */
// First: Node's fetch must own the process-wide dispatcher before any command loads undici. In the
// published bundle registry's own guard runs too late: esbuild keeps `undici` as an external import
// of the chunk that holds safeFetch, and a module's imports run before its body, the inlined guard
// included (measured 26 Nov 2026 on the 0.1.1 build: `opentab init` and `opentab mcp` left undici's
// Agent as the dispatcher, and Node 26.0.0's fetch then returned https answers with no headers).
// This entry loads no undici itself, so the guard here runs before every command's chunk.
import '@opentab/registry/nodeFetchFirst';
import { runCli } from './cli.js';
import { exitAfterFlush, processIo } from './io.js';
import { liveEnv } from './live.js';

const code = await runCli(process.argv.slice(2), processIo(), liveEnv);
// gRPC channels keep the event loop alive; the command is done once its output is out.
await exitAfterFlush(code, [process.stdout, process.stderr], (c) => process.exit(c));
