/**
 * `/line/:agent`: line terms and consent (a Human Consent Request preview).
 *
 * The plain-language terms and the hash of their exact LineTermsV1 bytes are on screen before
 * either prompt. Prompt 1 is the V1 eligibility proof in Browser Wallet, bound to the terms hash and
 * the buyer token, attested by the Bureau. Prompt 2 is `openLine`, sponsored, signed in the wallet.
 * Terms come from a `#p=` LineProposalV1 handed over by the CLI or the agent, or from the form.
 *
 * The page offers only the tiers the attestor's `GET /config` lists (T0 only on the hosted
 * deployment), and shows text from the URL only once it is a valid token id.
 */
import { type ExternalKeyId, fromHex, toHex } from '@opentab/codec';
import { type FormEvent, useMemo, useState } from 'react';
import type { AgentDetail, Cis8Key } from '../api/indexer.js';
import type { CredentialType, Tier, VerifierConfig } from '../api/verifier.js';
import { ConnectWallet } from '../components/ConnectWallet.js';
import { TxConfirmation } from '../components/TxConfirmation.js';
import { ErrorNotice, Facts, Hex, Label, Loading, Notice, Progress, TxLink } from '../components/ui.js';
import { useAsync, useTitle } from '../hooks.js';
import { fragmentParam, PayloadError } from '../lib/base64url.js';
import { type Eligibility, openLine, type ProofStage, proveEligibility } from '../lib/consent.js';
import { UserFacingError } from '../lib/errors.js';
import { accountExplorerUrl, ccdInputValue, formatUtc, parseCcd, shortHex } from '../lib/format.js';
import { U64_MAX } from '../lib/schemas.js';
import type { SponsoredSummary } from '../lib/sponsored.js';
import {
  buildLineTerms,
  DEFAULT_TERMS,
  decodeLineProposal,
  describeSessionKey,
  describeTerms,
  keyChoice,
  type LineProposal,
  listedKeyIs,
  listedSessionKey,
  parseKeyChoice,
  sessionKeyId,
  TERMS_TTL_MS,
  type TermsInput,
  termsHashHex,
  termsHex,
  termsProblems,
} from '../lib/terms.js';
import { Link } from '../router.js';
import { useServices } from '../services.js';
import { useOwnerWallet } from '../wallet/useOwnerWallet.js';

type ProposalState = { readonly kind: 'none' } | { readonly kind: 'ok'; readonly proposal: LineProposal } | { readonly kind: 'error'; readonly error: unknown };

function readProposal(hash: string): ProposalState {
  const value = fragmentParam(hash, 'p');
  if (value === null) return { kind: 'none' };
  try {
    return { kind: 'ok', proposal: decodeLineProposal(value) };
  } catch (error) {
    return { kind: 'error', error: error instanceof PayloadError ? error : new PayloadError('the line proposal is unreadable') };
  }
}

function parseToken(agent: string): bigint | null {
  if (!/^(0|[1-9][0-9]{0,19})$/.test(agent)) return null;
  const token = BigInt(agent);
  return token <= U64_MAX ? token : null;
}

/** The terms' deadline passed before the line was opened; the only way on is fresh terms. */
class TermsExpiredError extends UserFacingError {
  constructor() {
    super('These terms expired before the line was opened. Start again to get fresh terms.');
  }
}

/** A u64 from 8 random bytes (little-endian). */
function randomU64(bytes: Uint8Array): bigint {
  let n = 0n;
  for (let i = 7; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i] ?? 0);
  return n;
}

