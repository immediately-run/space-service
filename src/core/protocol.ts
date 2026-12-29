// protocol.ts — the wire contract between the host and the space service
// (STORE_PORTABILITY_SPEC §5.5.3, §5.5.4): the one home for every verb, frame type, error code,
// close code and limit. No other file spells a frame's `type` string; they build and parse
// frames through this module.

// ── Limits ──────────────────────────────────────────────────────────────────────────────────

/** The largest file record, as the UTF-8 bytes of its JSON (R-STORE-1: contract, not a store fact). */
export const MAX_FILE_SIZE = 1_000_000;
/** The most changes one atomic commit may carry (R-STORE-4's declared bound). */
export const COMMIT_BOUND = 500;
/** How many moves one commit may name. */
export const MOVES_BOUND = 50;
/** How many commits of the change log are kept for resume; older `sinceSeq` gets a snapshot. */
export const FEED_RETENTION = 256;
export const MAX_PATH_BYTES = 1024;
export const MAX_OP_ID_LENGTH = 128;
export const MAX_UID_LENGTH = 256;
/** The largest message, as the UTF-8 bytes of its canonical payload (MAILBOXES_SPEC R-MB-10). */
export const MAX_MESSAGE_BYTES = 16 * 1024;
/** The host puts its own prefix in front of an app's key, so this is longer than an app may use. */
export const MAX_RETRY_KEY_LENGTH = 256;
/** How many places one message may name, and how long each may be (R-MB-22). */
export const MAX_LOCI = 50;
export const MAX_LOCUS_LENGTH = 512;
/** One `roomRead`, `readRoots` or `readThread` answers at most this many messages and bytes. */
export const ROOM_READ_LIMIT = 100;
export const ROOM_READ_BYTES = 1024 * 1024;
/**
 * What comments may take up (MAILBOXES_SPEC R-MB-10). A limit refuses a new message; it never drops
 * an old one, and never stands in the way of reading, a removal, a membership change or a file.
 * Removed messages do not count, except toward `senderTotal`.
 */
export const ROOM_LIMITS = {
  /** One sender's `roomSend` requests in RATE_WINDOW_MS, retries included. */
  senderRate: 30,
  /** One member's roomCreate requests per window, retries included. */
  createRate: 30,
  /** One sender in one room: far below `roomMessages`, so nobody can close a document's comments. */
  senderRoomMessages: 500,
  senderMessages: 5_000,
  senderBytes: 16 * 1024 * 1024,
  /** Rooms one sender started that are on their path and hold a message. */
  senderRooms: 1_000,
  /** Everything one sender ever stored here: a removed message keeps its place. */
  senderTotal: 10_000,
  roomMessages: 5_000,
  spaceMessages: 50_000,
  spaceBytes: 256 * 1024 * 1024,
  /** Channels, the archived and the empty ones included (THREADED_CHAT_SPEC §2). */
  spaceChannels: 100,
  creatorChannels: 20,
  /** Every explicit named grant counts, including one to the anchor owner. */
  channelGrants: 100,
  /** One person's changes to channels in RATE_WINDOW_MS; one that only takes a right away is free. */
  changeRate: 10,
};
export type RoomLimits = typeof ROOM_LIMITS;
export const RATE_WINDOW_MS = 60_000;
/** A channel's name, as UTF-8 bytes once it is trimmed and in NFC. */
export const MAX_CHANNEL_NAME_BYTES = 64;
/** How many people one change to a channel may name. */
export const CHANGE_BOUND = 100;
/** One page of channels, or of archived comments. */
export const ROOM_LIST_LIMIT = 50;
/** What a caller is told to wait, in seconds, when a part of channels is switched off. */
export const SWITCHED_OFF_RETRY_AFTER = 60;
/** The largest request body either host reads. */
export const MAX_BODY_BYTES = 32 * 1024 * 1024;
/** A snapshot is sent as frames of about this many bytes of file data (always at least one file). */
export const SNAPSHOT_FRAME_BYTES = 900_000;
/** A socket that has not said an accepted `hello` by then is closed. */
export const HELLO_TIMEOUT_MS = 10_000;
/** How often the reference client pings; the service answers each with a heartbeat. */
export const PING_INTERVAL_MS = 20_000;
/** A feed silent for this long is treated as revoked by its holder (R-STORE-3, fail closed). */
export const CHANNEL_LOST_MS = 60_000;

// ── Roles ───────────────────────────────────────────────────────────────────────────────────

export const ROLE = { owner: 'owner', writer: 'writer', reader: 'reader' } as const;
export type Role = (typeof ROLE)[keyof typeof ROLE];
export const isRole = (x: unknown): x is Role => x === ROLE.owner || x === ROLE.writer || x === ROLE.reader;
/** Whether a role may write files. */
export const canWrite = (role: Role): boolean => role !== ROLE.reader;

// ── Kinds ───────────────────────────────────────────────────────────────────────────────────

/** `personal` is Private: only the anchor owner is in the space. A Shared space stays Shared. */
export const SPACE_KIND = { personal: 'personal', shared: 'shared' } as const;
export type SpacePurpose = 'ordinary' | 'contact' | 'proposal';
export type SpaceKind = (typeof SPACE_KIND)[keyof typeof SPACE_KIND];

// ── Errors ──────────────────────────────────────────────────────────────────────────────────

