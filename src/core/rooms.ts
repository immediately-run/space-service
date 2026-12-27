// rooms.ts — the messages of a room (MAILBOXES_SPEC §4–§6). A document's comments are one room,
// which the first comment creates; every member may read it and write to it. A channel is a room
// with a name and readers of its own (channels.ts). The service gives each message the next
// position in its room, answers a retry with the first receipt, and tells a reader when what they
// had read is no longer there. A message can be removed; its place stays.
//
// Rooms are apart from files: nothing here changes a file, takes a `seq` or reaches the feed.
// The caller's membership was read from the space's tables in this same turn (space.ts).
import * as files from './files';
import * as members from './members';
import type { Store } from './ports';
import {
  CHANNEL_FORM,
  CHANNEL_PART,
  ERROR,
  FORBIDDEN,
  KIND,
  PAYLOAD_FORM,
  PAYLOAD_FORMS,
  RATE_WINDOW_MS,
  RIGHT,
  ROOM_READ_BYTES,
  SWITCHED_OFF_RETRY_AFTER,
  byteLength,
  fail,
  mayComment,
  ok,
  type ArchivedComments,
  type ChannelPart,
  type Content,
  type Kind,
  type Mark,
  type Move,
  type Reply,
  type Role,
  type RoomInfoQuery,
  type RoomLimits,
  type RoomMessage,
  type RoomPageQuery,
  type RoomReadQuery,
  type RoomRemoval,
  type RoomSend,
  type Who,
} from './protocol';
import { isAnchor, rightOf } from './rights';

