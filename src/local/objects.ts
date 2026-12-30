// objects.ts — the Node host's stand-in for Durable Objects: one live object for each name, with its
// database, for as long as somebody uses it.
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isEmpty } from '../core/db';
import type { Store } from '../core/ports';
import { openStore } from './store';

export const MEMORY = ':memory:';

/** A database that is opened, and its file made, by the first thing that needs it. */
export class LazyStore implements Store {
  private opened: { db: DatabaseSync; store: Store } | null = null;
  constructor(private readonly path: string, private readonly openAt: typeof openStore = openStore) {}

  private get store(): Store {
    if (!this.opened) {
      if (this.path !== MEMORY) mkdirSync(dirname(this.path), { recursive: true });
      this.opened = this.openAt(this.path);
    }
    return this.opened.store;
  }

  exec: Store['exec'] = (query, ...params) => this.store.exec(query, ...params);
  script(sql: string): void {
    this.store.script(sql);
  }
  transaction<T>(fn: () => T): T {
    return this.store.transaction(fn);
  }

  /** Asking makes no file. */
  empty(): boolean {
    if (!this.opened && (this.path === MEMORY || !existsSync(this.path))) return true;
    return isEmpty(this.exec);
  }
  close(): void {
    this.opened?.db.close();
    this.opened = null;
  }
  /** Closing it first leaves no log beside the file that a new one could read. */
  erase(): void {
    this.close();
    if (this.path !== MEMORY) rmSync(this.path, { force: true });
  }
}

interface Live<O> {
  object: O;
  store: LazyStore;
  users: number;
}

/** The live objects of one class. */
export class Objects<O> {
  private readonly live = new Map<string, Live<O>>();
  constructor(
    private readonly path: (name: string) => string,
    private readonly make: (name: string, store: LazyStore) => O,
    private readonly dropped: (object: O) => void = () => undefined,
  ) {}

  /** The object, held until `release`. While anybody holds it there is only this one. */
  hold(name: string): O {
    let it = this.live.get(name);
    if (!it) {
      const store = new LazyStore(this.path(name));
      this.live.set(name, (it = { object: this.make(name, store), store, users: 0 }));
    }
    it.users++;
    return it.object;
  }

  /** Close it after its last user; its next one opens it again. One in memory is its only copy, so it stays. */
  release(name: string): void {
    const it = this.live.get(name);
    if (!it || --it.users > 0 || (this.path(name) === MEMORY && !it.store.empty())) return;
    this.drop(name, it);
  }

  async use<T>(name: string, fn: (object: O) => Promise<T> | T): Promise<T> {
    const object = this.hold(name);
    try {
      return await fn(object);
    } finally {
      this.release(name);
    }
  }

  stop(): void {
    for (const [name, it] of this.live) this.drop(name, it);
  }

  private drop(name: string, it: Live<O>): void {
    this.live.delete(name);
    this.dropped(it.object);
    it.store.close();
  }
}
