// space.ts — one space's core (STORE_PORTABILITY_SPEC §5.5.1): the same class, unmodified, inside
// a Durable Object and inside the Node host. A host gives it its ports and passes it calls with
// their tokens, feed-socket events, and the wake-up it asked for. It trusts nothing a host says
// about a caller, because on Cloudflare any Worker on the account can call the object.
//
// `request`, `alarm`, `opened` and `closed` are synchronous: one call is one turn, with no point
// at which another request can run. `call` and `message` go through the steps of call.ts, which
// waits only between turns.
//
// There may be no space: then the database is empty, every caller is refused like a stranger, and
// nothing is written until `create`.
import { AUTH_REQUIRED, live, refusal, tokenCheck, type Caller, type CheckToken } from './auth';
import { carryOut } from './call';
import * as channels from './channels';
import { migrate } from './db';
import * as feed from './feed';
import * as files from './files';
import * as members from './members';
import type { Clock, Ports, Socket } from './ports';
import { isAnchor } from './rights';
import * as rooms from './rooms';
import {
  ERROR,
  FORBIDDEN,
  MAX_MESSAGE_BYTES,
  OP,
  ROLE,
  ROOM_LIMITS,
  VERB,
  canWrite,
  channelParts,
  fail,
  ok,
  parseCommit,
  parseRead,
  parseRoomCreate,
  parseRoomId,
  parseRoomInfo,
  parseRoomManage,
  parseRoomPage,
  parseRoomRead,
  parseRoomRemove,
  parseRoomSelf,
  parseRoomSend,
  parseSetCommentPolicy,
  parseSetRole,
  parseSingle,
  parseUnshare,
  type ChannelPart,
  type Changeset,
  type Move,
  type Reply,
  type Role,
  type RoomLimits,
  type SpaceKind,
  type Verb,
} from './protocol';
import * as session from './session';

/** Thrown to undo a trial. */
const UNDO = Symbol('undo');

export class SpaceCore {
  /** The core's clock. A test replaces it; nothing else in the core reads time. */
  clock: Clock;
  /** What messages and channels may take up. A test lowers it; nothing else sets it. */
  limits: RoomLimits = ROOM_LIMITS;
  /** The parts of channels that are switched on, from the configuration. Only a test sets it. */
  channels: ReadonlySet<ChannelPart>;
  private readonly ports: Ports;
  private readonly check: CheckToken;
  /** Whether there is a space here, a deleted one included. */
  private exists: boolean;

  constructor(ports: Omit<Ports, 'clock'> & { clock: Clock }) {
    this.clock = ports.clock;
    this.channels = channelParts(ports.config.CHANNELS);
    const core = this;
    this.ports = { ...ports, clock: { now: () => core.clock.now() } };
    this.check = tokenCheck(this.ports);
    this.exists = !ports.store.empty();
    if (this.exists) migrate(ports.store);
  }

  get store() {
    return this.ports.store;
  }

  /** The caller's role as the space's own tables have it now; null too where there is no space. */
  private roleOf(caller: Caller): Role | null {
    return this.exists ? members.roleOf(this.ports.store, caller.uid) : null;
  }

  // ── Creation ────────────────────────────────────────────────────────────────────────────

  /**
   * Make the space for whom `token` speaks. The host vouches that this service minted the id: nothing
   * here could tell. The same creation again changes nothing and succeeds, because the user object
   * asks again when it got no answer. A token that works once was used up there, so it is only
   * checked here.
   */
  async create(token: unknown, kind: SpaceKind): Promise<Reply> {
    const checked = await this.check(token);
    return this.ports.turn(() => {
      if (!checked.ok) return refusal(checked);
      const { claims } = checked;
      if (!live(claims, this.clock.now())) return AUTH_REQUIRED;
      const { store } = this.ports;
      const space = this.exists ? members.spaceRow(store) : null;
      if (space) return space.owner === claims.uid ? ok() : FORBIDDEN;
      store.transaction(() => {
        migrate(store);
        members.create(store, claims.uid, kind);
      });
      this.exists = true;
      return ok();
    });
  }

  // ── Verbs ───────────────────────────────────────────────────────────────────────────────

