/** Renders the whole app at a path with the given services (jsdom tests). */
import { render, type RenderResult } from '@testing-library/react';
import { App } from '../src/App.js';
import type { Services } from '../src/services.js';

export function renderAt(path: string, services: Services): RenderResult {
  window.history.replaceState(null, '', path);
  return render(<App services={services} />);
}
