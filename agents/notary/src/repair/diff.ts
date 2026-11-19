/**
 * A field diff between two JSON values, for the owner to review a repair: objects are compared
 * key by key, arrays element by element when their lengths match (else as a whole).
 */

export interface FieldChange {
  /** Dotted path; array indexes are numbers. `(root)` for the whole value. */
  readonly path: string;
  readonly op: 'add' | 'remove' | 'replace';
  readonly before?: unknown;
  readonly after?: unknown;
}

const MAX_CHANGES = 500;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The changes that turn `before` into `after` (at most 500). */
export function fieldDiff(before: unknown, after: unknown): FieldChange[] {
  const out: FieldChange[] = [];
  const walk = (a: unknown, b: unknown, path: string): void => {
    if (out.length >= MAX_CHANGES) return;
    const at = (k: string | number) => (path === '' ? String(k) : `${path}.${k}`);
    if (isRecord(a) && isRecord(b)) {
      for (const k of Object.keys(a)) if (!(k in b)) out.push({ path: at(k), op: 'remove', before: a[k] });
      for (const k of Object.keys(b)) {
        if (!(k in a)) out.push({ path: at(k), op: 'add', after: b[k] });
        else walk(a[k], b[k], at(k));
      }
      return;
    }
    if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
      a.forEach((x, i) => walk(x, b[i], at(i)));
      return;
    }
    if (!same(a, b)) out.push({ path: path === '' ? '(root)' : path, op: 'replace', before: a, after: b });
  };
  walk(before, after, '');
  return out.slice(0, MAX_CHANGES);
}
