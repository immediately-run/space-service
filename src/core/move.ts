// move.ts — a space that moves here from another store (STORE_PORTABILITY_SPEC §5.5.3, *Moving a space
// here*). Its files' blobs are copied first, under keys that another object reserves for one try at the
// move. `import` fills the space, `activate` takes the keys over and makes it live, and `abort` gives
// the try up. Each can stop anywhere, and repeating it finishes.
import { Budget } from '@immediately-run/edge-auth';
import { setHead } from './files';
import { spaceRow, stateOf, type SpaceRow } from './members';
import type { Ports, Reservations, Reserved, Store } from './ports';
import { ACT, blobOf, conflict, ERROR, fail, FORBIDDEN, ok, OUTAGE_RETRY_AFTER, parseImport, parseTry, ROLE, SPACE_KIND, type BlobRef, type Import, type Reply } from './protocol';
import { migrate } from './db';
import { reschedule } from './session';

/** What a space answers while its members and its tombstone can't change, or it waits in vain. */
export const LATER: Reply = fail(ERROR.unavailable, { retryAfter: OUTAGE_RETRY_AFTER });
/** The most files that one refusal names. */
const PATHS_NAMED = 500;

export type MoveAct = typeof ACT.import | typeof ACT.activate | typeof ACT.abort;

export class Moves {
  /** One of the three runs. It takes no part in what is stored: the steps below hold without it. */
  private running = false;

  /** `here` says whether there is a space, which `import` and `abort` change. */
  constructor(private readonly ports: Ports, private readonly here: { exists: boolean }) {}

  /** Whether this verb may write where there is no space, so that its token is used up there too. */
  mayBegin(act: MoveAct, sent: unknown): boolean {
    return act === ACT.abort || (act === ACT.import && Boolean(parseImport(sent)?.space));
  }

  /** Begin one of the three in this turn, or refuse. The rest runs after it. */
  begin(act: MoveAct, sent: unknown): Reply | (() => Promise<Reply>) {
    const q = act === ACT.import ? parseImport(sent) : parseTry(sent);
    if (!q) return this.here.exists ? fail(ERROR.invalid) : FORBIDDEN;
    if (this.running) return LATER;
    this.running = true;
    const budget = new Budget();
    return async () => {
      try {
        if (act === ACT.import) return await this.import(q as Import, budget);
        return await (act === ACT.activate ? this.activate(q.import, budget) : this.abort(q.import, budget));
      } finally {
        this.running = false;
      }
    };
  }

  /** The old copy is closed for good, so who is in the space may change. */
  confirm(sent: unknown): Reply {
    const q = parseTry(sent);
    if (!q) return fail(ERROR.invalid);
    const space = this.space()!;
    const state = stateOf(space);
    if (space.import_id !== q.import) return conflict({ state, anotherTry: true });
    if (space.state !== 'active') return conflict({ state });
    this.ports.store.exec('UPDATE space SET frozen = 0').toArray();
    return ok({ state });
  }

  private space(): SpaceRow | null {
    return this.here.exists ? spaceRow(this.ports.store) : null;
  }

  /** An answer of the object that holds the keys, or null without one. */
  private async ask<T>(budget: Budget, question: (r: Reservations) => Promise<T>): Promise<T | null> {
    const { reservations } = this.ports;
    if (!reservations) return null;
    try {
      return await budget.wait(() => question(reservations));
    } catch {
      return null;
    }
  }

  /** Refuse, unless this try is being imported here. */
  private refuse(importId: string): Reply | null {
    const space = this.space();
    if (!space) return FORBIDDEN;
    const state = stateOf(space);
    if (space.import_id !== importId) return conflict({ state, anotherTry: true });
    return null;
  }

  private finished(): Reply {
    const space = this.space();
    return conflict({ ...(space ? { state: stateOf(space) } : {}), finished: true });
  }

  private lacking(paths: string[]): Reply | null {
    return paths.length ? conflict({ ...(this.here.exists ? { state: stateOf(this.space()!) } : {}), paths: paths.slice(0, PATHS_NAMED) }) : null;
  }

  private async import(q: Import, budget: Budget): Promise<Reply> {
    const { ports } = this;
    const refuse = () => (q.space && !this.here.exists ? null : this.refuse(q.import));
    const refused = await ports.turn(refuse);
    if (refused) return refused;
    const keys = await this.ask(budget, (r) => r.keys(q.import));
    return ports.turn(() => {
      if (!keys) return LATER;
      if (keys === 'aborted') return this.finished();
      return refuse() ?? this.lacking(missing(q.files, keys)) ?? this.write(q);
    });
  }

