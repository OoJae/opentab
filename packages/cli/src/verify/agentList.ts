/**
 * OpenTab's own agents on testnet, as committed in docs/deployments/testnet.json (`agents`). The
 * published bundle inlines that file when it is built, so `opentab verify agents` needs no
 * checkout. The list says which tokens are OpenTab's, with their names, roles, staged labels and
 * cardSigned flags (cardSigned makes the signature check strict); everything else about each agent
 * is read on chain or from the card the chain pins.
 */
import { z } from 'zod';
import deployment from '../../../../docs/deployments/testnet.json' with { type: 'json' };
import { CliError } from '../errors.js';

const u64 = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,19})$/, 'a u64 decimal string')
  .refine((s) => BigInt(s) < 1n << 64n, 'u64 out of range');

const listedAgentSchema = z
  .object({
    /**
     * The agent's entry in AGENT_SLUGS of infra/railway/topology.ts (e.g. `lapse-2`), not a Railway
     * service name: Lapse-1 and Lapse-2 both run in the `lapse` service.
     */
    slug: z.string().regex(/^[a-z0-9-]{1,32}$/),
    name: z.string().min(1).max(64),
    role: z.enum(['buyer', 'seller', 'operator']),
    /** CIS-8004 token id on the testnet registry `<12802,0>`. */
    tokenId: u64,
    /** A labelled demo agent (Lapse), not a customer. */
    staged: z.boolean().optional(),
    /** Its pinned card must carry a valid signature (spec §2.12); set once a signed card is pinned. */
    cardSigned: z.boolean().optional(),
  })
  .strict();

const listSchema = z
  .array(listedAgentSchema)
  .min(1)
  .max(64)
  .refine((list) => new Set(list.map((a) => a.tokenId)).size === list.length, 'token ids repeat');

export interface ListedAgent {
  readonly slug: string;
  /** Empty for an agent named only by its token (`verify agents --token`). */
  readonly name: string;
  /** Null for an agent named only by its token: its role is not known. */
  readonly role: 'buyer' | 'seller' | 'operator' | null;
  readonly tokenId: bigint;
  readonly staged: boolean;
  /** `verify agents` fails an unsigned card (otherwise it reports it as unsigned). */
  readonly cardSigned: boolean;
}

/** Any agent, named by its token id only (`verify agents --token <id>`): checked like OpenTab's own. */
export function unlistedAgent(tokenId: bigint): ListedAgent {
  // Another team's card need not be signed: a signature it carries is still checked.
  return { slug: `token-${tokenId}`, name: '', role: null, tokenId, staged: false, cardSigned: false };
}

/** Parses an `agents` list (by default the committed one); throws `bad_config` when it is malformed. */
export function listedAgents(source: unknown = (deployment as { agents?: unknown }).agents): ListedAgent[] {
  const r = listSchema.safeParse(source);
  if (!r.success) {
    const issue = r.error.issues[0];
    throw new CliError('bad_config', `docs/deployments/testnet.json agents: ${issue?.path.join('.') ?? ''} ${issue?.message ?? ''}`.trim());
  }
  return r.data.map((a) => ({ slug: a.slug, name: a.name, role: a.role, tokenId: BigInt(a.tokenId), staged: a.staged ?? false, cardSigned: a.cardSigned ?? false }));
}
