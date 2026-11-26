/** Small React hooks shared by the pages. */
import { type DependencyList, useCallback, useEffect, useState } from 'react';

export type AsyncState<T> =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly data: T }
  | { readonly status: 'error'; readonly error: unknown };

/** Runs `load` when `deps` change; stale answers are dropped. `reload` runs it again. */
export function useAsync<T>(load: () => Promise<T>, deps: DependencyList): AsyncState<T> & { reload: () => void } {
  const [state, setState] = useState<AsyncState<T>>({ status: 'loading' });
  const [round, setRound] = useState(0);
  useEffect(() => {
    let alive = true;
    setState({ status: 'loading' });
    load().then(
      (data) => {
        if (alive) setState({ status: 'ready', data });
      },
      (error: unknown) => {
        if (alive) setState({ status: 'error', error });
      },
    );
    return () => {
      alive = false;
    };
    // `load` is recreated on every render; `deps` and `round` decide when to run it.
  }, [...deps, round]);
  const reload = useCallback(() => setRound((r) => r + 1), []);
  return { ...state, reload };
}

/**
 * Scrolls to the element the URL's fragment names once a page has rendered: the browser looks for
 * it before the app has drawn the page, so a link such as `/guides/agent-wallet#check` would
 * otherwise open at the top.
 */
export function useFragmentTarget(): void {
  useEffect(() => {
    let id: string;
    try {
      id = decodeURIComponent(window.location.hash.slice(1));
    } catch {
      return;
    }
    if (id !== '') document.getElementById(id)?.scrollIntoView?.();
  }, []);
}

/** Sets the document title while a page is shown. */
export function useTitle(title: string): void {
  useEffect(() => {
    document.title = title === '' ? 'OpenTab' : `${title} · OpenTab`;
  }, [title]);
}
