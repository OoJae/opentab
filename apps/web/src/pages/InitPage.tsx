/**
 * `/init`: the onboarding companion for `opentab init`. The CLI hands over an unsigned
 * InitRequestV1 in the URL fragment; the page shows exactly what each step will sign (decoded for
 * every onboarding call but setMetadata, always the raw bytes and their SHA-256) and asks Browser
 * Wallet to sign and send the steps one at a time, in order. Each step is titled by its call, not by
 * the link: the link's own label is shown only as the link's words.
 */
import { contractAddress, formatContractAddress, fromHex, toHex } from '@opentab/codec';
import { useMemo, useState } from 'react';
import { ConnectWallet } from '../components/ConnectWallet.js';
import { ErrorNotice, Facts, Hex, Notice, Progress, TxLink } from '../components/ui.js';
import { useTitle } from '../hooks.js';
import { fragmentParam, PayloadError } from '../lib/base64url.js';
import { formatCcd, formatUtc } from '../lib/format.js';
import { agentText, callTitle, type PreparedInit, type PreparedStep, prepareInit } from '../lib/initPayload.js';
import { sponsoredCall, walletTxHash } from '../lib/sponsoredCall.js';
import { describeSessionKey } from '../lib/terms.js';
import { Link } from '../router.js';
import { useServices } from '../services.js';
import { useOwnerWallet } from '../wallet/useOwnerWallet.js';

type Prepared = { readonly kind: 'none' } | { readonly kind: 'ok'; readonly init: PreparedInit } | { readonly kind: 'error'; readonly error: unknown };

type StepRun =
  | { readonly status: 'idle' }
  | { readonly status: 'running' }
  | { readonly status: 'done'; readonly txHash: string }
  | { readonly status: 'error'; readonly error: unknown };

export function InitPage({ hash }: { hash: string }) {
  useTitle('Onboarding');
  const { config } = useServices();
  const prepared = useMemo((): Prepared => {
    const value = fragmentParam(hash, 'p');
    if (value === null) return { kind: 'none' };
    try {
      return { kind: 'ok', init: prepareInit(value, BigInt(config.bureauIndex)) };
    } catch (error) {
      return { kind: 'error', error: error instanceof PayloadError ? error : new PayloadError('the onboarding payload is unreadable') };
    }
  }, [hash, config.bureauIndex]);

  return (
    <>
      <h1>Onboarding companion</h1>
      <p className="lead">
        <code>opentab init</code> prepares the registry and bureau transactions for your agent. This page shows exactly what each one
        signs and asks Browser Wallet to send it. Your keys stay in the wallet and in your CLI; this page never sees them.
      </p>
      {prepared.kind === 'none' ? (
        <Notice tone="info" title="Nothing to sign yet.">
          <p>
            Run <code>opentab init</code> without <code>--owner-key</code> in a terminal: it prints a link to this page for each call the owner
            signs, with the unsigned call in the link. <Link to="/build">Build with OpenTab</Link> walks through it.
          </p>
        </Notice>
      ) : prepared.kind === 'error' ? (
        <ErrorNotice error={prepared.error} />
      ) : (
        <InitSteps init={prepared.init} />
      )}
    </>
  );
}