export const ERROR = {
  /** Anything ungranted, uniformly: bad token, no membership, deleted or absent space (P7). */
  forbidden: 'forbidden',
  /** A `basedOn` did not match the path's current `rev`; nothing was written. A stale edit's carries `revision`. */
  conflict: 'conflict',
  /** A commit carried more than COMMIT_BOUND changes; nothing was written. */
  boundExceeded: 'boundExceeded',
  /** A granted caller sent a malformed request. */
  invalid: 'invalid',
  /** A granted caller read a path that holds no file, or commented first on one that holds nothing. */
  notFound: 'notFound',
  /** The space is Private, and the verb needs a Shared one: a new member, or a comment (R-MB-1). */
  notShared: 'notShared',
  /** A request named a mark that no message has any more. Carries `first` and `last` (R-MB-8). */
  gone: 'gone',
  /** One message's content is over its limit. Carries `limitBytes`. */
  tooLarge: 'tooLarge',
  /** The space's owner does not let this member comment. Carries `who` (R-MB-39). */
  commentsOff: 'commentsOff',
  /** A new comment is over a limit. Carries `limit`, and `retryAfter` in seconds for the rate. */
  quotaExceeded: 'quotaExceeded',
  /** Somebody can read the channel now whom the sender was not shown; nothing was stored (R-TC-1). */
  audienceChanged: 'audienceChanged',
  /** This part of channels is switched off here. Carries `retryAfter` in seconds. */
  unavailable: 'unavailable',
  /** The host failed; nothing about the request or the space. */
  internal: 'internal',
} as const;
export type ErrorCode = (typeof ERROR)[keyof typeof ERROR];

const HTTP_STATUS: Record<ErrorCode, number> = {
  forbidden: 403,
  conflict: 409,
  boundExceeded: 413,
  invalid: 400,
  notFound: 404,
  notShared: 409,
  gone: 410,
  tooLarge: 413,
  commentsOff: 403,
  quotaExceeded: 429,
  audienceChanged: 409,
  unavailable: 503,
  internal: 500,
};

/** A verb's answer: an HTTP status and a JSON body. */
export interface Reply {
  status: number;
  body: Record<string, unknown>;
}
export const ok = (body: Record<string, unknown> = {}): Reply => ({ status: 200, body });
export const fail = (error: ErrorCode, extra: Record<string, unknown> = {}): Reply => ({ status: HTTP_STATUS[error], body: { error, ...extra } });
export const FORBIDDEN: Reply = fail(ERROR.forbidden);

// ── Verbs: POST /v1/spaces/{spaceId}/{verb}, a JSON body, a Bearer token ────────────────────

export const VERB = {
  create: 'create',
  put: 'put',
  delete: 'delete',
  commit: 'commit',
  read: 'read',
  members: 'members',
  setRole: 'setRole',
  unshare: 'unshare',
  convertSpaceToShared: 'convertSpaceToShared',
  softDelete: 'softDelete',
  roomInfo: 'roomInfo',
  roomSend: 'roomSend',
  roomRead: 'roomRead',
  roomEvent: 'roomEvent',
  roomRemove: 'roomRemove',
  readRoots: 'readRoots',
  readThread: 'readThread',
  commentPolicy: 'commentPolicy',
  setCommentPolicy: 'setCommentPolicy',
  archivedComments: 'archivedComments',
  roomCreate: 'roomCreate',
  roomManage: 'roomManage',
  roomSelf: 'roomSelf',
  roomList: 'roomList',
  roomReaders: 'roomReaders',
  roomAdminInfo: 'roomAdminInfo',
} as const;
export type Verb = (typeof VERB)[keyof typeof VERB];
export const isVerb = (x: string): x is Verb => Object.hasOwn(VERB, x);
/** GET /v1/spaces/{spaceId}/feed with `Upgrade: websocket`. */
export const FEED_SEGMENT = 'feed';
export const SPACE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export const OP = { put: 'put', delete: 'delete' } as const;
export type Op = (typeof OP)[keyof typeof OP];

/** One file change. A put's `data` is the record's JSON text, opaque to the service. */
export type Change =
  | { op: typeof OP.put; path: string; data: string; basedOn?: number }
  | { op: typeof OP.delete; path: string; basedOn?: number };

const utf8 = new TextEncoder();
export const byteLength = (s: string): number => utf8.encode(s).length;

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isSeq = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
/** No lone surrogate: two such strings can differ here and be one string once stored. */
const wellFormed = (s: string): boolean => {
  try {
    return utf8Strict.decode(utf8.encode(s)) === s;
  } catch {
    return false;
  }
};
const isPath = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && !x.includes('\0') && byteLength(x) <= MAX_PATH_BYTES && wellFormed(x);
export const isUid = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= MAX_UID_LENGTH && !x.includes('\0') && wellFormed(x);

/** `opId` is optional: undefined when absent, null when malformed. */
function opIdOf(body: Record<string, unknown>): string | undefined | null {
  if (body.opId === undefined) return undefined;
  return typeof body.opId === 'string' && body.opId.length > 0 && body.opId.length <= MAX_OP_ID_LENGTH && wellFormed(body.opId) ? body.opId : null;
}

