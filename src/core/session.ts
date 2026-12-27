// session.ts — the session every socket goes through, whatever it is subscribed to
// (STORE_PORTABILITY_SPEC §5.5.4): the `hello` and its deadline, the token's expiry and the alarm
// for it, pings, the close codes, and which sockets a frame goes to. It knows no file, list or
// room: feed.ts puts a space's files on top of it, and the user object its lists.
//
// Sockets are the host's; what the core knows of each is its attachment. Everything here but
// `message` is synchronous, so a change and the frames that tell of it are one turn.
import { live, verifyToken, type Claims } from './auth';
import type { Attachment, Ports, Socket } from './ports';
import { CLOSE, FORBIDDEN_FRAME, FRAME, HEARTBEAT_FRAME, HELLO_TIMEOUT_MS, parseClientFrame, type HelloFrame } from './protocol';

export type CloseCode = (typeof CLOSE)[keyof typeof CLOSE];
/** The attachment of a socket whose hello was accepted. */
export type Admitted = Attachment & { uid: string };

const isAdmitted = (a: Attachment): a is Admitted => a.uid !== null;

/** Send, treating a socket that is already gone as closed. */
export function send(socket: Socket, frame: string): boolean {
  try {
    socket.send(frame);
    return true;
  } catch {
    return false;
  }
}

/** Close a socket and mark it, so nothing later in this or any turn sends to it. */
export function close(socket: Socket, how: CloseCode): void {
  const a = socket.get();
  try {
    socket.set({ uid: a?.uid ?? null, role: a?.role ?? null, exp: a?.exp ?? 0, closed: true });
    socket.close(how.code, how.reason);
  } catch {
    // Already gone.
  }
}

/** The sockets the core still serves, each with its attachment. */
function open(ports: Ports): { socket: Socket; a: Attachment }[] {
  const out: { socket: Socket; a: Attachment }[] = [];
  for (const socket of ports.sockets.list()) {
    const a = socket.get();
    if (a && !a.closed) out.push({ socket, a });
  }
  return out;
}

/** Live admitted attachments, for comparing authority before and after a commit. */
export function* admitted(ports: Ports): Iterable<Admitted> {
  const now = ports.clock.now();
  for (const { a } of open(ports)) if (isAdmitted(a) && a.exp > now) yield a;
}

/** Ask for the next wake-up: the earliest instant a socket must be closed. */
export function reschedule(ports: Ports): void {
  let at: number | null = null;
  for (const { a } of open(ports)) if (at === null || a.exp < at) at = a.exp;
  ports.scheduler.set(at);
}

/** A socket the host just accepted: unauthenticated, with a deadline for its hello. */
export function opened(ports: Ports, socket: Socket): void {
  socket.set({ uid: null, role: null, exp: ports.clock.now() + HELLO_TIMEOUT_MS });
  reschedule(ports);
}

/** The one answer to a refused hello. */
function refuse(ports: Ports, socket: Socket): void {
  send(socket, FORBIDDEN_FRAME);
  close(socket, CLOSE.forbidden);
  reschedule(ports);
}

function protocolError(ports: Ports, socket: Socket): void {
  close(socket, CLOSE.protocol);
  reschedule(ports);
}

/**
 * A text frame from a socket. `admit` is asked once, for a hello whose token verified: it reads
 * whether this caller may subscribe, and either sets the socket's attachment, answers and returns
 * true, or returns false having done nothing. It runs in the turn that decides.
 *
 * This awaits exactly once — the token's signature check — and decides nothing before it.
 */
export async function message(ports: Ports, socket: Socket, text: unknown, admit: (claims: Claims, hello: HelloFrame) => boolean): Promise<void> {
  const frame = parseClientFrame(text);
  if (frame?.type === FRAME.ping) {
    // A host answers pings itself, without waking the core; this is the same answer.
    send(socket, HEARTBEAT_FRAME);
    return;
  }
  const admitted = socket.get()?.uid != null;
  if (admitted) return protocolError(ports, socket);
  if (!frame) return refuse(ports, socket);

  const claims = await verifyToken(frame.token, ports.config, ports.clock.now());

  // One turn from here. The socket may have been admitted, or closed, while the check ran.
  const a = socket.get();
  if (!a || a.closed) return;
  if (isAdmitted(a)) return protocolError(ports, socket);
  if (!claims || !live(claims, ports.clock.now()) || !admit(claims, frame)) refuse(ports, socket);
}

/**
 * One frame, to every admitted socket that `gets` lets have it. It is asked in the turn that
 * sends, and only about a socket whose token still holds.
 */
export function push(ports: Ports, frame: string, gets: (a: Admitted) => boolean = () => true): void {
  const now = ports.clock.now();
  let dropped = false;
  for (const { socket, a } of open(ports)) {
    if (!isAdmitted(a)) continue;
    if (a.exp <= now) {
      close(socket, CLOSE.expired);
      dropped = true;
    } else if (gets(a) && !send(socket, frame)) {
      close(socket, CLOSE.protocol);
      dropped = true;
    }
  }
  if (dropped) reschedule(ports);
}

/** End the session of every admitted socket that `whose` picks: one last frame, then the close. */
export function end(ports: Ports, frame: string, how: CloseCode, whose: (a: Admitted) => boolean): void {
  for (const { socket, a } of open(ports)) {
    if (!isAdmitted(a) || !whose(a)) continue;
    send(socket, frame);
    close(socket, how);
  }
  reschedule(ports);
}

/** End every session, and close a socket that has none yet as a refused one, with no frame. */
export function endAll(ports: Ports, frame: string, how: CloseCode): void {
  for (const { socket, a } of open(ports)) {
    if (isAdmitted(a)) send(socket, frame);
    close(socket, isAdmitted(a) ? how : CLOSE.forbidden);
  }
  reschedule(ports);
}

/** The wake-up: close every socket whose token has expired, or whose hello never came. */
export function expire(ports: Ports): void {
  const now = ports.clock.now();
  for (const { socket, a } of open(ports)) {
    if (a.exp <= now) close(socket, isAdmitted(a) ? CLOSE.expired : CLOSE.forbidden);
  }
  reschedule(ports);
}
