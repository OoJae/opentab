/**
 * Card hosting adapters: a directory of content-addressed cards (`<dir>/<sha256>.json`, exactly the
 * bytes to serve at `<publicBaseUrl>/cards/<sha256>.json`) and the registry's SSRF-safe card fetch.
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { fetchAgentCard, type SafeFetchOptions } from '@opentab/registry';
import { OnboardError } from '../errors.js';
import { sha256Hex } from '../jcs.js';
import type { CardFetcher, CardStore } from '../ports.js';

/** Writes each card once as `<dir>/<sha256>.json`; an existing file must hold the same bytes. */
export class DirCardStore implements CardStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = path.resolve(dir);
  }

  async put(sha256: string, bytes: Uint8Array): Promise<string> {
    if (!/^[0-9a-f]{64}$/.test(sha256) || sha256Hex(bytes) !== sha256) throw new OnboardError('card_invalid', 'card bytes do not match their hash');
    await fsp.mkdir(this.dir, { recursive: true });
    const file = path.join(this.dir, `${sha256}.json`);
    try {
      await fsp.writeFile(file, bytes, { flag: 'wx', mode: 0o644 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const existing = new Uint8Array(await fsp.readFile(file));
      if (sha256Hex(existing) !== sha256) throw new OnboardError('card_invalid', `${file} exists with other bytes`);
    }
    return file;
  }
}

/** Fetches hosted cards through `@opentab/registry`'s SSRF-safe fetch (https, public IPs, 64 KiB). */
export class SafeCardFetcher implements CardFetcher {
  readonly #opts: SafeFetchOptions;

  constructor(opts: SafeFetchOptions = {}) {
    this.#opts = opts;
  }

  async fetch(url: string): Promise<{ ok: true; body: Uint8Array } | { ok: false; error: string }> {
    if (!url.startsWith('https://')) return { ok: false, error: 'card URLs must be https' };
    const res = await fetchAgentCard(url, this.#opts);
    if (res.ok && res.body !== undefined) return { ok: true, body: res.body };
    return { ok: false, error: res.error ?? `HTTP ${res.status ?? '?'}` };
  }
}