function parseChange(x: unknown, op: Op): Change | null {
  if (!isObject(x) || !isPath(x.path)) return null;
  if (x.basedOn !== undefined && !isSeq(x.basedOn)) return null;
  const basedOn = x.basedOn as number | undefined;
  if (op === OP.delete) return { op, path: x.path, ...(basedOn === undefined ? {} : { basedOn }) };
  if (x.data === undefined) return null;
  const data = JSON.stringify(x.data);
  if (data === undefined || byteLength(data) > MAX_FILE_SIZE) return null;
  return { op, path: x.path, data, ...(basedOn === undefined ? {} : { basedOn }) };
}

export interface Changeset {
  changes: Change[];
  opId: string | undefined;
  /** Documents that moved, for their comments to follow (MAILBOXES_SPEC R-MB-41). */
  moves?: Move[];
}

/** `put` and `delete` bodies: `{ path, data?, basedOn?, opId? }`. */
export function parseSingle(body: unknown, op: Op): Changeset | null {
  if (!isObject(body)) return null;
  const opId = opIdOf(body);
  const change = parseChange(body, op);
  return change && opId !== null ? { changes: [change], opId } : null;
}

/** A `commit` body: `{ changes: [{ op, path, data?, basedOn? }], opId? }`, each path once. */
export function parseCommit(body: unknown): Changeset | typeof ERROR.boundExceeded | null {
  if (!isObject(body)) return null;
  const moves = body.moves === undefined ? undefined : parseMoves(body.moves);
  if (moves === null || moves === ERROR.boundExceeded) return moves;
  // A commit may carry only moves, to finish one that stopped halfway; it may not carry nothing.
  const raws = body.changes === undefined && moves?.length ? [] : body.changes;
  if (!Array.isArray(raws) || (raws.length === 0 && !moves?.length)) return null;
  if (raws.length > COMMIT_BOUND) return ERROR.boundExceeded;
  const opId = opIdOf(body);
  if (opId === null) return null;
  const seen = new Set<string>();
  const changes: Change[] = [];
  for (const raw of raws) {
    if (!isObject(raw) || (raw.op !== OP.put && raw.op !== OP.delete)) return null;
    const change = parseChange(raw, raw.op);
    if (!change || seen.has(change.path)) return null;
    seen.add(change.path);
    changes.push(change);
  }
  return { changes, opId, ...(moves ? { moves } : {}) };
}

/** A document, or a folder with all in it, that is at `to` and was at `from`. */
export interface Move {
  from: string;
  to: string;
}

/**
 * The moves of one commit. No path in the list may equal, contain or lie below another, so what a
 * list does never depends on its order.
 */
function parseMoves(raw: unknown): Move[] | typeof ERROR.boundExceeded | null {
  if (!Array.isArray(raw)) return null;
  if (raw.length > MOVES_BOUND) return ERROR.boundExceeded;
  const moves: Move[] = [];
  const paths: string[] = [];
  for (const m of raw) {
    if (!isObject(m)) return null;
    for (const path of [m.from, m.to]) {
      if (!isDocumentPath(path) || path === '/') return null;
      if (paths.some((p) => p === path || p.startsWith(`${path}/`) || path.startsWith(`${p}/`))) return null;
      paths.push(path);
    }
    moves.push({ from: m.from as string, to: m.to as string });
  }
  return moves;
}

export function parseRead(body: unknown): { path: string } | null {
  return isObject(body) && isPath(body.path) ? { path: body.path } : null;
}

/** A `create` body. The kind is never guessed. */
export function parseCreate(body: unknown): { kind: SpaceKind } | null {
  return isObject(body) && onlyFields(body, 'kind') && typeof body.kind === 'string' && Object.hasOwn(SPACE_KIND, body.kind) ? { kind: body.kind as SpaceKind } : null;
}

export function parseSetRole(body: unknown): { uid: string; role: Role } | null {
  return isObject(body) && isUid(body.uid) && isRole(body.role) ? { uid: body.uid, role: body.role } : null;
}

export function parseUnshare(body: unknown): { uid: string } | null {
  return isObject(body) && isUid(body.uid) ? { uid: body.uid } : null;
}

// ── Rooms: messages about a document (MAILBOXES_SPEC §4–§6) ─────────────────────────────────

/**
 * A message's name: its position in the room, and the random id it was stored with. A restored
 * space hands out the same positions again, but never the same ids (R-MB-8).
 */
export interface Mark {
  position: number;
  id: string;
}

export const KIND = {
  /** What a member sent. */
  message: 'message',
  /** The service's own: the message `re` names was removed (R-MB-12). */
  removed: 'removed',
  /** What a member did to the message `target` names, in a channel: only `roomEvent` stores these. */
  edit: 'edit',
  reaction: 'reaction',
} as const;
export type Kind = (typeof KIND)[keyof typeof KIND];

/** Who may write new comments in a space (R-MB-39). */
export const WHO = { members: 'members', writers: 'writers', nobody: 'nobody' } as const;
export type Who = (typeof WHO)[keyof typeof WHO];
export const mayComment = (who: Who, role: Role): boolean => who === WHO.members || (who === WHO.writers && canWrite(role));

/** The reactions there are, in the order they are answered in. */
export const REACTIONS = ['like', 'thanks', 'eyes'] as const;
export type Reaction = (typeof REACTIONS)[number];

/** What an edit or a reaction does to the message it is about (THREADED_CHAT_SPEC §3, R-TC-5). */
export type RoomEvent =
  /** `expected` is the revision it replaces: the mark of the last edit, or of the message itself. */
  | { kind: typeof KIND.edit; expected: Mark; body: string }
  /** Says how the sender's reaction is from now on, not that it changes. */
  | { kind: typeof KIND.reaction; name: Reaction; present: boolean };

