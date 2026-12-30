// host.ts — the space service as one Node process (STORE_PORTABILITY_SPEC §5.5.1, §10.1): the
// same core as the Durable Object, over `node:sqlite`, one database file per space, each space
// behind its own request queue, with `ws` sockets and a timer as the wake-up.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { WebSocket } from 'ws';
import type { Liveness } from '@immediately-run/edge-auth';
import { pemKeys, refusal, tokenCheck, type CheckToken, type Trust } from '../core/auth';
import { bearer, notRouted, readBody, respond, route } from '../core/http';
import { objectName, TENANT } from '../core/names';
import type { Attachment, Clock, Config, Scheduler, Socket } from '../core/ports';
import { CLOSE, ERROR, FORBIDDEN, FRAME, HEARTBEAT_FRAME, HELLO_TIMEOUT_MS, PING_FRAME, VERB, fail, parseClientFrame, parseCreate } from '../core/protocol';
import { refuse } from '../core/session';
import { SpaceCore } from '../core/space';
import { systemClock } from './clock';
import { SpaceQueues } from './queue';
import { openStore } from './store';

export interface LocalOptions {
  /** The directory holding one database file for each space, or `:memory:` for none (tests). */
  dataDir: string;
  config: Config;
  /** Whom to ask about a session and the CI allowlist. Without one, tokens that need it are `unavailable`. */
  identity?: Liveness | null;
  clock?: Clock;
  /** `timer` wakes each space by the clock; `manual` only records the wake-up (a test ticks it). */
  alarm?: 'timer' | 'manual';
}

const MAX_TIMEOUT = 2 ** 31 - 1;

/**
 * The file of the space `name`, which is `<tenant>:<spaceId>`. Ids differ by case; file names, on
 * some file systems, do not, and some allow no colon. So each capital (and the escape itself) is
 * written as `_` and its lower-case letter, and the colon as `_.`. Injective, and no two spaces meet
 * in one file anywhere.
 */
export const spaceFile = (name: string): string => `${name.replace(/[A-Z_:]/g, (c) => (c === ':' ? '_.' : `_${c.toLowerCase()}`))}.sqlite`;

/** A `ws` socket as the core's Socket; its attachment lives in this process. */
class LocalSocket implements Socket {
  private attachment: Attachment | null = null;
  constructor(private readonly ws: WebSocket) {}
  get() {
    return this.attachment;
  }
  set(a: Attachment) {
    this.attachment = a;
  }
  send(frame: string) {
    if (this.ws.readyState !== this.ws.OPEN) throw new Error('the socket is not open');
    this.ws.send(frame);
  }
  close(code: number, reason: string) {
    this.ws.close(code, reason);
  }
}

/** A space's wake-up as a timer: one pending fire at the instant the core last asked for. */
class TimerScheduler implements Scheduler {
  at: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(private readonly now: () => number, private readonly fire: (() => void) | null) {}
  set(at: number | null) {
    this.at = at;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (at === null || !this.fire) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.fire!();
    }, Math.min(MAX_TIMEOUT, Math.max(0, at - this.now())));
    this.timer.unref();
  }
  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

interface OpenSpace {
  core: SpaceCore;
  db: DatabaseSync;
  sockets: Set<LocalSocket>;
  scheduler: TimerScheduler;
}

export class LocalHost {
  readonly queues = new SpaceQueues();
  private readonly spaces = new Map<string, OpenSpace>();
  private readonly clock: Clock;
  private readonly trust: Trust;
  private readonly check: CheckToken;

  constructor(private readonly opts: LocalOptions) {
    this.clock = opts.clock ?? systemClock;
    this.trust = { keys: pemKeys(opts.config.TOKEN_PUBLIC_KEY_PEM), identity: opts.identity ?? null };
    this.check = tokenCheck({ config: opts.config, trust: this.trust, clock: this.clock });
    if (opts.dataDir !== ':memory:') mkdirSync(opts.dataDir, { recursive: true });
  }

  /**
   * The open space, opening its database if it has one. A space that was never created has no
   * database, and only `create` makes one — so a caller probing ids leaves nothing behind.
   */
  private space(name: string, create: boolean): OpenSpace | null {
    const open = this.spaces.get(name);
    if (open) return open;
    const memory = this.opts.dataDir === ':memory:';
    const path = memory ? ':memory:' : join(this.opts.dataDir, spaceFile(name));
    if (!create && (memory || !existsSync(path))) return null;
    const { db, store } = openStore(path);
    const sockets = new Set<LocalSocket>();
    const fire = this.opts.alarm === 'manual' ? null : () => void this.queues.run(name, () => made.core.alarm()).catch((e) => console.error('space-service: wake-up failed', e));
    const scheduler = new TimerScheduler(() => made.core.clock.now(), fire);
    const made: OpenSpace = {
      db,
      sockets,
      scheduler,
      core: new SpaceCore({ store, clock: this.clock, sockets: { list: () => [...sockets] }, scheduler, config: this.opts.config, trust: this.trust }),
    };
    this.spaces.set(name, made);
    return made;
  }

