/**
 * The queries `POST /v1/ask` may run: a closed, discriminated union of Meter's own read
 * operations. The model fills one of these (structured outputs); nothing else is executable and
 * there is no free-form query language. Every field is validated again with the same schema
 * after the model answers, and the query runs through the same code as the HTTP routes.
 */
import { z } from 'zod';
import { accountParam, keyIdParam, keyTypeParam, namespaceParam, tokenParam } from '../params.js';
import type { Answer, MeterService } from '../service.js';

const status = z.enum(['Active', 'Revoked']).nullable().describe('Filter by registration status, or null for any.');
const limit = z.number().int().min(1).max(100).describe('Page size, 1 to 100; 20 unless the question asks for more.');
const token = tokenParam.describe('CIS-8004 agent token id, a decimal integer copied from the question.');
const account = accountParam.describe('A base58 Concordium account address copied exactly from the question.');

export const AgentsQuery = z.strictObject({
  kind: z.literal('agents'),
  status,
  owner: account.nullable().describe('Only agents owned by this account, or null.'),
  limit,
});
export const AgentQuery = z.strictObject({ kind: z.literal('agent'), token });
export const WalletHistoryQuery = z.strictObject({ kind: z.literal('walletHistory'), token });
export const BadgeQuery = z.strictObject({ kind: z.literal('badge'), token });
export const KeysQuery = z.strictObject({
  kind: z.literal('cis8Keys'),
  owner: account.nullable().describe('Only keys registered by this account, or null.'),
  namespace: namespaceParam.nullable().describe('Only keys in this CIS-8 namespace (e.g. ccdtab:session-v1), or null.'),
  status,
  limit,
});
export const KeyQuery = z.strictObject({
  kind: z.literal('cis8Key'),
  namespace: namespaceParam.describe('The CIS-8 namespace of the key.'),
  keyId: keyIdParam.describe('Lowercase hex of the public key bytes, copied from the question.'),
  keyType: keyTypeParam.nullable().describe('Key type such as ed25519, or null for ed25519.'),
});
export const CheckQuery = z.strictObject({
  kind: z.literal('check'),
  token,
  payTo: account.describe('The account the payment would go to, copied exactly from the question.'),
});
export const UnsupportedQuery = z.strictObject({
  kind: z.literal('unsupported'),
  reason: z.string().min(1).max(300).describe('One sentence: why no supported query answers the question.'),
});

/** Every query `ask` can run. */
export const Query = z.discriminatedUnion('kind', [AgentsQuery, AgentQuery, WalletHistoryQuery, BadgeQuery, KeysQuery, KeyQuery, CheckQuery, UnsupportedQuery]);
export type Query = z.infer<typeof Query>;
export type RunnableQuery = Exclude<Query, { kind: 'unsupported' }>;

/** The model's structured output (structured outputs need an object at the root). */
export const AskOutput = z.strictObject({ query: Query });
export type AskOutput = z.infer<typeof AskOutput>;

/** Runs a validated query through the service, exactly as the matching route would. */
export function runQuery(service: MeterService, q: RunnableQuery): Promise<Answer> {
  switch (q.kind) {
    case 'agents':
      return service.listAgents({ limit: q.limit, ...(q.status === null ? {} : { status: q.status }), ...(q.owner === null ? {} : { owner: q.owner }) });
    case 'agent':
      return service.agent(BigInt(q.token));
    case 'walletHistory':
      return service.walletHistory(BigInt(q.token));
    case 'badge':
      return service.badge(BigInt(q.token));
    case 'cis8Keys':
      return service.listKeys({
        limit: q.limit,
        ...(q.owner === null ? {} : { owner: q.owner }),
        ...(q.namespace === null ? {} : { namespace: q.namespace }),
        ...(q.status === null ? {} : { status: q.status }),
      });
    case 'cis8Key':
      return service.key({ namespace: q.namespace, keyId: q.keyId, keyType: q.keyType ?? 'ed25519' });
    case 'check':
      return service.check(BigInt(q.token), q.payTo);
  }
}
