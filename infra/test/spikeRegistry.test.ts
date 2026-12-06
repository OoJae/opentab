/**
 * scripts/testnet/spike-registry.ts: its guard against registering a second probe agent, where it
 * keeps its plan, and the tab_bureau instance it uses. Nothing here loads a key or reads the chain.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultSpikePlanPath, recordedBureau, recordedSpikeToken, spikeGuard } from '../../scripts/testnet/spike-registry.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const read = (rel: string): Promise<string> => readFile(path.join(ROOT, rel), 'utf8');

describe('spike-registry.ts', () => {
  it('refuses --execute when the record names an agent and the plan is missing, fresh or for another agent', async () => {
    const recorded = recordedSpikeToken(await read('docs/deployments/testnet-spikes.json'));
    expect(recorded).toBe('1307');
    const file = '/home/x/.opentab/spike-registry/opentab-ci-probe.plan.json';
    // No plan saved (a reboot cleared the old temporary directory): it would register anew.
    expect(spikeGuard(recorded, null, file)).toMatch(/agent 1307 is recorded .* no plan is saved at .*register a new agent/);
    // A fresh plan (made by an earlier version's dry run, say) has no token yet.
    expect(spikeGuard(recorded, { tokenId: null }, file)).toMatch(/an agent not yet registered, but .* records agent 1307/);
    expect(spikeGuard(recorded, { tokenId: '1400' }, file)).toMatch(/agent 1400, but .* records agent 1307/);
    // The plan of the recorded agent resumes; with no record yet, a first run goes ahead.
    expect(spikeGuard(recorded, { tokenId: '1307' }, file)).toBeNull();
    expect(spikeGuard(null, null, file)).toBeNull();
    expect(recordedSpikeToken(null)).toBeNull();
    expect(recordedSpikeToken('{"agent":{"tokenId":null}}')).toBeNull();
  });

  it('keeps its plan under ~/.opentab, not in a temporary directory, and reads the bureau from testnet.json', async () => {
    expect(defaultSpikePlanPath('/home/x')).toBe('/home/x/.opentab/spike-registry/opentab-ci-probe.plan.json');
    const bureau = recordedBureau(await read('docs/deployments/testnet.json'));
    expect([bureau.index, bureau.subindex]).toEqual([13064n, 0n]);
    expect(() => recordedBureau('{}')).toThrow(/no instance/);
    const source = await read('scripts/testnet/spike-registry.ts');
    expect(source).not.toMatch(/tmpdir\(\), 'opentab-spike-registry/);
    expect(source).not.toMatch(/contractAddress\(13064n/);
  });
});
