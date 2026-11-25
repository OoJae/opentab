/**
 * The onboarding adapters of the live environment: the registry reader and the hosted-registry MCP
 * client. live.ts imports this module only when a command asks for one of them (`init`,
 * `notary repair`), so the verify kit never loads them. The card fetch is liveCards.ts.
 */
export { GrpcOnboardChain, HostedRegistryMcp } from '@opentab/onboard';
export { HostedRegistry, RegistryReader } from '@opentab/registry';
