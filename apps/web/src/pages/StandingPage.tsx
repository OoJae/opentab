/**
 * `/standing` and `/standing/:key`: payment standing of an owner account (T0) or a verified subject
 * key (T1/T2), the facts behind it, a plain explanation, and a request for human review.
 */
import { type FormEvent, useState } from 'react';
import { isStandingKey, type Standing } from '../api/indexer.js';
import { ErrorNotice, Facts, Loading, Notice, Progress, TxLink } from '../components/ui.js';
import { useAsync, useTitle } from '../hooks.js';
import { formatCcd, formatCount, formatUtc } from '../lib/format.js';
import { useRouter } from '../router.js';
import { useServices } from '../services.js';

const MAX_REASON_CHARS = 2000;
const MAX_CONTACT_CHARS = 200;

function normalizeKey(raw: string): string {
  const trimmed = raw.trim();
  return /^[0-9a-fA-F]{64}$/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function SearchForm({ initial }: { initial: string }) {
  const { navigate } = useRouter();
  const [value, setValue] = useState(initial);
  const [invalid, setInvalid] = useState(false);
  const submit = (e: FormEvent): void => {
    e.preventDefault();
    const key = normalizeKey(value);
    if (!isStandingKey(key)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    navigate(`/standing/${encodeURIComponent(key)}`);
  };
  return (
    <form className="search" onSubmit={submit} role="search">
      <label htmlFor="standing-key">Owner account or subject key</label>
      <div className="search-row">
        <input
          id="standing-key"
          value={value}
          onChange={(e) => setValue(e.currentTarget.value)}
          aria-invalid={invalid}
          aria-describedby="standing-key-help"
          spellCheck={false}
          autoComplete="off"
        />
        <button type="submit" className="button button-primary">
          Look up
        </button>
      </div>
      <p id="standing-key-help" className={invalid ? 'field-error' : 'muted small'}>
        {invalid ? 'Enter a Concordium account address or a 64-character hex subject key.' : 'T0 standing is per owner account; T1 and T2 standing is per verified subject key.'}
      </p>
    </form>
  );
}

export function StandingPage({ standingKey }: { standingKey: string | null }) {
  useTitle(standingKey === null ? 'Payment standing' : 'Standing');
  const key = standingKey === null ? null : normalizeKey(standingKey);
  return (
    <>
      <h1>Payment standing</h1>
      <p className="lead">
        Payment standing comes from fixed rules over on-chain settlements and defaults, with no AI scoring. It is not a credit rating.
      </p>
      <SearchForm key={key ?? ''} initial={key ?? ''} />
      {key === null ? null : isStandingKey(key) ? (
        <StandingDetail standingKey={key} />
      ) : (
        <Notice tone="error" title="That is not an account address or a subject key." />
      )}
    </>
  );
}

const TIER_NAMES = ['T0 (owner account)', 'T1 (verified identity document)', 'T2 (verified company)'] as const;

function StandingFacts({ standing, nowMs }: { standing: Standing; nowMs: number }) {
  const flagged = standing.flagUntil !== null && Date.parse(standing.flagUntil) > nowMs;
  return (
    <>
      <Facts
        items={[
          ['Tier', standing.tier === null ? 'no line names this key yet' : (TIER_NAMES[standing.tier] ?? `T${standing.tier}`)],
          ['Ladder step', String(standing.k)],
          ['Open line limits', formatCcd(BigInt(standing.openLimits))],
          [
            'Flag',
            standing.flagUntil === null
              ? 'none'
              : flagged
                ? `flagged until ${formatUtc(standing.flagUntil)}: sellers that read the bureau refuse new credit until then or until the default is cured`
                : `expired ${formatUtc(standing.flagUntil)}; it no longer affects decisions (chain history is permanent)`,
          ],
        ]}
      />
      {Object.keys(standing.counters).length === 0 ? null : (
        <table className="table">
          <caption>Counters</caption>
          <tbody>
            {Object.entries(standing.counters).map(([k, v]) => (
              <tr key={k}>
                <th scope="row">{k}</th>
                <td className="num">{formatCount(v)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function StandingDetail({ standingKey }: { standingKey: string }) {
  const { indexer, now } = useServices();
  const standing = useAsync(() => indexer.standing(standingKey), [standingKey]);
  const explanation = useAsync(() => indexer.explain(standingKey), [standingKey]);

  return (
    <>
      <section className="card" aria-labelledby="standing-title">
        <h2 id="standing-title">
          Standing of <span className="mono wrap">{standingKey}</span>
        </h2>
        {standing.status === 'loading' ? <Loading what="standing" /> : null}
        {standing.status === 'error' ? <ErrorNotice error={standing.error} onRetry={standing.reload} /> : null}
        {standing.status === 'ready' ? <StandingFacts standing={standing.data} nowMs={now()} /> : null}
      </section>

      <section className="card" aria-labelledby="why-title">
        <h2 id="why-title">Why</h2>
        {explanation.status === 'loading' ? <Loading what="the explanation" /> : null}
        {explanation.status === 'error' ? <ErrorNotice error={explanation.error} onRetry={explanation.reload} /> : null}
        {explanation.status === 'ready' ? (
          <>
            <h3>Facts</h3>
            {explanation.data.facts.length === 0 ? (
              <p className="muted">No recorded facts.</p>
            ) : (
              <ul>
                {explanation.data.facts.map((f, i) => (
                  <li key={`${i}-${f}`}>{f}</li>
                ))}
              </ul>
            )}
            <h3>Explanation</h3>
            <p className="explanation">{explanation.data.explanation}</p>
            <p className="muted small" data-testid="generated-by">
              {explanation.data.generatedBy === 'llm-draft'
                ? 'Drafted by a language model from the facts above. The facts decide; a person decides reviews.'
                : 'Written from a fixed template over the facts above.'}
            </p>
          </>
        ) : null}
      </section>

      {standing.status === 'ready' && standing.data.history.length > 0 ? (
        <section className="card" aria-labelledby="history-title">
          <h2 id="history-title">History</h2>
          <div className="table-scroll">
            <table className="table table-wide">
              <caption>Bureau events for this standing key</caption>
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Event</th>
                  <th scope="col">Transaction</th>
                </tr>
              </thead>
              <tbody>
                {standing.data.history.map((e) => (
                  <tr key={`${e.txHash}-${e.kind}`}>
                    <td>{formatUtc(e.at)}</td>
                    <td>{e.kind}</td>
                    <td>
                      <TxLink hash={e.txHash} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      <ReviewForm standingKey={standingKey} />
    </>
  );
}

type ReviewState =
  | { readonly status: 'idle' }
  | { readonly status: 'running' }
  | { readonly status: 'done'; readonly reviewId: string }
  | { readonly status: 'error'; readonly error: unknown };

function ReviewForm({ standingKey }: { standingKey: string }) {
  const { indexer } = useServices();
  const [reason, setReason] = useState('');
  const [contact, setContact] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [state, setState] = useState<ReviewState>({ status: 'idle' });

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const r = reason.trim();
    const c = contact.trim();
    if (r.length < 10) return setProblem('Describe what you think is wrong in at least 10 characters.');
    if (r.length > MAX_REASON_CHARS) return setProblem(`Keep the reason under ${MAX_REASON_CHARS} characters.`);
    if (c.length > MAX_CONTACT_CHARS) return setProblem(`Keep the contact under ${MAX_CONTACT_CHARS} characters.`);
    setProblem(null);
    setState({ status: 'running' });
    try {
      const { reviewId } = await indexer.requestReview(c === '' ? { key: standingKey, reason: r } : { key: standingKey, reason: r, contact: c });
      setState({ status: 'done', reviewId });
    } catch (error) {
      setState({ status: 'error', error });
    }
  };

  return (
    <section className="card" aria-labelledby="review-title">
      <h2 id="review-title">Ask for a human review</h2>
      <p className="muted">
        A person reviews every request. Flags change only after review, with the evidence recorded on-chain. Do not include identity
        documents.
      </p>
      {state.status === 'done' ? (
        <Notice tone="success" title="Review request received.">
          <p>
            Reference: <span className="mono">{state.reviewId}</span>
          </p>
        </Notice>
      ) : (
        <form onSubmit={(e) => void submit(e)} noValidate>
          <div className="field">
            <label htmlFor="review-reason">What is wrong</label>
            <textarea id="review-reason" rows={5} maxLength={MAX_REASON_CHARS} value={reason} onChange={(e) => setReason(e.currentTarget.value)} />
          </div>
          <div className="field">
            <label htmlFor="review-contact">How to reach you (optional)</label>
            <input id="review-contact" maxLength={MAX_CONTACT_CHARS} value={contact} onChange={(e) => setContact(e.currentTarget.value)} autoComplete="email" />
          </div>
          {problem === null ? null : (
            <p className="field-error" role="alert">
              {problem}
            </p>
          )}
          <button type="submit" className="button button-primary" disabled={state.status === 'running'}>
            Request review
          </button>
          {state.status === 'running' ? <Progress>Sending…</Progress> : null}
          {state.status === 'error' ? <ErrorNotice error={state.error} /> : null}
        </form>
      )}
    </section>
  );
}
