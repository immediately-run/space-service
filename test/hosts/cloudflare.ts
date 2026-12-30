// cloudflare.ts — the conformance suite's Cloudflare host: the Worker and its Durable Objects in
// workerd, through @cloudflare/vitest-plugin.
import { abortAllDurableObjects, env, reset as resetStorage, runInDurableObject } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import { systemClock } from '../../src/cloudflare/clock';
import type { Space } from '../../src/cloudflare/space';
import type { User } from '../../src/cloudflare/user';
import { feedPath } from '../../src/core/http';
import { objectName, TENANT } from '../../src/core/names';
import type { SpaceCore } from '../../src/core/space';
import type { UserCore } from '../../src/core/user';
import type { RawSocket } from '../lib/harness';
import type { FakeState } from '../lib/identity';

export const HOST = 'cloudflare';
export const ISSUER: string = env.TOKEN_ISSUER!;
export const AUDIENCE: string = env.TOKEN_AUDIENCE!;
export const SIGNING_JWK: string = env.TEST_SIGNING_JWK;
export const DRILL_JWK: string = env.TEST_DRILL_JWK;
export const CALLERS: string = env.TEST_CALLERS;
export const OWNER_JWK: string = env.TEST_OWNER_JWK;

const worker = () => (exports as unknown as { default: { fetch: (r: Request) => Promise<Response> } }).default;

/** A verb request to the Worker. */
export function call(req: Request): Promise<Response> {
  return worker().fetch(req);
}

/** A feed socket, upgraded through the Worker. */
export async function open(spaceId: string): Promise<RawSocket> {
  const res = await worker().fetch(new Request(`https://space.test${feedPath(spaceId)}`, { headers: { Upgrade: 'websocket' } }));
  const ws = res.webSocket;
  if (!ws) throw new Error(`the feed did not upgrade: ${res.status}`);
  ws.accept();
  return ws as unknown as RawSocket;
}

/** Run `fn` with a space's core, inside its object. */
export function withCore<T>(spaceId: string, fn: (core: SpaceCore) => Promise<T> | T): Promise<T> {
  return runInDurableObject(env.SPACE.get(env.SPACE.idFromName(objectName(TENANT, spaceId))), (o: Space) => fn(o.core));
}

/** The same for a user's core. */
export function withUser<T>(uid: string, fn: (core: UserCore) => Promise<T> | T): Promise<T> {
  return runInDurableObject(env.USER.get(env.USER.idFromName(objectName(TENANT, uid))), (o: User) => fn(o.core!));
}

/** Everything that is stored under a space's id: tables, the platform's included, and the alarm. */
export function traces(spaceId: string): Promise<string[]> {
  return runInDurableObject(env.SPACE.get(env.SPACE.idFromName(objectName(TENANT, spaceId))), async (_, { storage }) => {
    const tables = storage.sql.exec<{ name: string }>('SELECT name FROM sqlite_master').toArray().map((t) => t.name);
    return (await storage.getAlarm()) === null ? tables : [...tables, 'an alarm'];
  });
}

/** Every object's storage outlasts it, so there is nothing to ask for. */
export const keepData = (): Promise<void> => Promise.resolve();

/** Stop every object, keeping its storage: the next request starts it again. */
export function restart(): Promise<void> {
  return abortAllDurableObjects();
}

export function reset(): Promise<void> {
  return resetStorage();
}

/** Change what the fake identity does or knows. */
export async function identity(to: Partial<FakeState>): Promise<void> {
  await (env.IDENTITY as unknown as { change(to: Partial<FakeState>): Promise<void> }).change(to);
}

let ahead = 0;
/** The time as the host reads it. */
export const now = (): number => Date.now() + ahead;
/** Move the host's clock on. It never goes back, because a verifier remembers when it last asked. */
export async function skip(ms: number): Promise<void> {
  ahead += ms;
  systemClock.now = now;
  await identity({ ahead });
}
