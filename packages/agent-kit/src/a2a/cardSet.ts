/**
 * The card bytes an agent serves. Onboarding (@opentab/onboard, scripts/testnet/register-agents.ts)
 * writes each built card as `<sha256>.json` and pins the current one's hash on chain, so the agent
 * serves those exact bytes: every file in `CARDS_DIR` is checked against its name, and
 * `CARD_SHA256` picks the current card; the others stay served at their own hash paths.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_CARD_BYTES } from './card.js';

export interface CardSet {
  readonly current: Uint8Array;
  readonly previous: readonly Uint8Array[];
}

const NAME_RE = /^([0-9a-f]{64})\.json$/;
const MAX_FILES = 64;

/** Loads and verifies the card directory. Throws when a file does not hash to its name or `current` is missing. */
export async function loadCardSet(dir: string, current: string): Promise<CardSet> {
  if (!/^[0-9a-f]{64}$/.test(current)) throw new Error('CARD_SHA256 must be 64 lowercase hex digits');
  const names = (await readdir(dir)).filter((n) => NAME_RE.test(n)).sort();
  if (names.length > MAX_FILES) throw new Error(`${dir} holds more than ${MAX_FILES} cards`);
  let found: Uint8Array | null = null;
  const previous: Uint8Array[] = [];
  for (const name of names) {
    const bytes = new Uint8Array(await readFile(join(dir, name)));
    if (bytes.length > MAX_CARD_BYTES) throw new Error(`${name} exceeds ${MAX_CARD_BYTES} bytes`);
    const sha = createHash('sha256').update(bytes).digest('hex');
    if (`${sha}.json` !== name) throw new Error(`${name} does not hash to its name`);
    if (sha === current) found = bytes;
    else previous.push(bytes);
  }
  if (found === null) throw new Error(`card ${current} is not in ${dir}`);
  return { current: found, previous };
}

/** Where onboarding's cards are: `CARDS_DIR` and `CARD_SHA256`, both set or both unset. */
export interface CardSource {
  readonly cardsDir?: string | undefined;
  readonly cardSha256?: string | undefined;
}

/**
 * The cards an agent serves: onboarding's card directory when it is configured (the bytes pinned
 * on chain), otherwise the development card `build` returns (not pinned anywhere).
 */
export async function agentCards(source: CardSource, build: () => Uint8Array): Promise<CardSet> {
  if ((source.cardsDir === undefined) !== (source.cardSha256 === undefined)) throw new Error('CARDS_DIR and CARD_SHA256 go together');
  if (source.cardsDir !== undefined && source.cardSha256 !== undefined) return loadCardSet(source.cardsDir, source.cardSha256);
  return { current: build(), previous: [] };
}
