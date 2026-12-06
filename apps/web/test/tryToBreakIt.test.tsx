// @vitest-environment jsdom
import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { COMMANDS } from '../src/guides/commands.js';
import { fakeServices } from './fakes.js';
import { renderAt } from './render.js';

describe('/verify: Try to break it', () => {
  it('shows the verify attacks command, marked as not on npm yet, with what it shows and what it does not', async () => {
    renderAt('/verify', fakeServices());
    const section = (await screen.findByRole('heading', { level: 2, name: 'Try to break it' })).closest('section')!;
    const s = within(section);
    expect(s.getByLabelText('Command: verifyAttacks').textContent).toBe(COMMANDS.verifyAttacks.text);
    expect(s.getByText('NOT ON NPM YET')).toBeTruthy();
    expect(section.textContent).toContain('33 it must refuse');
    expect(section.textContent).toContain('Nothing is signed or sent.');
    expect(section.textContent).toContain('What it does not show: that no other request gets through.');
    const links = s.getAllByRole('link').map((a) => a.getAttribute('href'));
    expect(links).toEqual([
      'https://github.com/OoJae/opentab/blob/main/contracts/tab_bureau/src/errors.rs',
      'https://github.com/OoJae/opentab/blob/main/docs/threat-model.md',
    ]);
  });
});
