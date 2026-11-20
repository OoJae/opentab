/**
 * The part of `pg` 8.23.1 this service uses. `pg` ships no type declarations and `@types/pg` is not
 * a dependency, so this declares exactly the surface `pgSqlClient` and `main.ts` touch.
 */
declare module 'pg' {
  export interface PoolConfig {
    connectionString?: string;
    /** Server startup options, for example `-c search_path=facilitator`. */
    options?: string;
    max?: number;
    idleTimeoutMillis?: number;
    connectionTimeoutMillis?: number;
    statement_timeout?: number;
  }
  export interface QueryResult<R> {
    rows: R[];
    rowCount: number | null;
  }
  export class Pool {
    constructor(config?: PoolConfig);
    query<R = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<QueryResult<R>>;
    end(): Promise<void>;
    on(event: 'error', listener: (err: Error) => void): this;
  }
}
