/**
 * Entry point of the `drp` command (bin/drp.mjs): wires the CLI to testnet gRPC (read-only) and the
 * file system. Configuration: `BUREAU` (`<index,subindex>`, default the deployed `<13064,0>`),
 * `GRPC_HOST`, `GRPC_PORT`.
 */
import { open, readFile } from 'node:fs/promises';
import { parseContractAddress } from '@opentab/codec';
import { createTestnetGrpcClient, TESTNET_GRPC_HOST, TESTNET_GRPC_PORT } from '@opentab/registry';
import { GrpcDrpChain } from './adapters/grpc.js';
import { runCli } from './cli.js';

const bureau = parseContractAddress(process.env['BUREAU'] ?? '<13064,0>');
const host = process.env['GRPC_HOST'] ?? TESTNET_GRPC_HOST;
const port = Number(process.env['GRPC_PORT'] ?? TESTNET_GRPC_PORT);

const code = await runCli(process.argv.slice(2), {
  bureau,
  chain: () => new GrpcDrpChain(createTestnetGrpcClient({ host, port }), { bureau }),
  readFile: async (path) => new Uint8Array(await readFile(path)),
  writeNewFile: async (path, data) => {
    const file = await open(path, 'wx', 0o600);
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
  },
  out: (line) => void process.stdout.write(`${line}\n`),
});
process.exitCode = code;
