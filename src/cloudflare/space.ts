// space.ts — the `Space` Durable Object (STORE_PORTABILITY_SPEC §5.5.1, §5.5.4): wiring only. One
// object per space, named `<tenant>:<spaceId>`. It hands the core its ports — the object's SQLite as
// the Store, its hibernatable WebSockets as the Sockets, its alarm as the Scheduler — and passes
// every request, socket event and alarm through. The object's input gate is what makes each
// synchronous core call one turn.
//
// Any Worker on the account can call every entry point here. A verb and a hello bring the caller's
// token, which the core checks, and another service's call that service's; a creation also brings a MAC.
import type { SealedCall } from '@immediately-run/edge-auth';
import { DurableObject } from 'cloudflare:workers';
import { bearer, notRouted, readBody, respond, route, serviceTokens } from '../core/http';
import { partsOf } from '../core/names';
import type { Attachment, Socket } from '../core/ports';
import { FORBIDDEN, HEARTBEAT_FRAME, PING_FRAME, type Reply, type SpaceKind } from '../core/protocol';
import { SpaceCore } from '../core/space';
import { CALL, open } from './calls';
import { systemClock } from './clock';
import { durableStore } from './store';
import { isolateTrust } from './trust';
import { usedTokens } from './usedTokens';

/** A hibernatable WebSocket as the core's Socket: its attachment is serialised onto it. */
const wrap = (ws: WebSocket): Socket => ({
  get: () => ws.deserializeAttachment() as Attachment | null,
  set: (a) => ws.serializeAttachment(a),
  send: (frame) => ws.send(frame),
  close: (code, reason) => ws.close(code, reason),
});

export class Space extends DurableObject<Env> {
  readonly core: SpaceCore;
  /** The alarm as last set, so an unchanged wake-up costs no storage write. */
  private alarmAt: number | null | undefined;
  private timer: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Heartbeats are answered by the runtime, so a ping never wakes a hibernating object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING_FRAME, HEARTBEAT_FRAME));
    const store = durableStore(ctx.storage);
    const { tenant, id } = partsOf(ctx.id.name) ?? { tenant: null, id: null };
    this.core = new SpaceCore({
      store,
      clock: systemClock,
      sockets: { list: () => ctx.getWebSockets().map(wrap) },
      scheduler: {
        set: (at) => {
          if (at === this.alarmAt) return;
          this.alarmAt = at;
          clearTimeout(this.timer);
          if (!store.empty()) ctx.waitUntil(at === null ? ctx.storage.deleteAlarm() : ctx.storage.setAlarm(at));
          // An alarm is written to the storage, and leaves a table of the platform's there. Where there
          // is no space, only a socket that has said nothing yet waits, for seconds: a timer does.
          else if (at !== null) this.timer = setTimeout(() => this.core.alarm(), Math.max(0, at - this.core.clock.now()));
        },
      },
      config: env,
      trust: isolateTrust(env),
      tenant,
      id,
      usedTokens: usedTokens(env, tenant),
      turn: async (fn) => fn(),
      reservations: null,
      erase: () => {
        // The alarm goes with it.
        this.alarmAt = undefined;
        ctx.waitUntil(ctx.storage.deleteAll());
      },
    });
  }

  async fetch(req: Request): Promise<Response> {
    const r = route(req.method, req.url);
    if (!r || !('spaceId' in r)) return notRouted();
    if ('feed' in r) {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      this.core.opened(wrap(pair[1]));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if ('act' in r) return respond(await this.core.serve({ act: r.act, ...serviceTokens(req), body: await readBody(req) }));
    return respond(await this.core.call(r.verb, bearer(req), await readBody(req)));
  }

  /** Make this space. Only the user object calls it, with proof that it minted the id. */
  async create(sealed: SealedCall): Promise<Reply> {
    const args = await open(this.env, CALL.create, this.ctx.id.name, sealed);
    if (!args) return FORBIDDEN;
    const [token, kind] = args as [string, SpaceKind];
    return this.core.create(token, kind);
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.core.message(wrap(ws), message);
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // A close with no status cannot be echoed; the socket is gone either way.
    }
    this.core.closed();
  }

  webSocketError(): void {
    this.core.closed();
  }

  alarm(): void {
    this.alarmAt = undefined;
    this.core.alarm();
  }
}
