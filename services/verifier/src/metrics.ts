/**
 * In-process counters, rendered in the Prometheus text format at `GET /metrics` (internal only).
 * Label values are refusal codes and outcomes, never request data.
 */

export class Metrics {
  readonly #counters = new Map<string, number>();

  inc(name: string, labels: Readonly<Record<string, string>> = {}): void {
    const key = `${name}${renderLabels(labels)}`;
    this.#counters.set(key, (this.#counters.get(key) ?? 0) + 1);
  }

  get(name: string, labels: Readonly<Record<string, string>> = {}): number {
    return this.#counters.get(`${name}${renderLabels(labels)}`) ?? 0;
  }

  render(): string {
    return [...this.#counters.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `opentab_verifier_${k} ${v}`)
      .join('\n')
      .concat('\n');
  }
}

function renderLabels(labels: Readonly<Record<string, string>>): string {
  const entries = Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : 1));
  if (entries.length === 0) return '';
  return `{${entries.map(([k, v]) => `${k}="${v.replace(/[\\"\n]/g, '_')}"`).join(',')}}`;
}
