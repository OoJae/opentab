/**
 * The OpenTab marks (docs/brand/README.md): the wordmark, outlined from Bodoni Moda with "Tab" in its
 * italic, and the slip, a tab slip with a torn bottom, two printed lines and the settle stamp.
 * Both take their colours from the theme, so they work on paper and at night.
 */
import { WORDMARK_PATH, WORDMARK_VIEWBOX } from './wordmark.js';

export function Wordmark({ className = 'brand-wordmark' }: { readonly className?: string }) {
  return (
    <svg className={className} viewBox={WORDMARK_VIEWBOX} aria-hidden="true" focusable="false">
      <path d={WORDMARK_PATH} />
    </svg>
  );
}

export const SLIP_PATH = 'M19 8.5 Q16 8.5 16 11.5 L16 50 L21.33 55.5 L26.67 50 L32 55.5 L37.33 50 L42.67 55.5 L48 50 L48 11.5 Q48 8.5 45 8.5 Z';

export function Mark({ className = 'brand-mark' }: { readonly className?: string }) {
  return (
    <svg className={`${className} mark`} viewBox="12 6 40 52" aria-hidden="true" focusable="false">
      <path className="mark-slip" d={SLIP_PATH} />
      <path className="mark-line" d="M22 19 H41 M22 27 H33" />
      <circle className="mark-stamp" cx="42" cy="41" r="8.4" />
      <path className="mark-check" d="M38.6 41.2 L41 43.6 L45.6 38.6" />
    </svg>
  );
}
