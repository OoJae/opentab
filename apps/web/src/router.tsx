/**
 * A small history router: the app's few routes need no more. Links are real anchors, so they work
 * without JavaScript-aware behaviour (middle-click, open in new tab).
 */
import { flushSync } from 'react-dom';
import { type AnchorHTMLAttributes, createContext, type MouseEvent, type ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';

export { matchRoute, type Route } from './routes.js';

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
    const show = (): void => {
      flushSync(() => setLocation(readLocation()));
      if (document.documentElement.scrollTop > 0) window.scrollTo(0, 0);
      document.getElementById('main')?.focus();
    };
    // A page change is a short cross-fade (styles/motion.css), where the browser can and motion is welcome.
    const start = (document as Document & { startViewTransition?: (update: () => void) => unknown }).startViewTransition;
    const calm = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (typeof start === 'function' && !calm) start.call(document, show);
    else show();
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
