// feed.ts — a space's change feed and revocation channel (STORE_PORTABILITY_SPEC §5.5.4;
// R-STORE-2, R-STORE-3): what goes over the sessions of session.ts for a mounted space.
// Everything here is synchronous, so a commit and its delta, or a membership change and its
// `access`/`revoked` push and close, are one turn.
import type { Claims } from './auth';
import { deltasSince, head, snapshotPages, type StoredDoc } from './files';
import type { Ports, Socket } from './ports';
import { CHANNEL_PART, CLOSE, REVOKED_FRAME, ROOMS_CHANGED_FRAME, accessFrame, deltaFrame, roomFrame, snapshotFrame, type ChannelPart, type DeltaChange, type HelloFrame, type Reply, type Role } from './protocol';
import { noticeAudience, readersOf, type RoomMutation } from './rooms';
import { admitted, close, end, endAll, push, reschedule, send } from './session';

/**
 * Admit a socket whose hello verified and whose uid holds `role`: its `access`, then every
 * delta after `sinceSeq` exactly once and in order — or, with no `sinceSeq` or one the log no
 * longer reaches, a snapshot.
 */
export function admit(ports: Ports, socket: Socket, claims: Claims, role: Role, { sinceSeq, rooms }: HelloFrame, channels: ReadonlySet<ChannelPart>): void {
  const { store } = ports;
  socket.set({ uid: claims.uid, role, exp: claims.exp, ...(rooms ? { rooms } : {}) });
  const seq = head(store);
  let alive = send(socket, accessFrame(role, seq, rooms ? { rooms, ...(channels.size ? { channels: [...channels] } : {}) } : undefined));
  const deltas = sinceSeq === undefined ? null : deltasSince(store, sinceSeq);
  if (deltas) {
    for (const d of deltas) alive = alive && send(socket, deltaFrame(d.seq, d.changes, d.opId));
  } else {
    // One page behind, so each frame knows whether another follows.
    let held: StoredDoc[] | null = null;
    for (const page of snapshotPages(store)) {
      if (!alive) break;
      if (held) alive = send(socket, snapshotFrame(seq, held, true));
      held = page;
    }
    if (alive && held) alive = send(socket, snapshotFrame(seq, held, false));
  }
  if (!alive) close(socket, CLOSE.protocol);
  reschedule(ports);
}

/** A committed changeset, to every admitted socket. */
export function broadcast(ports: Ports, seq: number, changes: DeltaChange[], opId: string | undefined): void {
  push(ports, deltaFrame(seq, changes, opId));
}

/**
 * Deliver only after the room transaction returns; retries and refusals have no notice. A notice
 * tells of what can be read, so a channel's goes with the `read` switch, whatever was stored.
 */
export function publishRoom(ports: Ports, { notice, ...reply }: RoomMutation, channels: ReadonlySet<ChannelPart>): Reply {
  if (notice) {
    const reads = noticeAudience(ports.store, notice.roomId, channels.has(CHANNEL_PART.read));
    push(ports, roomFrame(notice), (a) => !!a.rooms && reads(a.uid));
  }
  return reply;
}

/** An opaque invalidation to members who lost the right to read, without ending their file session. */
export function trackRoomAccess(ports: Ports, roomId: string, commit: () => Reply): Reply {
  const before = readersOf(ports.store, roomId);
  const readers = new Set<string>();
  for (const a of admitted(ports)) if (a.rooms && !readers.has(a.uid) && before(a.uid)) readers.add(a.uid);

  const result = commit();
  if (readers.size && result.status === 200) {
    const after = readersOf(ports.store, roomId);
    for (const uid of readers) if (after(uid)) readers.delete(uid);
    if (readers.size) push(ports, ROOMS_CHANGED_FRAME, (a) => !!a.rooms && readers.has(a.uid));
  }
  return result;
}

/**
 * A uid's authority changed: tell each of its sockets, then close them. A changed role is
 * `access` (the client reconnects and resumes under it); a lost membership is `revoked`.
 */
export function authorityChanged(ports: Ports, uid: string, role: Role | null): void {
  const its = (a: { uid: string }) => a.uid === uid;
  if (role === null) end(ports, REVOKED_FRAME, CLOSE.revoked, its);
  else end(ports, accessFrame(role, head(ports.store)), CLOSE.access, its);
}

/** The space was tombstoned: `revoked` to every socket, then close them all. */
export function revokeAll(ports: Ports): void {
  endAll(ports, REVOKED_FRAME, CLOSE.revoked);
}
