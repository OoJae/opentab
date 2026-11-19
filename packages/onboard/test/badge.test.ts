import { agentBadge, BADGE_EXTENSION_URI } from '@opentab/registry';
import { describe, expect, it } from 'vitest';
import { badgeDifferences, badgeFromMcpCard, badgeIssues, badgeRegistration, localBadge } from '../src/badge.js';
import { OnboardError } from '../src/errors.js';

const CI_OWNER = '3bo3GZpLcA5mNakdq8uBndAR2JMk2rxYVAryTa3eh1pUYryBNP';
const CI_WALLET = '4jynW1xpkbChDBbbsSsJTkqzwAZtLvAQemVdLsU5wAiQaPEDF1';
const CHAIN = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';

/**
 * Recorded from the hosted MCP on 19 Nov 2026: `build_agent_badge` (network testnet) for token 5,
 * owner CI_OWNER, agent_wallet CI_WALLET, over a minimal card. Only the badge parts are kept.
 */
const RECORDED_MCP_CARD = JSON.stringify({
  protocolVersion: '0.3.0',
  name: 'probe',
  capabilities: {
    extensions: [
      {
        uri: 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1',
        description: 'Verified by Concordium badge — on-chain agent identity in a CIS-8004 registry',
        required: false,
        params: {
          tokenAddress: `${CHAIN}/cis-2:JyP9TysbhQh215jMkBNbK`,
          owner: { account: `${CHAIN}:${CI_OWNER}` },
          agentWallet: `${CHAIN}:${CI_WALLET}`,
          contracts: { cis8004: `${CHAIN}:12802.0`, cis8: `${CHAIN}:12801.0` },
          verify: 'Resolve tokenAddress via CIS-8004 agent_of; confirm owner + status=Active + card SHA-256 == metadata_hash.',
          verification: {
            service: 'Concordium Agent Registry',
            verifyUrl: 'https://agent-registry-mcp.concordium.com/v1/badge-check/JyP9TysbhQh215jMkBNbK',
            mcp: 'https://agent-registry-mcp.concordium.com/mcp',
            docs: 'https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/concordium-badge.html',
          },
        },
      },
    ],
  },
  registrations: [{ agentId: 5, agentRegistry: `${CHAIN}:12802.0` }],
});

const subject = { tokenId: 5n, owner: CI_OWNER, agentWallet: CI_WALLET };

describe('localBadge', () => {
  it('equals the block the hosted MCP built, field for field', () => {
    const recorded = badgeFromMcpCard(RECORDED_MCP_CARD);
    expect(localBadge(subject)).toEqual(recorded);
    expect(badgeDifferences(localBadge(subject), recorded)).toEqual([]);
  });

  it('names the agent wallet, not the owner', () => {
    const b = localBadge(subject);
    expect(b.extension.params.agentWallet).toBe(`${CHAIN}:${CI_WALLET}`);
    expect(b.extension.params.owner.account).toBe(`${CHAIN}:${CI_OWNER}`);
    expect(b.extension.params.tokenAddress).toBe(`${CHAIN}/cis-2:${agentBadge(5n)}`);
    expect(badgeIssues(b, subject)).toEqual([]);
  });

  it('refuses malformed subjects', () => {
    expect(() => localBadge({ ...subject, owner: 'nope' })).toThrow(OnboardError);
    expect(() => localBadge({ ...subject, agentWallet: 'nope' })).toThrow(OnboardError);
    expect(() => localBadge({ ...subject, tokenId: -1n })).toThrow(OnboardError);
    expect(() => localBadge({ ...subject, tokenId: 1n << 60n })).toThrow(OnboardError);
  });

  it('builds the ERC-8004 registrations entry', () => {
    expect(badgeRegistration(7n)).toEqual({ agentId: 7, agentRegistry: `${CHAIN}:12802.0` });
  });
});

describe('badgeFromMcpCard', () => {
  it.each([
    ['not JSON', '{'],
    ['an array', '[]'],
    ['no badge', JSON.stringify({ capabilities: { extensions: [] } })],
    ['two badges', JSON.stringify({ capabilities: { extensions: [{ uri: BADGE_EXTENSION_URI }, { uri: BADGE_EXTENSION_URI }] } })],
    ['a malformed badge', JSON.stringify({ capabilities: { extensions: [{ uri: BADGE_EXTENSION_URI, description: 'x', required: false, params: { tokenAddress: 1 } }] } })],
    ['malformed registrations', RECORDED_MCP_CARD.replace('"agentId":5', '"agentId":"5"')],
    ['an oversized card', `{"x":"${'a'.repeat(70_000)}"}`],
  ])('refuses %s', (_name, json) => {
    expect(() => badgeFromMcpCard(json)).toThrow(expect.objectContaining({ code: 'badge_invalid' }));
  });

  it('keeps unknown extra params the MCP may add', () => {
    const json = RECORDED_MCP_CARD.replace('"verify":', '"services":{"x":"https://a.example"},"verify":');
    expect(badgeFromMcpCard(json).extension.params.services).toEqual({ x: 'https://a.example' });
  });
});

describe('badgeIssues and badgeDifferences', () => {
  it('flags a badge that names the owner as the wallet (the MCP default)', () => {
    const ownerAsWallet = localBadge({ ...subject, agentWallet: CI_OWNER });
    expect(badgeIssues(ownerAsWallet, subject)).toContain('agentWallet does not equal the agent wallet');
    expect(badgeDifferences(ownerAsWallet, localBadge(subject))).toEqual(['agentWallet']);
  });

  it('flags another token, owner, registry or verify URL', () => {
    const b = localBadge(subject);
    const other = localBadge({ ...subject, tokenId: 6n });
    expect(badgeIssues(other, subject)).toEqual(
      expect.arrayContaining(['tokenAddress does not name this agent', 'verifyUrl is not the hosted check-badge URL', 'registrations entry does not name this agent']),
    );
    expect(badgeIssues(localBadge({ ...subject, owner: CI_WALLET }), subject)).toContain('owner does not match');
    const moved = { ...b, extension: { ...b.extension, params: { ...b.extension.params, contracts: { cis8004: `${CHAIN}:1.0`, cis8: `${CHAIN}:12801.0` } } } };
    expect(badgeIssues(moved, subject)).toContain('registry contracts do not match testnet');
    expect(badgeDifferences(moved, b)).toEqual(['contracts.cis8004']);
    expect(badgeDifferences({ ...b, registrations: [] }, b)).toEqual(['registrations']);
  });
});
