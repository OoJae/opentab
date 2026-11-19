/**
 * {@link RegistryMcp} over `@opentab/registry`'s `HostedRegistry`: every call carries
 * `network: "testnet"`, honours Retry-After and is never cached (builders depend on live nonces).
 */
import type { HostedRegistry } from '@opentab/registry';
import type { RegistryMcp } from '../ports.js';

export class HostedRegistryMcp implements RegistryMcp {
  readonly #hosted: HostedRegistry;

  constructor(hosted: HostedRegistry) {
    this.#hosted = hosted;
  }

  call(tool: string, args: Readonly<Record<string, unknown>>): Promise<unknown> {
    return this.#hosted.callTool(tool, args, { cache: false });
  }

  async checkBadge(badge: string): Promise<{ badgeValid: boolean; issues: readonly string[] }> {
    const v = await this.#hosted.checkBadge(badge, { cache: false });
    return { badgeValid: v.badgeValid, issues: v.issues.map((i) => (typeof i === 'string' ? i : JSON.stringify(i))) };
  }
}
