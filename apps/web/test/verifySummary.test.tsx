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
  it('sits right under the heading and names each section below it, with what the page does not check', () => {
    renderAt('/verify', fakeServices({ liveRun: new FakeLiveRun(runEvents([])) }));
    const summary = screen.getByTestId('verify-summary');
    expect(screen.getByRole('heading', { level: 1 }).nextElementSibling).toBe(summary);
    expect(items()).toEqual(['Watch it live', 'Run records', 'The bureau module', 'OpenTab’s agents', 'Try to break it']);
    expect(within(summary).getByText(/35 requests it must refuse or accept/)).toBeTruthy();
    expect(within(summary).getByText(/^Not checked on this page: a seller server’s own refusals/)).toBeTruthy();
  });

  it('leaves out Watch it live when the deployment has no live runs', () => {
    renderAt('/verify', fakeServices());
    expect(items()).toEqual(['Run records', 'The bureau module', 'OpenTab’s agents', 'Try to break it']);
  });
});
