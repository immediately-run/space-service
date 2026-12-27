// S-SS-6 — Private and Shared (R-STORE-6; §5.5.2; FILE_SHARING_SPEC §4): the kind is said at
// creation, a Private space admits nobody but its anchor owner, only the anchor owner makes it
// Shared, and nothing makes it Private again. The schema's triggers hold the same rules (P10).
import { expect, it } from 'vitest';
import { CLOSE, FRAME } from '../../src/core/protocol';
import { api, connect, hello, mint, newPrivateSpace, newSpace, newSpaceId } from '../lib/harness';
import { withCore } from '#host';

/** A raw statement through the Store, as a bug in the core would issue it. */
const raw = (spaceId: string, sql: string) =>
  withCore(spaceId, (core) => {
    try {
      core.store.exec(sql).toArray();
      return 'written';
    } catch (e) {
      return String(e);
    }
  });
const about = async (spaceId: string, token: string) => (await api(spaceId, token, 'members')).body;
const OWNER_ONLY = [{ uid: 'user:owner', role: 'owner' }];

it('S-SS-6: a space is created with an explicit kind, and a request without one makes nothing', async () => {
  const owner = await mint('user:owner');
  for (const kind of ['personal', 'shared']) {
    const spaceId = newSpaceId();
    expect((await api(spaceId, owner, 'create', { kind })).body).toEqual({ seq: 0 });
    expect(await about(spaceId, owner)).toEqual({ members: OWNER_ONLY, kind });
  }
  const spaceId = newSpaceId();
  for (const body of [{}, { kind: 'private' }, { kind: null }, { kind: 'toString' }, { kind: ['shared'] }]) {
    const res = await api(spaceId, owner, 'create', body);
    expect([res.status, res.body], JSON.stringify(body)).toEqual([400, { error: 'invalid' }]);
  }
  expect((await api(spaceId, owner, 'members')).status).toBe(403);
  // The id is still free, and once it is taken a second create changes nothing.
  expect((await api(spaceId, owner, 'create', { kind: 'shared' })).status).toBe(200);
  expect((await api(spaceId, owner, 'create', { kind: 'personal' })).status).toBe(403);
  expect((await about(spaceId, owner)).kind).toBe('shared');
});

it('S-SS-6: a private space admits no reader, writer, owner or agent, and stays private when asked to', async () => {
  const { spaceId, owner, r } = await newPrivateSpace('r');
  for (const role of ['reader', 'writer', 'owner']) {
    for (const uid of ['user:r', 'agent:a']) {
      const res = await api(spaceId, owner, 'setRole', { uid, role });
      expect([res.status, res.body], `${uid} ${role}`).toEqual([409, { error: 'notShared' }]);
    }
  }
  expect(await about(spaceId, owner)).toEqual({ members: OWNER_ONLY, kind: 'personal' });
  expect((await api(spaceId, r, 'read', { path: '/a' })).status).toBe(403);
  // Somebody without a grant learns nothing of the kind.
  expect((await api(spaceId, r, 'setRole', { uid: 'user:r', role: 'reader' })).body).toEqual({ error: 'forbidden' });
  // What is already so is no error, and the owner uses the space as any other.
  expect((await api(spaceId, owner, 'setRole', { uid: 'user:owner', role: 'owner' })).status).toBe(200);
  expect((await api(spaceId, owner, 'unshare', { uid: 'user:r' })).status).toBe(200);
  expect((await api(spaceId, owner, 'put', { path: '/a', data: 1 })).status).toBe(200);
});

it('S-SS-6: converting closes every session, adds nobody, and lasts whoever comes and goes', async () => {
  const { spaceId, owner, r } = await newPrivateSpace('r');
  await api(spaceId, owner, 'put', { path: '/a', data: 1 });
  const tabs = [await hello(spaceId, owner), await hello(spaceId, owner)];
  for (const tab of tabs) await tab.settle();
  const silent = await connect(spaceId);

  expect((await api(spaceId, owner, 'convertSpaceToShared')).body).toEqual({ seq: 1 });
  for (const tab of tabs) {
    expect(await tab.next()).toEqual({ type: FRAME.access, role: 'owner', seq: 1 });
    expect(await tab.closed).toMatchObject({ code: CLOSE.access.code });
  }
  // A socket that had not said hello knows nothing that is out of date.
  expect(await silent.settle()).toEqual([]);
  expect(await about(spaceId, owner)).toEqual({ members: OWNER_ONLY, kind: 'shared' });

  // A retry is answered the same and closes nothing.
  const again = await hello(spaceId, owner, 1);
  await again.settle();
  expect((await api(spaceId, owner, 'convertSpaceToShared')).body).toEqual({ seq: 1 });
  expect(await again.settle()).toEqual([]);

  // Admit, promote, demote and remove, all as separate steps.
  for (const role of ['reader', 'writer', 'reader']) {
    expect((await api(spaceId, owner, 'setRole', { uid: 'user:r', role })).status).toBe(200);
    expect((await about(spaceId, r)).kind).toBe('shared');
  }
  await api(spaceId, owner, 'unshare', { uid: 'user:r' });
  expect(await about(spaceId, owner)).toEqual({ members: OWNER_ONLY, kind: 'shared' });
});