  /** One verb, from the caller's token to the answer. */
  call(verb: Verb, token: unknown, body: unknown): Promise<Reply> {
    return carryOut(
      this.ports,
      this.check,
      token,
      (claims) => this.trial(verb, claims, body).body.error !== ERROR.forbidden,
      (checked) => (checked.ok ? this.request(verb, checked.claims, body) : refusal(checked)),
    );
  }

  /**
   * What the verb would answer, with nothing changed and no socket told. A check of its own for "is
   * this caller admitted" would have to repeat what every verb looks at, and could drift from it.
   */
  private trial(verb: Verb, caller: Caller, body: unknown): Reply {
    if (!this.roleOf(caller)) return FORBIDDEN;
    const mute: Ports = { ...this.ports, sockets: { list: () => [] }, scheduler: { set: () => undefined } };
    let reply = FORBIDDEN;
    try {
      this.ports.store.transaction(() => {
        reply = this.request(verb, caller, body, mute);
        throw UNDO;
      });
    } catch (e) {
      if (e !== UNDO) throw e;
    }
    return reply;
  }

  /**
   * One verb for a verified caller, in one turn. The token's expiry is looked at again here, on the
   * core's clock, and the caller's role is read from the space's own tables. Authority is decided
   * before the body is looked at, so an ungranted caller learns nothing from how a request is
   * refused.
   */
  request(verb: Verb, claims: Caller, body: unknown, ports: Ports = this.ports): Reply {
    const { store } = ports;
    if (!live(claims, this.clock.now())) return AUTH_REQUIRED;
    const role = this.roleOf(claims);
    if (!role) return FORBIDDEN;

    switch (verb) {
      case VERB.read: {
        const q = parseRead(body);
        if (!q) return fail(ERROR.invalid);
        const file = files.read(store, q.path);
        return file ? ok({ data: JSON.parse(file.data), rev: file.rev }) : fail(ERROR.notFound);
      }
      case VERB.members:
        return ok({ members: members.list(store), kind: members.spaceRow(store)!.kind });
      case VERB.put:
      case VERB.delete:
      case VERB.commit: {
        if (!canWrite(role)) return FORBIDDEN;
        const set = verb === VERB.commit ? parseCommit(body) : parseSingle(body, verb === VERB.put ? OP.put : OP.delete);
        if (set === ERROR.boundExceeded) return fail(ERROR.boundExceeded);
        if (!set) return fail(ERROR.invalid);
        return this.write(ports, set, verb === VERB.put);
      }
      case VERB.setRole:
      case VERB.unshare: {
        if (role !== ROLE.owner) return FORBIDDEN;
        const grant = verb === VERB.setRole ? parseSetRole(body) : null;
        const removal = verb === VERB.unshare ? parseUnshare(body) : null;
        if (!grant && !removal) return fail(ERROR.invalid);
        const effect = grant ? members.setRole(store, grant.uid, grant.role) : members.unshare(store, removal!.uid);
        if (effect === 'anchor') return fail(ERROR.invalid);
        if (effect === 'private') return fail(ERROR.notShared);
        // The push and the close are this same turn (R-STORE-3).
        if (effect) feed.authorityChanged(ports, effect.uid, effect.role);
        return ok({ seq: files.head(store) });
      }
      case VERB.convertSpaceToShared: {
        // The anchor owner only; a co-owner is refused like anyone else.
        if (!isAnchor(store, claims.uid)) return FORBIDDEN;
        // Whoever is connected took the space for Private. Only the owner can be, and their
        // clients connect again and read the kind anew.
        if (members.convertToShared(store)) feed.authorityChanged(ports, claims.uid, role);
        return ok({ seq: files.head(store) });
      }
      case VERB.softDelete: {
        if (role !== ROLE.owner) return FORBIDDEN;
        const seq = files.head(store);
        members.softDelete(store);
        feed.revokeAll(ports);
        return ok({ seq });
      }
      // Any member, readers included: a comment is not a file (MAILBOXES_SPEC R-MB-21).
      case VERB.roomInfo: {
        const q = parseRoomInfo(body);
        return q ? rooms.info(store, claims.uid, q) : fail(ERROR.invalid);
      }
      case VERB.roomSend: {
        const q = parseRoomSend(body);
        if (q === ERROR.tooLarge) return fail(ERROR.tooLarge, { limitBytes: MAX_MESSAGE_BYTES });
        return q ? rooms.send(store, claims.uid, role, q, this.limits, this.channels, this.clock.now()) : fail(ERROR.invalid);
      }
      case VERB.roomRead: {
        const q = parseRoomRead(body);
        return q ? rooms.read(store, claims.uid, q, this.channels) : fail(ERROR.invalid);
      }
      case VERB.roomRemove: {
        const q = parseRoomRemove(body);
        return q ? rooms.remove(store, claims.uid, q, this.clock.now()) : fail(ERROR.invalid);
      }
      case VERB.commentPolicy:
        return rooms.policy(store, claims.uid, role);
      case VERB.setCommentPolicy: {
        // The anchor owner only; a co-owner is refused like anyone else.
        if (!isAnchor(store, claims.uid)) return FORBIDDEN;
        const q = parseSetCommentPolicy(body);
        if (!q) return fail(ERROR.invalid);
        rooms.setPolicy(store, q.who);
        return ok();
      }
      case VERB.archivedComments: {
        if (!isAnchor(store, claims.uid)) return FORBIDDEN;
        const q = parseRoomPage(body);
        return q ? rooms.archivedComments(store, q) : fail(ERROR.invalid);
      }
      case VERB.roomCreate: {
        const q = parseRoomCreate(body);
        return q ? channels.create(store, claims.uid, q, this.limits, this.channels, this.clock.now()) : fail(ERROR.invalid);
      }
      case VERB.roomManage: {
        const q = parseRoomManage(body);
        return q ? channels.manage(store, claims.uid, q, this.limits, this.channels, this.clock.now()) : fail(ERROR.invalid);
      }
      case VERB.roomSelf: {
        const q = parseRoomSelf(body);
        return q ? channels.self(store, claims.uid, q, this.limits, this.clock.now()) : fail(ERROR.invalid);
      }
      case VERB.roomList: {
        const q = parseRoomPage(body);
        return q ? channels.list(store, claims.uid, q, this.channels) : fail(ERROR.invalid);
      }
      case VERB.roomReaders: {
        const q = parseRoomId(body);
        return q ? channels.readers(store, claims.uid, q.roomId, this.channels) : fail(ERROR.invalid);
      }
      case VERB.roomAdminInfo: {
        const q = parseRoomId(body);
        return q ? channels.adminInfo(store, claims.uid, q.roomId) : fail(ERROR.invalid);
      }
    }
  }

