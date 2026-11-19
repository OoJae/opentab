/**
 * Typed calls to the hosted Agent Registry MCP builders that onboarding cross-checks against the
 * codec. Every payload is untrusted and parsed strictly; only the fields read are required.
 */
import { z } from 'zod';
import { OnboardError } from './errors.js';
import type { RegistryMcp } from './ports.js';

const hex = z.string().regex(/^([0-9a-fA-F]{2}){1,65536}$/).transform((s) => s.toLowerCase());
const u64ish = z.union([z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), z.string().regex(/^[0-9]{1,20}$/)]).transform((v) => BigInt(v));

const parameterResult = z.object({ parameter_hex: hex }).loose();
const bytesResult = z.object({ bytes_hex: hex }).loose();
const walletBytesResult = z.object({ bytes_hex: hex, owner_account: z.string().max(64), wallet_set_nonce: u64ish }).loose();
const badgeResult = z.object({ agent_card_json: z.string().max(65_536), metadata_hash_hex: hex.optional() }).loose();

function parse<T>(tool: string, schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new OnboardError('mcp_mismatch', `${tool}: unexpected answer shape`);
  return r.data;
}

/** The MCP builders onboarding uses (all with `network: "testnet"`, which the port adds). */
export class McpBuilders {
  readonly #mcp: RegistryMcp;

  constructor(mcp: RegistryMcp) {
    this.#mcp = mcp;
  }

  async buildRegister(a: { sender: string; agentUri: string | null; metadataHashHex: string | null }): Promise<string> {
    const v = await this.#mcp.call('build_register', { sender: a.sender, agent_uri: a.agentUri, metadata_hash_hex: a.metadataHashHex });
    return parse('build_register', parameterResult, v).parameter_hex;
  }

  async setAgentWalletBytes(a: { tokenId: bigint; newWallet: string; deadline: bigint }): Promise<{ bytesHex: string; owner: string; nonce: bigint }> {
    const v = await this.#mcp.call('set_agent_wallet_canonical_bytes', {
      token_id: a.tokenId.toString(),
      new_wallet: a.newWallet,
      deadline_unix_ms: Number(a.deadline),
    });
    const r = parse('set_agent_wallet_canonical_bytes', walletBytesResult, v);
    return { bytesHex: r.bytes_hex, owner: r.owner_account, nonce: r.wallet_set_nonce };
  }

  async buildSetAgentWallet(a: { tokenId: bigint; newWallet: string; deadline: bigint; signatureHex: string; sender: string }): Promise<string> {
    const v = await this.#mcp.call('build_set_agent_wallet', {
      token_id: a.tokenId.toString(),
      new_wallet: a.newWallet,
      deadline_unix_ms: Number(a.deadline),
      signature_hex: a.signatureHex,
      sender: a.sender,
    });
    return parse('build_set_agent_wallet', parameterResult, v).parameter_hex;
  }

  async cis8CanonicalBytes(a: { account: string; namespace: string; keyType: string; publicKeyHex: string; proofScheme: string }): Promise<string> {
    const v = await this.#mcp.call('build_cis8_canonical_bytes', {
      concordium_account: a.account,
      external_namespace: a.namespace,
      external_key_namespace: a.namespace,
      external_key_type: a.keyType,
      external_public_key_hex: a.publicKeyHex,
      proof_scheme: a.proofScheme,
    });
    return parse('build_cis8_canonical_bytes', bytesResult, v).bytes_hex;
  }

  async buildCis8Register(a: { sender: string; namespace: string; keyType: string; publicKeyHex: string; scheme: string; signatureHex: string }): Promise<string> {
    const v = await this.#mcp.call('build_cis8_register', {
      sender: a.sender,
      external_key: { namespace: a.namespace, key_type: a.keyType, public_key_hex: a.publicKeyHex },
      proof: { scheme: a.scheme, signature_hex: a.signatureHex },
      metadata: [],
    });
    return parse('build_cis8_register', parameterResult, v).parameter_hex;
  }

  async buildSetAgentUri(a: { tokenId: bigint; agentUri: string; metadataHashHex: string; sender: string }): Promise<string> {
    const v = await this.#mcp.call('build_set_agent_uri', {
      token_id: a.tokenId.toString(),
      agent_uri: a.agentUri,
      metadata_hash_hex: a.metadataHashHex,
      sender: a.sender,
    });
    return parse('build_set_agent_uri', parameterResult, v).parameter_hex;
  }

  /** `build_agent_badge` with `agent_wallet` = W; returns the merged card JSON the MCP built. */
  async buildAgentBadge(a: { cardJson: string; owner: string; tokenId: bigint; agentWallet: string }): Promise<string> {
    const v = await this.#mcp.call('build_agent_badge', {
      card_json: a.cardJson,
      owner_account: a.owner,
      token_id: a.tokenId.toString(),
      agent_wallet: a.agentWallet,
    });
    return parse('build_agent_badge', badgeResult, v).agent_card_json;
  }
}