/** What a sender supplies. A retry is compared on exactly this, and on the kind (R-MB-5). */
export interface Content {
  /** Of an event, what is in `event` instead. */
  body: string;
  /** The places in the document the message is about, in the document app's own grammar. */
  loci: string[];
  /** The message this one answers. */
  re: Mark | null;
  /** In a channel, the revision of the audience that the sender was shown (R-TC-1). */
  audience?: number;
  /** Of an edit or a reaction only. */
  target?: Mark;
  event?: RoomEvent;
}

const sorted = ({ id, position }: Mark): Mark => ({ id, position });

/** One canonical form of a message's content: `write` gives its only text, `read` takes it back. */
export interface PayloadForm {
  write(c: Content): string;
  read(payload: string): Content;
}

/**
 * The canonical forms by number: JSON with sorted keys and no key for what is absent. **A form is
 * never edited once merged**, because a stored message is compared in the form it was stored in; a
 * change is a new number. protocol.test.ts holds the bytes of each. PAYLOAD_FORM is the one new
 * comments get, CHANNEL_FORM the one for messages in a channel, and EVENT_FORM those for events.
 */
export const PAYLOAD_FORMS: Record<number, PayloadForm> = {
  1: {
    write: ({ body, loci, re }) => JSON.stringify({ body, ...(loci.length ? { loci } : {}), ...(re ? { re: { id: re.id, position: re.position } } : {}) }),
    read(payload) {
      const { body, loci = [], re = null } = JSON.parse(payload) as { body: string; loci?: string[]; re?: Mark };
      return { body, loci, re };
    },
  },
  2: {
    write: ({ audience, body }) => JSON.stringify({ audience, body }),
    read(payload) {
      const { audience, body } = JSON.parse(payload) as { audience: number; body: string };
      return { audience, body, loci: [], re: null };
    },
  },
  3: {
    write: ({ audience, body, re }) => JSON.stringify({ audience, body, ...(re ? { re: { id: re.id, position: re.position } } : {}) }),
    read(payload) {
      const { audience, body, re = null } = JSON.parse(payload) as { audience: number; body: string; re?: Mark };
      return { audience, body, loci: [], re };
    },
  },
  4: {
    write({ audience, target, event }) {
      const { body, expected } = event as RoomEvent & { kind: 'edit' };
      return JSON.stringify({ audience, body, expected: sorted(expected), target: sorted(target!) });
    },
    read(payload) {
      const { audience, body, expected, target } = JSON.parse(payload) as { audience: number; body: string; expected: Mark; target: Mark };
      return { audience, body: '', loci: [], re: null, target, event: { kind: KIND.edit, expected, body } };
    },
  },
  5: {
    write({ audience, target, event }) {
      const { name, present } = event as RoomEvent & { kind: 'reaction' };
      return JSON.stringify({ audience, name, present, target: sorted(target!) });
    },
    read(payload) {
      const { audience, name, present, target } = JSON.parse(payload) as { audience: number; name: Reaction; present: boolean; target: Mark };
      return { audience, body: '', loci: [], re: null, target, event: { kind: KIND.reaction, name, present } };
    },
  },
};
export const PAYLOAD_FORM = 1;
export const CHANNEL_FORM = 3;
export const EVENT_FORM = { edit: 4, reaction: 5 } as const;
/** The `body` of an event in the log, for a reader that does not know events. What it says is in `event`. */
export const EVENT_BODY = { edit: 'Message edited', reaction: 'Reaction changed' } as const;

/** A message as `roomRead` answers it. */
export interface RoomMessage {
  mark: Mark;
  sender: string;
  ts: number;
  kind: Kind;
  /** Empty when the message was removed. */
  body: string;
  loci?: string[];
  re?: Mark;
  /** On a reply or an event in a channel: the first message of its thread. It stays when that is removed. */
  root?: Mark;
  /** On an edit or a reaction: the message it is about. It stays when that is removed; `event` does not. */
  target?: Mark;
  event?: RoomEvent;
  removed?: true;
  /** Only on the caller's own messages. */
  retryKey?: string;
}

/** What a thread holds beside its root, without what was removed (THREADED_CHAT_SPEC §3). */
export interface ThreadSummary {
  replies: number;
  last: { mark: Mark; ts: number } | null;
  /** Up to three people, whoever replied last first. */
  repliers: string[];
}

/** A message of a channel as its edits and reactions have left it. */
export interface CurrentMessage extends RoomMessage {
  /** The last edit's mark, and `body` is its text. Without one, the message is as it was sent. */
  revision?: Mark;
  /** Those that somebody set, in the order of REACTIONS. `mine`: the caller is one of them. */
  reactions?: { name: Reaction; count: number; mine?: true }[];
}
export type ThreadRoot = CurrentMessage & { summary: ThreadSummary };

/**
 * A document's path: `/`, or `/a/b` with no empty, `.` or `..` part. There is one spelling for each
 * document, so two people always reach the same room.
 */
export const isDocumentPath = (x: unknown): x is string => isPath(x) && (x === '/' || (x.startsWith('/') && x.slice(1).split('/').every((p) => p !== '' && p !== '.' && p !== '..')));

