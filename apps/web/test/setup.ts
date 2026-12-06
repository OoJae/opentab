import { TextDecoder as NodeTextDecoder, TextEncoder as NodeTextEncoder } from 'node:util';
import { cleanup, configure } from '@testing-library/react';
import { afterEach } from 'vitest';

// findBy* and waitFor give up after 1 s by default. Pages such as /verify check every signature in
// the browser first, which a busy CI runner can take longer than that to do (a /verify test failed
// at 1.1 s on 6 Dec 2026, then passed on a rerun). A wait still ends as soon as its check passes.
configure({ asyncUtilTimeout: 5000 });

// Under jsdom the global Uint8Array and the one TextEncoder returns come from different realms, so
// encoded strings fail the codec's `instanceof Uint8Array` checks. A browser has one realm; here the
// encoder's output is copied into the test realm's Uint8Array.
if (typeof window !== 'undefined') {
  class SameRealmTextEncoder extends NodeTextEncoder {
    override encode(input?: string): Uint8Array<ArrayBuffer> {
      return new Uint8Array(super.encode(input));
    }
  }
  Object.assign(globalThis, { TextEncoder: SameRealmTextEncoder, TextDecoder: NodeTextDecoder });
}

afterEach(() => {
  cleanup();
});