  /** What one call brings, in one transaction. The same call again writes the same. */
  private write(q: Import): Reply {
    const { store } = this.ports;
    const { owner, kind, deleted } = this.space() ?? { ...q.space!, deleted: Number(q.space!.deleted) };
    if (q.space && (q.space.owner !== owner || Number(q.space.deleted) !== deleted)) return fail(ERROR.invalid);
    if (q.members.some((m) => (m.uid === owner ? m.role !== ROLE.owner : kind === SPACE_KIND.personal))) return fail(ERROR.invalid);
    store.transaction(() => {
      if (!this.here.exists) {
        migrate(store);
        store.exec("INSERT INTO space (id, owner, kind, deleted, state, import_id, frozen) VALUES (1, ?, ?, ?, 'importing', ?, 1)", owner, kind, deleted, q.import).toArray();
        store.exec('INSERT INTO members (uid, role) VALUES (?, ?)', owner, ROLE.owner).toArray();
      }
      for (const { uid, role } of q.members) store.exec('INSERT INTO members (uid, role) VALUES (?, ?) ON CONFLICT (uid) DO UPDATE SET role = excluded.role', uid, role).toArray();
      for (const { path, data, rev } of q.files) store.exec('INSERT INTO files (path, data, rev) VALUES (?, ?, ?) ON CONFLICT (path) DO UPDATE SET data = excluded.data, rev = excluded.rev', path, data, rev).toArray();
      // No `rev` is ever higher than the space's `seq`: a checkpoint is that number.
      setHead(store, Math.max(0, ...q.files.map((f) => f.rev)));
    });
    this.here.exists = true;
    return ok({ state: 'importing' });
  }

  private async activate(importId: string, budget: Budget): Promise<Reply> {
    const { ports } = this;
    const { store } = ports;
    /** The files are compared twice: an `abort` may come in between, and answers with another word. */
    const check = (keys: Reserved[] | 'aborted') => this.refuse(importId) ?? (keys === 'aborted' ? this.finished() : this.lacking(missing(uses(store), keys)));

    const first = await ports.turn(() => (this.isLive(importId) ? 'live' : this.refuse(importId)));
    if (first && first !== 'live') return first;
    if (!first) {
      const keys = await this.ask(budget, (r) => r.keys(importId));
      if (!keys) return LATER;
      const refused = await ports.turn(() => check(keys));
      if (refused) return refused;
      const all = await this.ask(budget, (r) => r.handOver(importId));
      if (!all) return LATER;
      const still = await ports.turn(() => {
        const refused = check(all);
        if (!refused) this.goLive(all as Reserved[]);
        return refused;
      });
      if (still) return still;
    }
    // Only now, because until here nobody else holds the keys. Without an answer both do.
    const released = await this.ask(budget, (r) => r.release(importId).then(() => true));
    return released ? ports.turn(() => ok({ state: stateOf(this.space()!) })) : LATER;
  }

  private isLive(importId: string): boolean {
    const space = this.space();
    return space?.state === 'active' && space.import_id === importId;
  }

  private goLive(keys: Reserved[]): void {
    const { store, clock } = this.ports;
    store.transaction(() => {
      const used = new Set([...uses(store)].map(({ blob }) => (blob as BlobRef).key));
      for (const { key, stored } of keys) store.exec('INSERT INTO blobs (key, sha256, size, unused_since) VALUES (?, ?, ?, ?)', key, stored?.sha256 ?? null, stored?.size ?? null, used.has(key) ? null : clock.now()).toArray();
      store.exec("UPDATE space SET state = 'active'").toArray();
    });
  }

  private async abort(importId: string, budget: Budget): Promise<Reply> {
    const { ports } = this;
    const { store } = ports;
    // First the space notes it: from then on it can't go live, whenever the next step arrives.
    const held = await ports.turn(() => {
      const space = this.space();
      if (space?.import_id !== importId) return false;
      if (space.state === 'active') return conflict({ state: stateOf(space) });
      if (space.state === 'importing') store.exec("UPDATE space SET state = 'aborting'").toArray();
      return true;
    });
    if (typeof held !== 'boolean') return held;
    const noted = await this.ask(budget, (r) => r.abort(importId, held));
    if (!noted) return LATER;
    return ports.turn(() => {
      if (noted === 'finished') return this.finished();
      if (held) {
        ports.erase();
        this.here.exists = false;
        reschedule(ports);
      }
      const left = this.space();
      return ok({ state: left && stateOf(left) });
    });
  }
}

type Use = { path: string; blob: BlobRef | 'unknown' | null };

/** The files whose blob isn't reserved under its key, stored whole and with this content. */
function missing(files: Iterable<Use>, keys: Reserved[]): string[] {
  const stored = new Map(keys.map((k) => [k.key, k.stored]));
  const out: string[] = [];
  for (const { path, blob } of files) {
    if (!blob) continue;
    const copy = blob === 'unknown' ? null : stored.get(blob.key);
    if (!copy || copy.sha256 !== (blob as BlobRef).sha256 || copy.size !== (blob as BlobRef).size) out.push(path);
  }
  return out;
}

/** Every file of the space that names a blob. */
function* uses(store: Store): Generator<Use> {
  let after = '';
  for (;;) {
    const rows = store.exec<{ path: string; data: string }>(`SELECT path, data FROM files WHERE path > ? AND instr(data, '"blobRef"') > 0 ORDER BY path LIMIT 64`, after).toArray();
    for (const { path, data } of rows) {
      const blob = blobOf(JSON.parse(data));
      if (blob) yield { path, blob };
    }
    if (!rows.length) return;
    after = rows[rows.length - 1].path;
  }
}
