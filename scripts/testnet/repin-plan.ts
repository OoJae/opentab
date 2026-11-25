/**
 * The decision behind `repin-registry.ts`, as a pure function: which module refs tab_bureau is to
 * pin, whether a `repinRegistry` transaction is needed, and what must be true before one is sent.
 *
 * A re-pin only follows a review (docs/runbooks/registry-upgrade.md): the reviewed modules are
 * recorded in the repository first (the `@opentab/registry` and `@opentab/codec` constants and the
 * manifest `pnpm registry:fetch` writes), and every one of those pins must name the module the
 * registry runs now. The repository pins are therefore the record of the review, and a re-pin to
 * anything else is refused.
 */

export type RegistryLabel = 'cis8004' | 'cis8';

/** A module ref per registry, lowercase hex. */
export interface RegistryRefs {
  readonly cis8004: string;
  readonly cis8: string;
}

export interface RepinInputs {
  /** The refs tab_bureau's `config` view pins now. */
  readonly bureau: RegistryRefs;
  /** The modules the registry instances run at the last finalized block. */
  readonly live: RegistryRefs;
  /** The refs this commit pins, by where they are pinned (for example `@opentab/registry constants`). */
  readonly repo: Readonly<Record<string, RegistryRefs>>;
  /** The refs to re-pin to; default: the live modules. */
  readonly target?: RegistryRefs;
}

export interface RepinPlan {
  readonly target: RegistryRefs;
  /** The registries whose bureau pin differs from the target. */
  readonly changes: readonly RegistryLabel[];
  /** Why the re-pin must not be sent; empty when it may be. */
  readonly blockers: readonly string[];
  /** One line per registry: what the bureau pins, what runs, what happens. */
  readonly lines: readonly string[];
}

export const REGISTRIES: readonly RegistryLabel[] = ['cis8004', 'cis8'];

const HASH = /^[0-9a-f]{64}$/;
const short = (ref: string): string => `${ref.slice(0, 8)}…`;

/** Decides the re-pin. Never throws: malformed refs are blockers. */
export function planRepin(i: RepinInputs): RepinPlan {
  const target = i.target ?? i.live;
  const blockers: string[] = [];
  const lines: string[] = [];
  const changes: RegistryLabel[] = [];
  for (const r of REGISTRIES) {
    for (const [where, ref] of [
      ['the bureau config', i.bureau[r]],
      ['the live registry', i.live[r]],
      ['the target', target[r]],
    ] as const) {
      if (!HASH.test(ref)) blockers.push(`${r}: ${where} names ${JSON.stringify(ref)}, not a 64-digit lowercase hex module ref`);
    }
    // Pinning a module the registry does not run would make every bureau read answer RegistryChanged.
    if (target[r] !== i.live[r]) blockers.push(`${r}: the target ${short(target[r])} is not the module the registry runs (${short(i.live[r])})`);
    for (const [where, refs] of Object.entries(i.repo)) {
      if (refs[r] !== target[r]) {
        blockers.push(`${r}: ${where} pins ${short(refs[r])}, not the target ${short(target[r])}: move the repository pins first (runbook step 3)`);
      }
    }
    const change = i.bureau[r] !== target[r];
    if (change) changes.push(r);
    lines.push(
      `${r}: the bureau pins ${short(i.bureau[r])}, the registry runs ${short(i.live[r])}: ${change ? `re-pin to ${short(target[r])}` : 'unchanged'}`,
    );
  }
  return { target, changes, blockers, lines };
}
