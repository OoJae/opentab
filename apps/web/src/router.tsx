/**
 * A small history router: the app's few routes need no more. Links are real anchors, so they work
 * without JavaScript-aware behaviour (middle-click, open in new tab).
 */
import { type AnchorHTMLAttributes, createContext, type MouseEvent, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';

export type Route =
  | { readonly name: 'home' }
  | { readonly name: 'line'; readonly agent: string }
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
    default:
      return NOT_FOUND;
  }
}

export interface AppLocation {
  readonly pathname: string;
  readonly hash: string;
}

interface RouterValue {
  readonly location: AppLocation;
  readonly navigate: (to: string) => void;
}

const RouterContext = createContext<RouterValue | null>(null);

function readLocation(): AppLocation {
  return { pathname: window.location.pathname, hash: window.location.hash };
}

export function RouterProvider({ children }: { children: ReactNode }) {
  const [location, setLocation] = useState<AppLocation>(readLocation);
  useEffect(() => {
    const update = (): void => setLocation(readLocation());
    window.addEventListener('popstate', update);
    window.addEventListener('hashchange', update);
    return () => {
      window.removeEventListener('popstate', update);
      window.removeEventListener('hashchange', update);
    };
  }, []);
  const navigate = useCallback((to: string) => {
    window.history.pushState(null, '', to);
    setLocation(readLocation());
    document.getElementById('main')?.focus();
  }, []);
  const value = useMemo(() => ({ location, navigate }), [location, navigate]);
  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>;
}

export function useRouter(): RouterValue {
  const value = useContext(RouterContext);
  if (value === null) throw new Error('RouterProvider is missing');
  return value;
}

type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & { readonly to: string };

/** An in-app link: a plain anchor whose ordinary clicks navigate without a reload. */
export function Link({ to, onClick, children, ...rest }: LinkProps) {
  const { navigate } = useRouter();
  const handle = (e: MouseEvent<HTMLAnchorElement>): void => {
    onClick?.(e);
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
  return (
    <a href={to} onClick={handle} {...rest}>
      {children}
    </a>
  );
}
