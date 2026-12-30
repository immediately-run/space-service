// db.ts — schema migrations. An object that nobody created has no schema and gets none by being
// asked about: only what creates it runs `migrate` on an empty database (§5.5.5).
import type { Store } from './ports';
import { MIGRATIONS, type Migration } from '../migrations/index';

export function migrate(store: Store, migrations: readonly Migration[] = MIGRATIONS): void {
  store.script('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)');
  const done = new Set(store.exec<{ version: number }>('SELECT version FROM schema_migrations').toArray().map((r) => r.version));
  for (const m of migrations) {
    if (done.has(m.version)) continue;
    store.transaction(() => {
      store.script(m.sql);
      store.exec('INSERT INTO schema_migrations (version) VALUES (?)', m.version).toArray();
    });
  }
}

/** Whether a database holds nothing. Cloudflare keeps a table of its own there, for the alarm. */
export const isEmpty = (exec: Store['exec']): boolean => exec("SELECT 1 AS x FROM sqlite_master WHERE name NOT GLOB '_cf_*' LIMIT 1").toArray().length === 0;
