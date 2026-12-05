/**
 * Off-chain golden vectors for `request_hash` and `response_hash` (spec §2.4, §2.5, and the MCP
 * request binding of §4.1): test/fixtures/offchain/request-hash.json. The expected bytes were
 * computed with Python's hashlib over the literal preimages, not with this codec, so a second
 * implementation (another SDK, a seller in another language) has fixed bytes to match. A missing
 * or empty file fails the suite.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { fromHex, jcsString, requestHash, responseHash, toHex } from '../src/index.js';

const FILE = fileURLToPath(new URL('./fixtures/offchain/request-hash.json', import.meta.url));

interface RequestCase {
  name: string;
  method: string;
  path_and_query: string;
  body_hex: string;
  preimage_hex: string;
  request_hash: string;
}
interface ResponseCase {
  name: string;
  body_hex: string;
  response_hash: string;
}

const doc = JSON.parse(readFileSync(FILE, 'utf8')) as { request_hash: RequestCase[]; response_hash: ResponseCase[] };
const sha256Hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

describe('request_hash golden vectors (test/fixtures/offchain/request-hash.json)', () => {
  it('the file holds request and response cases', () => {
    expect(doc.request_hash.length).toBeGreaterThanOrEqual(6);
    expect(doc.response_hash.length).toBeGreaterThanOrEqual(3);
  });

  for (const c of doc.request_hash) {
    it(`request_hash: ${c.name}`, () => {
      const body = fromHex(c.body_hex);
      // The preimage is method ‖ " " ‖ path-and-query ‖ "\n" ‖ body, each as given, in UTF-8.
      const preimage = Buffer.concat([Buffer.from(c.method, 'utf8'), Buffer.from(' '), Buffer.from(c.path_and_query, 'utf8'), Buffer.from('\n'), body]);
      expect(toHex(preimage)).toBe(c.preimage_hex);
      expect(sha256Hex(preimage)).toBe(c.request_hash);
      expect(toHex(requestHash(c.method, c.path_and_query, body))).toBe(c.request_hash);
      // A UTF-8 body may be given as text.
      if (c.body_hex === toHex(Buffer.from(Buffer.from(body).toString('utf8'), 'utf8'))) {
        expect(toHex(requestHash(c.method, c.path_and_query, Buffer.from(body).toString('utf8')))).toBe(c.request_hash);
      }
    });
  }

  it('the MCP cases bind JCS(arguments) to POST /mcp/tools/<name>', () => {
    const mcp = doc.request_hash.filter((c) => c.path_and_query.startsWith('/mcp/tools/'));
    expect(mcp.length).toBe(2);
    const args: Record<string, unknown> = { '/mcp/tools/agents.lookup': { verbose: true, token: '1004' }, '/mcp/tools/catalog': {} };
    for (const c of mcp) expect(Buffer.from(fromHex(c.body_hex)).toString('utf8')).toBe(jcsString(args[c.path_and_query]));
  });

  for (const c of doc.response_hash) {
    it(`response_hash: ${c.name}`, () => {
      const body = fromHex(c.body_hex);
      expect(sha256Hex(body)).toBe(c.response_hash);
      expect(toHex(responseHash(body))).toBe(c.response_hash);
    });
  }
});
