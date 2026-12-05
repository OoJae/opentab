/**
 * The command line of scripts/ops/review.ts, parsed into a typed request (no I/O here).
 */
import { parseArgs } from 'node:util';
import { DECISION_ACTIONS, type DecisionAction } from './decision.js';
import { parseStandingKey, type ReviewAction } from './review.js';

export const USAGE = [
  'usage:',
  '  review.ts clear-flag --key <owner account | subject key hex> --decision <file> [--execute] [--admin-key <file>]',
  '  review.ts resolve-default --tab <id> --decision <file> [--execute] [--admin-key <file>]',
  '  review.ts template --review <id> --action clear_flag|resolve_default --key <standing key> [--tab <id>]',
  '  review.ts list [--all] [--reasons]   (read-only; the indexer database from DATABASE_PUBLIC_URL, else DATABASE_URL)',
  'Without --execute it only checks and dry-runs (InvokeInstance as the admin); nothing is signed or sent.',
].join('\n');

export type ReviewRequest =
  | { readonly command: 'call'; readonly action: ReviewAction; readonly decisionFile: string; readonly execute: boolean; readonly adminKey: string | undefined }
  | { readonly command: 'template'; readonly reviewId: string; readonly decisionAction: DecisionAction; readonly key: string; readonly tabId: string | undefined }
  | { readonly command: 'list'; readonly all: boolean; readonly reasons: boolean };

const U64 = /^(0|[1-9][0-9]{0,19})$/;

/** The request, or a usage error message. */
export function parseReviewArgs(argv: readonly string[]): ReviewRequest | { readonly error: string } {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        key: { type: 'string' },
        tab: { type: 'string' },
        decision: { type: 'string' },
        execute: { type: 'boolean', default: false },
        'admin-key': { type: 'string' },
        review: { type: 'string' },
        action: { type: 'string' },
        all: { type: 'boolean', default: false },
        reasons: { type: 'boolean', default: false },
      },
    });
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  const { values, positionals } = parsed;
  if (positionals.length !== 1) return { error: 'name one command' };
  const tab = values.tab;
  if (tab !== undefined && !(U64.test(tab) && BigInt(tab) < 1n << 64n)) return { error: '--tab must be a tab id' };
  const command = positionals[0];
  if (command === 'list') {
    const extra = (['key', 'tab', 'decision', 'admin-key', 'review', 'action'] as const).filter((k) => values[k] !== undefined);
    if (extra.length > 0 || values.execute === true) return { error: `list takes only --all and --reasons${extra.length > 0 ? ` (not --${extra[0]})` : ' (it sends nothing)'}` };
    return { command: 'list', all: values.all === true, reasons: values.reasons === true };
  }
  if (values.all === true || values.reasons === true) return { error: '--all and --reasons belong to list' };
  if (command === 'template') {
    if (values.review === undefined || !/^[A-Za-z0-9-]{1,64}$/.test(values.review)) return { error: '--review must be the review request id' };
    const action = values.action;
    if (action === undefined || !(DECISION_ACTIONS as readonly string[]).includes(action)) return { error: `--action must be ${DECISION_ACTIONS.join(' or ')}` };
    if (values.key === undefined || parseStandingKey(values.key) === null) return { error: '--key must be an owner account or a 64-hex subject key' };
    if (action === 'resolve_default' && tab === undefined) return { error: 'resolve_default needs --tab' };
    return { command: 'template', reviewId: values.review, decisionAction: action as DecisionAction, key: values.key, tabId: action === 'resolve_default' ? tab : undefined };
  }
  if (command !== 'clear-flag' && command !== 'resolve-default') return { error: `unknown command ${command}` };
  if (values.decision === undefined || values.decision === '') return { error: '--decision <file> is required' };
  let action: ReviewAction;
  if (command === 'clear-flag') {
    const key = values.key === undefined ? null : parseStandingKey(values.key);
    if (key === null) return { error: '--key must be an owner account or a 64-hex subject key' };
    if (tab !== undefined) return { error: 'clear-flag takes no --tab' };
    action = { kind: 'clearFlag', key };
  } else {
    if (tab === undefined) return { error: '--tab is required' };
    if (values.key !== undefined) return { error: 'resolve-default takes no --key (the decision names it)' };
    action = { kind: 'resolveDefault', tabId: BigInt(tab) };
  }
  return { command: 'call', action, decisionFile: values.decision, execute: values.execute === true, adminKey: values['admin-key'] };
}
