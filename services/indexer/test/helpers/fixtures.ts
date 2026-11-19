/** Recorded testnet fixtures (scripts/record-fixtures.ts). */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type RawTx, rawTxFromJson } from '../../src/chain/types.js';

const DIR = join(import.meta.dirname, '..', 'fixtures');
const load = (name: string): unknown => JSON.parse(readFileSync(join(DIR, name), 'utf8'));

export interface RecordedBlock {
  readonly note: string;
  readonly height: bigint;
  readonly hash: string;
  readonly at: number;
  readonly rates: { readonly numerator: bigint; readonly denominator: bigint };
  readonly txs: RawTx[];
}

interface BlocksJson {
  bureauInitHeight: string;
  blocks: { note: string; height: string; hash: string; at: number; rates: { numerator: string; denominator: string }; txs: unknown[] }[];
}

const blocksJson = load('testnet-blocks.json') as BlocksJson;

export const BUREAU_INIT_HEIGHT = BigInt(blocksJson.bureauInitHeight);

export const RECORDED_BLOCKS: RecordedBlock[] = blocksJson.blocks.map((b) => ({
  note: b.note,
  height: BigInt(b.height),
  hash: b.hash,
  at: b.at,
  rates: { numerator: BigInt(b.rates.numerator), denominator: BigInt(b.rates.denominator) },
  txs: b.txs.map(rawTxFromJson),
}));

export function recordedBlock(prefix: string): RecordedBlock {
  const b = RECORDED_BLOCKS.find((x) => x.note.startsWith(prefix));
  if (b === undefined) throw new Error(`no recorded block ${prefix}`);
  return b;
}

export const HOSTED = load('testnet-hosted.json') as {
  status: unknown;
  agents: unknown;
  history: Record<string, unknown>;
};

export const VIEWS = load('testnet-views.json') as {
  standingOfDeployer: string;
  capOfDeployerT0: string;
  cis8ViewCount: number;
  cis8ViewFirstThree: string;
  ownerOfKey: { key: { namespace: string; keyType: string; publicKey: string }; result: string } | null;
};
