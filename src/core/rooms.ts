// rooms.ts — the messages of a room (MAILBOXES_SPEC §4–§6). A document's comments are one room,
// which the first comment creates; every member may read it and write to it. A channel is a room
// with a name and readers of its own (channels.ts). The service gives each message the next
// position in its room, answers a retry with the first receipt, and tells a reader when what they
// had read is no longer there. A message can be removed; its place stays. In a channel a message is
// also in a thread (threads.ts), which has no order of its own. An edit or a reaction there is stored
// as a message too, about another one (events.ts).
//
// Rooms are apart from files: nothing here changes a file or takes a `seq`.
// The caller's membership was read from the space's tables in this same turn (space.ts).
import { current, erase, happened, lastEdit } from './events';
import * as files from './files';
import * as members from './members';
import type { Store } from './ports';
import {
  CHANNEL_FORM,
  CHANNEL_PART,
  ERROR,
  EVENT_BODY,
  EVENT_FORM,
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
  type CurrentMessage,
  type Kind,
  type Mark,
  type Move,
  type Reply,
  type Role,
  type RoomEventSend,
  type RoomInfoQuery,
  type RoomLimits,
  type RoomMessage,
  type RoomNotice,
  type RoomPageQuery,
  type RoomReadQuery,
  type RoomRemoval,
  type RoomSend,
  type RootsQuery,
  type ThreadQuery,
  type ThreadRoot,
  type Who,
} from './protocol';
import { isAnchor, rightOf } from './rights';
import { replied, summary, unreplied } from './threads';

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
  /** The position and the id of the root of its thread; null outside channels and for the service's own. */
  thread_root: number | null;
  root_id: string | null;
  /** On a root, its replies that are not removed. */
  replies: number;
  /** The position and the id of the message that an edit or a reaction is about; null on all others. */
  target_position: number | null;
  target_id: string | null;
  /** The position of an edited message's last edit. */
  revision: number | null;
}

const ROOM = 'SELECT id, subject, is_comments, audience, head, archived, messages, created_by FROM rooms';
const MESSAGE = `SELECT room_id, position, id, sender, ts, retry_key, kind, form, payload, removed, thread_root, replies, target_position, revision,
  (SELECT id FROM room_messages r WHERE r.room_id = m.room_id AND r.position = m.thread_root) AS root_id,
  (SELECT id FROM room_messages t WHERE t.room_id = m.room_id AND t.position = m.target_position) AS target_id FROM room_messages m`;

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

/** Whether a uid may read this room, archived or not, by the database in the turn that asks. */
export function readersOf(store: Store, roomId: string): (uid: string) => boolean {
  const room = roomById(store, roomId);
  return (uid) => room !== null && members.roleOf(store, uid) !== null && rightOf(store, room, uid) !== null;
}

/** Who gets the notices of a live room: its readers, and of a channel only while reading is on. */
export function noticeAudience(store: Store, roomId: string, includeChannels: boolean): (uid: string) => boolean {
  const room = roomById(store, roomId);
  if (!room || room.archived || (!room.is_comments && !includeChannels)) return () => false;
  return readersOf(store, roomId);
}

const markOf = (m: { position: number; id: string }): Mark => ({ position: m.position, id: m.id });
const rootMark = (m: MessageRow): Mark | undefined => m.thread_root === null || m.root_id === null ? undefined : { position: m.thread_root, id: m.root_id };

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

/** The thread a new message goes to: the root it replies to, one of its own, or none. */
type Thread = number | 'own' | null;

