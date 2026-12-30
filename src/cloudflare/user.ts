// user.ts — the `User` Durable Object (STORE_PORTABILITY_SPEC §5.5.2): wiring only. One object for
// each user, named `<tenant>:<uid>`. It checks the token itself, like a space's.
import { DurableObject } from 'cloudflare:workers';
import { bearer, notRouted, readBody, respond, route, serviceTokens } from '../core/http';
import { partsOf } from '../core/names';
import { ACT, ERROR, fail, FORBIDDEN, OUTAGE_RETRY_AFTER } from '../core/protocol';
import { UserCore } from '../core/user';
import { CALL, canCall, seal } from './calls';
import { systemClock } from './clock';
import { durableStore } from './store';
import { isolateTrust } from './trust';
import { usedTokens } from './usedTokens';

export class User extends DurableObject<Env> {
  /** Null for an object without a name: it is nobody's. */
  readonly core: UserCore | null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const own = partsOf(ctx.id.name);
    this.core =
      own &&
      new UserCore({
        store: durableStore(ctx.storage),
        clock: systemClock,
        config: env,
        trust: isolateTrust(env),
        tenant: own.tenant,
        id: own.id,
        usedTokens: usedTokens(env, own.tenant),
        turn: async (fn) => fn(),
        makeSpace: async (name, token, kind) => env.SPACE.get(env.SPACE.idFromName(name)).create(await seal(env, CALL.create, name, token, kind)),
      });
  }

  async fetch(req: Request): Promise<Response> {
    const r = route(req.method, req.url);
    if (!r || 'spaceId' in r) return notRouted();
    if (!this.core) return respond(FORBIDDEN);
    // Without the key no space can be made, so none may take a place either.
    if (('create' in r || r.act === ACT.create) && !canCall(this.env)) return respond(fail(ERROR.unavailable, { retryAfter: OUTAGE_RETRY_AFTER }));
    if ('act' in r) return respond(await this.core.serve({ act: r.act, ...serviceTokens(req), body: await readBody(req) }));
    return respond(await this.core.create(bearer(req), await readBody(req)));
  }
}