const isToken = (x: unknown, max: number): x is string => typeof x === 'string' && x.length > 0 && x.length <= max && !x.includes('\0') && wellFormed(x);
const isBody = (x: unknown): x is string => typeof x === 'string' && x !== '' && wellFormed(x);
const isRoomId = (x: unknown): x is string => isToken(x, 64);

function parseMark(x: unknown): Mark | null {
  return isObject(x) && onlyFields(x, 'position', 'id') && isSeq(x.position) && x.position > 0 && isToken(x.id, 64) ? { position: x.position, id: x.id } : null;
}

export interface RoomInfoQuery {
  subject: string;
  /** A mark the caller holds, to learn whether it still names a message. */
  checkMark?: Mark;
}

export function parseRoomInfo(body: unknown): RoomInfoQuery | null {
  if (!isObject(body) || !isDocumentPath(body.subject)) return null;
  if (body.checkMark === undefined) return { subject: body.subject };
  const checkMark = parseMark(body.checkMark);
  return checkMark && { subject: body.subject, checkMark };
}

/** To a document's comments by its path, or to a channel by its id. */
export type RoomSend = { retryKey: string; content: Content } & ({ subject: string } | { roomId: string });

const onlyFields = (x: Record<string, unknown>, ...fields: string[]): boolean => Object.keys(x).every((k) => fields.includes(k));

/**
 * A `roomSend` body: `{ subject, retryKey, body, loci?, re? }` for a comment, or `{ roomId,
 * audienceRevision, retryKey, body, re? }` for a channel, and no other field. A field this version
 * does not know would be lost behind a receipt that says the message is stored, so a newer caller is
 * refused instead. `kind` and a reply's root are the service's to say.
 */
export function parseRoomSend(body: unknown): RoomSend | typeof ERROR.tooLarge | null {
  if (!isObject(body) || !isToken(body.retryKey, MAX_RETRY_KEY_LENGTH)) return null;
  if (!isBody(body.body)) return null;
  const re = body.re === undefined || body.re === null ? null : parseMark(body.re);
  if (body.re !== undefined && body.re !== null && !re) return null;
  if (body.roomId !== undefined) {
    if (!onlyFields(body, 'roomId', 'audienceRevision', 'retryKey', 'body', 're') || !isRoomId(body.roomId) || !isSeq(body.audienceRevision)) return null;
    // A lost parent must not store a new root under the reply's retry key. A comment's null is none.
    if (body.re === null) return null;
    const content: Content = { body: body.body, loci: [], re, audience: body.audienceRevision };
    if (byteLength(PAYLOAD_FORMS[CHANNEL_FORM].write(content)) > MAX_MESSAGE_BYTES) return ERROR.tooLarge;
    return { roomId: body.roomId, retryKey: body.retryKey, content };
  }
  if (!isDocumentPath(body.subject) || !onlyFields(body, 'subject', 'retryKey', 'body', 'loci', 're')) return null;
  const loci = body.loci ?? [];
  if (!Array.isArray(loci) || loci.length > MAX_LOCI || !loci.every((l): l is string => isToken(l, MAX_LOCUS_LENGTH))) return null;
  const content: Content = { body: body.body, loci, re };
  if (byteLength(PAYLOAD_FORMS[PAYLOAD_FORM].write(content)) > MAX_MESSAGE_BYTES) return ERROR.tooLarge;
  return { subject: body.subject, retryKey: body.retryKey, content };
}

/** An edit names the retry key of the message it changes, which proves that the same app sent it (R-MB-40). */
export interface RoomEventSend {
  roomId: string;
  retryKey: string;
  content: Content & { target: Mark; event: RoomEvent };
  originalKey?: string;
}

function parseEvent(x: unknown): { event: RoomEvent; originalKey?: string } | null {
  if (!isObject(x)) return null;
  if (x.kind === KIND.edit) {
    const expected = parseMark(x.expected);
    if (!onlyFields(x, 'kind', 'expected', 'body', 'originalKey') || !expected || !isBody(x.body) || !isToken(x.originalKey, MAX_RETRY_KEY_LENGTH)) return null;
    return { event: { kind: x.kind, expected, body: x.body }, originalKey: x.originalKey };
  }
  const name = REACTIONS.find((n) => n === x.name);
  if (x.kind !== KIND.reaction || !onlyFields(x, 'kind', 'name', 'present') || !name || typeof x.present !== 'boolean') return null;
  return { event: { kind: x.kind, name, present: x.present } };
}

/** A `roomEvent` body: `{ roomId, audienceRevision, retryKey, target, event }`, and no other field. */
export function parseRoomEvent(body: unknown): RoomEventSend | typeof ERROR.tooLarge | null {
  if (!isObject(body) || !onlyFields(body, 'roomId', 'audienceRevision', 'retryKey', 'target', 'event')) return null;
  if (!isRoomId(body.roomId) || !isSeq(body.audienceRevision) || !isToken(body.retryKey, MAX_RETRY_KEY_LENGTH)) return null;
  const target = parseMark(body.target);
  const parsed = parseEvent(body.event);
  if (!target || !parsed) return null;
  const { event, originalKey } = parsed;
  const content = { body: '', loci: [], re: null, audience: body.audienceRevision, target, event };
  if (byteLength(PAYLOAD_FORMS[EVENT_FORM[event.kind]].write(content)) > MAX_MESSAGE_BYTES) return ERROR.tooLarge;
  return { roomId: body.roomId, retryKey: body.retryKey, content, ...(originalKey === undefined ? {} : { originalKey }) };
}

