// objects.test.ts (Workers runtime only) — the Durable Objects called directly, as any Worker on the
// account could that binds them (§5.5.5): the Worker in front of them is no protection.
import { env, evictDurableObject, listDurableObjectIds, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { sealCall, macKey, type SealedCall } from '@immediately-run/edge-auth';
import { expect, it } from 'vitest';
import { now, skip, traces } from '#host';
import { CALL, seal } from '../../src/cloudflare/calls';
import { servicePath, SPACES_PATH, USER_TOKEN_HEADER, verbPath } from '../../src/core/http';
import { objectName, TENANT } from '../../src/core/names';
import { CLOSE, helloFrame, type Reply } from '../../src/core/protocol';
import { api, connect, hello, mint, mintCi, newSpace, newSpaceId, tick } from '../lib/harness';
import { manifest, OWNER, serviceToken } from '../lib/services';

const space = (id: string) => env.SPACE.get(env.SPACE.idFromName(objectName(TENANT, id)));
const user = (uid: string) => env.USER.get(env.USER.idFromName(objectName(TENANT, uid)));
const tables = (stub: DurableObjectStub) =>
  runInDurableObject(stub as DurableObjectStub<undefined>, (_, { storage }) => storage.sql.exec<{ name: string }>('SELECT name FROM sqlite_master').toArray().map((t) => t.name));
const request = (path: string, token: string | null, body: unknown = {}, more = {}) =>
  new Request(`https://x${path}`, { method: 'POST', headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...more }, body: JSON.stringify(body) });
const said = async (res: Response | Promise<Response>) => (await res).text();

it('a space object believes no header, and answers only a token of its own', async () => {
  const { spaceId, owner, x } = await newSpace('x');
  const forged = { 'x-space-uid': encodeURIComponent('user:owner'), 'x-space-exp': String(now() + 60_000) };
  const path = verbPath(spaceId, 'members');
  expect(await said(space(spaceId).fetch(request(path, null, {}, forged)))).toBe('{"error":"auth-required"}');
  expect(await said(space(spaceId).fetch(request(path, x, {}, forged)))).toBe('{"error":"forbidden"}');
  expect((await space(spaceId).fetch(request(path, owner))).status).toBe(200);
  // The tenant in the object's name decides, and an object without a name has none.
  const other = env.SPACE.get(env.SPACE.idFromName(objectName('other', spaceId)));
  const nameless = env.SPACE.get(env.SPACE.newUniqueId());
  for (const stub of [other, nameless]) {
    expect(await said(stub.fetch(request(path, owner)))).toBe('{"error":"forbidden"}');
    expect(await tables(stub)).toEqual([]);
  }
});

it('a space is made only with proof that this service minted its id', async () => {
  const owner = await mint('user:owner');
  const args = [owner, 'shared'];
  const id = newSpaceId();
  const name = objectName(TENANT, id);
  const target = { ...CALL.create, object: name };
  const own = await macKey(env.SPACE_SERVICE_CALL_KEY!);
  const foreign = await macKey(btoa('x'.repeat(32)).replaceAll('=', ''));
  const good = await seal(env, CALL.create, name, ...args);
  const refused: Record<string, unknown> = {
    nothing: undefined,
    'the arguments alone': args,
    'another key': await sealCall(foreign, target, args, now()),
    'another space': await seal(env, CALL.create, objectName(TENANT, newSpaceId()), ...args),
    'another method': await sealCall(own, { ...target, method: 'use' }, args, now()),
    'another class': await sealCall(own, { ...target, className: 'User' }, args, now()),
    'an old call': await sealCall(own, target, args, now() - 31_000),
  };
  for (const [what, sealed] of Object.entries(refused)) {
    expect(await (space(id).create(sealed as SealedCall) as Promise<Reply>), what).toMatchObject({ status: 403, body: { error: 'forbidden' } });
  }
  // The proof is of the id. Who the space is for is still the token's to say.
  for (const [token, error] of [[undefined, 'auth-required'], [await mint('user:owner', { expiresIn: -60 }), 'auth-required'], [await mint('user:owner', { tenant: 'other' }), 'forbidden']]) {
    expect(await (space(id).create(await seal(env, CALL.create, name, token, 'shared')) as Promise<Reply>)).toMatchObject({ body: { error } });
  }
  expect(await traces(id)).toEqual([]);
  expect(await (space(id).create(good) as Promise<Reply>)).toMatchObject({ status: 200 });
  expect((await api(id, owner, 'members')).body.members).toEqual([{ uid: 'user:owner', role: 'owner' }]);
});

