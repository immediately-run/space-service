// spaceClient.ts — the verbs of the wire contract (STORE_PORTABILITY_SPEC §5.5.3) over HTTP, for
// one space and one token holder. Runtime-neutral: it uses `fetch`.
import { feedPath, verbPath } from '../core/http';
import { ERROR, OP, VERB, type ArchivedComments, type Ceiling, type ChannelChange, type ChannelRow, type CurrentMessage, type ErrorCode, type Mark, type Move, type Right, type Role, type RoomEvent, type RoomLimits, type RoomMessage, type SpaceKind, type ThreadRoot, type Verb, type Who } from '../core/protocol';

/** What an error may carry besides its code; each code's own fields are in protocol.ts. */
export interface ErrorDetail {
  paths?: string[];
  first?: Mark;
  last?: Mark;
  /** The revision that an edit has to name. */
  revision?: Mark;
  limitBytes?: number;
  who?: Who;
  limit?: keyof RoomLimits;
  /** Seconds. */
  retryAfter?: number;
}
export type Result<T> = ({ ok: true } & T) | ({ ok: false; error: ErrorCode } & ErrorDetail);

export interface WriteOptions {
  /** The rev this write is based on (0: the path must hold no file). Absent: last writer wins. */
  basedOn?: number;
  /** Echoed on the write's delta, so its writer can tell it from a remote change. */
  opId?: string;
}

export type CommitChange = { op: typeof OP.put; path: string; data: unknown; basedOn?: number } | { op: typeof OP.delete; path: string; basedOn?: number };

/** A document's comments as its reader needs them before reading; null before the first comment. */
export interface RoomInfo {
  room: { id: string; first?: Mark; last?: Mark; unreadHead: Mark | null } | null;
  /** Whether `checkMark` still names a message; only when one was sent and there is a room. */
  markOk?: boolean;
}
/** The message is stored. It says nothing about who has seen it. */
export interface Receipt {
  roomId: string;
  mark: Mark;
  removed?: true;
}
export type SentEvent = (RoomEvent & { kind: 'edit'; originalKey: string }) | (RoomEvent & { kind: 'reaction' });
type Gone = { gone: true; first?: Mark; last?: Mark };
export type RoomPage = { gone?: undefined; messages: RoomMessage[]; more: boolean } | Gone;
/** `last` is the mark to go on after; null on an empty page. */
export type RootsPage = { gone?: undefined; roots: ThreadRoot[]; last: Mark | null; more: boolean } | Gone;
export type ThreadPage = { gone?: undefined; root: ThreadRoot; messages: CurrentMessage[]; last: Mark | null; more: boolean } | Gone;

/** Who can read a channel, to show before a message is written, and the revision to send with it. */
export interface ChannelReaders {
  audienceRevision: number;
  /** The space's anchor owner, who reads every channel. */
  anchor: string;
  /** Everyone in the space may read it, whoever joins later included. */
  everyone: boolean;
  readers: string[];
}
/** A channel's settings, for whoever manages it. */
export interface ChannelSettings {
  revision: number;
  name: string;
  creator: string;
  archived: boolean;
  everyone: Right | null;
  grants: { uid: string; right: Right }[];
  restrictions: { uid: string; ceiling: Ceiling; byAnchor: boolean }[];
}
export interface OwnDecline {
  declined: boolean;
  revision: number;
}

export interface SpaceClientOptions {
  /** `http(s)://host[:port]` of the service. */
  origin: string;
  spaceId: string;
  token: () => Promise<string> | string;
  fetch?: (input: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; json(): Promise<unknown> }>;
}

export class SpaceClient {
  constructor(private readonly opts: SpaceClientOptions) {}

  /** The feed's URL for this space. */
  get feedUrl(): string {
    return this.opts.origin.replace(/^http/, 'ws') + feedPath(this.opts.spaceId);
  }

