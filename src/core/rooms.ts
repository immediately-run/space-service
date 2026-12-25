// rooms.ts — messages about a document (MAILBOXES_SPEC §4–§6). A document's comments are one room,
// which the first comment creates; every member may read it and write to it. The service gives each
// message the next position in its room, answers a retry with the first receipt, and tells a reader
// when what they had read is no longer there. A message can be removed; its place stays.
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
  RATE_WINDOW_MS,
  ROOM_READ_BYTES,
  byteLength,
  fail,
  mayComment,
  ok,
  type Content,
  type Kind,
  type Mark,
  type Move,
  type Reply,
  type Role,
  type RoomInfoQuery,
  type RoomLimits,
  type RoomMessage,
  type RoomReadQuery,
  type RoomRemoval,
  type RoomSend,
  type Who,
} from './protocol';

interface RoomRow {
  id: string;
  /** Null only for a room that is about no document; there are none yet. */
  subject: string | null;
  head: number;
  archived: number;
  messages: number;
  created_by: string;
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

const ROOM = 'SELECT id, subject, head, archived, messages, created_by FROM rooms';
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

// ── Limits (R-MB-10) ────────────────────────────────────────────────────────────────────────

interface SenderRow {
  messages: number;
  bytes: number;
  total: number;
  window_start: number;
  sends: number;
}

const NO_SENDER: SenderRow = { messages: 0, bytes: 0, total: 0, window_start: 0, sends: 0 };
const senderRow = (store: Store, uid: string): SenderRow => store.exec<SenderRow>('SELECT messages, bytes, total, window_start, sends FROM room_senders WHERE sender = ?', uid).toArray()[0] ?? NO_SENDER;
const spaceUse = (store: Store) => store.exec<{ comments: Who; messages: number; bytes: number }>('SELECT comments, messages, bytes FROM room_space').one();

/** Count one more request to send, or answer how long to wait. A refused request is not counted. */
function overRate(store: Store, uid: string, limits: RoomLimits, now: number): Reply | null {
  const { window_start, sends } = senderRow(store, uid);
  // A window that starts in the future is a clock that was set back: begin again.
  const open = now >= window_start && now < window_start + RATE_WINDOW_MS;
  if (open && sends >= limits.senderRate) return fail(ERROR.quotaExceeded, { limit: 'senderRate', retryAfter: Math.ceil((window_start + RATE_WINDOW_MS - now) / 1000) });
  store
    .exec(
      'INSERT INTO room_senders (sender, window_start, sends) VALUES (?, ?, ?) ON CONFLICT (sender) DO UPDATE SET window_start = excluded.window_start, sends = excluded.sends',
      uid,
      open ? window_start : now,
      open ? sends + 1 : 1,
    )
    .toArray();
  return null;
}

/** The limit one more message of `bytes` would go over, or null. */
function overLimit(store: Store, uid: string, room: RoomRow | null, bytes: number, limits: RoomLimits): keyof RoomLimits | null {
  const mine = senderRow(store, uid);
  if (mine.total + 1 > limits.senderTotal) return 'senderTotal';
  if (mine.messages + 1 > limits.senderMessages) return 'senderMessages';
  if (mine.bytes + bytes > limits.senderBytes) return 'senderBytes';
  if (room) {
    const here = store.exec<{ messages: number }>('SELECT messages FROM room_sender_messages WHERE room_id = ? AND sender = ?', room.id, uid).toArray()[0]?.messages ?? 0;
    if (here + 1 > limits.senderRoomMessages) return 'senderRoomMessages';
    if (room.messages + 1 > limits.roomMessages) return 'roomMessages';
  }
  // A new room, or one of theirs that stopped counting when its last message was removed.
  if (!room || (room.messages === 0 && room.created_by === uid)) {
    const started = store.exec<{ n: number }>('SELECT COUNT(*) AS n FROM rooms WHERE created_by = ? AND archived = 0 AND messages > 0', uid).one().n;
    if (started + 1 > limits.senderRooms) return 'senderRooms';
  }
  const all = spaceUse(store);
  if (all.messages + 1 > limits.spaceMessages) return 'spaceMessages';
  if (all.bytes + bytes > limits.spaceBytes) return 'spaceBytes';
  return null;
}

/** Keep the counts for one message stored (`by` 1) or removed (`by` -1), in its transaction. */
function count(store: Store, roomId: string, sender: string, bytes: number, by: 1 | -1): void {
  store.exec('UPDATE room_space SET messages = messages + ?, bytes = bytes + ?', by, by * bytes).toArray();
  store.exec('UPDATE room_senders SET messages = messages + ?, bytes = bytes + ?, total = total + ? WHERE sender = ?', by, by * bytes, by === 1 ? 1 : 0, sender).toArray();
  // Not an upsert: SQLite checks the constraint on the row to insert, which would hold -1.
  if (by === 1) store.exec('INSERT OR IGNORE INTO room_sender_messages (room_id, sender, messages) VALUES (?, ?, 0)', roomId, sender).toArray();
  store.exec('UPDATE room_sender_messages SET messages = messages + ? WHERE room_id = ? AND sender = ?', by, roomId, sender).toArray();
  store.exec('UPDATE rooms SET messages = messages + ? WHERE id = ?', by, roomId).toArray();
}

// ── Sending ─────────────────────────────────────────────────────────────────────────────────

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
 * space, the document, the room, who may comment (R-MB-5) — so everything that can refuse a new
 * message comes after. Only the rate comes before, because retries are what it has to bound.
 */
export function send(store: Store, uid: string, role: Role, q: RoomSend, limits: RoomLimits, now: number): Reply {
  return store.transaction(() => {
    const wait = overRate(store, uid, limits, now);
    if (wait) return wait;

    const before = store.exec<MessageRow>(`${MESSAGE} WHERE sender = ? AND retry_key = ?`, uid, q.retryKey).toArray()[0];
    if (before) {
      // Nothing is compared with a removed message: a conflict would invite posting it again.
      const same = before.removed || PAYLOAD_FORMS[before.form].write(q.content) === before.payload;
      return same ? receipt(before) : fail(ERROR.conflict);
    }

    if (!members.isShared(store)) return fail(ERROR.notShared);
    const who = spaceUse(store).comments;
    if (!mayComment(who, role)) return fail(ERROR.commentsOff, { who });
    const room = commentRoom(store, q.subject);
    if (!room && !files.exists(store, q.subject)) return fail(ERROR.notFound);
    if (q.content.re && !(room && messageAt(store, room.id, q.content.re))) return fail(ERROR.gone, room ? { ...ends(store, room.id) } : {});

    const bytes = byteLength(PAYLOAD_FORMS[PAYLOAD_FORM].write(q.content));
    const limit = overLimit(store, uid, room, bytes, limits);
    if (limit) return fail(ERROR.quotaExceeded, { limit });

    const roomId = room?.id ?? createCommentRoom(store, q.subject, uid);
    const mark = append(store, roomId, { sender: uid, ts: now, retryKey: q.retryKey, kind: KIND.message, content: q.content });
    count(store, roomId, uid, bytes, 1);
    return ok({ roomId, mark });
  });
}

/**
 * Erase a message's content and say so to the room (R-MB-12). The place, the sender, the time and
 * the retry key stay, so positions keep no gap and a late retry still finds its receipt. Works
 * whatever the limits, the setting or the room's state.
 */
export function remove(store: Store, uid: string, q: RoomRemoval, now: number): Reply {
  return store.transaction(() => {
    const room = readableRoom(store, q.roomId, uid);
    if (!room) return FORBIDDEN;
    const m = messageAt(store, room.id, q.mark);
    if (!m) return fail(ERROR.gone, { ...ends(store, room.id) });
    if (m.kind !== KIND.message) return fail(ERROR.invalid);
    // With a key, the owner's rights do not count: the host sends one for an app, which may only
    // remove what it sent itself (R-MB-40).
    const allowed = q.retryKey !== undefined ? m.sender === uid && m.retry_key === q.retryKey : m.sender === uid || members.spaceRow(store)!.owner === uid;
    if (!allowed) return FORBIDDEN;
    if (m.payload === null) return ok();

    store.exec('UPDATE room_messages SET payload = NULL, removed = 1 WHERE room_id = ? AND position = ?', room.id, m.position).toArray();
    count(store, room.id, m.sender, byteLength(m.payload), -1);
    append(store, room.id, { sender: uid, ts: now, retryKey: null, kind: KIND.removed, content: { body: 'Message removed', loci: [], re: markOf(m) } });
    return ok();
  });
}

// ── Moving (R-MB-41) ────────────────────────────────────────────────────────────────────────

/**
 * Let comments follow documents that moved: each room at or below a `from` whose document is gone
 * there and is at the new path. Answers the documents whose comments stayed. Called in the
 * commit's transaction, after its file changes; it reads files and changes none.
 */
export function follow(store: Store, moves: Move[]): Move[] {
  const unmoved: Move[] = [];
  for (const { from, to } of moves) {
    const [low, high] = files.below(from);
    // Two searches of the index: as one condition with OR, SQLite reads every room for each move.
    const live = `${ROOM} WHERE is_comments = 1 AND archived = 0`;
    const rooms = store.exec<RoomRow & { subject: string }>(`${live} AND subject = ? UNION ALL ${live} AND subject > ? AND subject < ? ORDER BY subject`, from, low, high).toArray();
    for (const room of rooms) {
      const target = to + room.subject.slice(from.length);
      if (files.exists(store, room.subject) || !files.exists(store, target)) {
        unmoved.push({ from: room.subject, to: target });
        continue;
      }
      // Comments already there are kept and put away: two rooms cannot become one, because a
      // message's position never changes.
      store.exec('UPDATE rooms SET archived = 1 WHERE subject = ? AND is_comments = 1 AND archived = 0', target).toArray();
      store.exec('UPDATE rooms SET subject = ? WHERE id = ?', target, room.id).toArray();
    }
  }
  return unmoved;
}

// ── Who may comment (R-MB-39) ───────────────────────────────────────────────────────────────

/** `mayManage` is the anchor owner's alone; a co-owner's role does not say who that is. */
export function policy(store: Store, uid: string, role: Role): Reply {
  const who = spaceUse(store).comments;
  return ok({ who, mayComment: mayComment(who, role), mayManage: members.spaceRow(store)!.owner === uid });
}

export function setPolicy(store: Store, who: Who): void {
  store.exec('UPDATE room_space SET comments = ?', who).toArray();
}

// ── Reading ─────────────────────────────────────────────────────────────────────────────────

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
