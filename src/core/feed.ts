// feed.ts — a space's change feed and revocation channel (STORE_PORTABILITY_SPEC §5.5.4;
// R-STORE-2, R-STORE-3): what goes over the sessions of session.ts for a mounted space.
// Everything here is synchronous, so a commit and its delta, or a membership change and its
// `access`/`revoked` push and close, are one turn.
import type { Claims } from './auth';
import { deltasSince, head, snapshotPages, type StoredDoc } from './files';
import type { Ports, Socket } from './ports';
import { CLOSE, REVOKED_FRAME, accessFrame, deltaFrame, snapshotFrame, type DeltaChange, type Role } from './protocol';
import { close, end, endAll, push, reschedule, send } from './session';

/**
 * Admit a socket whose hello verified and whose uid holds `role`: its `access`, then every
 * delta after `sinceSeq` exactly once and in order — or, with no `sinceSeq` or one the log no
 * longer reaches, a snapshot.
 */
export function admit(ports: Ports, socket: Socket, claims: Claims, role: Role, sinceSeq: number | undefined): void {
  const { store } = ports;
  socket.set({ uid: claims.uid, role, exp: claims.exp });
  const seq = head(store);
  let alive = send(socket, accessFrame(role, seq));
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
