// events.ts — what edits and reactions make of a message in a channel (THREADED_CHAT_SPEC §3,
// R-TC-5; IR-338): its current text, and who reacts to it now. Every event stays in the room's log
// as a message of its own; this is kept beside it, in the transaction that stores the event, so that
// a page of messages never replays the log. The last event in the order of positions wins.
import type { Store } from './ports';
import { KIND, PAYLOAD_FORMS, REACTIONS, type CurrentMessage, type Mark, type Reaction, type RoomEvent } from './protocol';

/** Take in the event that was stored at `position`. */
export function happened(store: Store, roomId: string, target: number, sender: string, event: RoomEvent, position: number): void {
  if (event.kind === KIND.edit) store.exec('UPDATE room_messages SET revision = ? WHERE room_id = ? AND position = ?', position, roomId, target).toArray();
  else if (event.present) store.exec('INSERT OR IGNORE INTO room_reactions (room_id, target, name, sender) VALUES (?, ?, ?, ?)', roomId, target, event.name, sender).toArray();
  else store.exec('DELETE FROM room_reactions WHERE room_id = ? AND target = ? AND name = ? AND sender = ?', roomId, target, event.name, sender).toArray();
}

/** The last edit of a message, or null. */
export const lastEdit = (store: Store, roomId: string, revision: number | null): { mark: Mark; body: string } | null => {
  if (revision === null) return null;
  const m = store.exec<{ id: string; form: number; payload: string }>('SELECT id, form, payload FROM room_messages WHERE room_id = ? AND position = ?', roomId, revision).one();
  const { event } = PAYLOAD_FORMS[m.form].read(m.payload);
  return { mark: { position: revision, id: m.id }, body: (event as RoomEvent & { kind: 'edit' }).body };
};

export const REACTIONS_TO = 'SELECT name, COUNT(*) AS count, MAX(sender = ?3) AS mine FROM room_reactions WHERE room_id = ?1 AND target = ?2 GROUP BY name';

/** What a message that is not removed is now, for one reader: only what differs from how it was sent. */
export function current(store: Store, roomId: string, m: { position: number; revision: number | null }, uid: string): Pick<CurrentMessage, 'revision' | 'reactions'> & { body?: string } {
  const edit = lastEdit(store, roomId, m.revision);
  const rows = store.exec<{ name: Reaction; count: number; mine: number }>(REACTIONS_TO, roomId, m.position, uid).toArray();
  const reactions = REACTIONS.flatMap((name) => rows.filter((r) => r.name === name)).map(({ name, count, mine }) => ({ name, count, ...(mine ? { mine: true as const } : {}) }));
  return { ...(edit ? { body: edit.body, revision: edit.mark } : {}), ...(reactions.length ? { reactions } : {}) };
}

export const EVENT_COUNTS = `SELECT sender, COUNT(*) AS messages, SUM(LENGTH(CAST(payload AS BLOB))) AS bytes
  FROM room_messages WHERE room_id = ? AND target_position = ? AND removed = 0 GROUP BY sender`;

/**
 * Erase the edits and reactions of a message that is being removed, and answer how much of whom
 * that was. Their places and retry keys stay. The message's own announcement speaks for all of them.
 */
export function erase(store: Store, roomId: string, target: number): { sender: string; messages: number; bytes: number }[] {
  const erased = store.exec<{ sender: string; messages: number; bytes: number }>(EVENT_COUNTS, roomId, target).toArray();
  store.exec('UPDATE room_messages SET payload = NULL, removed = 1 WHERE room_id = ? AND target_position = ? AND removed = 0', roomId, target).toArray();
  store.exec('DELETE FROM room_reactions WHERE room_id = ? AND target = ?', roomId, target).toArray();
  return erased;
}
