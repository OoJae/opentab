/** Shared presentational components. */
import type { ReactNode } from 'react';
import { describeError } from '../lib/errors.js';
import { shortHex, txExplorerUrl } from '../lib/format.js';

type Tone = 'info' | 'success' | 'warning' | 'error';

/** A message box. Errors and warnings are announced (role alert); others are polite status. */
export function Notice({ tone = 'info', title, children }: { tone?: Tone; title?: string; children?: ReactNode }) {
  return (
    <div className={`notice notice-${tone}`} role={tone === 'error' || tone === 'warning' ? 'alert' : 'status'}>
      {title === undefined ? null : <p className="notice-title">{title}</p>}
      {children}
    </div>
  );
}

/** An error with its plain-language description and an optional retry. */
export function ErrorNotice({ error, onRetry, retryLabel = 'Try again' }: { error: unknown; onRetry?: () => void; retryLabel?: string }) {
  const { title, detail } = describeError(error);
  return (
    <Notice tone="error" title={title}>
      {detail === null ? null : <p className="muted small">{detail}</p>}
      {onRetry === undefined ? null : (
        <button type="button" className="button button-secondary" onClick={onRetry}>
          {retryLabel}
        </button>
      )}
    </Notice>
  );
}

export type LabelKind = 'staged' | 'simulation' | 'testnet' | 'preview' | 'ci' | 'ours' | 'unreleased' | 'checkout';

const LABEL_TEXT: Readonly<Record<LabelKind, string>> = {
  staged: 'STAGED',
  simulation: 'LOCAL SIMULATION',
  testnet: 'TESTNET',
  preview: 'PREVIEW',
  ci: 'CI',
  ours: 'TEAM-CONTROLLED',
  // In the repository, not in a version published to npm yet.
  unreleased: 'NOT ON NPM YET',
  // Runs from a checkout of the repository: not published as a package.
  checkout: 'FROM A CHECKOUT',
};

/** A small uppercase label that marks staged, simulated or preview material. */
export function Label({ kind }: { kind: LabelKind }) {
  return <span className={`label label-${kind}`}>{LABEL_TEXT[kind]}</span>;
}

/** A transaction hash linking to CCDExplorer (opens in a new tab). */
export function TxLink({ hash, full = false }: { hash: string; full?: boolean }) {
  return (
    <a className="mono" href={txExplorerUrl(hash)} target="_blank" rel="noopener noreferrer" title={hash}>
      {full ? hash : shortHex(hash)}
      <span className="visually-hidden"> (opens CCDExplorer in a new tab)</span>
    </a>
  );
}

/** A long hex value shown in full, wrapping, selectable. */
export function Hex({ value, testId }: { value: string; testId?: string }) {
  return (
    <code className="hex" data-testid={testId}>
      {value}
    </code>
  );
}

/**
 * Commands or code, shown exactly as written. It scrolls sideways instead of wrapping, so a copied
 * command keeps its line breaks; it takes keyboard focus because it can scroll.
 */
export function CodeBlock({ children, label }: { children: string; label: string }) {
  return (
    <pre className="code-block" aria-label={label} tabIndex={0}>
      <code>{children}</code>
    </pre>
  );
}

/** A visible progress line for a running step. */
export function Progress({ children }: { children: ReactNode }) {
  return (
    <p className="progress" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" />
      {children}
    </p>
  );
}

/** Loading placeholder for a section. */
export function Loading({ what }: { what: string }) {
  return <Progress>Loading {what}…</Progress>;
}

/** A definition list of label/value pairs. */
export function Facts({ items }: { items: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl className="facts">
      {items.map(([k, v]) => (
        <div className="fact" key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Shown wherever a measurement is null: never a placeholder number. */
export function NotMeasured() {
  return <span className="not-measured">not measured yet</span>;
}