export function LinePage({ agent, hash }: { agent: string; hash: string }) {
  const services = useServices();
  const token = parseToken(agent);
  // Text from the URL reaches the heading and the tab title only as a parsed token id.
  useTitle(token === null ? 'Open a line' : `Line for agent #${token}`);
  const proposal = useMemo(() => readProposal(hash), [hash]);
  const loaded = useAsync(async () => {
    if (token === null) throw new UserFacingError('This is not an agent token id.');
    const [detail, verifierConfig] = await Promise.all([services.indexer.agent(agent), services.verifier.config()]);
    return { detail, verifierConfig };
  }, [agent]);

  return (
    <>
      <h1>{token === null ? 'Open a line' : `Open a line for agent #${token}`}</h1>
      <p className="lead">
        <Label kind="preview" /> A preview of a Human Consent Request. Read the terms, then approve two prompts in Concordium Browser
        Wallet: an eligibility proof bound to these terms, then the transaction that opens the line.
      </p>
      <Notice tone="info">
        <p>OpenTab never asks for your recovery phrase or keys. Every signature happens inside your wallet, after you approve it there.</p>
      </Notice>
      {token === null ? (
        <ErrorNotice error={new UserFacingError('This link does not name a valid agent token id.')} />
      ) : proposal.kind === 'error' ? (
        <ErrorNotice error={proposal.error} />
      ) : loaded.status === 'loading' ? (
        <Loading what="the agent and the attestor settings" />
      ) : loaded.status === 'error' ? (
        <ErrorNotice error={loaded.error} onRetry={loaded.reload} />
      ) : (
        <LineConsent
          token={token}
          agent={loaded.data.detail}
          verifierConfig={loaded.data.verifierConfig}
          proposal={proposal.kind === 'ok' ? proposal.proposal : null}
        />
      )}
    </>
  );
}

/**
 * Active session keys of the agent's owner: ed25519 keys in the OpenTab namespace and EVM keys
 * (secp256k1) under an eip155 namespace.
 */
function sessionKeyCandidates(agent: AgentDetail): Cis8Key[] {
  return agent.keys.filter((k) => listedSessionKey(k) !== null && k.status === 'Active' && k.owner === agent.owner);
}

interface Draft {
  readonly lineLimit: string;
  readonly perSellerMax: string;
  readonly cycleHours: string;
  readonly validDays: string;
  /** The chosen key as `<namespace>/<public key hex>` ({@link keyChoice}), or empty. */
  readonly sessionKey: string;
}

interface Session {
  readonly nonce: bigint;
  readonly startedAt: number;
}

type Step<T, S> =
  | { readonly status: 'idle' }
  | { readonly status: 'running'; readonly stage: S }
  | { readonly status: 'done'; readonly value: T }
  | { readonly status: 'error'; readonly error: unknown };

const PROOF_STAGE_TEXT: Readonly<Record<ProofStage, string>> = {
  request: 'Asking the attestor for a verification request bound to these terms…',
  wallet: 'Approve the proof request in Browser Wallet…',
  verify: 'The attestor is verifying your proof…',
  attest: 'The attestor is checking the chain and signing the consent attestation…',
};

const TIER_TEXT: Readonly<Record<CredentialType, Partial<Record<Tier, string>>>> = {
  individual: {
    0: 'Individual, T0: your payment standing is tied to this account.',
    1: 'Individual, T1: your standing is tied to your identity document. The attestor sees the document number and issuer and keeps only a keyed hash.',
  },
  company: {
    0: 'Company, T0: your payment standing is tied to this account.',
    2: 'Company, T2: your standing is tied to the company registration. The attestor sees the business number and registration authority and keeps only a keyed hash.',
  },
};

