// space.ts — one space's core (STORE_PORTABILITY_SPEC §5.5.1): the same class, unmodified, inside
// a Durable Object and inside the Node host. A host gives it its ports and passes it three
// things: verified requests, feed-socket events, and the wake-up it asked for.
//
// `request`, `alarm`, `opened` and `closed` are synchronous: one call is one turn, with no point
// at which another request can run. `message` awaits exactly once — the token's signature check
// — and decides nothing before it; everything after it is one turn too.
import { live, type Claims } from './auth';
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
  parseCreate,
  parseRead,
  parseReadRoots,
  parseReadThread,
  parseRoomCreate,
  parseRoomEvent,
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
  type RoomLimits,
  type Verb,
} from './protocol';
import * as session from './session';

export class SpaceCore {
  /** The core's clock. A test replaces it; nothing else in the core reads time. */
  clock: Clock;
  /** What messages and channels may take up. A test lowers it; nothing else sets it. */
  limits: RoomLimits = ROOM_LIMITS;
  /** The parts of channels that are switched on, from the configuration. Only a test sets it. */
  channels: ReadonlySet<ChannelPart>;
  private readonly ports: Ports;

  constructor(ports: Omit<Ports, 'clock'> & { clock: Clock }) {
    this.clock = ports.clock;
    this.channels = channelParts(ports.config.CHANNELS);
    const core = this;
    this.ports = { ...ports, clock: { now: () => core.clock.now() } };
    migrate(ports.store);
  }

  get store() {
    return this.ports.store;
  }

  // ── Verbs ───────────────────────────────────────────────────────────────────────────────

  /**
   * One verb for a caller whose token a host has verified. The claims are checked again here,
   * on the core's clock, and the caller's role is read from the space's own tables in this turn.
   * Authority is decided before the body is looked at, so an ungranted caller learns nothing
   * from how a request is refused.
   */
  request(verb: Verb, claims: Claims, body: unknown): Reply {
    const { store } = this.ports;
    if (!live(claims, this.clock.now())) return FORBIDDEN;
    if (verb === VERB.create) {
      // Anyone may create, so the body comes first and is refused alike whether the id is taken.
      const q = parseCreate(body);
      if (!q) return fail(ERROR.invalid);
      return members.create(store, claims.uid, q.kind) ? ok({ seq: 0 }) : FORBIDDEN;
    }

    const role = members.roleOf(store, claims.uid);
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
        return this.write(set, verb === VERB.put);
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
        if (effect) feed.authorityChanged(this.ports, effect.uid, effect.role);
        return ok({ seq: files.head(store) });
      }
      case VERB.convertSpaceToShared: {
        // The anchor owner only; a co-owner is refused like anyone else.
        if (!isAnchor(store, claims.uid)) return FORBIDDEN;
        // Whoever is connected took the space for Private. Only the owner can be, and their
        // clients connect again and read the kind anew.
        if (members.convertToShared(store)) feed.authorityChanged(this.ports, claims.uid, role);
        return ok({ seq: files.head(store) });
      }
      case VERB.softDelete: {
        if (role !== ROLE.owner) return FORBIDDEN;
        const seq = files.head(store);
        members.softDelete(store);
        feed.revokeAll(this.ports);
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
        return q ? feed.publishRoom(this.ports, rooms.send(store, claims.uid, role, q, this.limits, this.channels, this.clock.now()), this.channels) : fail(ERROR.invalid);
      }
      case VERB.roomEvent: {
        const q = parseRoomEvent(body);
        if (q === ERROR.tooLarge) return fail(ERROR.tooLarge, { limitBytes: MAX_MESSAGE_BYTES });
        return q ? feed.publishRoom(this.ports, rooms.event(store, claims.uid, q, this.limits, this.channels, this.clock.now()), this.channels) : fail(ERROR.invalid);
      }
      case VERB.roomRead: {
        const q = parseRoomRead(body);
        return q ? rooms.read(store, claims.uid, q, this.channels) : fail(ERROR.invalid);
      }
      case VERB.readRoots: {
        const q = parseReadRoots(body);
        return q ? rooms.readRoots(store, claims.uid, q, this.channels) : fail(ERROR.invalid);
      }
      case VERB.readThread: {
        const q = parseReadThread(body);
        return q ? rooms.readThread(store, claims.uid, q, this.channels) : fail(ERROR.invalid);
      }
      case VERB.roomRemove: {
        const q = parseRoomRemove(body);
        return q ? feed.publishRoom(this.ports, rooms.remove(store, claims.uid, q, this.clock.now()), this.channels) : fail(ERROR.invalid);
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
        if (!q) return fail(ERROR.invalid);
        const commit = () => channels.manage(store, claims.uid, q, this.limits, this.channels, this.clock.now());
        const { op } = q.change;
        return op === 'withdraw' || op === 'restrict' || op === 'archive' ? feed.trackRoomAccess(this.ports, q.roomId, commit) : commit();
      }
      case VERB.roomSelf: {
        const q = parseRoomSelf(body);
        if (!q) return fail(ERROR.invalid);
        const commit = () => channels.self(store, claims.uid, q, this.limits, this.clock.now());
        return q.change?.declined ? feed.trackRoomAccess(this.ports, q.roomId, commit) : commit();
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

  private write(set: Changeset, single: boolean): Reply {
    const { store } = this.ports;
    let unmoved: Move[] | undefined;
    const result = store.transaction(() => {
      const committed = files.commit(store, set.changes, set.opId, this.clock.now());
      // A stale commit changes nothing, comments included.
      if (set.moves && !('conflict' in committed)) unmoved = rooms.follow(store, set.moves);
      return committed;
    });
    if ('conflict' in result) return fail(ERROR.conflict, { paths: result.conflict });
    if (result.changes.length) feed.broadcast(this.ports, result.seq, result.changes, set.opId);
    return ok(single ? { seq: result.seq, rev: result.seq } : { seq: result.seq, ...(unmoved ? { unmoved } : {}) });
  }

  // ── The feed ────────────────────────────────────────────────────────────────────────────

  /** A feed socket the host just accepted. */
  opened(socket: Socket): void {
    session.opened(this.ports, socket);
  }

  /** A text frame from a feed socket. Its hello is accepted from a member, in the role they hold. */
  message(socket: Socket, text: unknown): Promise<void> {
    return session.message(this.ports, socket, text, (claims, hello) => {
      const role = members.roleOf(this.ports.store, claims.uid);
      if (role) feed.admit(this.ports, socket, claims, role, hello, this.channels);
      return role !== null;
    });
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
