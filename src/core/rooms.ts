// rooms.ts — messages about a document (MAILBOXES_SPEC §4–§6). A document's comments are one room,
// which the first comment creates; every member may read it and write to it. The service gives each
// message the next position in its room, answers a retry with the first receipt, and tells a reader
// when what they had read is no longer there.
//
// Rooms are apart from files: nothing here changes a file, takes a `seq` or reaches the feed.
// The caller's membership was read from the space's tables in this same turn (space.ts).
import * as files from './files';
import * as members from './members';
import type { Store } from './ports';
import {
  ERROR,
  FORBIDDEN,
  KIND,
  PAYLOAD_FORM,
  PAYLOAD_FORMS,
  ROOM_READ_BYTES,
  byteLength,
  fail,
  ok,
  type Content,
  type Kind,
  type Mark,
  type Reply,
  type RoomInfoQuery,
  type RoomMessage,
  type RoomReadQuery,
  type RoomSend,
} from './protocol';

interface RoomRow {
  id: string;
  subject: string;
  head: number;
  archived: number;
}

interface MessageRow {
  room_id: string;
  position: number;
  id: string;
  sender: string;
  ts: number;
  retry_key: string | null;
  kind: Kind;
  form: number;
  payload: string | null;
  removed: number;
}

const ROOM = 'SELECT id, subject, head, archived FROM rooms';
const MESSAGE = 'SELECT room_id, position, id, sender, ts, retry_key, kind, form, payload, removed FROM room_messages';

/** The live comment room of a document, or null. */
function commentRoom(store: Store, subject: string): RoomRow | null {
  return store.exec<RoomRow>(`${ROOM} WHERE subject = ? AND is_comments = 1 AND archived = 0`, subject).toArray()[0] ?? null;
}

/** A room this member may read, or null: an absent room and an ungranted one are one answer (P7). */
function readableRoom(store: Store, roomId: string, uid: string): RoomRow | null {
  return store.exec<RoomRow>(`${ROOM} WHERE id = ? AND EXISTS (SELECT 1 FROM room_grants WHERE room_id = rooms.id AND grantee IN ('space', ?))`, roomId, `member:${uid}`).toArray()[0] ?? null;
}

const markOf = (m: { position: number; id: string }): Mark => ({ position: m.position, id: m.id });

/** The message a mark names, or null: the position and the id must both match (R-MB-8). */
function messageAt(store: Store, roomId: string, mark: Mark): MessageRow | null {
  return store.exec<MessageRow>(`${MESSAGE} WHERE room_id = ? AND position = ? AND id = ?`, roomId, mark.position, mark.id).toArray()[0] ?? null;
}

/** The first and last marks of a room; empty for a room that holds nothing. */
function ends(store: Store, roomId: string): { first?: Mark; last?: Mark } {
  const end = (order: 'ASC' | 'DESC') => store.exec<Mark>(`SELECT position, id FROM room_messages WHERE room_id = ? ORDER BY position ${order} LIMIT 1`, roomId).toArray()[0];
  const first = end('ASC');
  return first ? { first: markOf(first), last: markOf(end('DESC')) } : {};
}

/** Store a message at the room's next position. */
function append(store: Store, roomId: string, m: { sender: string; ts: number; retryKey: string | null; kind: Kind; content: Content }): Mark {
  const position = store.exec<{ head: number }>('SELECT head FROM rooms WHERE id = ?', roomId).one().head + 1;
  const mark: Mark = { position, id: crypto.randomUUID() };
  store
    .exec(
      'INSERT INTO room_messages (room_id, position, id, sender, ts, retry_key, kind, form, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      roomId,
      position,
      mark.id,
      m.sender,
      m.ts,
      m.retryKey,
      m.kind,
      PAYLOAD_FORM,
      PAYLOAD_FORMS[PAYLOAD_FORM].write(m.content),
    )
    .toArray();
  store.exec('UPDATE rooms SET head = ? WHERE id = ?', position, roomId).toArray();
  return mark;
}

function createCommentRoom(store: Store, subject: string, uid: string): string {
  const id = crypto.randomUUID();
  store.exec('INSERT INTO rooms (id, subject, is_comments, created_by) VALUES (?, ?, 1, ?)', id, subject, uid).toArray();
  store.exec("INSERT INTO room_grants (room_id, grantee, mode) VALUES (?, 'space', 'rw')", id).toArray();
  return id;
}

