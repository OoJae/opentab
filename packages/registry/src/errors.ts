/**
 * Error types for registry reads. Every parser fails closed: anything it cannot account for byte
 * for byte raises {@link RegistryParseError}.
 */

/** A registry return value (or other wire data) did not match the expected layout. */
export class RegistryParseError extends Error {
  override readonly name = 'RegistryParseError';
  /** Byte offset at which parsing failed, when known. */
  readonly offset: number | undefined;

  constructor(message: string, offset?: number) {
    super(offset === undefined ? message : `${message} (at byte ${offset})`);
    this.offset = offset;
  }
}

/** A registry instance no longer runs the pinned module (spec §3.4 `RegistryChanged`). */
export class RegistryChangedError extends Error {
  override readonly name = 'RegistryChangedError';
  readonly mismatches: readonly { contract: string; expected: string; actual: string }[];

  constructor(mismatches: readonly { contract: string; expected: string; actual: string }[]) {
    super(
      `registry module changed: ${mismatches
        .map((m) => `${m.contract} expected ${m.expected}, found ${m.actual}`)
        .join('; ')}`,
    );
    this.mismatches = mismatches;
  }
}

/** A contract invocation was rejected by the contract or could not be evaluated by the node. */
export class RegistryInvokeError extends Error {
  override readonly name = 'RegistryInvokeError';
  /** The contract's reject code, when the contract itself rejected. */
  readonly rejectCode: number | undefined;
  readonly entrypoint: string;

  constructor(entrypoint: string, message: string, rejectCode?: number) {
    super(`${entrypoint}: ${message}`);
    this.entrypoint = entrypoint;
    this.rejectCode = rejectCode;
  }
}

/** The node we talk to is not on the network we expect (wrong genesis block). */
export class WrongNetworkError extends Error {
  override readonly name = 'WrongNetworkError';
  readonly expected: string;
  readonly actual: string;

  constructor(expected: string, actual: string) {
    super(`connected to the wrong network: genesis ${actual}, expected ${expected}`);
    this.expected = expected;
    this.actual = actual;
  }
}

/** An input value supplied by the caller is malformed (bad hex, out-of-range id, ...). */
export class InvalidInputError extends Error {
  override readonly name = 'InvalidInputError';
}