/** Store a message at the room's next position. */
function append(store: Store, roomId: string, m: { sender: string; ts: number; retryKey: string | null; kind: Kind; form: number; content: Content; thread: Thread; target?: number }): Mark {
  const position = store.exec<{ head: number }>('SELECT head FROM rooms WHERE id = ?', roomId).one().head + 1;
  const mark: Mark = { position, id: crypto.randomUUID() };
  store
    .exec(
      'INSERT INTO room_messages (room_id, position, id, sender, ts, retry_key, kind, form, payload, thread_root, target_position) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      roomId,
      position,
      mark.id,
      m.sender,
      m.ts,
      m.retryKey,
      m.kind,
      m.form,
      PAYLOAD_FORMS[m.form].write(m.content),
      m.thread === 'own' ? position : m.thread,
      m.target ?? null,
    )
    .toArray();
  if (m.kind === KIND.message && typeof m.thread === 'number') replied(store, roomId, m.thread, m.sender, position);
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

/** Keep the counts for a sender's messages that were stored (`n` above 0) or removed, in their transaction. */
function count(store: Store, roomId: string, sender: string, bytes: number, n: number): void {
  const by = n < 0 ? -bytes : bytes;
  store.exec('UPDATE room_space SET messages = messages + ?, bytes = bytes + ?', n, by).toArray();
  store.exec('UPDATE room_senders SET messages = messages + ?, bytes = bytes + ?, total = total + ? WHERE sender = ?', n, by, Math.max(n, 0), sender).toArray();
  // Not an upsert: SQLite checks the constraint on the row to insert, which would hold -1.
  if (n > 0) store.exec('INSERT OR IGNORE INTO room_sender_messages (room_id, sender, messages) VALUES (?, ?, 0)', roomId, sender).toArray();
  store.exec('UPDATE room_sender_messages SET messages = messages + ? WHERE room_id = ? AND sender = ?', n, roomId, sender).toArray();
  store.exec('UPDATE rooms SET messages = messages + ? WHERE id = ?', n, roomId).toArray();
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
  thread: Mark | 'own' | null;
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
  return { room, thread: null, open: () => room?.id ?? createCommentRoom(store, subject, uid) };
}

/**
 * The thread that a reply to `re` joins, or null when nobody can answer it: a message that is not in
 * this channel, was removed, is the service's own, or stands in a thread whose root was removed.
 */
function threadOf(store: Store, roomId: string, re: Mark): Mark | null {
  const parent = messageAt(store, roomId, re);
  if (!parent || parent.removed || parent.kind !== KIND.message) return null;
  const root = rootMark(parent);
  if (!root || store.exec<{ removed: number }>('SELECT removed FROM room_messages WHERE room_id = ? AND position = ?', roomId, root.position).one().removed) return null;
  return root;
}

/**
 * A channel to write to. The right to write comes before the audience: every member can learn a
 * channel's id, and somebody who cannot read it must not see from the answers when its readers change.
 */
function writableChannel(store: Store, uid: string, roomId: string, { audience }: Content, part: ChannelPart, on: ReadonlySet<ChannelPart>): RoomRow | Reply {
  const room = roomById(store, roomId);
  // A document's comments are not written by their room's id: that would pass by who may comment.
  if (!room || room.is_comments || rightOf(store, room, uid) !== RIGHT.write) return FORBIDDEN;
  if (!on.has(part)) return SWITCHED_OFF;
  return audience === room.audience ? room : fail(ERROR.audienceChanged);
}

function toChannel(store: Store, uid: string, roomId: string, content: Content, on: ReadonlySet<ChannelPart>): Destination | Reply {
  const room = writableChannel(store, uid, roomId, content, CHANNEL_PART.send, on);
  if ('status' in room) return room;
  const thread = content.re ? threadOf(store, room.id, content.re) : 'own';
  return thread === null ? fail(ERROR.gone, { ...ends(store, room.id) }) : { room, thread, open: () => room.id };
}

/**
 * The answer to a retry key that was used before, or null. `isHere` says whether the message is where
 * the retry sends it, `isSame` whether it is the same one.
 */
function retried(store: Store, uid: string, retryKey: string, isHere: (room: RoomRow) => boolean, isSame: (m: MessageRow) => boolean): Reply | null {
  const before = store.exec<MessageRow>(`${MESSAGE} WHERE sender = ? AND retry_key = ?`, uid, retryKey).toArray()[0];
  if (!before) return null;
  const room = readableRoom(store, before.room_id, uid);
  if (!room) return FORBIDDEN;
  // Nothing is compared with a removed message: a conflict would invite posting it again.
  return isHere(room) && (before.removed || isSame(before)) ? receipt(before) : fail(ERROR.conflict);
}

/** Whether a retry sends what is stored, in the form it is stored in: one from before threads has no place for `re`. */
function isStored({ kind, form, payload }: MessageRow, sent: Kind, content: Content): boolean {
  if (kind !== sent || payload === null) return false;
  const { write, read } = PAYLOAD_FORMS[form];
  return write(content) === payload && (read(payload).re === null) === (content.re === null);
}

/** Internal result: only the Reply body belongs on the HTTP wire. */
export type RoomMutation = Reply & { notice?: RoomNotice };

/**
 * Store one message, once. The order of the checks is part of the contract: a send that was stored
 * before is answered from the stored message whatever has changed since — the space, the document,
 * the audience, who may write (R-MB-5) — so everything that can refuse a new message comes after.
 * Only two things come before: the rate, because retries are what it has to bound, and the right
 * to read the room the message is in.
 */
export function send(store: Store, uid: string, role: Role, q: RoomSend, limits: RoomLimits, on: ReadonlySet<ChannelPart>, now: number): RoomMutation {
  return store.transaction(() => {
    const wait = overRate(store, uid, 'senderRate', limits, now);
    if (wait) return wait;

    // A document may have been renamed since, so any path is the same place. A channel is not.
    const isHere = (room: RoomRow) => ('roomId' in q ? room.is_comments === 0 && q.roomId === room.id : room.is_comments === 1);
    const before = retried(store, uid, q.retryKey, isHere, (m) => isStored(m, KIND.message, q.content));
    if (before) return before;

    const to = 'roomId' in q ? toChannel(store, uid, q.roomId, q.content, on) : toDocument(store, uid, role, q.subject, q.content.re);
    if ('status' in to) return to;

    const form = 'roomId' in q ? CHANNEL_FORM : PAYLOAD_FORM;
    const bytes = byteLength(PAYLOAD_FORMS[form].write(q.content));
    const limit = overLimit(store, uid, to.room, bytes, limits);
    if (limit) return fail(ERROR.quotaExceeded, { limit });

    const roomId = to.open();
    const mark = append(store, roomId, { sender: uid, ts: now, retryKey: q.retryKey, kind: KIND.message, form, content: q.content, thread: to.thread === 'own' ? 'own' : to.thread?.position ?? null });
    count(store, roomId, uid, bytes, 1);
    return { ...ok({ roomId, mark }), notice: { roomId, latest: mark, threadRoot: to.thread === 'own' ? mark : to.thread ?? undefined } };
  });
}

/**
 * Store one edit or reaction, once. It is a message of the channel like any other: the same checks in
 * the same order, the same limits, a place and a receipt of its own. Only then comes the message that
 * it is about, which must be an ordinary one that is still there.
 */
export function event(store: Store, uid: string, q: RoomEventSend, limits: RoomLimits, on: ReadonlySet<ChannelPart>, now: number): RoomMutation {
  return store.transaction(() => {
    const wait = overRate(store, uid, 'senderRate', limits, now);
    if (wait) return wait;

    const { target: mark, event } = q.content;
    const isOriginal = (m: MessageRow | null) => event.kind !== KIND.edit || (m !== null && m.sender === uid && m.retry_key === q.originalKey);
    const before = retried(store, uid, q.retryKey, (room) => room.id === q.roomId, (m) => isStored(m, event.kind, q.content) && isOriginal(messageAt(store, m.room_id, mark)));
    if (before) return before;

    const room = writableChannel(store, uid, q.roomId, q.content, CHANNEL_PART.event, on);
    if ('status' in room) return room;
    const target = messageAt(store, room.id, mark);
    if (!target || target.removed || target.kind !== KIND.message) return fail(ERROR.gone, { ...ends(store, room.id) });
    if (event.kind === KIND.edit) {
      // The key is the app's proof that it sent the message itself; the service sees only the person.
      if (!isOriginal(target)) return FORBIDDEN;
      const revision = lastEdit(store, room.id, target.revision)?.mark ?? markOf(target);
      if (event.expected.position !== revision.position || event.expected.id !== revision.id) return fail(ERROR.conflict, { revision });
    }

    const form = EVENT_FORM[event.kind];
    const bytes = byteLength(PAYLOAD_FORMS[form].write(q.content));
    const limit = overLimit(store, uid, room, bytes, limits);
    if (limit) return fail(ERROR.quotaExceeded, { limit });

    const stored = append(store, room.id, { sender: uid, ts: now, retryKey: q.retryKey, kind: event.kind, form, content: q.content, thread: target.thread_root, target: target.position });
    happened(store, room.id, target.position, uid, event, stored.position);
    count(store, room.id, uid, bytes, 1);
    return { ...ok({ roomId: room.id, mark: stored }), notice: { roomId: room.id, latest: stored, threadRoot: rootMark(target) } };
  });
}

/**
 * Erase a message's content and say so to the room (R-MB-12). The place, the sender, the time and
 * the retry key stay, so positions keep no gap and a late retry still finds its receipt. Its edits and
 * reactions are erased in the same way, under the one announcement. Works whatever the limits, the
 * setting or the room's state.
 */
export function remove(store: Store, uid: string, q: RoomRemoval, now: number): RoomMutation {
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

    if (!room.is_comments) for (const { sender, messages, bytes } of erase(store, room.id, m.position)) count(store, room.id, sender, bytes, -messages);
    store.exec('UPDATE room_messages SET payload = NULL, removed = 1 WHERE room_id = ? AND position = ?', room.id, m.position).toArray();
    count(store, room.id, m.sender, byteLength(m.payload), -1);
    if (m.thread_root !== null && m.thread_root !== m.position) unreplied(store, room.id, m.thread_root, m.sender);
    const latest = append(store, room.id, { sender: uid, ts: now, retryKey: null, kind: KIND.removed, form: PAYLOAD_FORM, content: { body: 'Message removed', loci: [], re: markOf(m) }, thread: null });
    return { ...ok(), notice: { roomId: room.id, latest, threadRoot: rootMark(m) } };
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
    body: c?.event ? EVENT_BODY[c.event.kind] : (c?.body ?? ''),
    ...(c?.loci.length ? { loci: c.loci } : {}),
    ...(c?.re ? { re: markOf(c.re) } : {}),
    ...(m.root_id !== null && m.root_id !== m.id ? { root: rootMark(m) } : {}),
    ...(m.target_id !== null ? { target: { position: m.target_position!, id: m.target_id } } : {}),
    ...(c?.event ? { event: c.event } : {}),
    ...(m.removed ? { removed: true as const } : {}),
    ...(m.sender === uid && m.retry_key !== null ? { retryKey: m.retry_key } : {}),
  };
}

