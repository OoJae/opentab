import { TextDecoder as NodeTextDecoder, TextEncoder as NodeTextEncoder } from 'node:util';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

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
