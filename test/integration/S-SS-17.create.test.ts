// S-SS-17 — creation (§5.5.3, §5.5.5): the service mints the id, one request makes one space however
// often it is sent, and only the user object can make one.
import { expect, it } from 'vitest';
import { keepData, restart, skip, withCore, withUser } from '#host';
import { SPACE_ID, type Reply } from '../../src/core/protocol';
import { api, create, mint, newSpace, newSpaceId, post } from '../lib/harness';

const REQUEST = { kind: 'shared', opId: 'once' };

/** The ids in the user's record of created spaces. */
const record = (uid: string) =>
  withUser(uid, ({ store }) => (store.empty() ? [] : store.exec<{ space_id: string }>('SELECT space_id FROM created_spaces').toArray().map((r) => r.space_id)));

/** Until `undo`, what the user object hears when it asks for the space to be made. */
async function spaceObject(uid: string, answer: (make: () => Promise<Reply>) => Promise<Reply>): Promise<() => Promise<void>> {
  const swap = (to: unknown) => withUser(uid, (core) => {
    const { ports } = core as unknown as { ports: { makeSpace: unknown } };
    const was = ports.makeSpace;
    ports.makeSpace = to;
    return was as (...args: unknown[]) => Promise<Reply>;
  });
  const real = await withUser(uid, (core) => (core as unknown as { ports: { makeSpace: (...args: unknown[]) => Promise<Reply> } }).ports.makeSpace);
  await swap((...args: unknown[]) => answer(() => real(...args)));
  return async () => void (await swap(real));
}

it('S-SS-17: the service mints the id, and refuses a creation that names one', async () => {
  const owner = await mint('user:owner');
  const [a, b] = [await create(owner, { kind: 'shared', opId: 'a' }), await create(owner, { kind: 'personal', opId: 'b' })];
  for (const made of [a, b]) {
    expect(made.status).toBe(200);
    expect(made.body).toEqual({ spaceId: expect.stringMatching(SPACE_ID), seq: 0 });
    // 128 random bits.
    expect(made.body.spaceId).toHaveLength(22);
    expect((await api(made.body.spaceId, owner, 'members')).body.members).toEqual([{ uid: 'user:owner', role: 'owner' }]);
  }
  expect(a.body.spaceId).not.toBe(b.body.spaceId);

  const chosen = newSpaceId();
  for (const more of [{ spaceId: chosen }, { id: chosen }]) expect((await create(owner, { ...REQUEST, ...more })).text).toBe('{"error":"invalid"}');
  // The path that took an id is gone.
  expect((await post(`/v1/spaces/${chosen}/create`, owner, { kind: 'shared' })).status).toBe(404);
  expect((await api(chosen, owner, 'members')).status).toBe(403);
  expect(await record('user:owner')).toHaveLength(2);
});

it('S-SS-17: a creation needs an opId, and a refused one stores nothing', async () => {
  const token = await mint('user:new');
  for (const opId of [undefined, '', 7, 'x'.repeat(129)]) expect((await create(token, { kind: 'shared', opId })).text, String(opId)).toBe('{"error":"invalid"}');
  expect((await create(null, REQUEST)).status).toBe(401);
  expect((await create(await mint('user:new', { tenant: 'other' }), REQUEST)).status).toBe(403);
  expect(await withUser('user:new', ({ store }) => store.empty())).toBe(true);
});

it('S-SS-17: the same request again gets the same space, also at the same time and after a restart', async () => {
  await keepData();
  const owner = await mint('user:owner');
  const answers = await Promise.all([1, 2, 3].map(() => create(owner, REQUEST)));
  const { spaceId } = answers[0].body;
  await api(spaceId, owner, 'put', { path: '/a', data: 1 });
  await restart();
  answers.push(await create(await mint('user:owner'), REQUEST));
  for (const { status, body } of answers) expect([status, body]).toEqual([200, { spaceId, seq: 0 }]);
  // The space is as it was, and counted once.
  expect((await api(spaceId, owner, 'read', { path: '/a' })).body).toEqual({ data: 1, rev: 1 });
  expect(await record('user:owner')).toEqual([spaceId]);

  // The opId belongs to that request, and to that user.
  expect((await create(owner, { ...REQUEST, kind: 'personal' })).text).toBe('{"error":"invalid"}');
  expect((await create(await mint('user:other'), REQUEST)).body.spaceId).not.toBe(spaceId);
  // For a day.
  await skip(24 * 60 * 60 * 1000 + 1000);
  expect((await create(await mint('user:owner'), REQUEST)).body.spaceId).not.toBe(spaceId);
});

it.each([
  ['before the space was made', async (): Promise<Reply> => Promise.reject(new Error('gone'))],
  ['after the space was made', async (make: () => Promise<Reply>): Promise<Reply> => make().then(() => Promise.reject(new Error('gone')))],
])('S-SS-17: a creation that stopped %s is finished by the same request', async (_, answer) => {
  const owner = await mint('user:owner');
  const undo = await spaceObject('user:owner', answer);
  const stopped = await create(owner, REQUEST);
  expect([stopped.status, stopped.body]).toEqual([503, { error: 'unavailable', retryAfter: 5 }]);
  const [taken] = await record('user:owner');
  await undo();
  expect((await create(owner, REQUEST)).body).toEqual({ spaceId: taken, seq: 0 });
  expect(await record('user:owner')).toEqual([taken]);
  expect((await api(taken, owner, 'members')).status).toBe(200);
});

it('S-SS-17: a creation that the space object refuses gives its place back', async () => {
  const owner = await mint('user:owner');
  const undo = await spaceObject('user:owner', async () => ({ status: 403, body: { error: 'forbidden' } }));
  expect((await create(owner, REQUEST)).text).toBe('{"error":"forbidden"}');
  expect(await record('user:owner')).toEqual([]);
  await undo();
  expect((await create(owner, REQUEST)).status).toBe(200);
});

it('S-SS-17: a space object takes the same creation twice, and from nobody else', async () => {
  const { spaceId, owner, x } = await newSpace('x');
  await api(spaceId, owner, 'put', { path: '/a', data: 1 });
  await api(spaceId, owner, 'setRole', { uid: 'user:x', role: 'owner' });
  const again = (token: string) => withCore(spaceId, (core) => core.create(token, 'shared'));
  expect((await again(owner)).status).toBe(200);
  // A co-owner is not who it was made for.
  expect((await again(x)).status).toBe(403);
  expect((await api(spaceId, owner, 'members')).body.members).toHaveLength(2);
  expect((await api(spaceId, owner, 'read', { path: '/a' })).body.rev).toBe(1);
});
