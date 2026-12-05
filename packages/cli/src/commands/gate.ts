/**
 * `opentab gate up`: prints the tab-gate configuration (an env file) and the `docker run` line that
 * puts an HTTP API on tabs (services/tab-gate). Nothing is started and no secret is printed: the
 * passthrough secret stays a file path.
 */
import { formatContractAddress } from '@opentab/codec';
import { z } from 'zod';
import { keydPath, NOT_IN_URL, setVariable } from '../config.js';
import { CliError } from '../errors.js';
import { type Report, ReportBuilder, UNPRINTABLE } from '../report.js';
import type { CommandEnv } from './env.js';

/** The price table of `gate up` and of `init --role seller` when none is given: one CCD a GET. */
export const DEFAULT_PRICES = '{"GET /*":"1000000"}';

const pricesSchema = z.record(z.string().regex(/^([A-Z]+ )?\/\S*$/).max(256), z.string().regex(/^[1-9][0-9]{0,19}$/)).refine((p) => Object.keys(p).length > 0, 'at least one priced route');

export interface GateArgs {
  readonly sellerToken: string | undefined;
  readonly upstream: string | undefined;
  readonly publicUrl: string | undefined;
  readonly prices: string;
  readonly mode: string;
  readonly keydKey: string;
  readonly exactPrice: string | undefined;
  readonly image: string;
}

function url(v: string | undefined, name: string, httpsOnly: boolean, missing = `gate up needs ${name}`): string {
  if (v === undefined) throw new CliError('usage', missing);
  // new URL() drops a line break inside a URL; the env file below prints the value as given.
  if (NOT_IN_URL.test(v)) throw new CliError('usage', `${name} holds a space or a control character`);
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new CliError('usage', `${name} is not a URL`);
  }
  if (httpsOnly ? u.protocol !== 'https:' : u.protocol !== 'https:' && u.protocol !== 'http:') throw new CliError('usage', `${name} must be ${httpsOnly ? 'https' : 'http(s)'}`);
  return v.replace(/\/+$/, '');
}

const ONE_LINE = new RegExp(UNPRINTABLE.source, 'u');

/** An option printed into the env file or the docker line as given: one line, no control character. */
function oneLine(v: string, name: string): string {
  if (ONE_LINE.test(v)) throw new CliError('usage', `${name} holds a control character`);
  return v;
}

export function gateUp(env: CommandEnv, a: GateArgs): Report {
  if (a.sellerToken === undefined || !/^(0|[1-9][0-9]{0,19})$/.test(a.sellerToken)) throw new CliError('usage', 'gate up needs --seller-token <CIS-8004 token id>');
  const publicUrl = url(a.publicUrl ?? env.config.publicBaseUrl ?? undefined, '--public-url', true, `gate up needs --public-url, or ${setVariable(env.io.env, 'OPENTAB_PUBLIC_BASE_URL')}`);
  const upstream = url(a.upstream, '--upstream', false);
  const facilitator = env.config.facilitatorUrl;
  if (facilitator === null) throw new CliError('usage', setVariable(env.io.env, 'OPENTAB_FACILITATOR_URL'));
  const keydKey = oneLine(a.keydKey, '--key');
  const image = oneLine(a.image, '--image');
  const keydSocket = oneLine(keydPath(env.io.env, 'OPENTAB_KEYD_SOCKET', env.config.keydSocket), 'OPENTAB_KEYD_SOCKET');
  let prices: Record<string, string>;
  try {
    prices = pricesSchema.parse(JSON.parse(a.prices));
  } catch {
    throw new CliError('usage', '--prices must be JSON mapping "[METHOD ]PATH" to microCCD, e.g. {"GET /v1/*":"1000000"}');
  }
  if (a.mode !== 'full' && a.mode !== 'passthrough') throw new CliError('usage', '--mode must be full or passthrough');
  if (a.exactPrice !== undefined && !/^[1-9][0-9]{0,19}$/.test(a.exactPrice)) throw new CliError('usage', '--exact-price must be microCCD');
  const vars: [string, string][] = [
    ['PUBLIC_URL', publicUrl],
    ['UPSTREAM_URL', upstream],
    ['SELLER_TOKEN', a.sellerToken],
    ['BUREAU', formatContractAddress(env.config.bureau).replace(/[<>]/g, '')],
    ['PRICES', JSON.stringify(prices)],
    ['FACILITATOR_URL', facilitator],
    ['KEYD_SOCKET', '/run/opentab/keyd.sock'],
    ['KEYD_SELLER_KEY', keydKey],
    ['MODE', a.mode],
    ['STORE_PATH', '/data/tab-gate.sqlite'],
  ];
  if (a.mode === 'passthrough') vars.push(['PASSTHROUGH_SECRET_FILE', '/run/secrets/tab-gate-upstream']);
  if (a.exactPrice !== undefined) vars.push(['EXACT_PRICE_MICROCCD', a.exactPrice]);
  // No quotes around any value: `docker run --env-file` passes everything after `=` literally, so a
  // quoted PRICES would reach tab-gate with its quotes and fail to parse as JSON at start. Every value
  // is one line (PRICES is re-serialized JSON of validated routes, which hold no whitespace but the
  // space after a method).
  const envFile = vars.map(([k, v]) => `${k}=${v}`).join('\n');
  const run = [
    'docker run -d --name tab-gate -p 8403:8403',
    '--env-file tab-gate.env',
    `-v ${keydSocket}:/run/opentab/keyd.sock`,
    '-v tab-gate-data:/data',
    ...(a.mode === 'passthrough' ? ['-v ./tab-gate-upstream.secret:/run/secrets/tab-gate-upstream:ro'] : []),
    image,
  ].join(' \\\n  ');
  const rb = new ReportBuilder(`tab-gate for seller ${a.sellerToken}`);
  rb.check('configuration is complete', true, 'save the env file as tab-gate.env, then run the docker line');
  // Lines the CLI wrote from checked options, each value one line (url and oneLine above), printed
  // as they are to be saved and run.
  rb.block('tab-gate.env', `\n${envFile}`);
  rb.block('docker', `\n${run}`);
  rb.fact('build the image', 'docker build -f services/tab-gate/Dockerfile -t opentab-tab-gate .   (from the repository root)');
  rb.fact('needs', 'the seller registered with tab_bureau.registerSeller (opentab init --role seller) and keyd serving the seller key');
  // The image runs tab-gate as its node user (infra/entrypoint.mjs), and keyd makes its socket 0600
  // for the user that started it; tab-gate also refuses a secret file other users could read.
  rb.fact(
    'host',
    `tab-gate runs as uid 1000 in the container, so keyd's socket${a.mode === 'passthrough' ? ' and the secret file (mode 600)' : ''} must belong to uid 1000 on the host: a Linux host where keyd runs as uid 1000. Docker Desktop on macOS runs containers in a VM and generally cannot reach a host Unix socket through a bind mount`,
  );
  return rb.build();
}
