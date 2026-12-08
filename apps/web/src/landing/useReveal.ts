/**
 * Reveals: each `.reveal` or `.line-mask` inside the container gets `is-in` once, as it comes
 * within the bottom 15% of the viewport. Without IntersectionObserver everything shows at once.
 */
import { type RefObject, useEffect } from 'react';

export function useReveal(container: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const root = container.current;
    if (root === null) return;
    const items = Array.from(root.querySelectorAll<HTMLElement>('.reveal, .line-mask'));
    if (typeof IntersectionObserver !== 'function') {
      for (const el of items) el.classList.add('is-in');
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          e.target.classList.add('is-in');
          io.unobserve(e.target);
        }
      },
      { rootMargin: '0px 0px -15% 0px' },
    );
    for (const el of items) io.observe(el);
    return () => io.disconnect();
  }, [container]);
}
