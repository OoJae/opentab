/**
 * The app's routes and how a pathname maps to one. Pure (no React), so the server answers 404 for
 * exactly the paths the app itself has no page for (server/app.ts), while every route the app has
 * still gets index.html.
 */
export type Route =
  | { readonly name: 'home' }
  | { readonly name: 'line'; readonly agent: string }
  /** `/close/<lineId>`: the line's owner closes it ("Freeze this agent"; the page checks the id). */
  | { readonly name: 'close'; readonly lineId: string }
  | { readonly name: 'init' }
  | { readonly name: 'dashboard' }
  /** `/agents`: OpenTab's agents, read from the chain and their pinned cards, and checked. */
  | { readonly name: 'agents' }
  | { readonly name: 'standing'; readonly key: string | null }
  /** `/verify`, or `/verify/<id>` for one run record (the page checks the id). */
  | { readonly name: 'verify'; readonly run?: string }
  /** `/build`: how another team's agent uses OpenTab. */
  | { readonly name: 'build' }
  /** `/guides/agent-wallet`: the raw agentWallet proof, byte by byte. */
  | { readonly name: 'agentWalletGuide' }
  /** `/statement/<lineId>`: one credit line's tabs and settlements (the page checks the id). */
  | { readonly name: 'statement'; readonly lineId: string }
  /** `/sellers`: the sellers registered with tab_bureau and their policies. */
  | { readonly name: 'sellers' }
  /** `/brand`: the brand: marks, palette, type, motion and the asset files. */
  | { readonly name: 'brand' }
  | { readonly name: 'notFound' };

const NOT_FOUND: Route = { name: 'notFound' };

function segment(raw: string | undefined): string | null {
  if (raw === undefined || raw === '') return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** Maps a pathname to a route. Unknown paths are notFound. */
export function matchRoute(pathname: string): Route {
  const parts = pathname.split('/').filter((p) => p !== '');
  const [head, second, ...rest] = parts;
  if (head === undefined) return { name: 'home' };
  if (rest.length > 0) return NOT_FOUND;
  switch (head) {
    case 'line': {
      const agent = segment(second);
      return agent === null ? NOT_FOUND : { name: 'line', agent };
    }
    case 'close': {
      const lineId = segment(second);
      return lineId === null ? NOT_FOUND : { name: 'close', lineId };
    }
    case 'init':
      return second === undefined ? { name: 'init' } : NOT_FOUND;
    case 'dashboard':
      return second === undefined ? { name: 'dashboard' } : NOT_FOUND;
    case 'agents':
      return second === undefined ? { name: 'agents' } : NOT_FOUND;
    case 'verify':
      return second === undefined ? { name: 'verify' } : { name: 'verify', run: segment(second) ?? '' };
    case 'standing':
      return second === undefined ? { name: 'standing', key: null } : { name: 'standing', key: segment(second) ?? '' };
    case 'build':
      return second === undefined ? { name: 'build' } : NOT_FOUND;
    case 'guides':
      return second === 'agent-wallet' ? { name: 'agentWalletGuide' } : NOT_FOUND;
    case 'statement': {
      const lineId = segment(second);
      return lineId === null ? NOT_FOUND : { name: 'statement', lineId };
    }
    case 'sellers':
      return second === undefined ? { name: 'sellers' } : NOT_FOUND;
    case 'brand':
      return second === undefined ? { name: 'brand' } : NOT_FOUND;
    default:
      return NOT_FOUND;
  }
}
