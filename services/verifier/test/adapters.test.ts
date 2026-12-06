import { describe, expect, it } from 'vitest';
import { CREATE_PATH, HttpVerificationService, VERIFY_PATH } from '../src/adapters/verificationService.js';
import { VerifierError } from '../src/errors.js';

async function err(p: Promise<unknown>): Promise<VerifierError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof VerifierError) return e;
    throw e;
  }
  throw new Error('expected a VerifierError');
}

describe('HttpVerificationService', () => {
  const body = { connectionId: 'c', resourceId: 'r', contextString: 'x', requestedClaims: [] };

  function service(respond: (url: string, init: RequestInit) => Response | Promise<Response>): { svc: HttpVerificationService; calls: Array<[string, RequestInit]> } {
    const calls: Array<[string, RequestInit]> = [];
    const svc = new HttpVerificationService({
      baseUrl: 'http://cvs:8000/',
      timeoutMs: 1000,
      fetch: (async (url: string, init: RequestInit) => {
        calls.push([url, init]);
        return respond(url, init);
      }) as typeof fetch,
    });
    return { svc, calls };
  }

  it('posts JSON to the service paths and returns the parsed answer', async () => {
    const { svc, calls } = service(() => Response.json({ ok: 1 }));
    await expect(svc.createVerificationRequest(body)).resolves.toEqual({ ok: 1 });
    await expect(svc.verifyPresentation({ auditRecordId: 'a', presentation: {}, verificationRequest: {} })).resolves.toEqual({ ok: 1 });
    expect(calls.map(([u]) => u)).toEqual([`http://cvs:8000${CREATE_PATH}`, `http://cvs:8000${VERIFY_PATH}`]);
    expect(calls[0]![1]).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(JSON.parse(String(calls[0]![1].body))).toEqual(body);
  });

  it('maps 4xx to upstream_rejected with only the machine code', async () => {
    const { svc } = service(() => Response.json({ error: { code: 'VALIDATION_ERROR', message: 'value AB123 is bad', traceId: 't', retryable: false, details: [] } }, { status: 400 }));
    const e = await err(svc.createVerificationRequest(body));
    expect([e.code, e.status, e.upstreamCode]).toEqual(['upstream_rejected', 502, 'VALIDATION_ERROR']);
    expect(e.message).not.toContain('AB123');
    const plain = service(() => new Response('invalid json in request: something', { status: 422 }));
    expect((await err(plain.svc.createVerificationRequest(body))).upstreamCode).toBeUndefined();
    const odd = service(() => Response.json({ error: { code: 'lower case <script>' } }, { status: 400 }));
    expect((await err(odd.svc.createVerificationRequest(body))).upstreamCode).toBeUndefined();
  });

  it('maps 5xx and non-JSON success to upstream_unavailable', async () => {
    expect((await err(service(() => new Response('boom', { status: 503 })).svc.createVerificationRequest(body))).code).toBe('upstream_unavailable');
    expect((await err(service(() => new Response('not json')).svc.createVerificationRequest(body))).code).toBe('upstream_unavailable');
  });

  it('caps the response size', async () => {
    const { svc } = service(() => new Response('x'.repeat(2 * 1024 * 1024 + 1)));
    expect((await err(svc.createVerificationRequest(body))).code).toBe('upstream_unavailable');
  });

  it('maps timeouts (504) and connection failures (503)', async () => {
    const t = service(() => Promise.reject(new DOMException('timed out', 'TimeoutError')));
    expect([(await err(t.svc.createVerificationRequest(body))).code, (await err(t.svc.createVerificationRequest(body))).status]).toEqual(['upstream_timeout', 504]);
    const c = service(() => Promise.reject(new TypeError('fetch failed')));
    expect((await err(c.svc.createVerificationRequest(body))).status).toBe(503);
  });

  describe('health', () => {
    function probe(opts: { healthUrl?: string }, respond: (url: string) => Response | Promise<Response>): { svc: HttpVerificationService; urls: string[] } {
      const urls: string[] = [];
      const svc = new HttpVerificationService({
        baseUrl: 'http://cvs:8000/',
        timeoutMs: 1000,
        ...opts,
        fetch: (async (url: string) => {
          urls.push(url);
          return respond(url);
        }) as typeof fetch,
      });
      return { svc, urls };
    }

    it('asks the monitoring /health and needs a 2xx', async () => {
      const ok = probe({ healthUrl: 'http://cvs:8001/health' }, () => new Response('ok'));
      await expect(ok.svc.health()).resolves.toBeUndefined();
      expect(ok.urls).toEqual(['http://cvs:8001/health']);
      const bad = probe({ healthUrl: 'http://cvs:8001/health' }, () => new Response('no', { status: 503 }));
      expect([(await err(bad.svc.health())).code, (await err(bad.svc.health())).status]).toEqual(['upstream_unavailable', 503]);
    });

    it('without a health URL, any HTTP answer from the API port shows it is up', async () => {
      const up = probe({}, () => new Response('not found', { status: 404 }));
      await expect(up.svc.health()).resolves.toBeUndefined();
      expect(up.urls).toEqual(['http://cvs:8000/']);
      const down = probe({}, () => Promise.reject(new TypeError('fetch failed')));
      expect((await err(down.svc.health())).code).toBe('upstream_unavailable');
    });
  });
});
