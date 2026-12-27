// rights.ts — what one member may do in one room (MAILBOXES_SPEC R-MB-16, THREADED_CHAT_SPEC
// R-TC-1): the strongest grant, lowered by a restriction and by the person's own no. This is the
// one place that decides it, for listing, for a stored receipt, for reading and for writing, in the
// turn that acts on it. That the caller is a member at all was read in the same turn (space.ts).
import type { Store } from './ports';
import { CEILING, RIGHT, type Ceiling, type Right } from './protocol';

export const SPACE_GRANT = 'space';
export const memberGrant = (uid: string): string => `member:${uid}`;

export const grantOf = (store: Store, roomId: string, grantee: string): Right | null => store.exec<{ mode: Right }>('SELECT mode FROM room_grants WHERE room_id = ? AND grantee = ?', roomId, grantee).toArray()[0]?.mode ?? null;

export interface Restriction {
  mode: Ceiling;
  by_anchor: number;
}
export const restrictionOf = (store: Store, roomId: string, uid: string): Restriction | null => store.exec<Restriction>('SELECT mode, by_anchor FROM room_restricts WHERE room_id = ? AND uid = ?', roomId, uid).toArray()[0] ?? null;

/** The space's anchor owner, who may read every room and whom nobody restricts. */
export const isAnchor = (store: Store, uid: string): boolean => store.exec<{ owner: string }>('SELECT owner FROM space').one().owner === uid;

/**
 * The right others gave this member. Somebody who declined still has it: they can take their no
 * back at any time, so they count among a channel's readers.
 */
export function givenRight(store: Store, roomId: string, uid: string): Right | null {
  const grants = [grantOf(store, roomId, SPACE_GRANT), grantOf(store, roomId, memberGrant(uid))];
  const granted = grants.includes(RIGHT.write) ? RIGHT.write : grants.includes(RIGHT.read) || isAnchor(store, uid) ? RIGHT.read : null;
  const ceiling = restrictionOf(store, roomId, uid)?.mode;
  if (ceiling === CEILING.none) return null;
  return granted && ceiling === CEILING.read ? RIGHT.read : granted;
}

/** What this member may do in the room now. An archived room is read-only for everyone. */
export function rightOf(store: Store, room: { id: string; archived: number }, uid: string): Right | null {
  const declined = store.exec('SELECT 1 AS x FROM room_declines WHERE room_id = ? AND uid = ? AND declined = 1', room.id, uid).toArray().length > 0;
  const given = declined ? null : givenRight(store, room.id, uid);
  return given && room.archived ? RIGHT.read : given;
}

/** Somebody joined the space: every channel that everyone may read has a reader more. */
export function joined(store: Store, uid: string): void {
  store
    .exec(
      `UPDATE rooms SET audience = audience + 1 WHERE is_comments = 0
         AND EXISTS (SELECT 1 FROM room_grants WHERE room_id = rooms.id AND grantee = '${SPACE_GRANT}')
         AND NOT EXISTS (SELECT 1 FROM room_restricts WHERE room_id = rooms.id AND uid = ? AND mode = '${CEILING.none}')`,
      uid,
    )
    .toArray();
}

/** Somebody leaves the space: their own grants end. A restriction and their own no stay. */
export function leaving(store: Store, uid: string): void {
  store.exec('UPDATE rooms SET revision = revision + 1 WHERE id IN (SELECT room_id FROM room_grants WHERE grantee = ?)', memberGrant(uid)).toArray();
  store.exec('DELETE FROM room_grants WHERE grantee = ?', memberGrant(uid)).toArray();
}
