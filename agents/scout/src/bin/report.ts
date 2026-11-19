/** Entry point of `pnpm run report`: runs one report and exits with the CLI's code. */
import { runCli } from '../cli.js';

const code = await runCli(process.argv.slice(2), {
  env: process.env,
  stdout: (line) => void process.stdout.write(line),
  stderr: (line) => void process.stderr.write(line),
});
process.exit(code);
