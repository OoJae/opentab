/**
 * /verify's "Try to break it" section: the command that dry-runs, on a testnet node, requests the
 * live bureau must refuse, and what its answer shows. Static: the page itself runs none of it.
 */
import { CommandBlock, RepoLink } from './guide.js';

export function TryToBreakItSection() {
  return (
    <section className="card" aria-labelledby="attacks-title">
      <h2 id="attacks-title">Try to break it</h2>
      <p className="small">
        From a terminal, with no wallet, key or checkout, <code>opentab verify attacks</code> sends the live bureau{' '}
        <code>&lt;13064,0&gt;</code> 35 requests: 33 it must refuse (a wrong owner, attestor, expiry, domain, session key, agent,
        parameter or amount; replayed line terms, a replayed agreement and a replayed settlement; a spend over the limit; an early or
        empty default report; an openTab and an openLine while the owner is flagged) and 2 it must accept (the exact amount due, a
        spend within the limit). Each is a dry run on a testnet node against the state of one block: today, or the block of a
        recorded run where the attack matters (a tab Active, a settlement due, an owner flagged). Nothing is signed or sent.
      </p>
      <CommandBlock name="verifyAttacks" />
      <p className="small">
        What it shows: the contract deployed on testnet, not a copy of it, answers each of these requests with the error code{' '}
        <RepoLink path="contracts/tab_bureau/src/errors.rs" /> assigns (or accepts the two controls), and the command exits 1 when any
        answer differs. At a past block the node runs the module the bureau ran then, and the output names it for each block. What it
        does not show: that no other request gets through. The contract's own tests and the{' '}
        <RepoLink path="docs/threat-model.md">threat model</RepoLink> cover more.
      </p>
    </section>
  );
}
