/**
 * The decision behind scripts/testnet/repin-registry.ts: tab_bureau is re-pinned only to the modules
 * the registries run, and only once every repository pin names them (the record of the review in
 * docs/runbooks/registry-upgrade.md).
 */
import { describe, expect, it } from 'vitest';
import { planRepin, type RegistryRefs } from '../../scripts/testnet/repin-plan.js';

const OLD: RegistryRefs = { cis8004: 'a'.repeat(64), cis8: 'b'.repeat(64) };
const NEW: RegistryRefs = { cis8004: 'c'.repeat(64), cis8: 'b'.repeat(64) };
const repo = (refs: RegistryRefs) => ({ '@opentab/registry constants': refs, '@opentab/codec constants': refs, manifest: refs });

describe('planRepin', () => {
  it('has nothing to do while the bureau pins what the registries run', () => {
    const plan = planRepin({ bureau: OLD, live: OLD, repo: repo(OLD) });
    expect(plan.changes).toEqual([]);
    expect(plan.blockers).toEqual([]);
    expect(plan.lines).toEqual(['cis8004: the bureau pins aaaaaaaa…, the registry runs aaaaaaaa…: unchanged', 'cis8: the bureau pins bbbbbbbb…, the registry runs bbbbbbbb…: unchanged']);
  });

  it('re-pins the upgraded registry once the repository pins name its new module', () => {
    const plan = planRepin({ bureau: OLD, live: NEW, repo: repo(NEW) });
    expect(plan.target).toEqual(NEW);
    expect(plan.changes).toEqual(['cis8004']);
    expect(plan.blockers).toEqual([]);
    expect(plan.lines[0]).toBe('cis8004: the bureau pins aaaaaaaa…, the registry runs cccccccc…: re-pin to cccccccc…');
  });

  it('refuses while any repository pin still names the old module', () => {
    const plan = planRepin({ bureau: OLD, live: NEW, repo: { ...repo(NEW), manifest: OLD } });
    expect(plan.changes).toEqual(['cis8004']);
    expect(plan.blockers).toEqual(['cis8004: manifest pins aaaaaaaa…, not the target cccccccc…: move the repository pins first (runbook step 3)']);
  });

  it('refuses a target the registry does not run', () => {
    const target = { ...NEW, cis8: 'd'.repeat(64) };
    const plan = planRepin({ bureau: OLD, live: NEW, target, repo: repo(target) });
    expect(plan.blockers).toEqual(['cis8: the target dddddddd… is not the module the registry runs (bbbbbbbb…)']);
  });

  it('refuses malformed refs instead of throwing', () => {
    const bad = { ...NEW, cis8004: 'C'.repeat(64) };
    const plan = planRepin({ bureau: OLD, live: bad, repo: repo(bad) });
    expect(plan.blockers).toEqual([
      'cis8004: the live registry names "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC", not a 64-digit lowercase hex module ref',
      'cis8004: the target names "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC", not a 64-digit lowercase hex module ref',
    ]);
  });
});
