// host.ts — the space service as one Node process (STORE_PORTABILITY_SPEC §5.5.1, §10.1): the
// same core as the Durable Objects, over `node:sqlite`, one database file per space and per user, each
// behind its own queue of turns, with `ws` sockets and a timer as the wake-up.
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { WebSocket } from 'ws';
import type { Liveness } from '@immediately-run/edge-auth';
import { pemKeys, refusal, tokenCheck, type CheckToken, type Trust } from '../core/auth';
import { bearer, notRouted, readBody, respond, route, serviceTokens } from '../core/http';
import { objectName, partsOf, TENANT } from '../core/names';
import type { Attachment, Clock, Config, Scheduler, Socket, UserPorts } from '../core/ports';
import { HEARTBEAT_FRAME, PING_FRAME } from '../core/protocol';
import { serviceCheck, type ServiceCheck } from '../core/service';
import { SpaceCore } from '../core/space';
import { UserCore } from '../core/user';
import { systemClock } from './clock';
import { MEMORY, Objects, type LazyStore } from './objects';
import { SpaceQueues } from './queue';
import { UsedTokens } from './usedTokens';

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

/** The file of a user's object. A uid can be long and hold any character, so its hash names the file. */
export const userFile = (name: string): string => `${createHash('sha256').update(name).digest('hex')}.sqlite`;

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

interface Space {
  core: SpaceCore;
  sockets: Set<LocalSocket>;
  scheduler: TimerScheduler;
}

export class LocalHost {
  readonly queues = new SpaceQueues();
  private readonly spaces: Objects<Space>;
  private readonly users: Objects<UserCore>;
  private readonly usedTokens: UsedTokens;
  private readonly check: CheckToken;
  private readonly service: ServiceCheck;

  constructor(opts: LocalOptions) {
    const { dataDir, config } = opts;
    const clock = opts.clock ?? systemClock;
    const trust: Trust = { keys: pemKeys(config.TOKEN_PUBLIC_KEY_PEM), identity: opts.identity ?? null };
    this.check = tokenCheck({ config, trust, clock, tenant: TENANT });
    this.service = serviceCheck({ config, trust, clock, tenant: TENANT });
    if (dataDir !== MEMORY) mkdirSync(dataDir, { recursive: true });
    const at = (...file: string[]) => (dataDir === MEMORY ? MEMORY : join(dataDir, ...file));
    this.usedTokens = new UsedTokens(at('used-tokens.sqlite'), clock);

    const common = (name: string, store: LazyStore) => ({ store, ...partsOf(name)!, clock, config, trust, usedTokens: this.usedTokens, turn: <T>(fn: () => T) => this.queues.run(name, fn) });
    this.spaces = new Objects(
      (name) => at(spaceFile(name)),
      (name, store) => {
        const sockets = new Set<LocalSocket>();
        const wake = opts.alarm === 'manual' ? null : () => void this.tick(name).catch((e) => console.error('space-service: wake-up failed', e));
        const scheduler: TimerScheduler = new TimerScheduler(() => core.clock.now(), wake);
        const core: SpaceCore = new SpaceCore({ ...common(name, store), sockets: { list: () => [...sockets] }, scheduler, reservations: null, erase: () => store.erase() });
        return { core, sockets, scheduler };
      },
      ({ sockets, scheduler }) => {
        scheduler.stop();
        for (const s of sockets) s.close(1001, 'going away');
        sockets.clear();
      },
    );
    this.users = new Objects(
      (name) => at('users', userFile(name)),
      (name, store) => {
        // One process holds both objects, so the call needs no proof of where it comes from.
        const makeSpace: UserPorts['makeSpace'] = (space, token, kind) => this.spaces.use(space, ({ core }) => core.create(token, kind));
        return new UserCore({ ...common(name, store), makeSpace });
      },
    );
  }

  /** A space's core, held until the host stops; for tests that drive one directly. */
  core(name: string): SpaceCore {
    return this.spaces.hold(name).core;
  }
  /** The same for a user's. */
  user(name: string): UserCore {
    return this.users.hold(name);
  }

  /** A verb request, answered as the Worker answers it. */
  async handle(req: Request): Promise<Response> {
    const r = route(req.method, req.url);
    if (!r || 'feed' in r) return notRouted();
    if ('act' in r) {
      const id = 'uid' in r ? r.uid : r.spaceId;
      const tokens = serviceTokens(req);
      const checked = await this.service.tokens(id, { act: r.act, ...tokens });
      if (!checked.ok) return respond(refusal(checked));
      const call = { act: r.act, ...tokens, body: await readBody(req) };
      const name = objectName(TENANT, id);
      return respond('uid' in r ? await this.users.use(name, (user) => user.serve(call)) : await this.spaces.use(name, ({ core }) => core.serve(call)));
    }
    const token = bearer(req);
    // The object checks it again. Here it keeps a caller without one from opening a database.
    const checked = await this.check(token);
    if (!checked.ok) return respond(refusal(checked));
    const { tenant, uid } = checked.claims;
    const body = await readBody(req);
    if ('create' in r) return respond(await this.users.use(objectName(tenant, uid), (user) => user.create(token, body)));
    return respond(await this.spaces.use(objectName(tenant, r.spaceId), ({ core }) => core.call(r.verb, token, body)));
  }

  /** A feed socket for `spaceId`, just upgraded. It holds the space's object until it closes. */
  connect(spaceId: string, ws: WebSocket): void {
    const name = objectName(TENANT, spaceId);
    /** The host itself failed (the database would not open): close, saying nothing of the space. */
    const broken = (e: unknown) => {
      console.error('space-service: socket failed', e);
      ws.close(1011, 'internal');
    };
    ws.on('error', () => ws.terminate());
    let space: Space;
    try {
      space = this.spaces.hold(name);
    } catch (e) {
      return broken(e);
    }
    const { core, sockets } = space;
    const socket = new LocalSocket(ws);
    const opened = this.queues.run(name, () => {
      sockets.add(socket);
      core.opened(socket);
    });
    opened.catch(broken);

    ws.on('message', (data, isBinary) => {
      const text = isBinary ? null : data.toString();
      // Heartbeats are answered here, outside the queue: a ping never waits behind a request.
      if (text === PING_FRAME) {
        if (ws.readyState === ws.OPEN) ws.send(HEARTBEAT_FRAME);
        return;
      }
      // Not one turn: `message` takes its own, and a hello may wait between them.
      void opened.then(() => core.message(socket, text)).catch(broken);
    });
    ws.on('close', () => {
      void this.queues
        .run(name, () => {
          if (sockets.delete(socket)) core.closed();
        })
        .finally(() => this.spaces.release(name))
        .catch((e) => console.error('space-service: socket failed', e));
    });
  }

  /** One wake-up now, in its turn. */
  tick(name: string): Promise<void> {
    return this.spaces.use(name, ({ core }) => this.queues.run(name, () => core.alarm()));
  }

  /** Close every socket and database. */
  stop(): void {
    this.spaces.stop();
    this.users.stop();
    this.usedTokens.close();
  }
}