/** The same, as its edits and reactions have left it. The log itself, `read`, always answers what was sent. */
const shownNow = (store: Store, m: MessageRow, uid: string): CurrentMessage => ({ ...shown(m, uid), ...(m.removed ? {} : current(store, m.room_id, m, uid)) });

const gone = (store: Store, roomId: string): Reply => ok({ gone: true, ...ends(store, roomId) });

/** Room for the names and marks around a page. */
const AROUND_BYTES = 512;

/**
 * As many of the rows as one answer holds, but always the first: `limit` of them, and with `beside`
 * no more than ROOM_READ_BYTES as they are sent. One row above the limit says that there are more.
 */
function fit<T>(rows: MessageRow[], limit: number, show: (row: MessageRow) => T, beside?: unknown): { page: T[]; more: boolean } {
  const page: T[] = [];
  let bytes = AROUND_BYTES + (beside === undefined ? 0 : byteLength(JSON.stringify(beside)));
  for (const row of rows.slice(0, limit)) {
    const next = show(row);
    bytes += byteLength(JSON.stringify(next)) + 1;
    if (page.length && bytes > ROOM_READ_BYTES) break;
    page.push(next);
  }
  return { page, more: rows.length > page.length };
}

/** The next messages in order, or `gone` when the caller's mark names none (R-MB-8). */
export function read(store: Store, uid: string, q: RoomReadQuery, on: ReadonlySet<ChannelPart>): Reply {
  const room = readableRoom(store, q.roomId, uid);
  if (!room) return FORBIDDEN;
  if (!room.is_comments && !on.has(CHANNEL_PART.read)) return SWITCHED_OFF;
  if (q.at) {
    const one = messageAt(store, room.id, q.at);
    return one ? ok({ messages: [shown(one, uid)], more: false }) : gone(store, room.id);
  }
  if (q.after && !messageAt(store, room.id, q.after)) return gone(store, room.id);

  const rows = store.exec<MessageRow>(`${MESSAGE} WHERE room_id = ? AND position > ? ORDER BY position LIMIT ?`, room.id, q.after?.position ?? 0, q.limit + 1).toArray();
  const { page, more } = fit(rows, q.limit, (row) => shown(row, uid));
  return ok({ messages: page, more });
}

