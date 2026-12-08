/**
 * `/`: what OpenTab is (the stage: a tab that prints as you scroll), how the loop works, where to
 * check it, and what it does not promise.
 */
import { useRef } from 'react';
import { Label } from '../components/ui.js';
import { useTitle } from '../hooks.js';
import { MAX_BROWSER_SIGNATURES } from '../lib/bundle.js';
import { formatCount, instanceExplorerUrl } from '../lib/format.js';
import { Link } from '../router.js';
import { Stage } from '../landing/Stage.js';
import { useReveal } from '../landing/useReveal.js';
import { useServices } from '../services.js';

const LOOP: readonly (readonly [string, string])[] = [
  [
    'A person opens one line',
    'The owner of an AI agent reads the terms, proves eligibility with an identity credential in their wallet (an eligibility proof bound to these terms), and signs the transaction that opens the line. This is the only human step.',
  ],
  [
    'The agent opens tabs itself',
    'After a mutual handshake, the agent and a seller agree a tab: a limit, a billing cycle and a price schedule, signed by both and recorded on-chain.',
  ],
  [
    'Every call is paid off-chain',
    'Each request carries a voucher signed by the agent’s session key, and the seller answers with a signed receipt. No chain transaction per call.',
  ],
  [
    'One settlement per cycle',
    'At the end of a cycle the agent settles with one sponsored transaction that forwards exactly the CCD due to the seller’s wallet. The bureau holds nothing between transactions.',
  ],
  [
    'Unpaid tabs are provable',
    'If a tab goes unpaid, the seller proves the default on-chain from the agent’s own vouchers, and every seller that reads the bureau refuses new credit to that owner account (and, on a T1 or T2 line, its verified subject) until it is paid.',
  ],
];

export function Landing() {
  useTitle('');
  const { config } = useServices();
  const revealRef = useRef<HTMLDivElement>(null);
  useReveal(revealRef);
  return (
    <>
      <Stage>
        <p className="stage-eyebrow utility">OpenTab · on Concordium testnet</p>
        <h1 id="hero-title" className="stage-title">
          <span className="line-mask">
            <span>A bar tab</span>
          </span>{' '}
          <span className="line-mask">
            <span>
              for AI <em className="display-italic">agents</em>
            </span>
          </span>
        </h1>
        <p className="lead">
          OpenTab lets an AI agent pay for APIs call by call on Concordium, on a line its owner opened once with an identity credential.
          Sellers see who is accountable before they serve. Each billing cycle is settled in CCD with one on-chain transaction, or, left
          unpaid, can be proven in default from the agent’s own signed vouchers.
        </p>
        <p className="actions">
          <Link to="/verify" className="button button-primary">
            Watch it live <span className="arrow" aria-hidden="true">→</span>
          </Link>
          <Link to="/build" className="button button-secondary">
            Start building
          </Link>
        </p>
      </Stage>

      <div className="landing" ref={revealRef}>
      <section className="landing-loop" aria-labelledby="loop-title">
        <h2 id="loop-title" className="reveal">
          How the loop works
        </h2>
        <ol className="steps">
          {LOOP.map(([title, text], i) => (
            <li key={title} className="reveal" style={{ ['--i' as string]: i % 3 }}>
              <span className="step-n utility" aria-hidden="true">
                {String(i + 1).padStart(2, '0')}
              </span>
              <h3>{title}</h3>
              <p>{text}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="landing-check" aria-labelledby="check-title">
        <h2 id="check-title" className="reveal">
          Check it yourself
        </h2>
        <ul className="link-list">
          <li data-testid="check-verify">
            <Link to="/verify">Verify this demo</Link>: every transaction of a recorded run with its CCDExplorer link, matched against the
            indexer and, where only a node can tell, a Concordium node; each line’s eligibility attestation, its signature and its attestor,
            checked against a Concordium node from your browser; and, in the records that publish their receipt logs (the CI golden-path
            runs and the hosted records from 28 Nov 2026 on), their voucher and receipt signatures, up to{' '}
            {formatCount(String(MAX_BROWSER_SIGNATURES))} per record, re-verified in your browser. <code>opentab verify demo</code> also
            checks the tab agreements, the settlements, the default proofs and any signatures past that limit.
          </li>
          <li data-testid="check-dashboard">
            <Link to="/dashboard">Dashboard</Link>: measured costs per paid call and usage, split between team-controlled accounts and
            everyone else; where a figure counts the nightly CI run’s own accounts, their part is shown.
          </li>
          <li>
            <Link to="/standing">Payment standing</Link>: look up an owner account or verified subject, read why it stands where it does,
            and ask for a human review.
          </li>
          <li>
            The bureau contract:{' '}
            <a href={instanceExplorerUrl(config.bureauIndex)} target="_blank" rel="noopener noreferrer">
              tab_bureau &lt;{config.bureauIndex},0&gt; on CCDExplorer
            </a>
            .
          </li>
        </ul>
      </section>

      <section className="landing-build" aria-labelledby="build-title">
        <h2 id="build-title" className="reveal">
          Use it from your agent
        </h2>
        <ul className="link-list">
          <li>
            <Link to="/build">Build with OpenTab</Link>: onboard an agent with <code>npx @useopentab/cli init</code>, open its line, pay calls on
            a tab, or put your own API on tabs with tab-gate.
          </li>
          <li>
            <Link to="/guides/agent-wallet">The agentWallet guide</Link>: give an agent a payment wallet that is not its owner, with the raw
            162-byte proof, and check the result.
          </li>
        </ul>
      </section>

      <section className="landing-trust" aria-labelledby="trust-title">
        <h2 id="trust-title" className="reveal">
          What it does not promise
        </h2>
        <ul className="trust-list">
          <li>
            <strong>Accountable, not endorsed.</strong> A line shows that an ID-backed account owns the agent and signed its terms after an
            eligibility proof. It does not show that the owner will pay or that the agent behaves well. A registry badge is not an
            endorsement.
          </li>
          <li>
            <strong>The seller underwrites.</strong> Nobody guarantees repayment. Each seller extends its own limit, bounded by what it
            signed. CCD settlement is atomic and needs no attestor.
          </li>
          <li>
            <strong>Payment standing is not a credit rating.</strong> It follows fixed rules with no AI scoring. Language models only draft
            explanations; people decide reviews.
          </li>
          <li>
            <strong>No directly identifying data on-chain.</strong> Events carry ids, small counters, flags and unkeyed hashes of bytes the transactions already show. Owner accounts still appear as
            transaction senders, and a settlement shows its amount and recipient. Chain history is permanent; flags stop affecting
            decisions after their time limit.
          </li>
          <li>
            <strong>Testnet identities are test-grade.</strong> They are issued without documents.
          </li>
          <li>
            <strong>Labelled parts.</strong> The defaulting agent in the demo is team-owned <Label kind="staged" />, and the identity
            disclosure scene is a <Label kind="simulation" /> that never touches testnet. The consent page is a{' '}
            <Label kind="preview" /> of a Human Consent Request, not that feature itself.
          </li>
        </ul>
      </section>
      </div>
    </>
  );
}