interface RoomRow {
  id: string;
  /** The document it is about; null for a channel. */
  subject: string | null;
  is_comments: number;
  /** The revision of a channel's audience. */
  audience: number;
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

const ROOM = 'SELECT id, subject, is_comments, audience, head, archived, messages, created_by FROM rooms';
const MESSAGE = 'SELECT room_id, position, id, sender, ts, retry_key, kind, form, payload, removed FROM room_messages';

/** The live comment room of a document, or null. */
function commentRoom(store: Store, subject: string): RoomRow | null {
  return store.exec<RoomRow>(`${ROOM} WHERE subject = ? AND is_comments = 1 AND archived = 0`, subject).toArray()[0] ?? null;
}

function roomById(store: Store, roomId: string): RoomRow | null {
  const room = store.exec<RoomRow>(`${ROOM} WHERE id = ?`, roomId).toArray()[0];
  return room && (room.is_comments || members.isOrdinaryShared(store)) ? room : null;
}

/** A room this member may read, or null: an absent room and an ungranted one are one answer (P7). */
function readableRoom(store: Store, roomId: string, uid: string): RoomRow | null {
  const room = roomById(store, roomId);
  return room && rightOf(store, room, uid) ? room : null;
}

const markOf = (m: { position: number; id: string }): Mark => ({ position: m.position, id: m.id });

/** The message a mark names, or null: the position and the id must both match (R-MB-8). */
function messageAt(store: Store, roomId: string, mark: Mark): MessageRow | null {
  return store.exec<MessageRow>(`${MESSAGE} WHERE room_id = ? AND position = ? AND id = ?`, roomId, mark.position, mark.id).toArray()[0] ?? null;
}

/** The answer of a part of channels that is switched off. Nothing was stored. */
export const SWITCHED_OFF: Reply = fail(ERROR.unavailable, { retryAfter: SWITCHED_OFF_RETRY_AFTER });

/** The first and last marks of a room; empty for a room that holds nothing. */
export function ends(store: Store, roomId: string): { first?: Mark; last?: Mark } {
  const end = (order: 'ASC' | 'DESC') => store.exec<Mark>(`SELECT position, id FROM room_messages WHERE room_id = ? ORDER BY position ${order} LIMIT 1`, roomId).toArray()[0];
  const first = end('ASC');
  return first ? { first: markOf(first), last: markOf(end('DESC')) } : {};
}

/** Store a message at the room's next position. */
function append(store: Store, roomId: string, m: { sender: string; ts: number; retryKey: string | null; kind: Kind; form: number; content: Content }): Mark {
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
      m.form,
      PAYLOAD_FORMS[m.form].write(m.content),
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
}

const NO_SENDER: SenderRow = { messages: 0, bytes: 0, total: 0 };
const senderRow = (store: Store, uid: string): SenderRow => store.exec<SenderRow>('SELECT messages, bytes, total FROM room_senders WHERE sender = ?', uid).toArray()[0] ?? NO_SENDER;
const spaceUse = (store: Store) => store.exec<{ comments: Who; messages: number; bytes: number }>('SELECT comments, messages, bytes FROM room_space').one();

/** Each request rate has its own counter and window. */
const RATES = { senderRate: ['window_start', 'sends'], createRate: ['create_start', 'creates'], changeRate: ['change_start', 'changes'] } as const;

/** Count one more request of this kind, or answer how long to wait. A refused one is not counted. */
export function overRate(store: Store, uid: string, limit: keyof typeof RATES, limits: RoomLimits, now: number): Reply | null {
  const [since, count] = RATES[limit];
  const { start, n } = store.exec<{ start: number; n: number }>(`SELECT ${since} AS start, ${count} AS n FROM room_senders WHERE sender = ?`, uid).toArray()[0] ?? { start: 0, n: 0 };
  // A window that starts in the future is a clock that was set back: begin again.
  const open = now >= start && now < start + RATE_WINDOW_MS;
  if (open && n >= limits[limit]) return fail(ERROR.quotaExceeded, { limit, retryAfter: Math.ceil((start + RATE_WINDOW_MS - now) / 1000) });
  store
    .exec(
      `INSERT INTO room_senders (sender, ${since}, ${count}) VALUES (?, ?, ?) ON CONFLICT (sender) DO UPDATE SET ${since} = excluded.${since}, ${count} = excluded.${count}`,
      uid,
      open ? start : now,
      open ? n + 1 : 1,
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
  // A new room, or one of theirs that stopped counting when its last message was removed. Channels
  // have a limit of their own, when they are made.
  if (!room || (room.is_comments && room.messages === 0 && room.created_by === uid)) {
    const started = store.exec<{ n: number }>('SELECT COUNT(*) AS n FROM rooms WHERE created_by = ? AND is_comments = 1 AND archived = 0 AND messages > 0', uid).one().n;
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

/** Where a new message goes: the room, and `open` for its id, which may first have to make the room. */
interface Destination {
  room: RoomRow | null;
  open(): string;
}

/** A document's comments: who may comment there, on something that exists. */
function toDocument(store: Store, uid: string, role: Role, subject: string, re: Mark | null): Destination | Reply {
  if (!members.isShared(store)) return fail(ERROR.notShared);
  const who = spaceUse(store).comments;
  if (!mayComment(who, role)) return fail(ERROR.commentsOff, { who });
  const room = commentRoom(store, subject);
  if (!room && !files.exists(store, subject)) return fail(ERROR.notFound);
  if (re && !(room && messageAt(store, room.id, re))) return fail(ERROR.gone, room ? { ...ends(store, room.id) } : {});
  return { room, open: () => room?.id ?? createCommentRoom(store, subject, uid) };
}

/**
 * A channel. The right to write comes before the audience: every member can learn a channel's id,
 * and somebody who cannot read it must not see from the answers when its readers change.
 */
function toChannel(store: Store, uid: string, roomId: string, audience: number | undefined, on: ReadonlySet<ChannelPart>): Destination | Reply {
  const room = roomById(store, roomId);
  // A document's comments are not written by their room's id: that would pass by who may comment.
  if (!room || room.is_comments || rightOf(store, room, uid) !== RIGHT.write) return FORBIDDEN;
  if (!on.has(CHANNEL_PART.send)) return SWITCHED_OFF;
  if (audience !== room.audience) return fail(ERROR.audienceChanged);
  return { room, open: () => room.id };
}

/**
 * Store one message, once. The order of the checks is part of the contract: a send that was stored
 * before is answered from the stored message whatever has changed since — the space, the document,
 * the audience, who may write (R-MB-5) — so everything that can refuse a new message comes after.
 * Only two things come before: the rate, because retries are what it has to bound, and the right
 * to read the room the message is in.
 */
export function send(store: Store, uid: string, role: Role, q: RoomSend, limits: RoomLimits, on: ReadonlySet<ChannelPart>, now: number): Reply {
  return store.transaction(() => {
    const wait = overRate(store, uid, 'senderRate', limits, now);
    if (wait) return wait;

    const before = store.exec<MessageRow>(`${MESSAGE} WHERE sender = ? AND retry_key = ?`, uid, q.retryKey).toArray()[0];
    if (before) {
      const room = readableRoom(store, before.room_id, uid);
      if (!room) return FORBIDDEN;
      // A document may have been renamed since, so any path is the same place. A channel is not.
      const here = 'roomId' in q ? room.is_comments === 0 && q.roomId === room.id : room.is_comments === 1;
      // Nothing is compared with a removed message: a conflict would invite posting it again.
      const same = here && (before.removed || PAYLOAD_FORMS[before.form].write(q.content) === before.payload);
      return same ? receipt(before) : fail(ERROR.conflict);
    }

    const to = 'roomId' in q ? toChannel(store, uid, q.roomId, q.content.audience, on) : toDocument(store, uid, role, q.subject, q.content.re);
    if ('status' in to) return to;

    const form = 'roomId' in q ? CHANNEL_FORM : PAYLOAD_FORM;
    const bytes = byteLength(PAYLOAD_FORMS[form].write(q.content));
    const limit = overLimit(store, uid, to.room, bytes, limits);
    if (limit) return fail(ERROR.quotaExceeded, { limit });

    const roomId = to.open();
    const mark = append(store, roomId, { sender: uid, ts: now, retryKey: q.retryKey, kind: KIND.message, form, content: q.content });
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
    const allowed = q.retryKey !== undefined ? m.sender === uid && m.retry_key === q.retryKey : m.sender === uid || isAnchor(store, uid);
    if (!allowed) return FORBIDDEN;
    if (m.payload === null) return ok();

    store.exec('UPDATE room_messages SET payload = NULL, removed = 1 WHERE room_id = ? AND position = ?', room.id, m.position).toArray();
    count(store, room.id, m.sender, byteLength(m.payload), -1);
    append(store, room.id, { sender: uid, ts: now, retryKey: null, kind: KIND.removed, form: PAYLOAD_FORM, content: { body: 'Message removed', loci: [], re: markOf(m) } });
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
  return ok({ who, mayComment: mayComment(who, role), mayManage: isAnchor(store, uid) });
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

/**
 * The comments that a move put away, for the anchor owner to find and remove (MAILBOXES_SPEC §11).
 * They are no channel, and no list of channels has them.
 */
export function archivedComments(store: Store, q: RoomPageQuery): Reply {
  const rows = store.exec<RoomRow & { subject: string }>(`${ROOM} WHERE is_comments = 1 AND archived = 1 AND id > ? ORDER BY id LIMIT ?`, q.after, q.limit + 1).toArray();
  const rooms: ArchivedComments[] = rows.slice(0, q.limit).map((room) => ({ id: room.id, subject: room.subject, messages: room.messages, head: ends(store, room.id).last ?? null }));
  return ok({ rooms, more: rows.length > q.limit });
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
export function read(store: Store, uid: string, q: RoomReadQuery, on: ReadonlySet<ChannelPart>): Reply {
  const room = readableRoom(store, q.roomId, uid);
  if (!room) return FORBIDDEN;
  if (!room.is_comments && !on.has(CHANNEL_PART.read)) return SWITCHED_OFF;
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