  private async call<T>(verb: Verb, body: unknown = {}): Promise<Result<T>> {
    const send = this.opts.fetch ?? ((input, init) => fetch(input, init));
    const res = await send(this.opts.origin + verbPath(this.opts.spaceId, verb), {
      method: 'POST',
      headers: { authorization: `Bearer ${await this.opts.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const out = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.status === 200 && out) return { ok: true, ...(out as T) };
    const { error, ...detail } = out ?? {};
    return { ...(detail as ErrorDetail), ok: false, error: (error as ErrorCode | undefined) ?? ERROR.invalid };
  }

  create = (kind: SpaceKind) => this.call<{ seq: number }>(VERB.create, { kind });
  put = (path: string, data: unknown, o: WriteOptions = {}) => this.call<{ seq: number; rev: number }>(VERB.put, { path, data, ...o });
  delete = (path: string, o: WriteOptions = {}) => this.call<{ seq: number }>(VERB.delete, { path, ...o });
  /**
   * Every change or none, as one delta: a rename is `[delete old, put new]`.
   *
   * `moves` says which documents or folders moved, so that their comments follow. `unmoved` lists
   * the documents whose comments did not; some never will, so do not send a move in a loop.
   */
  commit = (changes: CommitChange[], o: { opId?: string; moves?: Move[] } = {}) => this.call<{ seq: number; unmoved?: Move[] }>(VERB.commit, { changes, ...o });
  read = (path: string) => this.call<{ data: unknown; rev: number }>(VERB.read, { path });
  members = () => this.call<{ members: { uid: string; role: Role }[]; kind: SpaceKind }>(VERB.members);
  setRole = (uid: string, role: Role) => this.call<{ seq: number }>(VERB.setRole, { uid, role });
  unshare = (uid: string) => this.call<{ seq: number }>(VERB.unshare, { uid });
  /** Make a Private space Shared. It cannot be undone, so the host asks the owner first. */
  convertSpaceToShared = () => this.call<{ seq: number }>(VERB.convertSpaceToShared);
  softDelete = () => this.call<{ seq: number }>(VERB.softDelete);

  roomInfo = (subject: string, checkMark?: Mark) => this.call<RoomInfo>(VERB.roomInfo, { subject, checkMark });
  /** Send again with the same `retryKey` until a receipt comes: it is stored once. */
  roomSend = (m: { subject: string; retryKey: string; body: string; loci?: string[]; re?: Mark }) => this.call<Receipt>(VERB.roomSend, m);
  roomRead = (roomId: string, o: { after?: Mark; at?: Mark; limit?: number } = {}) => this.call<RoomPage>(VERB.roomRead, { roomId, ...o });
  /** With `retryKey`: only the caller's own message, sent under exactly that key. */
  roomRemove = (roomId: string, mark: Mark, retryKey?: string) => this.call(VERB.roomRemove, { roomId, mark, retryKey });
  commentPolicy = () => this.call<{ who: Who; mayComment: boolean; mayManage: boolean }>(VERB.commentPolicy);
  setCommentPolicy = (who: Who) => this.call(VERB.setCommentPolicy, { who });
  /** The anchor owner's: comments that a move put away. Show them to a person, never to an app. */
  archivedComments = (o: { after?: string; limit?: number } = {}) => this.call<{ rooms: ArchivedComments[]; more: boolean }>(VERB.archivedComments, o);

  /** Ask again with the same `createKey` until an answer comes: one channel is made. */
  roomCreate = (createKey: string, name: string) => this.call<{ roomId: string }>(VERB.roomCreate, { createKey, name });
  /** `audienceRevision` is that of the readers the sender was shown. Send again with exactly the same. */
  channelSend = (m: { roomId: string; audienceRevision: number; retryKey: string; body: string; re?: Mark }) => this.call<Receipt>(VERB.roomSend, m);
  /** An edit of the caller's own message, with the key it was sent under, or a reaction as it is to be. Send again as above. */
  channelEvent = (m: { roomId: string; audienceRevision: number; retryKey: string; target: Mark; event: SentEvent }) => this.call<Receipt>(VERB.roomEvent, m);
  /** The channel's threads, and one of them. The positions have gaps: only `roomRead` replays a room. */
  readRoots = (roomId: string, o: { after?: Mark; limit?: number } = {}) => this.call<RootsPage>(VERB.readRoots, { roomId, ...o });
  readThread = (roomId: string, root: Mark, o: { after?: Mark; limit?: number } = {}) => this.call<ThreadPage>(VERB.readThread, { roomId, root, ...o });
  /** `revision` is that of the settings the change was decided on; `conflict` asks to read them again. */
  roomManage = (roomId: string, revision: number, change: ChannelChange) => this.call<{ revision: number }>(VERB.roomManage, { roomId, revision, change });
  roomSelf = (roomId: string, change?: OwnDecline) => this.call<OwnDecline>(VERB.roomSelf, { roomId, change });
  /** For the host's own list: it names channels the caller cannot read. */
  roomList = (o: { after?: string; limit?: number } = {}) => this.call<{ channels: ChannelRow[]; more: boolean }>(VERB.roomList, o);
  roomReaders = (roomId: string) => this.call<ChannelReaders>(VERB.roomReaders, { roomId });
  roomAdminInfo = (roomId: string) => this.call<ChannelSettings>(VERB.roomAdminInfo, { roomId });
}
