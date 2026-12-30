// ports.ts — the platform services the core needs, one small interface each
// (STORE_PORTABILITY_SPEC §5.5.1). Everything under src/core/ names only these; src/cloudflare/
// and src/local/ each implement them. Nothing here imports a platform.
import type { ReplayStore } from '@immediately-run/edge-auth';
import type { Trust } from './auth';
import type { Reply, Role, SpaceKind } from './protocol';

/** A value SQLite stores and returns. */
export type SqlValue = ArrayBuffer | string | number | null;
export type Row = Record<string, SqlValue>;

/** One statement's result: every row, or exactly one (`one` throws on any other count). */
export interface Cursor<T> {
  toArray(): T[];
  one(): T;
}

/**
 * An object's database. Synchronous on both hosts — the Durable Object's SQLite and
 * `node:sqlite` alike — so a core operation that does not await is one atomic turn.
 */
export interface Store {
  /** One statement with bound parameters. */
  exec<T = Row>(query: string, ...params: unknown[]): Cursor<T>;
  /** Several statements with no parameters: a migration file. */
  script(sql: string): void;
  /** Run `fn` as one transaction (nestable): its writes commit together or not at all. */
  transaction<T>(fn: () => T): T;
  /** Whether nothing was ever written here. Asking writes nothing. */
  empty(): boolean;
}

/** The core's only source of time: epoch milliseconds. */
export interface Clock {
  now(): number;
}

/**
 * What the service knows about one feed socket. On Cloudflare it is serialised onto the socket,
 * so it survives hibernation. `uid` is null until the socket's `hello` is accepted; until then
 * `exp` is the deadline for that hello, or for its answer, and afterwards the token's expiry.
 */
export interface Attachment {
  uid: string | null;
  role: Role | null;
  /** Epoch milliseconds at which the socket is closed. */
  exp: number;
  /** The socket said hello, and its token is being checked. */
  asked?: true;
  /** The core has closed this socket; a host may still list it until the close completes. */
  closed?: true;
}

/** One feed socket. */
export interface Socket {
  get(): Attachment | null;
  set(attachment: Attachment): void;
  /** May throw on a socket that is already gone; the core treats that as closed. */
  send(frame: string): void;
  close(code: number, reason: string): void;
}

/** Every socket open on this space. */
export interface Sockets {
  list(): Socket[];
}

/** The space's one wake-up: the instant the core next wants `alarm()`, or null for none. */
export interface Scheduler {
  set(at: number | null): void;
}

/** The instance's settings: Worker vars and secrets on Cloudflare, start-up options locally. */
export interface Config {
  /** The `iss` a token must carry: staging's identity or production's. Absent, no token is accepted. */
  TOKEN_ISSUER?: string;
  /** The `aud` a token must carry. Absent, no token is accepted. */
  TOKEN_AUDIENCE?: string;
  /**
   * SPKI PEM: on Node, the pinned keys of the issuer. On Cloudflare those come from identity, and
   * this is the drill's key, trusted on staging only.
   */
  TOKEN_PUBLIC_KEY_PEM?: string;
  /** The public keys of the services that may call this one, as JWKs. Absent, none may. */
  CALLER_KEYS?: Record<string, object[]>;
  /** The owners' OpenSSH public key lines. They sign what the importer may do. */
  OWNER_KEYS?: string[];
  /** What a document that an owner signs must name: `staging` or `production`. */
  ENVIRONMENT?: string;
  /** The parts of channels that are on, `read` and `send`, with a comma between. Absent, none is. */
  CHANNELS?: string;
}

/** What a host hands every object's core. */
export interface ObjectPorts {
  store: Store;
  clock: Clock;
  config: Config;
  trust: Trust;
  /** The tenant and the id in the object's own name, or null for an object without one. */
  tenant: string | null;
  id: string | null;
  /** Where a token that works once is noted: one store for all objects, never in memory. */
  usedTokens: ReplayStore;
  /**
   * Run `fn`, which doesn't wait, as one turn of this object. A call waits only between its turns, so
   * that one which hangs holds up no other.
   */
  turn<T>(fn: () => T): Promise<T>;
}

/** A blob that was copied for one try at the move of a space. */
export interface Reserved {
  key: string;
  /** Null until it is stored whole. */
  stored: { sha256: string; size: number } | null;
}

/**
 * The object that holds the keys of the blobs copied for a move, until the space has them
 * (STORE_PORTABILITY_SPEC §5.5.3). A throw means that it gave no answer. Every call may be repeated.
 */
export interface Reservations {
  /** The keys reserved for this try now, or `aborted`. */
  keys(importId: string): Promise<Reserved[] | 'aborted'>;
  /** Close the try to any more copies, and answer with all its keys. */
  handOver(importId: string): Promise<Reserved[] | 'aborted'>;
  /** The space has the keys that were handed over. */
  release(importId: string): Promise<void>;
  /**
   * Note the try's keys as unused. `held` says that a space holds the try and has begun to abort it.
   * Without one, the answer is `finished` once the keys were handed over: they may be in use.
   */
  abort(importId: string, held: boolean): Promise<'noted' | 'finished'>;
}

/** What it hands a space's. */
export interface Ports extends ObjectPorts {
  sockets: Sockets;
  scheduler: Scheduler;
  /** Null until there is such an object (IR-73). */
  reservations: Reservations | null;
  /** Delete everything that is stored here, as if there had never been a space. */
  erase(): void;
}

/** What it hands a user's. */
export interface UserPorts extends ObjectPorts {
  tenant: string;
  /** The uid. */
  id: string;
  /**
   * Make the space `name` for the holder of `token`, with proof that this service minted the id. A
   * throw means that the space object gave no answer.
   */
  makeSpace(name: string, token: unknown, kind: SpaceKind): Promise<Reply>;
}
