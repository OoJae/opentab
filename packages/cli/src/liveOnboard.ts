/**
 * The onboarding adapters of the live environment: the registry reader, the hosted-registry MCP
 * client and the SSRF-safe card fetch. live.ts imports this module only when a command asks for
 * one of them (`init`, `notary repair`), so the verify kit never loads them.
 */
export { GrpcOnboardChain, HostedRegistryMcp, SafeCardFetcher } from '@opentab/onboard';
export { HostedRegistry, RegistryReader } from '@opentab/registry';
