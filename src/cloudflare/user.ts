// user.ts — the `User` Durable Object (STORE_PORTABILITY_SPEC §5.5.2): wiring only. One object for
// each user, named `<tenant>:<uid>`. It checks the token itself, like a space's.
import { DurableObject } from 'cloudflare:workers';
import { bearer, notRouted, readBody, respond, route } from '../core/http';
import { partsOf } from '../core/names';
import { ERROR, fail, FORBIDDEN, OUTAGE_RETRY_AFTER } from '../core/protocol';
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
        uid: own.id,
        usedTokens: usedTokens(env, own.tenant),
        turn: async (fn) => fn(),
        makeSpace: async (name, token, kind) => env.SPACE.get(env.SPACE.idFromName(name)).create(await seal(env, CALL.create, name, token, kind)),
      });
  }

  async fetch(req: Request): Promise<Response> {
    const r = route(req.method, req.url);
    if (!r || !('create' in r)) return notRouted();
    if (!this.core) return respond(FORBIDDEN);
    // Without the key no space can be made, so none may take a place either.
    if (!canCall(this.env)) return respond(fail(ERROR.unavailable, { retryAfter: OUTAGE_RETRY_AFTER }));
    return respond(await this.core.create(bearer(req), await readBody(req)));
  }
}