it('S-SS-6: only the anchor owner converts, and only a live space', async () => {
  const { spaceId, owner, co, r } = await newSpace('co', 'r');
  await api(spaceId, owner, 'setRole', { uid: 'user:co', role: 'owner' });
  await api(spaceId, owner, 'setRole', { uid: 'user:r', role: 'reader' });
  for (const token of [co, r, await mint('user:stranger')]) expect((await api(spaceId, token, 'convertSpaceToShared')).status).toBe(403);

  const mine = await newPrivateSpace('x');
  expect((await api(mine.spaceId, mine.x, 'convertSpaceToShared')).status).toBe(403);
  await api(mine.spaceId, mine.owner, 'softDelete');
  expect((await api(mine.spaceId, mine.owner, 'convertSpaceToShared')).status).toBe(403);
  expect(await withCore(mine.spaceId, (core) => core.store.exec<{ kind: string }>('SELECT kind FROM space').one().kind)).toBe('personal');
});

it('S-SS-6: an admission that races the conversion succeeds only after it', async () => {
  const { spaceId, owner } = await newPrivateSpace();
  const [before, converted, after] = await Promise.all([
    api(spaceId, owner, 'setRole', { uid: 'user:a', role: 'reader' }),
    api(spaceId, owner, 'convertSpaceToShared'),
    api(spaceId, owner, 'setRole', { uid: 'user:b', role: 'reader' }),
  ]);
  expect(converted.status).toBe(200);
  // Whichever order they ran in, a refused one left no member and a granted one did.
  const uids = (await about(spaceId, owner)).members.map((m: { uid: string }) => m.uid);
  for (const [res, uid] of [[before, 'user:a'], [after, 'user:b']] as const) {
    expect([200, 409]).toContain(res.status);
    expect(uids.includes(uid), uid).toBe(res.status === 200);
  }
});

it('S-SS-6: the schema refuses anybody else in a private space, however the row is written', async () => {
  const { spaceId } = await newPrivateSpace();
  const alone = /no member but its owner/;
  for (const insert of ['INSERT', 'INSERT OR REPLACE']) {
    for (const role of ['reader', 'writer', 'owner']) expect(await raw(spaceId, `${insert} INTO members (uid, role) VALUES ('user:x', '${role}')`), `${insert} ${role}`).toMatch(alone);
    expect(await raw(spaceId, `${insert} INTO members (uid, role) VALUES ('user:owner', 'reader')`)).toMatch(alone);
  }
  expect(await raw(spaceId, "UPDATE members SET uid = 'user:x'")).toMatch(/anchor owner/);

  await raw(spaceId, "INSERT INTO rooms (id, subject, is_comments, created_by) VALUES ('room', '/a', 1, 'user:owner')");
  const grants = /grants a room to nobody else/;
  for (const insert of ['INSERT', 'INSERT OR REPLACE']) {
    for (const grantee of ['space', 'member:user:x']) expect(await raw(spaceId, `${insert} INTO room_grants (room_id, grantee, mode) VALUES ('room', '${grantee}', 'r')`), grantee).toMatch(grants);
  }
  expect(await raw(spaceId, "INSERT INTO room_grants (room_id, grantee, mode) VALUES ('room', 'member:user:owner', 'rw')")).toBe('written');
  expect(await raw(spaceId, "UPDATE room_grants SET grantee = 'space'")).toMatch(grants);
});

it('S-SS-6: the schema refuses a way back to private, another space row, and the other invariants', async () => {
  const { spaceId, owner } = await newSpace();
  await api(spaceId, owner, 'setRole', { uid: 'user:r', role: 'reader' });
  await api(spaceId, owner, 'put', { path: '/a', data: 1 });
  await api(spaceId, owner, 'put', { path: '/a', data: 2 });

  expect(await raw(spaceId, "UPDATE space SET kind = 'personal'")).toMatch(/stays shared/);
  expect(await raw(spaceId, "UPDATE OR REPLACE space SET kind = 'personal'")).toMatch(/stays shared/);
  expect(await raw(spaceId, "UPDATE space SET kind = 'open'")).toMatch(/stays shared|constraint/i);
  expect(await raw(spaceId, 'UPDATE space SET kind = NULL')).toMatch(/constraint/i);
  for (const insert of ['INSERT', 'INSERT OR REPLACE']) {
    expect(await raw(spaceId, `${insert} INTO space (id, owner, kind) VALUES (1, 'user:owner', 'personal')`), insert).toMatch(/never replaced/);
    expect(await raw(spaceId, `${insert} INTO space (id, owner) VALUES (1, 'user:r')`), insert).toMatch(/never replaced/);
  }
  expect((await about(spaceId, owner)).kind).toBe('shared');

  expect(await raw(spaceId, "UPDATE space SET owner = 'user:r'")).toMatch(/owner never changes/);
  expect(await raw(spaceId, 'UPDATE files SET rev = 1')).toMatch(/rev never decreases/);
  expect(await raw(spaceId, 'UPDATE space SET seq = 0')).toMatch(/seq never decreases/);
  expect(await raw(spaceId, 'DELETE FROM space')).toMatch(/never deleted/);
  expect(await raw(spaceId, "DELETE FROM members WHERE uid = 'user:owner'")).toMatch(/anchor owner/);
  expect(await raw(spaceId, "UPDATE members SET role = 'reader' WHERE uid = 'user:owner'")).toMatch(/anchor owner/);
  expect(await raw(spaceId, "INSERT INTO members (uid, role) VALUES ('user:y', 'admin')")).toMatch(/constraint/i);
});