it('an object checks another service’s call itself: the token, the owner’s word, and that both are about it', async () => {
  const { spaceId } = await newSpace();
  const other = newSpaceId();
  const nameless = { space: env.SPACE.get(env.SPACE.newUniqueId()), user: env.USER.get(env.USER.newUniqueId()) };
  const abort = { import: 'x' };
  const importer = async (stub: { fetch(r: Request): Promise<Response> }, act: 'abort' | 'setCounters', on: string, body: unknown) => said(stub.fetch(request(servicePath(on, act), await serviceToken('importer', act, on), body)));
  // Without the owner's word, and with it on an object that has another name or none.
  expect(await importer(space(spaceId), 'abort', spaceId, { sent: abort })).toBe('{"error":"forbidden"}');
  for (const stub of [space(other), nameless.space]) expect(await importer(stub, 'abort', spaceId, { sent: abort, manifest: await manifest('abort', spaceId, abort) })).toBe('{"error":"forbidden"}');
  const spaces = { spaces: [{ spaceId, createdAt: 1 }] };
  for (const stub of [user('user:x'), nameless.user]) expect(await importer(stub, 'setCounters', OWNER, { sent: spaces, manifest: await manifest('setCounters', OWNER, spaces) })).toBe('{"error":"forbidden"}');
  // Nor does one kind of object take the other's verbs, or a user's token instead of a service's.
  expect((await space(spaceId).fetch(request(servicePath(OWNER, 'setCounters'), await serviceToken('importer', 'setCounters', OWNER)))).status).toBe(404);
  expect((await user(OWNER).fetch(request(servicePath(spaceId, 'setLatch'), await serviceToken('backend', 'setLatch', spaceId)))).status).toBe(404);
  const owner = await mint(OWNER);
  expect(await said(space(spaceId).fetch(request(servicePath(spaceId, 'roleOf'), owner, {}, { [USER_TOKEN_HEADER]: owner })))).toMatch(/forbidden|auth-required/);
  expect((await space(spaceId).fetch(request(servicePath(spaceId, 'setLatch'), await serviceToken('backend', 'setLatch', spaceId)))).status).toBe(200);
  for (const stub of [space(other), nameless.space, nameless.user, user('user:x')]) expect(await tables(stub)).toEqual([]);
});

it('nothing else of an object can be called or read', async () => {
  const { spaceId } = await newSpace();
  const once = env.USED_TOKENS.get(env.USED_TOKENS.idFromName(objectName(TENANT, 'ci:x')));
  for (const stub of [space(spaceId), user('user:owner'), once] as unknown as Record<string, () => Promise<unknown>>[]) {
    for (const name of ['core', 'ctx', 'env', 'alarm', 'webSocketMessage', 'webSocketClose']) await expect(Promise.resolve().then(() => stub[name]()), name).rejects.toThrow();
  }
});

it('a user object answers its own user, and stores nothing for anybody else', async () => {
  const body = { kind: 'shared', opId: 'a' };
  const theirs = user('user:owner');
  for (const token of [await mint('user:x'), await mintCi('user:x'), await mint('user:owner', { tenant: 'other' })]) expect(await said(theirs.fetch(request(SPACES_PATH, token, body)))).toBe('{"error":"forbidden"}');
  expect(await said(theirs.fetch(request(SPACES_PATH, null, body)))).toBe('{"error":"auth-required"}');
  const nameless = env.USER.get(env.USER.newUniqueId());
  expect(await said(nameless.fetch(request(SPACES_PATH, await mint('user:owner'), body)))).toBe('{"error":"forbidden"}');
  for (const stub of [theirs, nameless]) expect(await tables(stub)).toEqual([]);
});

it('without its key the service makes no space and takes no place for one', async () => {
  const theirs = user('user:owner');
  const token = await mint('user:owner');
  const res = await runInDurableObject(theirs, async (o) => {
    const it = o as unknown as { env: Env };
    it.env = { ...it.env, SPACE_SERVICE_CALL_KEY: undefined };
    const out = await o.fetch(request(SPACES_PATH, token, { kind: 'shared', opId: 'a' }));
    return [out.status, await out.json()];
  });
  expect(res).toEqual([503, { error: 'unavailable', retryAfter: 5 }]);
  expect(await tables(theirs)).toEqual([]);
});

it('a used token is noted by this service only, in an object that forgets it once it has expired', async () => {
  const { spaceId } = await newSpace();
  expect((await api(spaceId, await mintCi('user:owner'), 'members')).status).toBe(200);
  const notes = [];
  for (const id of await listDurableObjectIds(env.USED_TOKENS)) if ((await tables(env.USED_TOKENS.get(id))).includes('used')) notes.push(id);
  expect(notes).toHaveLength(1);
  const note = env.USED_TOKENS.get(notes[0]);
  expect(await runDurableObjectAlarm(note)).toBe(true);
  expect(await tables(note)).toEqual([]);

  const name = objectName(TENANT, 'ci:other');
  const other = env.USED_TOKENS.get(env.USED_TOKENS.idFromName(name));
  const until = now() + 60_000;
  for (const sealed of [undefined, [until], await seal(env, CALL.use, objectName(TENANT, 'ci:x'), until)]) expect(await other.use(sealed as SealedCall)).toBe(null);
  expect(await tables(other)).toEqual([]);
  expect([await other.use(await seal(env, CALL.use, name, until)), await other.use(await seal(env, CALL.use, name, until))]).toEqual([true, false]);
});

it('an object that hibernated still knows its name, its caller and when the token ends', async () => {
  const { spaceId, owner } = await newSpace();
  const [said, silent] = [await hello(spaceId, owner), await connect(spaceId)];
  await said.settle();
  await evictDurableObject(space(spaceId));
  // The hello is checked against the tenant in the name.
  silent.send(helloFrame(owner));
  expect(await silent.next()).toMatchObject({ type: 'access', role: 'owner' });
  await evictDurableObject(space(spaceId));
  expect((await api(spaceId, owner, 'put', { path: '/a', data: 1 })).status).toBe(200);
  expect(await said.next()).toMatchObject({ type: 'delta' });
  await skip(601_000);
  await tick(spaceId);
  for (const feed of [said, silent]) expect(await feed.closed).toMatchObject(CLOSE.expired);
});