  private write(ports: Ports, set: Changeset, single: boolean): Reply {
    const { store } = ports;
    let unmoved: Move[] | undefined;
    const result = store.transaction(() => {
      const committed = files.commit(store, set.changes, set.opId, this.clock.now());
      // A stale commit changes nothing, comments included.
      if (set.moves && !('conflict' in committed)) unmoved = rooms.follow(store, set.moves);
      return committed;
    });
    if ('conflict' in result) return fail(ERROR.conflict, { paths: result.conflict });
    if (result.changes.length) feed.broadcast(ports, result.seq, result.changes, set.opId);
    return ok(single ? { seq: result.seq, rev: result.seq } : { seq: result.seq, ...(unmoved ? { unmoved } : {}) });
  }

  // ── The feed ────────────────────────────────────────────────────────────────────────────

  /** A feed socket the host just accepted. */
  opened(socket: Socket): void {
    session.opened(this.ports, socket);
  }

  /** A text frame from a feed socket. Its hello is accepted from a member, in the role they hold. */
  message(socket: Socket, text: unknown): Promise<void> {
    return session.message(
      this.ports,
      socket,
      text,
      this.check,
      (caller) => this.roleOf(caller) !== null,
      (caller, hello) => {
        const role = this.roleOf(caller);
        if (role) feed.admit(this.ports, socket, caller, role, hello.sinceSeq);
        return role !== null;
      },
    );
  }

  /** A feed socket closed, from either end. */
  closed(): void {
    session.reschedule(this.ports);
  }

  /** The wake-up the core asked its Scheduler for. */
  alarm(): void {
    session.expire(this.ports);
  }
}
