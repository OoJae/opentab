/**
 * The committed CI agent cards (e2e/testnet/cards), which the web app serves at the URL a CI agent
 * pinned on chain: every file has a run's name and fits a registry card, and the card the CI record
 * names (`buyerCard`) hashes to the pinned hash and carries the agent's badge. One changed byte
 * breaks the badge on chain, so it fails here first.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentBadge, BADGE_EXTENSION_URI } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/notaryRepair/plan.js';
import { ciRecordSchema } from '../src/record.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CARDS = path.join(REPO, 'e2e', 'testnet', 'cards');
const NAME = /^agent-(0|[1-9][0-9]{0,19})-\d{4}-\d{2}-\d{2}-\d{6}Z\.json$/;

describe('committed CI agent cards', () => {
  const files = readdirSync(CARDS).filter((f) => f !== 'README.md');
  const record = ciRecordSchema.parse(JSON.parse(readFileSync(path.join(REPO, 'docs', 'deployments', 'testnet-ci.json'), 'utf8')));
  const pinned = record.buyerCard;

  it('are named for one agent and one repair run, and fit a registry card', () => {
    for (const f of files) {
      expect(f, f).toMatch(NAME);
      expect(statSync(path.join(CARDS, f)).size, f).toBeLessThanOrEqual(64 * 1024);
      expect(() => JSON.parse(readFileSync(path.join(CARDS, f), 'utf8')), f).not.toThrow();
    }
  });

  // Skipped, not passed, until the repair run's phase 1 commits a card and the CI record's buyerCard.
  it.skipIf(pinned === undefined)('include the card the CI record pins, byte for byte, with the agent’s badge', () => {
    if (pinned === undefined) return;
    const bytes = new Uint8Array(readFileSync(path.join(REPO, pinned.file)));
    expect(sha256Hex(bytes)).toBe(pinned.sha256);
    expect(pinned.agentUri.endsWith(`/${path.basename(pinned.file)}`)).toBe(true);
    const card = JSON.parse(new TextDecoder().decode(bytes)) as { capabilities?: { extensions?: { uri?: string; params?: { tokenAddress?: string } }[] } };
    const badge = card.capabilities?.extensions?.find((e) => e.uri === BADGE_EXTENSION_URI);
    expect(badge?.params?.tokenAddress?.endsWith(agentBadge(BigInt(pinned.tokenId)))).toBe(true);
  });
});