  /** The core of a space that exists, for tests that drive it directly. */
  core(name: string): SpaceCore | null {
    return this.space(name, false)?.core ?? null;
  }

  /** A verb request, answered as the Worker answers it. */
  async handle(req: Request): Promise<Response> {
    const r = route(req.method, req.url);
    if (!r || 'feed' in r) return notRouted();
    // Outside the queue: a check that waits for identity must hold nobody else up.
    const checked = await this.check(bearer(req));
    if (!checked.ok) return respond(refusal(checked));
    const name = objectName(checked.claims.tenant, r.spaceId);
    return this.queues.run(name, async () => {
      const body = await readBody(req);
      // Refused as the core would, but before a database is made for it.
      if (r.verb === VERB.create && !parseCreate(body)) return respond(fail(ERROR.invalid));
      const space = this.space(name, r.verb === VERB.create);
      if (!space) return respond(FORBIDDEN);
      try {
        return respond(space.core.request(r.verb, checked.claims, body));
      } finally {
        this.release(name);
      }
    });
  }

  /**
   * Close a space's database once no socket is on it. A space is open while it is being used,
   * not for the life of the process; a file-backed one reopens on its next request. (An
   * in-memory space is its only copy, so it stays.)
   */
  private release(name: string): void {
    const space = this.spaces.get(name);
    if (!space || space.sockets.size || this.opts.dataDir === ':memory:') return;
    space.scheduler.stop();
    space.db.close();
    this.spaces.delete(name);
  }

  /** A feed socket for `spaceId`, just upgraded. */
  connect(spaceId: string, ws: WebSocket): void {
    const name = objectName(TENANT, spaceId);
    const socket = new LocalSocket(ws);
    // A socket on a space that does not exist is answered here exactly as the core answers an
    // unadmitted socket on one that does (P7): a ping gets its heartbeat, a hello is verified
    // and then refused, anything else is refused, and silence is closed at the same deadline
    // with no frame.
    const absent = async (text: string | null) => {
      const frame = parseClientFrame(text);
      if (frame?.type === FRAME.ping) {
        if (ws.readyState === ws.OPEN) ws.send(HEARTBEAT_FRAME);
        return;
      }
      clearTimeout(deadline);
      const checked = frame?.type === FRAME.hello ? await this.check(frame.token) : null;
      refuse(socket, checked && !checked.ok ? checked : undefined);
    };
    /** The socket's space, with the socket registered on it — or null while no such space exists. */
    let gone = false;
    const joined = (): OpenSpace | null => {
      const space = this.space(name, false);
      if (space && !gone && !space.sockets.has(socket)) {
        space.sockets.add(socket);
        space.core.opened(socket);
      }
      return space;
    };
    /** The host itself failed (the database would not open): close, saying nothing of the space. */
    const broken = (e: unknown) => {
      console.error('space-service: socket failed', e);
      ws.close(1011, 'internal');
    };
    const deadline = setTimeout(() => void this.queues.run(name, () => void (joined() ?? socket.close(CLOSE.forbidden.code, CLOSE.forbidden.reason))).catch(broken), HELLO_TIMEOUT_MS);
    deadline.unref();
    void this.queues.run(name, () => void joined()).catch(broken);

    ws.on('message', (data, isBinary) => {
      const text = isBinary ? null : data.toString();
      // Heartbeats are answered here, outside the queue: a ping never waits behind a request.
      if (text === PING_FRAME) {
        if (ws.readyState === ws.OPEN) ws.send(HEARTBEAT_FRAME);
        return;
      }
      void this.queues
        .run(name, async () => {
          const space = joined();
          if (gone) return;
          if (!space) return absent(text);
          await space.core.message(socket, text);
        })
        .catch(broken);
    });
    ws.on('close', () => {
      gone = true;
      clearTimeout(deadline);
      void this.queues.run(name, () => {
        const space = this.spaces.get(name);
        if (space?.sockets.delete(socket)) space.core.closed();
        this.release(name);
      });
    });
    ws.on('error', () => ws.terminate());
  }

  /** One wake-up now, in its turn. */
  tick(name: string): Promise<void> {
    return this.queues.run(name, () => this.space(name, false)?.core.alarm());
  }

  /** Close every socket and database. */
  stop(): void {
    for (const space of this.spaces.values()) {
      space.scheduler.stop();
      for (const s of space.sockets) s.close(1001, 'going away');
      space.db.close();
    }
    this.spaces.clear();
  }
}
