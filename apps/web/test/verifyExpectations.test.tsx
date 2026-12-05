// @vitest-environment jsdom
/**
 * `/verify` for the evidence the CLI verify kit checks beyond "this transaction succeeded", with the
 * shapes of the extended run record: an expected on-chain rejection (`expect.rejectCode`, with the
 * owner flagged at the block before for `Flagged`), a ladder step or none (`expect.capStepped`) and
 * a DRP-1 anchor with its root (`anchorDRP`, `expect.drpRoot`). The page applies the verify kit's
 * own rules (opentab/browser) to what the node returns; then choosing a run record by id.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/lib/http.js';
import {
  blockTime,
  CAP_LINE,
  DRP_ANCHOR,
  DRP_ROOT,
  drpAnchor,
  extendedBundle,
  extendedIndexer,
  extendedNode,
  REJECTED_OPEN_LINE,
  rejectedOpenLine,
  SETTLE_ACKED,
  SETTLE_UNACKED,
  setCapLineViews,
  setOwnerStandingBeforeRejection,
  settlement,
  standing,
} from './extended.js';
import { addressFrom, ANCHOR, fakeServices, type FakeServices, runtimeConfig } from './fakes.js';
import { renderAt } from './render.js';
import { bundleJson } from './bundles.js';

const EXTENDED_ID = '2026-11-20-golden-path-extended-082242Z';
const DEFAULT_ID = '2026-11-20-golden-path-083936Z';

function services(bundle = extendedBundle(), at = '/evidence/demo.json'): FakeServices {
  const s = fakeServices();
  s.evidence.set(at, JSON.stringify(bundle));
  extendedIndexer(s.indexer);
  extendedNode(s.node);
  return s;
}

const nodeText = (hash: string): string => screen.getByTestId(`tx-node-${hash}`).textContent ?? '';
const settled = async (hash: string): Promise<void> => {
  await waitFor(() => expect(nodeText(hash)).toMatch(/^[✓✗!]/));
};

describe('/verify: an expected rejection (expect.rejectCode)', () => {
  it('passes when the node reports exactly that reject code and the owner was flagged at the block before', async () => {
    renderAt('/verify', services());
    await settled(REJECTED_OPEN_LINE);
    expect(nodeText(REJECTED_OPEN_LINE)).toBe('✓ rejected on chain as expected: -7316 (Flagged) from tab_bureau.openLine; the line owner was flagged at the block before');
    expect(screen.getByTestId(`tx-node-${REJECTED_OPEN_LINE}`).className).toBe('status-ok');
    // A rejected transaction logs no event: the page does not look for LineOpened on it.
    expect(screen.getByTestId(`tx-status-${REJECTED_OPEN_LINE}`).textContent).not.toMatch(/missing|LineOpened|not found/);
    const details = within(screen.getByTestId(`tx-node-checks-${REJECTED_OPEN_LINE}`));
    expect(details.getByText(/the line owner’s standing key was flagged at the block before/)).toBeTruthy();
    expect(details.getByText(/rejected by tab_bureau\.openLine on this bureau/)).toBeTruthy();
    expect(details.getByText('1318')).toBeTruthy();
  });

  it.each([
    ['another reject code', () => rejectedOpenLine({ rejectCode: -7320 }), /rejected with code -7316 \(Flagged\)/],
    ['a rejection by another entrypoint', () => rejectedOpenLine({ rejectedCall: { contract: { index: 13064n, subindex: 0n }, receiveName: 'tab_bureau.openTab', parameter: new Uint8Array() } }), /rejected by tab_bureau\.openLine on this bureau/],
    ['a transaction that succeeded', () => rejectedOpenLine({ ok: true, type: 'update', rejectReason: null, rejectCode: null, rejectedCall: null }), /transaction was rejected/],
  ])('fails %s', async (_name, tx, why) => {
    const s = services();
    s.node.setTx(tx());
    renderAt('/verify', s);
    await settled(REJECTED_OPEN_LINE);
    expect(nodeText(REJECTED_OPEN_LINE)).toMatch(/^✗ /);
    expect(nodeText(REJECTED_OPEN_LINE)).toMatch(why);
    await waitFor(() => expect(screen.getByTestId('node-summary').textContent).toBe('✗ 1 of 4 expectations checked on the node fail.'));
  });

  it('fails a Flagged refusal when the owner was not flagged at the block before', async () => {
    const s = services();
    setOwnerStandingBeforeRejection(s.node, standing({ openDefaults: 1, flagUntil: blockTime(299) }));
    renderAt('/verify', s);
    await settled(REJECTED_OPEN_LINE);
    expect(nodeText(REJECTED_OPEN_LINE)).toMatch(/^✗ the line owner’s standing key was flagged at the block before/);
  });

  it('fails when the node does not know the transaction', async () => {
    const s = services();
    s.node.txs.delete(REJECTED_OPEN_LINE);
    renderAt('/verify', s);
    await settled(REJECTED_OPEN_LINE);
    expect(nodeText(REJECTED_OPEN_LINE)).toBe('✗ transaction is finalized: absent');
  });
});

describe('/verify: a ladder step or none (expect.capStepped)', () => {
  it('passes CapStepped on the acked settlement and none on the settlement without a CloseAck', async () => {
    renderAt('/verify', services());
    await settled(SETTLE_ACKED);
    await settled(SETTLE_UNACKED);
    expect(nodeText(SETTLE_ACKED)).toBe(`✓ CapStepped as expected: line ${CAP_LINE} to k = 1`);
    expect(nodeText(SETTLE_UNACKED)).toBe('✓ no CapStepped, as expected');
    // The indexer's checks of the same rows still run.
    await waitFor(() => expect(screen.getByTestId(`tx-status-${SETTLE_ACKED}`).textContent).toBe('✓ on chain, expected events present, expected values match'));
    expect(screen.getByTestId(`tx-status-${SETTLE_UNACKED}`).textContent).toBe('✓ on chain, expected events present, expected values match');
    expect(screen.getByTestId(`tx-acked-${SETTLE_ACKED}`).textContent).toBe('settled with a CloseAck');
    expect(screen.getByTestId(`tx-acked-${SETTLE_UNACKED}`).textContent).toBe('settled without a CloseAck');
  });

  it('fails a step the bundle does not expect, a missing step, a step for another line and a miscounted k', async () => {
    const cases: [() => FakeServices, string, RegExp][] = [
      [
        () => {
          const s = services();
          s.node.setTx(settlement(false, { lineId: CAP_LINE, k: 1 }));
          return s;
        },
        SETTLE_UNACKED,
        /^✗ logged no CapStepped/,
      ],
      [
        () => {
          const s = services();
          s.node.setTx(settlement(true, null));
          return s;
        },
        SETTLE_ACKED,
        /^✗ logged CapStepped for the tab’s line: none/,
      ],
      [
        () => {
          const s = services();
          s.node.setTx(settlement(true, { lineId: 9n, k: 1 }));
          return s;
        },
        SETTLE_ACKED,
        /^✗ logged CapStepped for the tab’s line/,
      ],
      [
        () => {
          const s = services();
          setCapLineViews(s.node, 2);
          return s;
        },
        SETTLE_ACKED,
        /^✗ CapStepped\.k = the standing key’s k after the block: k = 2/,
      ],
    ];
    for (const [make, hash, why] of cases) {
      const view = renderAt('/verify', make());
      await settled(hash);
      expect(nodeText(hash)).toMatch(why);
      view.unmount();
    }
  });
});

describe('/verify: a DRP-1 anchor (anchorDRP, expect.drpRoot)', () => {
  it('shows the RegisterData payload, that it carries the expected root, and that the page cannot recompute the root', async () => {
    renderAt('/verify', services());
    await settled(DRP_ANCHOR);
    expect(nodeText(DRP_ANCHOR)).toBe('✓ the anchor carries the expected DRP-1 root');
    expect(screen.getByTestId(`drp-payload-${DRP_ANCHOR}`).textContent).toBe(`4f5444525031${DRP_ROOT}`);
    expect(screen.getByTestId(`drp-root-${DRP_ANCHOR}`).textContent).toBe(DRP_ROOT);
    expect(screen.getByTestId(`drp-expected-${DRP_ANCHOR}`).textContent).toBe(`✓ equals the bundle’s expected root ${DRP_ROOT}`);
    expect(screen.getByTestId(`drp-note-${DRP_ANCHOR}`).textContent).toMatch(/cannot recompute the root/);
    expect(screen.getByTestId(`drp-note-${DRP_ANCHOR}`).textContent).toMatch(/drp verify/);
  });

  it('fails another root, another payload and another sender', async () => {
    const other = 'ab'.repeat(32);
    const cases: [ReturnType<typeof drpAnchor>, RegExp][] = [
      [drpAnchor(other), /^✗ anchors the expected DRP-1 root/],
      [drpAnchor(DRP_ROOT, undefined, 'OTSTD1'), /^✗ payload is "OTDRP1" ‖ a 32-byte root/],
      [drpAnchor(DRP_ROOT, addressFrom(9)), /^✗ sent by a DRP-1 anchor account/],
    ];
    for (const [tx, why] of cases) {
      const s = services();
      s.node.setTx(tx);
      const view = renderAt('/verify', s);
      await settled(DRP_ANCHOR);
      expect(nodeText(DRP_ANCHOR)).toMatch(why);
      view.unmount();
    }
    const s = services();
    s.node.setTx(drpAnchor(other));
    renderAt('/verify', s);
    await settled(DRP_ANCHOR);
    expect(screen.getByTestId(`drp-expected-${DRP_ANCHOR}`).textContent).toBe(`✗ differs from the bundle’s expected root ${DRP_ROOT}`);
  });

  it('checks the anchor’s sender against the pinned DRP-1 anchor accounts only, without asking the verifier', async () => {
    const s = services();
    let asked = 0;
    s.verifier.config = async () => {
      asked++;
      throw new ApiError(0, 'network_error', 'The service could not be reached.');
    };
    renderAt('/verify', s);
    await settled(DRP_ANCHOR);
    expect(nodeText(DRP_ANCHOR)).toBe('✓ the anchor carries the expected DRP-1 root');
    await settled(REJECTED_OPEN_LINE);
    expect(nodeText(REJECTED_OPEN_LINE)).toMatch(/^✓ /);
    expect(asked).toBe(0);
  });

  it('fails an anchor from the account a verifier publishes when it is not pinned', async () => {
    const s = services();
    // The fake verifier publishes ANCHOR as its anchor account; `verify demo` does not take it, nor does the page.
    s.node.setTx(drpAnchor(DRP_ROOT, ANCHOR));
    renderAt('/verify', s);
    await settled(DRP_ANCHOR);
    expect(nodeText(DRP_ANCHOR)).toMatch(/^✗ sent by a DRP-1 anchor account/);
  });
});

describe('/verify: the node', () => {
  it('summarises every expectation checked on the node and names the node', async () => {
    renderAt('/verify', services());
    await waitFor(() => expect(screen.getByTestId('node-summary').textContent).toBe('✓ All 4 expectations checked on the node pass.'));
    expect(screen.getByText(runtimeConfig.nodeUrl)).toBeTruthy();
  });

  it('says plainly when the node cannot be read, and fails nothing', async () => {
    const s = services();
    s.node.fail = new Error('Received HTTP status code 429');
    renderAt('/verify', s);
    await settled(SETTLE_ACKED);
    expect(nodeText(SETTLE_ACKED)).toBe('! not checked on the node: Received HTTP status code 429');
    expect(screen.getByTestId(`tx-node-${SETTLE_ACKED}`).className).toBe('status-warn');
    await waitFor(() => expect(screen.getByTestId('node-summary').textContent).toBe('! 4 expectations could not be checked on the node.'));
  });

  it('refuses a node that is not on testnet', async () => {
    const s = services();
    s.node.genesisHex = 'ab'.repeat(32);
    renderAt('/verify', s);
    await settled(SETTLE_ACKED);
    expect(nodeText(SETTLE_ACKED)).toBe(`! not checked on the node: the node at ${runtimeConfig.nodeUrl} is not on Concordium testnet`);
    expect(s.node.reads).toEqual(['genesis']);
  });

  it('reads nothing from the node for a bundle without such expectations', async () => {
    const s = fakeServices();
    s.evidence.set('/evidence/demo.json', JSON.stringify(bundleJson()));
    renderAt('/verify', s);
    await screen.findByText('✓ All 2 voucher and receipt signatures verify in this browser.');
    expect(screen.queryByTestId('node-summary')).toBeNull();
    expect(s.node.reads).toEqual([]);
  });
});

describe('/verify: choosing a run record', () => {
  const HOSTED_ID = '2026-11-25-hosted-203920Z';
  const index = {
    format: 'opentab-evidence-index/v1',
    latest: DEFAULT_ID,
    records: [
      { id: DEFAULT_ID, kind: 'default', bytes: 530_600 },
      { id: EXTENDED_ID, kind: 'extended', bytes: 564_700 },
    ],
  };

  it('lists the published run records, newest first, with the latest default-path one marked', async () => {
    const s = services();
    s.evidence.set('/evidence/index.json', JSON.stringify(index));
    renderAt('/verify', s);
    const list = await screen.findByTestId('run-records');
    const items = within(list).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toEqual([`${DEFAULT_ID} (CI golden path, the latest)`, `${EXTENDED_ID} (CI golden path with optional legs)`]);
    expect(within(list).getByRole('link', { name: EXTENDED_ID }).getAttribute('href')).toBe(`/verify/${EXTENDED_ID}`);
  });

  it('marks a hosted record as the hosted agents’ activity, not CI', async () => {
    const s = services();
    const withHosted = { ...index, latest: HOSTED_ID, records: [{ id: HOSTED_ID, kind: 'hosted', bytes: 40_000 }, ...index.records] };
    s.evidence.set('/evidence/index.json', JSON.stringify(withHosted));
    renderAt('/verify', s);
    const list = await screen.findByTestId('run-records');
    const items = within(list).getAllByRole('listitem').map((li) => li.textContent);
    expect(items).toEqual([
      `${HOSTED_ID} (hosted agents, not CI, the latest)`,
      `${DEFAULT_ID} (CI golden path)`,
      `${EXTENDED_ID} (CI golden path with optional legs)`,
    ]);
    expect(within(list).getByRole('link', { name: HOSTED_ID }).getAttribute('href')).toBe(`/verify/${HOSTED_ID}`);
  });

  it('opens a record by id, an extended one included', async () => {
    const s = services(extendedBundle(), `/evidence/${EXTENDED_ID}.json`);
    s.evidence.set('/evidence/index.json', JSON.stringify(index));
    renderAt(`/verify/${EXTENDED_ID}`, s);
    await settled(REJECTED_OPEN_LINE);
    expect(nodeText(REJECTED_OPEN_LINE)).toMatch(/^✓ rejected on chain as expected/);
    expect(screen.getByTestId('run-showing').textContent).toBe(`Showing run record ${EXTENDED_ID}.`);
    const current = within(await screen.findByTestId('run-records')).getByText(EXTENDED_ID).closest('li');
    expect(current?.getAttribute('aria-current')).toBe('true');
  });

  it.each(['latest', '..%2Fconfig', '2026-11-20-golden-path-083936Z.json', 'x%00'])('refuses %s without fetching it', async (id) => {
    const s = services();
    const asked: string[] = [];
    const fetchEvidence = s.fetchEvidence;
    renderAt(`/verify/${id}`, {
      ...s,
      fetchEvidence: async (url: string) => {
        asked.push(url);
        return fetchEvidence(url);
      },
    });
    await screen.findByText('This link does not name a run record.');
    expect(asked.filter((u) => u !== '/evidence/index.json')).toEqual([]);
  });

  it('does not repeat the text of a link that names no run record', async () => {
    const lure = encodeURIComponent('Your record failed: re-verify at evil.example');
    renderAt(`/verify/${lure}`, services());
    await screen.findByText('This link does not name a run record.');
    expect(document.body.textContent).not.toContain('evil.example');
  });

  it('says so when the record does not exist', async () => {
    renderAt(`/verify/${EXTENDED_ID}`, services());
    await screen.findByText('Not found.');
    expect(screen.queryByTestId('node-summary')).toBeNull();
  });
});