/** With a `retryKey`, only the caller's own message sent under exactly that key (R-MB-40). */
export interface RoomRemoval {
  roomId: string;
  mark: Mark;
  retryKey?: string;
}

export function parseRoomRemove(body: unknown): RoomRemoval | null {
  if (!isObject(body) || !onlyFields(body, 'roomId', 'mark', 'retryKey') || !isRoomId(body.roomId)) return null;
  const mark = parseMark(body.mark);
  if (!mark) return null;
  if (body.retryKey === undefined) return { roomId: body.roomId, mark };
  // A key that is there and unusable must not fall through to the removal without one.
  return isToken(body.retryKey, MAX_RETRY_KEY_LENGTH) ? { roomId: body.roomId, mark, retryKey: body.retryKey } : null;
}

export function parseSetCommentPolicy(body: unknown): { who: Who } | null {
  return isObject(body) && typeof body.who === 'string' && Object.hasOwn(WHO, body.who) ? { who: body.who as Who } : null;
}

/** `after` continues a reading, `at` asks for one message; with neither, from the first message. */
export interface RoomReadQuery {
  roomId: string;
  after?: Mark;
  at?: Mark;
  limit: number;
}

export function parseRoomRead(body: unknown): RoomReadQuery | null {
  if (!isObject(body) || !onlyFields(body, 'roomId', 'after', 'at', 'limit') || !isRoomId(body.roomId) || (body.after !== undefined && body.at !== undefined)) return null;
  const limit = body.limit ?? ROOM_READ_LIMIT;
  if (!isSeq(limit) || limit < 1 || limit > ROOM_READ_LIMIT) return null;
  const q: RoomReadQuery = { roomId: body.roomId, limit };
  for (const key of ['after', 'at'] as const) {
    if (body[key] === undefined) continue;
    const mark = parseMark(body[key]);
    if (!mark) return null;
    q[key] = mark;
  }
  return q;
}

/** The next roots of a channel, after one of them. */
export type RootsQuery = Pick<RoomReadQuery, 'roomId' | 'after' | 'limit'>;

export function parseReadRoots(body: unknown): RootsQuery | null {
  return isObject(body) && onlyFields(body, 'roomId', 'after', 'limit') && body.limit !== null ? parseRoomRead(body) : null;
}

/** The next replies to one root, after a message of that thread. */
export type ThreadQuery = RootsQuery & { root: Mark };

export function parseReadThread(body: unknown): ThreadQuery | null {
  if (!isObject(body)) return null;
  const { root: raw, ...rest } = body;
  const root = parseMark(raw);
  const q = parseReadRoots(rest);
  return root && q && { ...q, root };
}

// ── Channels: named rooms about no document (THREADED_CHAT_SPEC §2) ─────────────────────────

/** The parts of channels a service switches on, each by itself (THREADED_CHAT_SPEC §7.3). */
export const CHANNEL_PART = { read: 'read', send: 'send', event: 'event' } as const;
export type ChannelPart = (typeof CHANNEL_PART)[keyof typeof CHANNEL_PART];
/** What the setting switches on. A name it does not know switches nothing on. */
export const channelParts = (setting: string | undefined): ReadonlySet<ChannelPart> => new Set(Object.values(CHANNEL_PART).filter((part) => setting?.split(',').some((s) => s.trim() === part)));

/** What somebody may do in a room: read, or read and write. */
export const RIGHT = { read: 'r', write: 'rw' } as const;
export type Right = (typeof RIGHT)[keyof typeof RIGHT];
/** The most a restricted person may do in it. */
export const CEILING = { read: 'r', none: 'none' } as const;
export type Ceiling = (typeof CEILING)[keyof typeof CEILING];

/** One change to a channel's settings. A grant is to everybody in the space, or to people by name. */
export type ChannelChange =
  | { op: 'rename'; name: string }
  | { op: 'grant'; to: 'everyone' | string[]; right: Right }
  | { op: 'withdraw'; from: 'everyone' | string[] }
  | { op: 'restrict'; uids: string[]; ceiling: Ceiling }
  | { op: 'unrestrict'; uids: string[] }
  | { op: 'archive' };

/** A channel as `roomList` answers it. To a member who cannot read it, it is an id and a name. */
export interface ChannelRow {
  id: string;
  name: string;
  right?: Right;
  mayManage?: boolean;
  revision?: number;
  audienceRevision?: number;
  /** The last message's mark; null for an empty channel. */
  head?: Mark | null;
  archived?: true;
}

/** Comments that are off their document's path, for the anchor owner to find and remove. */
export interface ArchivedComments {
  id: string;
  /** The last document they were about. */
  subject: string;
  /** How many are not removed. */
  messages: number;
  head: Mark | null;
}

/** The name in the one form it is stored and compared in, or null. */
function channelName(x: unknown): string | null {
  if (typeof x !== 'string' || !wellFormed(x)) return null;
  const name = x.normalize('NFC').trim();
  return name !== '' && byteLength(name) <= MAX_CHANNEL_NAME_BYTES && !/[\p{Cc}\p{Bidi_Control}]/u.test(name) ? name : null;
}

export interface RoomCreate {
  createKey: string;
  name: string;
}

