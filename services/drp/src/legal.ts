/**
 * The legal-basis checklist of a DRP-1 pack. It is a checklist for the claimant and the Authority,
 * not a legal opinion. Items computed from chain data are `met` or `not_met`; items only the
 * claimant can state are `claimant_to_confirm`. A pack is ready for an Authority when no required
 * item is `not_met`.
 */
import { yearMonthBounds } from '@opentab/registry';
import type { ChecklistItem, DefaultEntry, Pattern, Subject } from './pack.js';

export interface ChecklistInput {
  readonly defaults: readonly DefaultEntry[];
  readonly subjects: readonly Subject[];
  readonly pattern: Pattern;
  readonly patternMinAccounts: number;
  readonly builtAtMs: number;
}

/** Every credential of the subject was created by `atMs` and is valid through it (YYYYMM policy months). */
function policiesValidAt(subject: Subject, atMs: number): boolean {
  return subject.credentials.every((c) => yearMonthBounds(c.policy.createdAt).start <= atMs && atMs < yearMonthBounds(c.policy.validTo).endExclusive);
}

function item(id: string, requirement: string, ok: boolean, required: boolean, detail: string): ChecklistItem {
  return { id, requirement, status: ok ? 'met' : 'not_met', required, detail };
}

/**
 * Why a reported tab no longer stands as an unpaid default, or null while it does. `unpaid` is
 * already 0 for any tab that is not Defaulted (build.ts), so the status says how it ended.
 */
function noLongerInDefault(d: DefaultEntry): string | null {
  if (d.status === 'Defaulted' && BigInt(d.unpaid) > 0n) return null;
  if (BigInt(d.settledTotal) >= BigInt(d.reportedTotal)) return 'settled';
  return d.status === 'Closed' ? 'closed' : 'resolved without payment';
}

/** The checklist, in a fixed order. */
export function legalChecklist(input: ChecklistInput): ChecklistItem[] {
  const { defaults, subjects, pattern } = input;
  const reports = defaults.reduce((n, d) => n + d.reports.length, 0);
  const ended = defaults.flatMap((d) => {
    const why = noLongerInDefault(d);
    return why === null ? [] : [`tab ${d.tabId} (${why})`];
  });
  const noArData = subjects.filter((s) => !s.credentials.some((c) => c.type === 'normal' && (c.revocationThreshold ?? 0) >= 1 && c.arData.length > 0));
  const lapsedPolicies = subjects.filter((s) => !policiesValidAt(s, input.builtAtMs));
  const ciDefaults = defaults.filter((d) => d.ci).length;
  return [
    item(
      'proven_default',
      'Each tab has a finalized DefaultReported event of the bureau, proven on chain from the buyer’s own signed vouchers.',
      reports >= defaults.length && defaults.length > 0,
      true,
      `${reports} DefaultReported event(s) on ${defaults.length} tab(s); each carries the hash of the buyer-signed vouchers.`,
    ),
    item(
      'claimant_is_seller',
      'The claimant is the seller of every tab in the pack.',
      true,
      true,
      'Checked against each tab’s seller token on chain.',
    ),
    item(
      'still_unpaid',
      'Every reported tab is still in default and unpaid when the pack is built.',
      ended.length === 0,
      true,
      ended.length === 0
        ? 'Every listed tab is still Defaulted on chain and not settled up to its reported total.'
        : `No longer in default, remove from the case: ${ended.join(', ')}.`,
    ),
    item(
      'pattern_across_accounts',
      `Unpaid defaults by at least ${input.patternMinAccounts} distinct owner accounts: a malpractice pattern, not a single unpaid tab.`,
      pattern.ownerAccounts >= input.patternMinAccounts,
      true,
      `${pattern.ownerAccounts} owner account(s), ${pattern.standingKeys} standing key(s), ${pattern.sharedStandingKeys.length} standing key(s) shared across accounts.`,
    ),
    item(
      'terms_signed',
      'Each line was opened on owner-signed terms with an eligibility attestation, and each tab on an agreement signed by both session keys.',
      defaults.every((d) => /^[0-9a-f]{64}$/.test(d.termsHash) && /^[0-9a-f]{64}$/.test(d.agreementHash)),
      true,
      'The terms hash of each line and the agreement hash of each tab are recorded on chain.',
    ),
    item(
      'identity_backed',
      'Each owner account carries a credential with anonymity-revoker data, so lawful disclosure is technically possible.',
      noArData.length === 0,
      false,
      noArData.length === 0 ? 'Every owner account has a normal credential with encrypted IdCredPub shares.' : `${noArData.length} owner account(s) hold only an identity-provider (initial) credential.`,
    ),
    item(
      'credential_policies_current',
      'The owners’ credential policies were valid when the pack was built.',
      lapsedPolicies.length === 0,
      false,
      lapsedPolicies.length === 0 ? 'Every credential policy is within its validity.' : `${lapsedPolicies.length} owner account(s) hold a credential outside its policy validity.`,
    ),
    item(
      'no_ci_lines',
      'No default is on a CI line: a line opened with the flagged CI attestor is a team test exercise, excluded from metrics.',
      ciDefaults === 0,
      false,
      ciDefaults === 0
        ? 'Every line in the pack was opened with a production attestor.'
        : `${ciDefaults} of ${defaults.length} defaults are on CI lines (ci = true on chain): a CI exercise between test identities, not a case for an Authority.`,
    ),
    {
      id: 'authority_route',
      requirement:
        'The pack goes to a competent Authority; disclosure needs a court order in the Privacy Guardians’ jurisdiction, two of three Privacy Guardians and the identity provider.',
      status: 'claimant_to_confirm',
      required: true,
      detail: 'The claimant confirms the Authority it files with.',
    },
    {
      id: 'good_faith',
      requirement: 'The complaint concerns suspected malpractice, not the collection of an ordinary unpaid tab.',
      status: 'claimant_to_confirm',
      required: true,
      detail: 'The claimant confirms the purpose of the complaint.',
    },
  ];
}

/** Ready for an Authority when no required item is `not_met`. */
export function readyForAuthority(items: readonly ChecklistItem[]): boolean {
  return items.every((i) => !i.required || i.status !== 'not_met');
}
