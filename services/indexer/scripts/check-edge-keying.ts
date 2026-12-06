/**
 * READ-ONLY. Checks, from this host, that the public edge in front of an indexer replaces the
 * `X-Real-IP` a client sends, which the `railway` client rule relies on (scripts/edgeKeying.ts,
 * README "Clients and limits"). It opens six event streams with made-up `X-Real-IP` and
 * `X-Forwarded-For` values (six GET requests), then closes them. Run it after a deploy of an indexer
 * in `railway` mode with the default `SSE_MAX_PER_CLIENT` (5), and record the result.
 *
 * Usage (from services/indexer): pnpm check-edge-keying https://index.useopentab.com
 * Exit code 0: replaced (the limits hold); 1: believed (any client could pick its own key);
 * 2: inconclusive.
 */
import { checkEdgeKeying } from './edgeKeying.js';

const base = process.argv[2];
if (base === undefined || !/^https?:\/\//.test(base)) {
  console.error('usage: check-edge-keying <indexer base URL>');
  process.exit(2);
}
const r = await checkEdgeKeying(base);
console.log(JSON.stringify({ at: new Date().toISOString(), base, ...r }));
process.exit(r.verdict === 'replaced' ? 0 : r.verdict === 'believed' ? 1 : 2);
