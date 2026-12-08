// @vitest-environment jsdom
/**
 * The landing's stage (the tab that prints), the brand page, and page changes through the View
 * Transitions API. jsdom has no WebGL, so the stage draws its HTML tab, as browsers without WebGL do.
 */
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveLatest } from '../src/api/liveRun.js';
import { ccd, EXAMPLE_RECEIPT, receiptFromLatest, shortRequest } from '../src/landing/receipt.js';
import { fakeServices } from './fakes.js';
import { FakeLiveRun, latestOn, runEvents } from './liveCalls.js';
import { renderAt } from './render.js';

const finishedRun: LiveLatest = {
  ...latestOn,
  run: {
    id: '20261207T205705Z-539f70',
    events: '/v1/live-run/20261207T205705Z-539f70/events',
    state: 'done',
    start: {
      runId: '20261207T205705Z-539f70',
      seller: 'meter',
      sellerToken: '1494',
      tabId: '33',
      calls: 20,
      maxPricePerCallMicroCcd: '5000',
      request: 'GET /v1/agents/1492',
      startedAt: '2026-12-07T20:57:05.000Z',
    },
    summary: {
      runId: '20261207T205705Z-539f70',
      outcome: 'done',
      tabId: '33',
      calls: 20,
      receipted: 20,
      failed: 0,
      chargedMicroCcd: '100000',
      durationMs: 7003,
      finishedAt: '2026-12-07T20:57:12.353Z',
    },
  },
};

describe('the tab the landing prints', () => {
  it('formats CCD with at least three decimals', () => {
    expect(ccd(5000n)).toBe('0.005');
    expect(ccd(100000n)).toBe('0.100');
    expect(ccd(1234567n)).toBe('1.234567');
    expect(ccd(0n)).toBe('0.000');
  });

  it('takes the figures of Scout’s latest finished run, or the labelled example', () => {
    expect(receiptFromLatest(finishedRun)).toEqual({
      tabId: '33',
      seller: 'meter',
      request: 'GET /v1/agents/1492',
      calls: 20,
      priceMicroCcd: 5000n,
      runDate: '2026-12-07',
      source: 'live',
    });
    expect(receiptFromLatest(latestOn)).toBe(EXAMPLE_RECEIPT);
    expect(receiptFromLatest(null)).toBe(EXAMPLE_RECEIPT);
    expect(shortRequest('GET /v1/agents/1492/a/very/long/path')).toHaveLength(22);
  });

  it('draws the HTML tab without WebGL, with example figures labelled as such', async () => {
    renderAt('/', fakeServices());
    await screen.findByRole('heading', { level: 1, name: 'A bar tab for AI agents' });
    const tab = document.querySelector('.paper-tab');
    expect(tab).not.toBeNull();
    expect(tab?.querySelectorAll('.paper-tab-lines li')).toHaveLength(20);
    expect(document.querySelector('canvas')).toBeNull();
    expect(screen.getByText('Example figures, in the shape of a live run')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Watch it live' }).getAttribute('href')).toBe('/verify');
    expect(screen.getByRole('link', { name: 'Start building' }).getAttribute('href')).toBe('/build');
  });

  it('prints the figures of Scout’s last run when this deployment has live runs', async () => {
    const live = new FakeLiveRun(runEvents([]));
    live.latestAnswer = finishedRun;
    renderAt('/', fakeServices({ liveRun: live }));
    await screen.findByText('Figures from Scout’s live run of 2026-12-07 on tab 33');
    expect(live.requests).toEqual(['latest']);
    expect(document.querySelector('.paper-tab-head')?.textContent).toContain('OPENTAB · TAB 33');
  });
});

describe('/brand', () => {
  it('shows the marks, palette, type, stamp and files', async () => {
    renderAt('/brand', fakeServices());
    await screen.findByRole('heading', { level: 1, name: 'The OpenTab brand' });
    expect(document.title).toBe('Brand · OpenTab');
    for (const name of ['Marks', 'Palette', 'Type', 'The stamp', 'Motion', 'Files']) screen.getByRole('heading', { level: 2, name });
    expect(screen.getByRole('link', { name: 'Link preview image (PNG, 1200 × 630)' }).getAttribute('href')).toBe('/brand/og-image.png');
    fireEvent.click(screen.getByRole('button', { name: 'Stamp it again' }));
    expect(document.querySelector('.stamp-demo .settled-stamp')).not.toBeNull();
  });

  it('is linked from the footer of every page', async () => {
    renderAt('/dashboard', fakeServices());
    expect((await screen.findByRole('link', { name: 'Brand and assets' })).getAttribute('href')).toBe('/brand');
  });
});

describe('page changes', () => {
  afterEach(() => {
    delete (document as { startViewTransition?: unknown }).startViewTransition;
  });

  it('go through a view transition where the browser has one', async () => {
    const start = vi.fn((update: () => void) => {
      update();
      return {};
    });
    (document as { startViewTransition?: unknown }).startViewTransition = start;
    renderAt('/', fakeServices());
    await screen.findByRole('heading', { level: 1, name: 'A bar tab for AI agents' });
    fireEvent.click(screen.getAllByRole('link', { name: 'Verify' })[0]!);
    await screen.findByRole('heading', { level: 1, name: 'Verify this demo' });
    expect(start).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/verify');
  });

  it('fold the navigation behind a Menu button that closes on a page change', async () => {
    renderAt('/', fakeServices());
    const menu = await screen.findByRole('button', { name: 'Menu' });
    expect(menu.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(menu);
    expect(screen.getByRole('button', { name: 'Close' }).getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById('main-nav')?.dataset['open']).toBe('true');
    fireEvent.click(screen.getAllByRole('link', { name: 'Sellers' })[0]!);
    await waitFor(() => expect(document.getElementById('main-nav')?.dataset['open']).toBe('false'));
  });
});
