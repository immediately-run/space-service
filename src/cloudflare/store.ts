// store.ts — a Durable Object's own SQLite as the core's Store: the same synchronous interface,
// unchanged. Only the SQL storage API is used, never the key-value one.
import { isEmpty } from '../core/db';
import type { Cursor, Row, SqlValue, Store } from '../core/ports';

export function durableStore(storage: DurableObjectStorage): Store {
  const exec = <T = Row>(query: string, ...params: unknown[]) => storage.sql.exec(query, ...(params as SqlValue[])) as unknown as Cursor<T>;
  return {
    exec,
    script: (sql: string) => void storage.sql.exec(sql),
    transaction: <T>(fn: () => T) => storage.transactionSync(fn),
    empty: () => isEmpty(exec),
  };
}
