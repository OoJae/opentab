/** Process entry point for `opentab-keyd` (see cli.ts). */
import { runCli } from './cli.js';

const code = await runCli(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
});
// A daemon that stopped signing exits now, even if a handle (a socket, the gRPC channel) is still open.
if (code !== 0 && process.argv[2] === 'serve') process.exit(code);
process.exitCode = code;
