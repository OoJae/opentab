/**
 * The Bureau's A2A skills. Each takes a JSON data part (untrusted; validated by the service) and
 * answers with a data part; `explain-standing` also accepts the key as plain text and adds the
 * explanation as text. Refusals are answered as data `{ error, message, status }`; a request with
 * no usable input is a JSON-RPC invalid-params error.
 *
 * - `explain-standing`: `{ key, draft? }`
 * - `review-request`: `{ key, reason, contact? }`
 * - `drp-build`: `{ case, auth }`, where `auth` is the `CCD-TAB-DRP` value signed over the RFC 8785
 *   bytes of `case` (the claimant's seller key; see @opentab/drp).
 */
import { A2A_ERROR, A2aError, type A2aSkill, type SkillReply } from '@opentab/agent-kit';
import type { ClientAddress } from '@opentab/indexer-client';
import { jcs } from '@opentab/codec';
import { DRP_AUTH_HEADER } from '@opentab/drp';
import type { BureauService, Outcome } from './service.js';

import { SKILL_IDS } from './skillCatalog.js';

export { SKILL_IDS };

function record(data: readonly unknown[]): Record<string, unknown> | null {
  const first = data[0];
  return first !== null && typeof first === 'object' && !Array.isArray(first) ? (first as Record<string, unknown>) : null;
}

function refused(o: Extract<Outcome<unknown>, { ok: false }>): SkillReply {
  return { parts: [{ data: { error: o.error, message: o.message, status: o.status } }], metadata: { outcome: 'refused' } };
}

/** The three skills over `service`; `client` names the client of the request being served. */
export function bureauSkills(service: BureauService, client: () => ClientAddress | null = () => null): A2aSkill[] {
  return [
    {
      id: SKILL_IDS.explain,
      accepts: ['text', 'data'],
      handle: async (req) => {
        const input = record(req.data);
        const key = typeof input?.['key'] === 'string' ? input['key'] : req.text.trim();
        if (key === '') throw new A2aError(A2A_ERROR.INVALID_PARAMS, 'send the standing key as text or as data { key, draft? }');
        const out = await service.explain(key, { draft: input?.['draft'] === true, signal: req.signal, client: client() });
        if (!out.ok) return refused(out);
        const draft = out.value.draft;
        const text = draft?.status === 'ok' ? `${out.value.explanation}\n\n${draft.label}\n${draft.summary}` : out.value.explanation;
        return { parts: [{ text }, { data: out.value }] };
      },
    },
    {
      id: SKILL_IDS.review,
      accepts: ['data'],
      handle: async (req) => {
        const input = record(req.data);
        if (input === null) throw new A2aError(A2A_ERROR.INVALID_PARAMS, 'send data { key, reason, contact? }');
        const out = await service.requestReview(input, { client: client() });
        return out.ok ? { parts: [{ data: { ...out.value, status: out.status } }] } : refused(out);
      },
    },
    {
      id: SKILL_IDS.drp,
      accepts: ['data'],
      handle: async (req) => {
        const input = record(req.data);
        const auth = input?.['auth'];
        if (input === null || typeof auth !== 'string' || !('case' in input)) {
          throw new A2aError(A2A_ERROR.INVALID_PARAMS, 'send data { case, auth } with auth signed over the RFC 8785 bytes of case');
        }
        let body: Uint8Array;
        try {
          body = jcs(input['case']);
        } catch {
          throw new A2aError(A2A_ERROR.INVALID_PARAMS, 'case must be plain JSON');
        }
        const res = await service.drp(
          new Request('http://bureau.internal/v1/drp/packs', {
            method: 'POST',
            headers: { 'content-type': 'application/json', [DRP_AUTH_HEADER]: auth },
            body,
          }),
        );
        const answer = (await res.json()) as Record<string, unknown>;
        return res.ok ? { parts: [{ data: answer }] } : { parts: [{ data: { ...answer, status: res.status } }], metadata: { outcome: 'refused' } };
      },
    },
  ];
}
