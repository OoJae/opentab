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
export { Limiter, notaryCard, type NotaryCardInput, NOTARY_SKILLS, notarySkills } from './card.js';
export { loadNotaryEnv, type NotaryEnv, notaryEnvShape } from './config.js';
export { type AgentFacts, registryIdentifiers, textIdentifiers } from './identifiers.js';
export { exactOnly, type ExactOnlyOptions, PaymentLog } from './exact.js';
export { type LintMode, type LintReport, type LintSubject, lintSubject } from './lint.js';
export { type Catalog, type CatalogEndpoint, CCD, NOTARY_ENDPOINTS, NOTARY_PRICES, notaryCatalog, notaryPricesJson, REPAIR_PRICE_MICROCCD } from './prices.js';
export { createNotaryPublic, type NotaryPublicOptions } from './public.js';
export { type HostedBadgeCheck, recheck, type RecheckResult } from './recheck.js';
export { type FieldChange, fieldDiff } from './repair/diff.js';
export { applyEdit, editProse, type EditProseOptions, editViolation, type Explanation, PROSE_ROUTE, PROSE_SYSTEM, ProseEdit, type ProseOutcome, proseOf, templateExplanations } from './repair/prose.js';
export { type LintSummary, repairCard, type RepairDeps, type RepairOutcome, RepairRequest, type RepairResult } from './repair/repair.js';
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
