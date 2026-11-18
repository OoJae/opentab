import { createHash } from 'node:crypto';

/** A body read in full, with its SHA-256 computed chunk by chunk as it arrived. */
export interface HashedBody {
  readonly body: Uint8Array;
  /** SHA-256 of `body` (spec §2.5 `response_hash`). */
  readonly hash: Uint8Array;
}

/**
 * Reads a byte stream up to `limit` bytes, hashing each chunk as it arrives; null (and the stream
 * cancelled at once, so an endless or huge body is never drained) when it is longer.
 */
export async function readHashed(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<HashedBody | null> {
  const hash = createHash('sha256');
  if (stream === null) return { body: new Uint8Array(), hash: new Uint8Array(hash.digest()) };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      hash.update(value);
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    body.set(c, offset);
    offset += c.byteLength;
  }
  return { body, hash: new Uint8Array(hash.digest()) };
}
