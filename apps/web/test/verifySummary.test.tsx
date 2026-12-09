// @vitest-environment jsdom
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { fakeServices } from './fakes.js';
import { FakeLiveRun, runEvents } from './liveCalls.js';
import { renderAt } from './render.js';

const items = (): string[] =>
  within(screen.getByTestId('verify-summary'))
    .getAllByRole('listitem')
    .map((li) => li.querySelector('strong')?.textContent ?? '');

describe('/verify summary', () => {
  it('sits right under Watch it live, which stays first, and names each section, with what the page does not check', () => {
    renderAt('/verify', fakeServices({ liveRun: new FakeLiveRun(runEvents([])) }));
    const summary = screen.getByTestId('verify-summary');
    const live = screen.getByTestId('watch-live');
    expect(screen.getByRole('heading', { level: 1 }).nextElementSibling).toBe(live);
    expect(live.nextElementSibling).toBe(summary);
    expect(items()).toEqual(['Watch it live', 'Run records', 'The bureau module', 'OpenTab’s agents', 'Try to break it']);
    expect(within(summary).getByText(/35 requests it must refuse or accept/)).toBeTruthy();
    expect(within(summary).getByText(/^Not checked on this page: a seller server’s own refusals/)).toBeTruthy();
  });

  it('leaves out Watch it live when the deployment has no live runs, and then sits right under the heading', () => {
    renderAt('/verify', fakeServices());
    expect(screen.getByRole('heading', { level: 1 }).nextElementSibling).toBe(screen.getByTestId('verify-summary'));
    expect(items()).toEqual(['Run records', 'The bureau module', 'OpenTab’s agents', 'Try to break it']);
  });
});
