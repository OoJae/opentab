/**
 * Starts the uptime monitor from the environment:
 *
 * - `DOMAIN` (required): the public domain, `https://<role>.<DOMAIN>` (Railway: the shared
 *   `PUBLIC_DOMAIN`);
 * - `INTERVAL_MS` (default 60000, 30000 to 3600000): one probe round per interval;
 * - `DATA_DIR` (default `/data/uptime`): where the rounds are stored (a Railway volume);
 * - `CARDS_DIR` (default the repository's `infra/cards`): the committed agent cards, read again
 *   before every round;
 * - `ALERT_WEBHOOK` (optional, a secret): where push alerts go (src/alert.ts); unset, transitions
 *   are only logged;
 * - `ALERT_MIN_INTERVAL_MS` (default 300000, 10000 to 3600000): at most one alert message per
 *   interval after the first;
 * - `PORT` (default 8080), `LOG_LEVEL` (default `info`).
 */
import path from 'node:path';
import { createLogger, envFields, loadEnv, startServer } from '@opentab/agent-kit';
import { z } from 'zod';
import { committedCards, ENDPOINTS } from '../../../scripts/ops/uptime.js';
import { createAlerter, webhookKind } from './alert.js';
import { createUptimeApp } from './app.js';
import { startMonitor } from './monitor.js';
import { SampleStore } from './samples.js';

const env = loadEnv({
  PORT: envFields.port(8080),
  DOMAIN: z.string().regex(/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'a lowercase domain name, e.g. useopentab.com'),
  INTERVAL_MS: z.coerce.number().int().min(30_000).max(3_600_000).default(60_000),
  DATA_DIR: z.string().min(1).default('/data/uptime'),
  CARDS_DIR: z.string().min(1).optional(),
  // The URL is never echoed: a bad value is reported by the variable's name only.
  ALERT_WEBHOOK: z
    .string()
    .max(2048)
    .refine((u) => webhookKind(u) !== null, 'an https URL (ntfy topic, Discord or Slack webhook) without credentials in it')
    .optional(),
  ALERT_MIN_INTERVAL_MS: z.coerce.number().int().min(10_000).max(3_600_000).default(300_000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});
const log = createLogger({ name: 'uptime', level: env.LOG_LEVEL });
const startedAt = Date.now();
const cardsDir = env.CARDS_DIR ?? path.resolve(import.meta.dirname, '..', '..', '..', 'infra', 'cards');
const agentRoles = ENDPOINTS.filter((e) => e.agent).map((e) => e.role);
const loadCards = () => committedCards(cardsDir, agentRoles);
const cards = await loadCards();
const store = new SampleStore(env.DATA_DIR);
const initial = await store.latest();
const alerter = env.ALERT_WEBHOOK === undefined ? null : createAlerter({ url: env.ALERT_WEBHOOK, minIntervalMs: env.ALERT_MIN_INTERVAL_MS, log });
const monitor = startMonitor({
  endpoints: ENDPOINTS,
  domain: env.DOMAIN,
  committedCards: (role) => cards.get(role) ?? new Set(),
  loadCards,
  alerter,
  store,
  intervalMs: env.INTERVAL_MS,
  log,
  initial,
});
const app = createUptimeApp({
  store,
  intervalMs: env.INTERVAL_MS,
  roles: ENDPOINTS.map((e) => e.role),
  domain: env.DOMAIN,
  latest: monitor.latest,
  storeFailure: monitor.storeFailure,
  startedAt,
  log,
});
const server = await startServer(app, env.PORT, { log });
log('info', 'uptime monitor started', {
  domain: env.DOMAIN,
  intervalMs: env.INTERVAL_MS,
  endpoints: ENDPOINTS.length,
  dataDir: env.DATA_DIR,
  previousRound: initial?.at ?? null,
  // The kind only: the URL is the credential.
  alerts: alerter === null ? 'off' : alerter.kind,
});

const shutdown = (signal: string): void => {
  log('info', 'shutting down', { signal });
  void Promise.all([monitor.stop(), server.close()])
    .then(() => alerter?.stop())
    .finally(() => process.exit(0));
};
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
