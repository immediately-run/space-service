// worker.ts — the Worker (STORE_PORTABILITY_SPEC §5.5.1): it checks the token and routes to the space's
// Durable Object, or for a creation to the user's, named by the token's tenant and the id. A verb with
// no valid token never reaches an object.
//
// The object checks the token again, because it can't know who calls it. So the Worker passes the
// request on as it came and says nothing of its own about the caller.
//
// The feed is the one exception to "checks first": a browser cannot put a header on a WebSocket, so
// the token arrives in the socket's first frame (§5.5.3 `hello`), at the object.
import { refusal, tokenCheck, type CheckToken } from '../core/auth';
import { bearer, notRouted, respond, route, serviceTokens } from '../core/http';
import { objectName, TENANT } from '../core/names';
import { serviceCheck, type ServiceCheck } from '../core/service';
import { systemClock } from './clock';
import { isolateTrust } from './trust';

export { Space } from './space';
export { UsedTokens } from './usedTokens';
export { User } from './user';

let check: CheckToken | undefined;
const checking = (env: Env) => ({ config: env, trust: isolateTrust(env), clock: systemClock, tenant: TENANT });
const checkToken = (env: Env): CheckToken => (check ??= tokenCheck(checking(env)));
let service: ServiceCheck | undefined;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const r = route(req.method, req.url);
    if (!r) return notRouted();
    const space = (tenant: string, spaceId: string) => env.SPACE.get(env.SPACE.idFromName(objectName(tenant, spaceId)));
    if ('feed' in r) {
      if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return notRouted();
      return space(TENANT, r.spaceId).fetch(req);
    }
    const user = (tenant: string, uid: string) => env.USER.get(env.USER.idFromName(objectName(tenant, uid)));
    if ('act' in r) {
      const id = 'uid' in r ? r.uid : r.spaceId;
      const checked = await (service ??= serviceCheck(checking(env))).tokens(id, { act: r.act, ...serviceTokens(req) });
      if (!checked.ok) return respond(refusal(checked));
      return ('uid' in r ? user(TENANT, id) : space(TENANT, id)).fetch(req);
    }
    const checked = await checkToken(env)(bearer(req));
    if (!checked.ok) return respond(refusal(checked));
    const { tenant, uid } = checked.claims;
    return 'create' in r ? user(tenant, uid).fetch(req) : space(tenant, r.spaceId).fetch(req);
  },
} satisfies ExportedHandler<Env>;