const receipt = (m: { room_id: string; position: number; id: string; removed: number }): Reply => ok({ roomId: m.room_id, mark: markOf(m), ...(m.removed ? { removed: true } : {}) });

/**
 * Store one comment on a document, once. The order of the checks is part of the contract: a send
 * that was stored before is answered from the stored message whatever has changed since — the
 * space, the document, the room (R-MB-5) — so everything that can refuse a new message comes after.
 */
export function send(store: Store, uid: string, q: RoomSend, now: number): Reply {
  return store.transaction(() => {
    const before = store.exec<MessageRow>(`${MESSAGE} WHERE sender = ? AND retry_key = ?`, uid, q.retryKey).toArray()[0];
    if (before) {
      // Nothing is compared with a removed message: a conflict would invite posting it again.
      const same = before.removed || PAYLOAD_FORMS[before.form].write(q.content) === before.payload;
      return same ? receipt(before) : fail(ERROR.conflict);
    }

    if (!members.isShared(store)) return fail(ERROR.notShared);
    const room = commentRoom(store, q.subject);
    if (!room && !files.exists(store, q.subject)) return fail(ERROR.notFound);
    if (q.content.re && !(room && messageAt(store, room.id, q.content.re))) return fail(ERROR.gone, room ? { ...ends(store, room.id) } : {});

    const roomId = room?.id ?? createCommentRoom(store, q.subject, uid);
    const mark = append(store, roomId, { sender: uid, ts: now, retryKey: q.retryKey, kind: KIND.message, content: q.content });
    return ok({ roomId, mark });
  });
}

/** What a member needs to know before reading a document's comments. */
export function info(store: Store, uid: string, q: RoomInfoQuery): Reply {
  const room = commentRoom(store, q.subject);
  if (!room) return ok({ room: null });
  // What can make the room unread for this person: not their own messages, not a removed one, and
  // not the service's announcements, which alone have no retry key (R-MB-12).
  const unread = store.exec<Mark>('SELECT position, id FROM room_messages WHERE room_id = ? AND retry_key IS NOT NULL AND removed = 0 AND sender <> ? ORDER BY position DESC LIMIT 1', room.id, uid).toArray()[0];
  return ok({
    room: { id: room.id, ...ends(store, room.id), unreadHead: unread ? markOf(unread) : null },
    ...(q.checkMark ? { markOk: messageAt(store, room.id, q.checkMark) !== null } : {}),
  });
}

function shown(m: MessageRow, uid: string): RoomMessage {
  const c = m.payload === null ? null : PAYLOAD_FORMS[m.form].read(m.payload);
  return {
    mark: markOf(m),
    sender: m.sender,
    ts: m.ts,
    kind: m.kind,
    body: c?.body ?? '',
    ...(c?.loci.length ? { loci: c.loci } : {}),
    ...(c?.re ? { re: markOf(c.re) } : {}),
    ...(m.removed ? { removed: true as const } : {}),
    ...(m.sender === uid && m.retry_key !== null ? { retryKey: m.retry_key } : {}),
  };
}

/** The next messages in order, or `gone` when the caller's mark names none (R-MB-8). */
export function read(store: Store, uid: string, q: RoomReadQuery): Reply {
  const room = readableRoom(store, q.roomId, uid);
  if (!room) return FORBIDDEN;
  const gone = (): Reply => ok({ gone: true, ...ends(store, room.id) });
  if (q.at) {
    const one = messageAt(store, room.id, q.at);
    return one ? ok({ messages: [shown(one, uid)], more: false }) : gone();
  }
  if (q.after && !messageAt(store, room.id, q.after)) return gone();

  const rows = store.exec<MessageRow>(`${MESSAGE} WHERE room_id = ? AND position > ? ORDER BY position LIMIT ?`, room.id, q.after?.position ?? 0, q.limit).toArray();
  const messages: RoomMessage[] = [];
  let bytes = 0;
  for (const row of rows) {
    bytes += row.payload === null ? 0 : byteLength(row.payload);
    if (messages.length && bytes > ROOM_READ_BYTES) break;
    messages.push(shown(row, uid));
  }
  const last = messages[messages.length - 1];
  return ok({ messages, more: last !== undefined && last.mark.position < room.head });
}
