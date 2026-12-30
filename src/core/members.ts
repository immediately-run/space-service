// members.ts — who may do what in a space (STORE_PORTABILITY_SPEC §5.5.2; R-STORE-5, R-STORE-6).
// The space's own database is the only authority: every decision that grants anything reads
// these tables in the turn that acts on it. Each mutation is one transaction, its check of the
// kind included — there is no trigger outside the database and no second store to disagree.
import type { Store } from './ports';
import { ROLE, SPACE_KIND, type Role, type SpaceKind, type SpacePurpose, type SpaceState } from './protocol';
import { joined, leaving } from './rights';

export interface SpaceRow {
  owner: string;
  deleted: number;
  kind: SpaceKind;
  purpose: SpacePurpose;
  seq: number;
  state: 'importing' | 'aborting' | 'active';
  /** The try at the move that brought the space here. */
  import_id: string | null;
  /** Set until the old copy of a moved space is closed: who is in it can't change yet. */
  frozen: number;
}

/** The space's row, or null before `create`. */
export function spaceRow(store: Store): SpaceRow | null {
  return store.exec<SpaceRow>('SELECT owner, deleted, kind, purpose, seq, state, import_id, frozen FROM space').toArray()[0] ?? null;
}

export const stateOf = (space: SpaceRow): SpaceState => (space.state === 'active' && space.deleted ? 'tombstoned' : space.state);

/**
 * The role `uid` holds right now, or null: no space, one that isn't active and no membership are one
 * answer (P7).
 */
export function roleOf(store: Store, uid: string): Role | null {
  const space = spaceRow(store);
  if (!space || stateOf(space) !== 'active') return null;
  return store.exec<{ role: Role }>('SELECT role FROM members WHERE uid = ?', uid).toArray()[0]?.role ?? null;
}

/** Whether the space is Shared. It says so itself: who is in it at the moment does not matter. */
export function isShared(store: Store): boolean {
  return spaceRow(store)!.kind === SPACE_KIND.shared;
}

/** Membership can change without ever lifting a contact or proposal restriction. */
export function isOrdinaryShared(store: Store): boolean {
  const space = spaceRow(store);
  return space?.kind === SPACE_KIND.shared && space.purpose === 'ordinary';
}

/** Create the space with `uid` as its anchor owner. False when it already exists. */
export function create(store: Store, uid: string, kind: SpaceKind, purpose: SpacePurpose = 'ordinary'): boolean {
  return store.transaction(() => {
    if (spaceRow(store)) return false;
    store.exec('INSERT INTO space (id, owner, kind, purpose) VALUES (1, ?, ?, ?)', uid, kind, purpose).toArray();
    store.exec('INSERT INTO members (uid, role) VALUES (?, ?)', uid, ROLE.owner).toArray();
    return true;
  });
}

/** Make a Private space Shared, for good. It adds nobody. False when it already was Shared. */
export function convertToShared(store: Store): boolean {
  return store.transaction(() => {
    if (isShared(store)) return false;
    store.exec('UPDATE space SET kind = ?', SPACE_KIND.shared).toArray();
    return true;
  });
}

export function list(store: Store): { uid: string; role: Role }[] {
  return store.exec<{ uid: string; role: Role }>('SELECT uid, role FROM members ORDER BY uid').toArray();
}

/** What a membership change did to one uid's authority, for the feed to push in the same turn. */
export type Effect = { uid: string; role: Role } | { uid: string; role: null };

/**
 * Grant `uid` a role, or change the one it holds. Never makes a Private space Shared: that is the
 * owner's own step. Returns the effect, null when nothing changed, 'anchor' for a change to the
 * anchor owner, or 'private' when the space admits nobody else.
 */
export function setRole(store: Store, uid: string, role: Role): Effect | null | 'anchor' | 'private' {
  return store.transaction(() => {
    if (uid === spaceRow(store)!.owner) return role === ROLE.owner ? null : 'anchor';
    if (!isShared(store)) return 'private';
    const current = store.exec<{ role: Role }>('SELECT role FROM members WHERE uid = ?', uid).toArray()[0]?.role ?? null;
    if (current === role) return null;
    store.exec('INSERT INTO members (uid, role) VALUES (?, ?) ON CONFLICT (uid) DO UPDATE SET role = excluded.role', uid, role).toArray();
    if (current === null) joined(store, uid);
    return { uid, role };
  });
}

/** Remove `uid`'s membership, and what they were granted by name in any room. Null when it held none; 'anchor' for the anchor owner. */
export function unshare(store: Store, uid: string): Effect | null | 'anchor' {
  return store.transaction(() => {
    if (uid === spaceRow(store)!.owner) return 'anchor';
    const held = store.exec('SELECT 1 AS x FROM members WHERE uid = ?', uid).toArray().length > 0;
    if (!held) return null;
    leaving(store, uid);
    store.exec('DELETE FROM members WHERE uid = ?', uid).toArray();
    return { uid, role: null };
  });
}

/** Tombstone the space: from here every read, write and hello is forbidden, for everyone. */
export function softDelete(store: Store): void {
  store.exec('UPDATE space SET deleted = 1').toArray();
}
