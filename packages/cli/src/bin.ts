#!/usr/bin/env tsx
/** Process entry point for `opentab` (see cli.ts). */
import { runCli } from './cli.js';
import { processIo } from './io.js';
import { liveEnv } from './live.js';

const code = await runCli(process.argv.slice(2), processIo(), liveEnv);
// gRPC channels keep the event loop alive; the command is done.
process.exit(code);
