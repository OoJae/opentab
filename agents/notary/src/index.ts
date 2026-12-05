/**
 * @opentab/agent-notary: Notary, a badge clinic for Agent Cards on Concordium testnet.
 *
 * - rules, lint   deterministic lint rules (A2A v1.0, URLs, badge, registry, ccd-tab/v1)
 * - repair/       deterministic transforms, the prose-only model edit, guards, setAgentURI
 * - exact         x402 exact-only payment for the repair API (@x402/core + our facilitator)
 * - api           the tab-paid detailed lint behind tab-gate (private listener)
 * - public        free lint, rules, recheck, catalog, card, A2A, repair, and the edge to tab-gate
 */
export { createNotaryApi, type NotaryApiDeps } from './api.js';
export { Limiter, notaryCard, type NotaryCardInput, NOTARY_SKILLS, type NotarySkillDeps, notarySkills } from './card.js';
export { loadNotaryEnv, type NotaryEnv, notaryEnvShape } from './config.js';
export { type AgentFacts, registryIdentifiers, textIdentifiers } from './identifiers.js';
export {
  ATTEMPT_WINDOW_MS,
  type AttemptCheck,
  DELIVERY_RETENTION_MS,
  exactExpiryMs,
  exactOnly,
  type ExactOnlyOptions,
  exactPaymentBinding,
  exactSender,
  type KeptRepair,
  MAX_KEPT_BYTES,
  MAX_KEPT_REPAIRS,
  MODEL_CALL_HEADER,
  NONCE_HOLD_MS,
  PaymentLog,
  SETTLED_REDEEM_MS,
  UNSETTLED_ATTEMPTS,
  UNSETTLED_GLOBAL_ATTEMPTS,
  GLOBAL_ATTEMPT_WINDOW_MS,
} from './exact.js';
export { A2A_CLIENT, addressKey, ClientLimiter, clientKey, FreeChecks, type FreeChecksOptions, type FreeClient, ipv6Key, type ProxyMode, proxyModeOf, TtlCache } from './free.js';
export { type LintMode, type LintReport, type LintSubject, lintSubject } from './lint.js';
export { type Catalog, type CatalogEndpoint, CCD, NOTARY_ENDPOINTS, NOTARY_PRICES, notaryCatalog, notaryPricesJson, REPAIR_PRICE_MICROCCD } from './prices.js';
export { createNotaryPublic, type NotaryPublicOptions } from './public.js';
export { type HostedBadgeCheck, recheck, type RecheckResult } from './recheck.js';
export { type FieldChange, fieldDiff } from './repair/diff.js';
export {
  applyEdit,
  CLAIM_WORDING,
  editProse,
  type EditProseOptions,
  editViolation,
  type Explanation,
  PROSE_ROUTE,
  PROSE_SYSTEM,
  ProseEdit,
  type ProseOutcome,
  proseOf,
  templateExplanations,
} from './repair/prose.js';
export {
  type LintSummary,
  type ModelSlots,
  proseFloor,
  repairCard,
  type RepairDeps,
  type RepairOutcome,
  RepairRequest,
  type RepairResult,
  REPAIRS_BUSY_RETRY_S,
} from './repair/repair.js';
export { transformCard, type TransformResult } from './repair/transforms.js';
export { RULE_IDS, ruleCatalogue, RULES, type RuleId, type RuleResult, type RuleStatus, type Severity } from './rules.js';
export {
  type CardFetcher,
  ChainUnavailableError,
  inlineBytes,
  inlineCard,
  LintRequest,
  type NotaryChain,
  readAgent,
  readSigners,
  resolveSubject,
  type SubjectDeps,
  tokenParam,
} from './subject.js';
export { cardHosts, type CardUrl, cardUrls, textHosts, type UrlProblem, urlProblems, visibleText } from './urls.js';
