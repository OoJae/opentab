/**
 * The route of the Claude call in progress, carried in async context. `createClaude` sets it
 * around every SDK call so a fake client can answer by route without anything route-related being
 * sent to the API. Code that calls the SDK directly can label its calls with {@link withRoute}.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage<string>();

const ROUTE_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;

/** Throws a TypeError unless `route` is a short lowercase identifier such as `meter.ask`. */
export function assertRoute(route: string): void {
  if (!ROUTE_RE.test(route)) throw new TypeError(`invalid route ${JSON.stringify(route.slice(0, 80))}: use [a-z0-9._:-], at most 64 characters`);
}

/** Runs `fn` with `route` as the current Claude route. */
export function withRoute<T>(route: string, fn: () => T): T {
  assertRoute(route);
  return storage.run(route, fn);
}

/** The current Claude route, if any. */
export function currentRoute(): string | undefined {
  return storage.getStore();
}