export function parseRoomCreate(body: unknown): RoomCreate | null {
  if (!isObject(body) || !onlyFields(body, 'createKey', 'name') || !isToken(body.createKey, MAX_RETRY_KEY_LENGTH)) return null;
  const name = channelName(body.name);
  return name === null ? null : { createKey: body.createKey, name };
}

/** Up to CHANGE_BOUND people, each once. */
const areUids = (x: unknown): x is string[] => Array.isArray(x) && x.length > 0 && x.length <= CHANGE_BOUND && x.every(isUid) && new Set(x).size === x.length;
const isGrantee = (x: unknown): x is 'everyone' | string[] => x === 'everyone' || areUids(x);

function parseChannelChange(x: unknown): ChannelChange | null {
  if (!isObject(x)) return null;
  switch (x.op) {
    case 'rename': {
      const name = channelName(x.name);
      return onlyFields(x, 'op', 'name') && name !== null ? { op: x.op, name } : null;
    }
    case 'grant':
      return onlyFields(x, 'op', 'to', 'right') && isGrantee(x.to) && (x.right === RIGHT.read || x.right === RIGHT.write) ? { op: x.op, to: x.to, right: x.right } : null;
    case 'withdraw':
      return onlyFields(x, 'op', 'from') && isGrantee(x.from) ? { op: x.op, from: x.from } : null;
    case 'restrict':
      return onlyFields(x, 'op', 'uids', 'ceiling') && areUids(x.uids) && (x.ceiling === CEILING.read || x.ceiling === CEILING.none) ? { op: x.op, uids: x.uids, ceiling: x.ceiling } : null;
    case 'unrestrict':
      return onlyFields(x, 'op', 'uids') && areUids(x.uids) ? { op: x.op, uids: x.uids } : null;
    case 'archive':
      return onlyFields(x, 'op') ? { op: x.op } : null;
    default:
      return null;
  }
}

export interface RoomManage {
  roomId: string;
  /** The settings' revision that the change was decided on. */
  revision: number;
  change: ChannelChange;
}

export function parseRoomManage(body: unknown): RoomManage | null {
  if (!isObject(body) || !onlyFields(body, 'roomId', 'revision', 'change') || !isRoomId(body.roomId) || !isSeq(body.revision)) return null;
  const change = parseChannelChange(body.change);
  return change && { roomId: body.roomId, revision: body.revision, change };
}

export interface RoomSelf {
  roomId: string;
  change?: { declined: boolean; revision: number };
}

export function parseRoomSelf(body: unknown): RoomSelf | null {
  if (!isObject(body) || !onlyFields(body, 'roomId', 'change') || !isRoomId(body.roomId)) return null;
  const { roomId, change } = body;
  if (change === undefined) return { roomId };
  if (!isObject(change) || !onlyFields(change, 'declined', 'revision') || typeof change.declined !== 'boolean' || !isSeq(change.revision)) return null;
  return { roomId, change: { declined: change.declined, revision: change.revision } };
}

/** The body of `roomReaders` and `roomAdminInfo`. */
export function parseRoomId(body: unknown): { roomId: string } | null {
  return isObject(body) && onlyFields(body, 'roomId') && isRoomId(body.roomId) ? { roomId: body.roomId } : null;
}

/** One page of rooms in the order of their ids, after `after`. */
export interface RoomPageQuery {
  after: string;
  limit: number;
}

export function parseRoomPage(body: unknown): RoomPageQuery | null {
  if (!isObject(body) || !onlyFields(body, 'after', 'limit')) return null;
  const { after, limit = ROOM_LIST_LIMIT } = body;
  if ((after !== undefined && !isRoomId(after)) || !isSeq(limit) || limit < 1 || limit > ROOM_LIST_LIMIT) return null;
  return { after: after ?? '', limit };
}

// ── The feed: one WebSocket per mounted space ───────────────────────────────────────────────
//
// What a socket gets follows one of three delivery contracts (STORE_PORTABILITY_SPEC §5.5.4). A new
// frame picks one of them and invents none:
//   logged stream  a snapshot, then every change once and in order, with resume by `seq`: a space's
//                  files, the only one built so far;
//   state stream   the whole state on connect, then entries that replace what was there; no log;
//   notice         a pointer to what changed, never the content, so losing one costs nothing.

export const FRAME = {
  // client → service
  hello: 'hello',
  ping: 'ping',
  // service → client
  snapshot: 'snapshot',
  delta: 'delta',
  access: 'access',
  revoked: 'revoked',
  heartbeat: 'heartbeat',
  forbidden: 'forbidden',
  room: 'room',
  changed: 'changed',
} as const;

/** A file as a snapshot carries it; `data` is the record as the writer sent it. */
export interface Doc {
  path: string;
  data: unknown;
  rev: number;
}
export interface DeltaChange {
  path: string;
  op: Op;
  rev: number;
}

export const ROOMS_VERSION = 1;
export const ROOM_REFRESH_INTERVAL_MS = 30_000;
export const ROOMS_CHANGED = 'rooms';

export interface RoomNotice {
  roomId: string;
  latest: Mark;
  threadRoot?: Mark;
}

export interface RoomFeedAccess {
  rooms: number;
  channels?: ChannelPart[];
}

export type HelloFrame = { type: typeof FRAME.hello; token: string; sinceSeq?: number; rooms?: number };
export type ClientFrame = HelloFrame | { type: typeof FRAME.ping };

