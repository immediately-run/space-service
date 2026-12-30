// S-SS-19 — a token that works once (§5.5.5; IDENTITY_SPEC R-ID-19): used up by the one object that
// carries out the call, after it has admitted the caller, and for the whole service.
import { expect, it } from 'vitest';
import { keepData, now, restart, withCore } from '#host';
import { AUTH_REQUIRED_FRAME, CLOSE } from '../../src/core/protocol';
import { api, create, hello, mintCi, newSpace, newSpaceId, setClock } from '../lib/harness';

const FORBIDDEN = '{"error":"forbidden"}';

/** Take a space's way to the store of used tokens away, or give it back. */
const store = (spaceId: string, up: boolean) =>
  withCore(spaceId, (core) => {
    const { ports } = core as unknown as { ports: { usedTokens: object } };
    if (up) delete (ports.usedTokens as { use?: unknown }).use;
    // The real one stays beneath.
    else ports.usedTokens = Object.assign(Object.create(ports.usedTokens) as object, { use: () => Promise.reject(new Error('the store is down')) });
  });

it('S-SS-19: a CI token works once in the whole service, also after a restart and when used twice at once', async () => {
  await keepData();
  const [one, two] = [await newSpace(), await newSpace()];
  const token = await mintCi('user:owner');
  expect((await api(one.spaceId, token, 'put', { path: '/a', data: 1 })).body).toEqual({ seq: 1, rev: 1 });
  await restart();
  for (const { spaceId } of [one, two]) {
    expect((await api(spaceId, token, 'read', { path: '/a' })).text).toBe(FORBIDDEN);
    expect(await (await hello(spaceId, token)).closed).toMatchObject(CLOSE.forbidden);
  }
  expect((await create(token, { kind: 'shared', opId: 'a' })).text).toBe(FORBIDDEN);

  const raced = await mintCi('user:owner');
  const results = await Promise.all([one, two, one, two].map(({ spaceId }, i) => api(spaceId, raced, 'put', { path: `/race${i}`, data: 1 })));
  expect(results.map((r) => r.status).sort()).toEqual([200, 403, 403, 403]);
});

it('S-SS-19: a hello and a creation use the token up too, a creation once', async () => {
  const { spaceId } = await newSpace();
  const [a, b] = [await mintCi('user:owner'), await mintCi('user:owner')];
  const feed = await hello(spaceId, a);
  expect(await feed.next()).toMatchObject({ type: 'access' });
  expect((await api(spaceId, a, 'members')).text).toBe(FORBIDDEN);
  // Its two objects both check the token, and only the user's uses it up.
  const made = await create(b, { kind: 'shared', opId: 'a' });
  expect(made.status).toBe(200);
  expect((await api(made.body.spaceId, b, 'members')).text).toBe(FORBIDDEN);
});

it('S-SS-19: a refusal that an absent space gives too does not use the token up', async () => {
  const { spaceId } = await newSpace();
  const other = await newSpace();
  await api(other.spaceId, other.owner, 'setRole', { uid: 'user:x', role: 'reader' });
  const token = await mintCi('user:x');
  expect((await api(spaceId, token, 'members')).text).toBe(FORBIDDEN);
  expect((await api(newSpaceId(), token, 'members')).text).toBe(FORBIDDEN);
  expect(await (await hello(spaceId, token)).closed).toMatchObject(CLOSE.forbidden);
  // A role that doesn't reach is the same refusal.
  expect((await api(other.spaceId, token, 'put', { path: '/a', data: 1 })).text).toBe(FORBIDDEN);
  // An error that only somebody in the space can get does.
  expect((await api(other.spaceId, token, 'read', { path: 7 })).status).toBe(400);
  expect((await api(other.spaceId, token, 'members')).text).toBe(FORBIDDEN);
});

it('S-SS-19: when the store of used tokens is down the call changes nothing, and a stranger hears nothing of it', async () => {
  const { spaceId, owner } = await newSpace();
  const feed = await hello(spaceId, owner);
  await feed.settle();
  await store(spaceId, false);

  const token = await mintCi('user:owner');
  const refused = await api(spaceId, token, 'put', { path: '/a', data: 1 });
  expect([refused.status, refused.body.error]).toEqual([503, 'unavailable']);
  expect(await (await hello(spaceId, token)).closed).toMatchObject(CLOSE.unavailable);
  const stranger = await mintCi('user:x');
  expect((await api(spaceId, stranger, 'put', { path: '/a', data: 1 })).text).toBe(FORBIDDEN);
  expect(await (await hello(spaceId, stranger)).closed).toMatchObject(CLOSE.forbidden);
  // Looking whether the caller is admitted wrote nothing and told nobody.
  expect(await feed.settle()).toEqual([]);

  await store(spaceId, true);
  expect((await api(spaceId, token, 'put', { path: '/a', data: 1 })).body).toEqual({ seq: 1, rev: 1 });
  expect((await feed.settle()).map((f) => f.type)).toEqual(['delta']);
});

/** Hold the store's answer about a space's next token back, until `go`. */
async function holdStore(spaceId: string) {
  const state = { reached: false, go: false };
  // By looking, because in workerd one request may not wait for another's promise.
  const until = async (done: () => boolean) => {
    while (!done()) await new Promise((next) => setTimeout(next, 5));
  };
  await withCore(spaceId, (core) => {
    (core as unknown as { ports: { usedTokens: object } }).ports.usedTokens = {
      use: async () => {
        state.reached = true;
        await until(() => state.go);
        return true;
      },
    };
  });
  return { reached: () => until(() => state.reached), go: () => (state.go = true) };
}

it('S-SS-19: the space is looked at again after the token was used up', async () => {
  const { spaceId, owner } = await newSpace();
  await api(spaceId, owner, 'setRole', { uid: 'user:x', role: 'writer' });
  const held = await holdStore(spaceId);
  const put = api(spaceId, await mintCi('user:x'), 'put', { path: '/a', data: 1 });
  await held.reached();
  // The object takes other calls meanwhile.
  expect((await api(spaceId, owner, 'unshare', { uid: 'user:x' })).status).toBe(200);
  held.go();
  expect((await put).text).toBe(FORBIDDEN);
  expect((await api(spaceId, owner, 'read', { path: '/a' })).status).toBe(404);
});

it('S-SS-19: so is the token, which may have expired by then', async () => {
  const { spaceId } = await newSpace();
  const held = await holdStore(spaceId);
  const feed = await hello(spaceId, await mintCi('user:owner'));
  await held.reached();
  await setClock(spaceId, now() + 601_000);
  held.go();
  expect(await feed.closed).toMatchObject(CLOSE.authRequired);
  expect(feed.raw).toEqual([AUTH_REQUIRED_FRAME]);
});