function InitSteps({ init }: { init: PreparedInit }) {
  const services = useServices();
  const owner = useOwnerWallet(services.wallet, init.sender, 'the CLI prepared these steps for');
  const [runs, setRuns] = useState<readonly StepRun[]>(() => init.steps.map(() => ({ status: 'idle' })));
  const setRun = (i: number, run: StepRun): void => setRuns((prev) => prev.map((r, j) => (j === i ? run : r)));

  const send = async (i: number, step: PreparedStep): Promise<void> => {
    if (owner.state.status !== 'done' || step.kind === 'openLine') return;
    const sender = owner.state.account;
    setRun(i, { status: 'running' });
    try {
      if (step.kind === 'update') {
        const hash = walletTxHash(
          await services.wallet.sendUpdate(sender, {
            contract: step.contract,
            receiveName: step.receiveName,
            parameter: step.parameter,
            maxEnergy: step.maxEnergy,
          }),
        );
        setRun(i, { status: 'done', txHash: hash });
      } else {
        const { txHash } = await sponsoredCall(
          { facilitator: services.facilitator, wallet: services.wallet },
          {
            sender,
            bureau: contractAddress(BigInt(services.config.bureauIndex), 0n),
            entrypoint: step.entrypoint,
            parameterHex: toHex(step.parameter),
            nowSeconds: Math.floor(services.now() / 1000),
          },
        );
        setRun(i, { status: 'done', txHash });
      }
    } catch (error) {
      setRun(i, { status: 'error', error });
    }
  };

  return (
    <>
      <Notice tone="warning" title="Use only a link your own opentab init printed.">
        <p>
          Everything below comes from the link. The page names each step by the call it sends and decodes what it signs, but it cannot
          know who made the link: check the decoded values (the agent, the card URI and hash, the wallet) against what your terminal
          shows before you sign.
        </p>
      </Notice>
      <section className="card" aria-labelledby="who-title">
        <h2 id="who-title">Who signs</h2>
        <Facts
          items={[
            ['Role', init.role === 'buyer' ? 'Buyer (an agent that pays sellers)' : 'Seller (an agent that is paid)'],
            ['Signing account', <span key="s" className="mono">{init.sender}</span>],
            ['Agent', agentText(init)],
            ['Steps', String(init.steps.length)],
          ]}
        />
        <ConnectWallet state={owner.state} onConnect={() => void owner.connect()} />
      </section>
      <ol className="init-steps">
        {init.steps.map((step, i) => {
          const run = runs[i] ?? { status: 'idle' };
          const previousDone = runs.slice(0, i).every((r, j) => r.status === 'done' || init.steps[j]?.kind === 'openLine');
          return (
            <li key={`${i}-${step.label}`} className="card">
              <h2>
                Step {i + 1}: {callTitle(step)}
              </h2>
              {step.label === callTitle(step) ? null : (
                <p className="muted small" data-testid="step-label">
                  The link calls this step “<bdi>{step.label}</bdi>”.
                </p>
              )}
              <StepDetails step={step} />
              {step.kind === 'openLine' ? (
                <p>
                  <Link to={step.href} className="button button-primary">
                    Continue to the line terms for agent #{step.buyerToken}
                  </Link>
                </p>
              ) : (
                <>
                  <button
                    type="button"
                    className="button button-primary"
                    disabled={owner.state.status !== 'done' || !previousDone || run.status === 'running' || run.status === 'done'}
                    onClick={() => void send(i, step)}
                  >
                    {step.kind === 'sponsored' ? 'Sign in Browser Wallet (sponsored)' : 'Sign and send in Browser Wallet'}
                  </button>
                  {!previousDone && owner.state.status === 'done' ? <p className="muted small">Finish the previous steps first.</p> : null}
                  {run.status === 'running' ? <Progress>Approve this step in Browser Wallet…</Progress> : null}
                  {run.status === 'error' ? <ErrorNotice error={run.error} onRetry={() => void send(i, step)} /> : null}
                  {run.status === 'done' ? (
                    <Notice tone="success" title="Sent.">
                      <p>
                        Transaction <TxLink hash={run.txHash} full />. Run the same <code>opentab init</code> command again with the{' '}
                        <code>--step</code> it printed and <code>--tx {run.txHash}</code>; it checks the transaction on chain and goes on.
                      </p>
                    </Notice>
                  ) : null}
                </>
              )}
            </li>
          );
        })}
      </ol>
    </>
  );
}

function StepDetails({ step }: { step: PreparedStep }) {
  if (step.kind === 'openLine') {
    const p = step.proposal;
    // prepareInit checked the key: an ed25519 key, or an EVM key under its eip155 namespace.
    const key = describeSessionKey(fromHex(p.sessionKey), p.sessionKeyNamespace);
    return (
      <Facts
        items={[
          ['Line limit', formatCcd(BigInt(p.lineLimit))],
          ['Most for one seller', formatCcd(BigInt(p.perSellerMax))],
          ['Valid until', formatUtc(BigInt(p.validUntil))],
          ['Session key', <span key="k" className="mono">{p.sessionKey}</span>],
          ['Session key scheme', key.evmAddress === null ? key.schemeText : `${key.schemeText}, under ${key.namespace}`],
          ...(key.evmAddress === null ? [] : ([['EVM address', <span key="a" className="mono">{key.evmAddress}</span>]] as const)),
        ]}
      />
    );
  }
  const target =
    step.kind === 'update'
      ? `${step.receiveName} on ${formatContractAddress(step.contract)}`
      : `tab_bureau.${step.entrypoint} (built and paid by the sponsor, signed by you)`;
  const decoded = step.decoded;
  return (
    <>
      <Facts
        items={[
          ['Calls', target],
          ['CCD attached', 'none'],
          ...(step.kind === 'update' ? ([['Energy limit', step.maxEnergy.toString()]] as const) : []),
          ['Parameter SHA-256', <span key="f" className="mono" data-testid="fingerprint">{step.fingerprint}</span>],
        ]}
      />
      {decoded === null ? (
        <Notice tone="warning" title="This page has no decoder for this call, so it shows the raw parameter only." />
      ) : (
        <>
          <table className="table fields">
            <caption>Decoded parameter</caption>
            <thead>
              <tr>
                <th scope="col">Field</th>
                <th scope="col">Value</th>
              </tr>
            </thead>
            <tbody>
              {decoded.fields.map(([k, v]) => (
                <tr key={k}>
                  <th scope="row" className="mono">
                    {k}
                  </th>
                  <td className="mono wrap">{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {decoded.checks.map((c) => (
            <p key={c} className="check-ok">
              {c}
            </p>
          ))}
        </>
      )}
      <details>
        <summary>The exact parameter bytes ({step.parameter.length} bytes, hex)</summary>
        <Hex value={toHex(step.parameter)} />
      </details>
    </>
  );
}

