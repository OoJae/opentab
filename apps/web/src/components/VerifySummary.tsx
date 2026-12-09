/**
 * The short summary at the top of /verify: one line for each section below, saying what it checks,
 * and what this page does not check. Static text; the sections themselves do the checking.
 */
import { useServices } from '../services.js';

export function VerifySummary() {
  const services = useServices();
  return (
    <section className="card verify-summary" aria-labelledby="verify-summary-title" data-testid="verify-summary">
      <h2 id="verify-summary-title">At a glance</h2>
      <ul>
        {services.liveRun === null ? null : (
          <li>
            <strong>Watch it live</strong>: Scout pays Meter for about 20 calls while you watch. This browser checks each signed
            receipt, and that Scout’s wallet sent no transaction for them.
          </li>
        )}
        <li>
          <strong>Run records</strong>: each transaction of a recorded testnet run, checked against the indexer and a Concordium node.
        </li>
        <li>
          <strong>The bureau module</strong>: whether the contract runs the module of its verifiable build.
        </li>
        <li>
          <strong>OpenTab’s agents</strong>: registry entries, cards, badges and card signatures, checked with the CLI’s own code.
        </li>
        <li>
          <strong>Try to break it</strong>: one command sends the live contract 35 requests it must refuse or accept, as dry runs,
          each at today’s block or at the block of a recorded run where the state it needs held.
        </li>
      </ul>
      <p className="small">
        Not checked on this page: a seller server’s own refusals, such as a replayed voucher or one over the tab’s limit. The tab-gate’s
        tests in the repository cover those.
      </p>
    </section>
  );
}