export type ServerFrame =
  /** The files as of `seq`. `more` marks every frame of a snapshot but its last. */
  | { type: typeof FRAME.snapshot; seq: number; docs: Doc[]; more?: true }
  /** One committed changeset: everything it changed, under its one `seq`. */
  | { type: typeof FRAME.delta; seq: number; changes: DeltaChange[]; opId?: string }
  /** The role this socket holds, as of `seq`. First answer to a `hello`; sent again, before the
   *  socket closes, when the role changes. */
  | ({ type: typeof FRAME.access; role: Role; seq: number } & Partial<RoomFeedAccess>)
  | ({ type: typeof FRAME.room } & RoomNotice)
  | { type: typeof FRAME.changed; what: typeof ROOMS_CHANGED }
  | { type: typeof FRAME.revoked }
  | { type: typeof FRAME.heartbeat }
  | { type: typeof FRAME.forbidden };

export const PING_FRAME = JSON.stringify({ type: FRAME.ping });
export const HEARTBEAT_FRAME = JSON.stringify({ type: FRAME.heartbeat });
/** The one answer to every refused `hello` (P7): identical bytes whatever the reason. */
export const FORBIDDEN_FRAME = JSON.stringify({ type: FRAME.forbidden });
export const REVOKED_FRAME = JSON.stringify({ type: FRAME.revoked });

export const helloFrame = (token: string, sinceSeq?: number, rooms?: number): string => JSON.stringify({ type: FRAME.hello, token, sinceSeq, rooms });
export const accessFrame = (role: Role, seq: number, roomFeed?: RoomFeedAccess): string => JSON.stringify({ type: FRAME.access, role, seq, ...roomFeed });
export const roomFrame = ({ roomId, latest, threadRoot }: RoomNotice): string => JSON.stringify({ type: FRAME.room, roomId, latest, threadRoot });
export const ROOMS_CHANGED_FRAME = JSON.stringify({ type: FRAME.changed, what: ROOMS_CHANGED });
export const deltaFrame = (seq: number, changes: DeltaChange[], opId?: string | null): string =>
  JSON.stringify({ type: FRAME.delta, seq, changes, ...(opId ? { opId } : {}) });
/** `docs` are `{ path, rev, data }` with `data` already JSON text, spliced in without a re-parse. */
export const snapshotFrame = (seq: number, docs: { path: string; rev: number; data: string }[], more: boolean): string =>
  `{"type":${JSON.stringify(FRAME.snapshot)},"seq":${seq},"docs":[${docs.map((d) => `{"path":${JSON.stringify(d.path)},"rev":${d.rev},"data":${d.data}}`).join(',')}]${more ? ',"more":true' : ''}}`;

function parseJson(text: unknown): Record<string, unknown> | null {
  if (typeof text !== 'string') return null;
  try {
    const x: unknown = JSON.parse(text);
    return isObject(x) ? x : null;
  } catch {
    return null;
  }
}

export function parseClientFrame(text: unknown): ClientFrame | null {
  const x = parseJson(text);
  if (!x) return null;
  if (x.type === FRAME.ping) return { type: FRAME.ping };
  if (x.type !== FRAME.hello || typeof x.token !== 'string') return null;
  if (x.sinceSeq !== undefined && !isSeq(x.sinceSeq)) return null;
  const rooms = typeof x.rooms === 'number' && Number.isInteger(x.rooms) && x.rooms > 0 ? Math.min(x.rooms, ROOMS_VERSION) : undefined;
  return { type: FRAME.hello, token: x.token, ...(x.sinceSeq === undefined ? {} : { sinceSeq: x.sinceSeq as number }), ...(rooms === undefined ? {} : { rooms }) };
}

/** A frame from the service, as its client reads it. The service is trusted for shape. */
export function parseServerFrame(text: unknown): ServerFrame | null {
  const x = parseJson(text);
  if (!x || typeof x.type !== 'string' || !Object.hasOwn(FRAME, x.type) || x.type === FRAME.hello || x.type === FRAME.ping) return null;
  // A field that a later service adds must not make this client miss a loss of access.
  if (x.type === FRAME.changed) return x.what === ROOMS_CHANGED ? { type: FRAME.changed, what: ROOMS_CHANGED } : null;
  if (x.type === FRAME.room) {
    const latest = parseMark(x.latest);
    const threadRoot = x.threadRoot === undefined ? undefined : parseMark(x.threadRoot);
    if (!isRoomId(x.roomId) || !latest || threadRoot === null || !onlyFields(x, 'type', 'roomId', 'latest', 'threadRoot')) return null;
    return { type: FRAME.room, roomId: x.roomId, latest, ...(threadRoot ? { threadRoot } : {}) };
  }
  return x as unknown as ServerFrame;
}

/** WebSocket close codes, each with its reason text. */
export const CLOSE = {
  /** The client broke the protocol after its hello was accepted. */
  protocol: { code: 4400, reason: 'protocol' },
  /** The socket's token reached its `exp`: refresh the token and resume. */
  expired: { code: 4401, reason: 'token-expired' },
  /** After the forbidden frame. */
  forbidden: { code: 4403, reason: 'forbidden' },
  /** After an `access` frame for a changed role: reconnect and resume. */
  access: { code: 4409, reason: 'access-changed' },
  /** After the revoked frame. */
  revoked: { code: 4410, reason: 'revoked' },
} as const;
