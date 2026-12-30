// usedTokens.ts — the Node host's store of tokens that work once: one file for all of them, in the
// data directory, so that a token stays used across a restart.
import type { ReplayStore } from '@immediately-run/edge-auth';
import type { Clock } from '../core/ports';
import { LazyStore } from './objects';
import { openSharedStore } from './store';

export class UsedTokens implements ReplayStore {
  private readonly store: LazyStore;
  constructor(path: string, private readonly clock: Clock) {
    this.store = new LazyStore(path, openSharedStore);
  }

  async use(id: string, keepUntil: number): Promise<boolean> {
    return this.store.transaction(() => {
      this.store.script('CREATE TABLE IF NOT EXISTS used (id TEXT PRIMARY KEY, keep_until INTEGER NOT NULL)');
      this.store.exec('DELETE FROM used WHERE keep_until <= ?', this.clock.now()).toArray();
      return this.store.exec('INSERT INTO used (id, keep_until) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING id', id, keepUntil).toArray().length === 1;
    });
  }

  close(): void {
    this.store.close();
  }
}