function LineConsent({ token, agent, verifierConfig, proposal }: { token: bigint; agent: AgentDetail; verifierConfig: VerifierConfig; proposal: LineProposal | null }) {
  const services = useServices();
  const { wallet, verifier, facilitator } = services;
  const candidates = useMemo(() => sessionKeyCandidates(agent), [agent]);
  const connectionId = useMemo(() => `opentab-web-${toHex(services.randomBytes(16))}`, [services]);
  const newSession = (): Session => ({ nonce: randomU64(services.randomBytes(8)), startedAt: services.now() });
  const [session, setSession] = useState<Session>(newSession);
  const [draft, setDraft] = useState<Draft>(() => ({
    lineLimit: ccdInputValue(DEFAULT_TERMS.lineLimit),
    perSellerMax: ccdInputValue(DEFAULT_TERMS.perSellerMax),
    cycleHours: String(DEFAULT_TERMS.maxCycleMs / 3_600_000n),
    validDays: String(DEFAULT_TERMS.validForMs / 86_400_000n),
    sessionKey: candidates[0] === undefined ? '' : keyChoice(candidates[0].namespace, candidates[0].keyId),
  }));
  // Only what the attestor offers (`GET /config`), and only what the page can describe.
  const tierOptions: [CredentialType, Tier][] = [
    ...verifierConfig.tiers.individual.map((t): [CredentialType, Tier] => ['individual', t]),
    ...verifierConfig.tiers.company.map((t): [CredentialType, Tier] => ['company', t]),
  ].filter(([type, t]) => TIER_TEXT[type][t] !== undefined);
  const noTier = tierOptions.length === 0;
  const proposalTierRefused =
    proposal !== null && (proposal.credentialType !== undefined || proposal.tier !== undefined) && !tierOptions.some(([type, t]) => type === (proposal.credentialType ?? 'individual') && t === (proposal.tier ?? 0));
  const [credential, setCredential] = useState<{ type: CredentialType; tier: Tier }>(() => {
    // The proposal's choice when the attestor offers it, else the first offered option.
    const wanted = tierOptions.find(([type, t]) => type === (proposal?.credentialType ?? 'individual') && t === (proposal?.tier ?? 0));
    const [type, tier] = wanted ?? tierOptions[0] ?? ['individual', 0];
    return { type, tier };
  });
  const owner = useOwnerWallet(wallet, agent.owner, `owns agent #${token}`);
  const [proof, setProof] = useState<Step<Eligibility, ProofStage>>({ status: 'idle' });
  const [opening, setOpening] = useState<Step<{ txHash: string; summary: SponsoredSummary }, 'build' | 'wallet'>>({ status: 'idle' });

  const locked = proof.status !== 'idle' && proof.status !== 'error';
  const expiry = BigInt(session.startedAt + TERMS_TTL_MS);

  // The session key: from the proposal (checked against the indexer) or chosen in the form. It is
  // looked up in CIS-8 by its whole key id: namespace, key type and public key.
  const chosen = useMemo(
    () => (proposal !== null ? { publicKey: fromHex(proposal.sessionKey), namespace: proposal.sessionKeyNamespace } : parseKeyChoice(draft.sessionKey)),
    [proposal, draft.sessionKey],
  );
  const keyId: ExternalKeyId | null = chosen === null ? null : sessionKeyId(chosen.publicKey, chosen.namespace);
  const listed = keyId === null ? undefined : agent.keys.find((k) => listedKeyIs(k, keyId) && k.owner === agent.owner);
  const keyProblem =
    proposal === null && draft.sessionKey === ''
      ? 'The owner of this agent has no active session key, ed25519 in ccdtab:session-v1 or EVM (secp256k1) under eip155. Run `opentab init` first.'
      : listed?.status === 'Revoked'
        ? 'This session key is revoked in CIS-8. Ask for a new link with an active key.'
        : null;

  const input: TermsInput | string = useMemo(() => {
    if (proposal !== null) {
      return {
        bureauIndex: BigInt(services.config.bureauIndex),
        buyerToken: token,
        owner: agent.owner,
        sessionKey: fromHex(proposal.sessionKey),
        sessionKeyNamespace: proposal.sessionKeyNamespace,
        lineLimit: BigInt(proposal.lineLimit),
        perSellerMax: BigInt(proposal.perSellerMax),
        maxCycleMs: BigInt(proposal.maxCycleMs),
        validUntil: BigInt(proposal.validUntil),
        nonce: session.nonce,
        expiry,
      };
    }
    const lineLimit = parseCcd(draft.lineLimit);
    const perSellerMax = parseCcd(draft.perSellerMax);
    const hours = /^[0-9]{1,5}$/.test(draft.cycleHours) ? BigInt(draft.cycleHours) : null;
    const days = /^[0-9]{1,4}$/.test(draft.validDays) ? BigInt(draft.validDays) : null;
    if (lineLimit === null || perSellerMax === null) return 'Enter amounts in CCD with at most 6 decimals.';
    if (hours === null || days === null) return 'Enter whole hours and days.';
    const key = parseKeyChoice(draft.sessionKey);
    if (key === null) return 'Choose a session key.';
    return {
      bureauIndex: BigInt(services.config.bureauIndex),
      buyerToken: token,
      owner: agent.owner,
      sessionKey: key.publicKey,
      sessionKeyNamespace: key.namespace,
      lineLimit,
      perSellerMax,
      maxCycleMs: hours * 3_600_000n,
      validUntil: BigInt(session.startedAt) + days * 86_400_000n,
      nonce: session.nonce,
      expiry,
    };
  }, [proposal, draft, session, services.config.bureauIndex, token, agent.owner, expiry]);

  const problems = typeof input === 'string' ? [input] : termsProblems(input, session.startedAt);
  const terms = typeof input !== 'string' && problems.length === 0 ? buildLineTerms(input) : null;
  const hashHex = terms === null ? null : termsHashHex(terms);

  const startOver = (): void => {
    setSession(newSession());
    setProof({ status: 'idle' });
    setOpening({ status: 'idle' });
  };
  const expired = (): boolean => services.now() >= session.startedAt + TERMS_TTL_MS;

  const prove = async (): Promise<void> => {
    if (terms === null || owner.state.status !== 'done') return;
    if (expired()) {
      setProof({ status: 'error', error: new TermsExpiredError() });
      return;
    }
    setOpening({ status: 'idle' });
    setProof({ status: 'running', stage: 'request' });
    try {
      const value = await proveEligibility(
        { verifier, wallet },
        {
          terms,
          credentialType: credential.type,
          tier: credential.tier,
          connectionId,
          verifierConfig,
          nowMs: services.now,
          onStage: (stage) => setProof({ status: 'running', stage }),
        },
      );
      setProof({ status: 'done', value });
    } catch (error) {
      setProof({ status: 'error', error });
    }
  };

  const open = async (): Promise<void> => {
    if (terms === null || proof.status !== 'done' || owner.state.status !== 'done' || typeof input === 'string') return;
    if (expired()) {
      setOpening({ status: 'error', error: new TermsExpiredError() });
      return;
    }
    setOpening({ status: 'running', stage: 'build' });
    try {
      const value = await openLine(
        { facilitator, wallet },
        {
          terms,
          sessionKey: sessionKeyId(input.sessionKey, input.sessionKeyNamespace),
          eligibility: proof.value,
          sender: owner.state.account,
          nowMs: services.now(),
          onBuilt: () => setOpening({ status: 'running', stage: 'wallet' }),
        },
      );
      setOpening({ status: 'done', value });
    } catch (error) {
      setOpening({ status: 'error', error });
    }
  };

  const agentBlocked = agent.status !== 'Active';
  const canProve = terms !== null && keyProblem === null && !agentBlocked && !noTier && owner.state.status === 'done' && proof.status !== 'running' && opening.status !== 'done';

  return (
    <>
      <section aria-labelledby="agent-title" className="card">
        <h2 id="agent-title">The agent</h2>
        <Facts
          items={[
            ['Token', <span key="t">#{agent.token}</span>],
            [
              'Owner',
              <a key="o" className="mono" href={accountExplorerUrl(agent.owner)} target="_blank" rel="noopener noreferrer">
                {agent.owner}
              </a>,
            ],
            ['Status', agent.status],
            ['Registry badge', agent.badge === null ? 'not checked yet' : agent.badge.valid ? 'checks pass (accountable, not endorsed)' : 'checks fail'],
            ...(agent.ours ? ([['Operator', <Label key="l" kind="ours" />]] as const) : []),
          ]}
        />
        {agentBlocked ? <ErrorNotice error={new UserFacingError('This agent is revoked in the registry, so no line can be opened for it.')} /> : null}
      </section>

      <section aria-labelledby="terms-title" className="card">
        <h2 id="terms-title">The terms</h2>
        {proposal !== null ? (
          <p className="muted">These terms came with the link you opened (from your CLI or your agent). To change them, ask for a new link.</p>
        ) : (
          <TermsForm draft={draft} candidates={candidates} disabled={locked} onChange={setDraft} />
        )}
        {keyId !== null ? <SessionKeyFacts keyId={keyId} /> : null}
        {keyProblem !== null ? <ErrorNotice error={new UserFacingError(keyProblem)} /> : null}
        {keyProblem === null && listed === undefined ? (
          <Notice tone="warning" title="The indexer does not list this session key for the owner yet.">
            <p>The bureau checks the key on chain when the line opens; the transaction fails if the key is not registered to the owner.</p>
          </Notice>
        ) : null}
        {problems.length > 0 ? (
          <Notice tone="warning" title="These terms cannot be used yet.">
            <ul>
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </Notice>
        ) : null}
        {terms !== null && hashHex !== null && typeof input !== 'string' ? (
          <>
            <dl className="clauses">
              {describeTerms(terms, input.sessionKey, input.sessionKeyNamespace).map((c) => (
                <div key={c.title} className="clause">
                  <dt>{c.title}</dt>
                  <dd>{c.text}</dd>
                </div>
              ))}
            </dl>
            <div className="terms-hash">
              <p>
                <strong>Terms hash</strong> (SHA-256 of the exact LineTermsV1 bytes). The eligibility proof is bound to this value:
              </p>
              <Hex value={hashHex} testId="terms-hash" />
            </div>
            <details>
              <summary>The exact bytes (LineTermsV1, hex)</summary>
              <Hex value={termsHex(terms)} testId="terms-bytes" />
            </details>
          </>
        ) : null}
      </section>

      <section aria-labelledby="step1-title" className="card">
        <h2 id="step1-title">Prompt 1 of 2: prove eligibility</h2>
        <ConnectWallet state={owner.state} onConnect={() => void owner.connect()} disabled={locked} />
        {noTier ? <ErrorNotice error={new UserFacingError('The attestor offers no proof this page can ask for, so no line can be opened here now.')} /> : null}
        {proposalTierRefused && !noTier ? (
          <Notice tone="info" title="The link asked for a proof the attestor does not offer.">
            <p>Choose one of the proofs below; the terms stay the same.</p>
          </Notice>
        ) : null}
        <fieldset className="tiers" disabled={locked}>
          <legend>What to prove</legend>
          {tierOptions.map(([type, t]) => (
            <label key={`${type}-${t}`} className="radio">
              <input
                type="radio"
                name="tier"
                checked={credential.type === type && credential.tier === t}
                onChange={() => setCredential({ type, tier: t })}
              />
              <span>{TIER_TEXT[type][t]}</span>
            </label>
          ))}
        </fieldset>
        <p className="muted" data-testid="proof-account-hint">
          When Browser Wallet asks which account to prove with, choose <span className="mono">{shortHex(agent.owner, 6)}</span>, the agent’s owner:
          the attestor accepts a proof only from a credential on that account.
        </p>
        <button type="button" className="button button-primary" disabled={!canProve || locked} onClick={() => void prove()}>
          Prove eligibility in Browser Wallet
        </button>
        {proof.status === 'running' ? <Progress>{PROOF_STAGE_TEXT[proof.stage]}</Progress> : null}
        {proof.status === 'error' ? <StepError error={proof.error} onRetry={() => void prove()} onStartOver={startOver} /> : null}
        {proof.status === 'done' ? (
          <Notice tone="success" title={`Eligibility attested (tier T${credential.tier}).`}>
            <Facts
              items={[
                ['Attestor key', <span key="k" className="mono">{shortHex(toHex(proof.value.attestorKey))}</span>],
                ['Valid until', formatUtc(proof.value.attestation.validUntil)],
                ['Request anchor', <TxLink key="vra" hash={proof.value.vraTx} />],
                ['Audit anchor', <TxLink key="vaa" hash={proof.value.vaaTx} />],
              ]}
            />
            {proof.value.ci ? (
              <p data-testid="ci-attestor-notice">
                <Label kind="ci" /> Signed by the flagged CI attestor: this line and its tabs, settlements and defaults are left out of the
                dashboard’s line, tab, settlement and default figures.
              </p>
            ) : null}
          </Notice>
        ) : null}
        {locked && opening.status !== 'done' ? (
          <button type="button" className="button button-ghost" onClick={startOver} disabled={proof.status === 'running' || opening.status === 'running'}>
            Change the terms and start again
          </button>
        ) : null}
      </section>

      <section aria-labelledby="step2-title" className="card">
        <h2 id="step2-title">Prompt 2 of 2: open the line</h2>
        <p className="muted">
          The sponsor pays the transaction fee; you sign the transaction in your wallet. No CCD leaves your account.
        </p>
        <button
          type="button"
          className="button button-primary"
          disabled={proof.status !== 'done' || opening.status === 'running' || opening.status === 'done'}
          onClick={() => void open()}
        >
          Open the line in Browser Wallet
        </button>
        {opening.status === 'running' ? (
          <Progress>{opening.stage === 'build' ? 'Preparing the sponsored transaction…' : 'Approve the transaction in Browser Wallet…'}</Progress>
        ) : null}
        {opening.status === 'error' ? <StepError error={opening.error} onRetry={() => void open()} onStartOver={startOver} /> : null}
        {opening.status === 'done' ? (
          <>
            <Notice tone="success" title="Transaction sent.">
              <p>
                Transaction <TxLink hash={opening.value.txHash} full />, sponsored by <span className="mono">{shortHex(opening.value.summary.sponsor)}</span>.
              </p>
            </Notice>
            <TxConfirmation
              hash={opening.value.txHash}
              expectKind="LineOpened"
              describe={(data) => {
                const id = data['lineId'] ?? data['line_id'] ?? null;
                return id === null ? 'The line is open.' : `Line #${id} is open.`;
              }}
              more={(data) => {
                const id = data['lineId'] ?? null;
                return id === null || !/^(0|[1-9][0-9]{0,19})$/.test(id) ? null : (
                  <p>
                    Its tabs and settlements will be on its <Link to={`/statement/${id}`}>statement</Link>.
                  </p>
                );
              }}
            />
          </>
        ) : null}
      </section>
    </>
  );
}

/** A failed step: expired terms can only start over; anything else can be retried. */
function StepError({ error, onRetry, onStartOver }: { error: unknown; onRetry: () => void; onStartOver: () => void }) {
  return error instanceof TermsExpiredError ? (
    <ErrorNotice error={error} onRetry={onStartOver} retryLabel="Start again" />
  ) : (
    <ErrorNotice error={error} onRetry={onRetry} />
  );
}

/** Which key signs for the agent: its scheme in plain words, its namespace, and an EVM key's address. */
function SessionKeyFacts({ keyId }: { keyId: ExternalKeyId }) {
  const key = describeSessionKey(keyId.publicKey, keyId.namespace);
  return (
    <div data-testid="session-key-facts">
      <Facts
        items={[
          ['Session key scheme', key.schemeText],
          ['CIS-8 namespace', <span key="n" className="mono">{key.namespace}</span>],
          ...(key.evmAddress === null ? [] : ([['EVM address', <span key="a" className="mono">{key.evmAddress}</span>]] as const)),
          ['Session public key', <span key="k" className="mono">{key.publicKeyHex}</span>],
        ]}
      />
    </div>
  );
}

function TermsForm({ draft, candidates, disabled, onChange }: { draft: Draft; candidates: readonly Cis8Key[]; disabled: boolean; onChange: (d: Draft) => void }) {
  const set = (field: keyof Draft) => (e: FormEvent<HTMLInputElement | HTMLSelectElement>) => onChange({ ...draft, [field]: e.currentTarget.value });
  return (
    <form className="terms-form" onSubmit={(e) => e.preventDefault()}>
      <fieldset disabled={disabled}>
        <legend>Set the terms</legend>
        <div className="field">
          <label htmlFor="line-limit">Line limit (CCD)</label>
          <input id="line-limit" inputMode="decimal" value={draft.lineLimit} onChange={set('lineLimit')} />
        </div>
        <div className="field">
          <label htmlFor="per-seller">Most for one seller (CCD)</label>
          <input id="per-seller" inputMode="decimal" value={draft.perSellerMax} onChange={set('perSellerMax')} />
        </div>
        <div className="field">
          <label htmlFor="cycle-hours">Longest billing cycle (hours)</label>
          <input id="cycle-hours" inputMode="numeric" value={draft.cycleHours} onChange={set('cycleHours')} />
        </div>
        <div className="field">
          <label htmlFor="valid-days">Line valid for (days)</label>
          <input id="valid-days" inputMode="numeric" value={draft.validDays} onChange={set('validDays')} />
        </div>
        <div className="field">
          <label htmlFor="session-key">Session key</label>
          <select id="session-key" value={draft.sessionKey} onChange={set('sessionKey')}>
            {candidates.length === 0 ? <option value="">No active session key</option> : null}
            {candidates.map((k) => (
              <option key={keyChoice(k.namespace, k.keyId)} value={keyChoice(k.namespace, k.keyId)}>
                {keyOptionText(k)}
              </option>
            ))}
          </select>
        </div>
      </fieldset>
    </form>
  );
}

/** A key in the form's list: an ed25519 key by its public key, an EVM key by its address and chain. */
function keyOptionText(k: Cis8Key): string {
  const key = listedSessionKey(k);
  const registered = `registered ${formatUtc(k.registeredAt)}`;
  if (key === null || key.publicKey.length === 32) return `${shortHex(k.keyId, 10)} (${registered})`;
  return `EVM ${describeSessionKey(key.publicKey, key.namespace).evmAddress ?? ''} on ${k.namespace} (${registered})`;
}