// ── Reading a channel by its threads (THREADED_CHAT_SPEC §3, R-TC-4) ────────────────────────
//
// Both answers leave gaps in the positions: only `read` goes through a room one by one.

const rootRow = (store: Store, m: MessageRow, uid: string): ThreadRoot => ({ ...shownNow(store, m, uid), summary: summary(store, m.room_id, m) });

export const ROOTS = `${MESSAGE} WHERE room_id = ? AND thread_root = position AND position > ? ORDER BY position LIMIT ?`;
export const REPLIES = `${MESSAGE} WHERE room_id = ? AND thread_root = ? AND kind = '${KIND.message}' AND position > ? ORDER BY position LIMIT ?`;

/** A channel this member may read by its threads. A document's comments have none. */
function readableChannel(store: Store, roomId: string, uid: string, on: ReadonlySet<ChannelPart>): RoomRow | Reply {
  const room = readableRoom(store, roomId, uid);
  if (!room || room.is_comments) return FORBIDDEN;
  return on.has(CHANNEL_PART.read) ? room : SWITCHED_OFF;
}

/**
 * The next roots in order, removed ones too, each with what its thread holds. A mark that names no
 * message is `gone`; one that names a message but no root is of another list, and `invalid`.
 */
export function readRoots(store: Store, uid: string, q: RootsQuery, on: ReadonlySet<ChannelPart>): Reply {
  const room = readableChannel(store, q.roomId, uid, on);
  if ('status' in room) return room;
  const after = q.after && messageAt(store, room.id, q.after);
  if (after === null) return gone(store, room.id);
  if (after && after.thread_root !== after.position) return fail(ERROR.invalid);

  const rows = store.exec<MessageRow>(ROOTS, room.id, after?.position ?? 0, q.limit + 1).toArray();
  const { page, more } = fit(rows, q.limit, (row): ThreadRoot => rootRow(store, row, uid));
  return ok({ roots: page, last: page.at(-1)?.mark ?? null, more });
}

/** One root and its next replies in order, removed ones too. Its marks are checked as those of `readRoots`. */
export function readThread(store: Store, uid: string, q: ThreadQuery, on: ReadonlySet<ChannelPart>): Reply {
  const room = readableChannel(store, q.roomId, uid, on);
  if ('status' in room) return room;
  const root = messageAt(store, room.id, q.root);
  const after = q.after ? messageAt(store, room.id, q.after) : root;
  if (!root || !after) return gone(store, room.id);
  // Edits and reactions point into a thread too; they are in no page of it.
  if (root.thread_root !== root.position || after.thread_root !== root.position || after.kind !== KIND.message) return fail(ERROR.invalid);

  const shownRoot = rootRow(store, root, uid);
  const rows = store.exec<MessageRow>(REPLIES, room.id, root.position, after.position, q.limit + 1).toArray();
  const { page, more } = fit(rows, q.limit, (row) => shownNow(store, row, uid), shownRoot);
  return ok({ root: shownRoot, messages: page, last: page.at(-1)?.mark ?? null, more });
}
