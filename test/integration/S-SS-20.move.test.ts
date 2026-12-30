// S-SS-20 — a space that moves here from another store (§5.5.3, *Moving a space here*): sealed until it
// is activated, and closed to changes of who is in it until the old copy is.
import { expect, it } from 'vitest';
import { keepData, restart, traces, withCore } from '#host';
import { CLOSE, VERB } from '../../src/core/protocol';
import { api, hello, mint, mintCi, newSpace } from '../lib/harness';
import { asImporter, asService, FakeReservations, moving, OWNER, reservations } from '../lib/services';

const FORBIDDEN = '{"error":"forbidden"}';
const blob = (key: string) => ({ key, sha256: `sha of ${key}`, size: 7 });
const file = (path: string, rev: number, more: object = {}) => ({ path, rev, data: { content: path, ...more } });
const stored = (key: string) => ({ key, stored: { sha256: `sha of ${key}`, size: 7 } });
const members = (...roles: string[]) => roles.map((role) => ({ uid: `user:${role}`, role }));

it('S-SS-20: an importing space is sealed, and activated it is what was imported', async () => {
  const { spaceId, begin, importer, importId } = await moving();
  const owner = await mint(OWNER);
  expect((await begin({ members: members('owner', 'writer'), files: [file('/a', 7)] })).body).toEqual({ state: 'importing' });
  expect((await importer('import', { import: importId, files: [file('/b', 12)] })).body).toEqual({ state: 'importing' });

  // Its owner is a stranger to it, in every verb and in a hello. Their token that works once is not used up.
  const ci = await mintCi(OWNER);
  for (const verb of Object.values(VERB)) expect((await api(spaceId, ci, verb, { path: '/a' })).text, verb).toBe(FORBIDDEN);
  expect(await (await hello(spaceId, ci)).closed).toMatchObject(CLOSE.forbidden);

  expect((await importer('export', {})).body).toEqual({
    state: 'importing',
    space: { owner: OWNER, kind: 'shared', deleted: false },
    seq: 12,
    members: members('owner', 'writer'),
    files: [file('/a', 7), file('/b', 12)],
    more: false,
  });
  expect((await importer('activate')).body).toEqual({ state: 'active' });
  expect((await api(spaceId, ci, 'read', { path: '/a' })).body).toEqual({ data: { content: '/a' }, rev: 7 });
  expect((await api(spaceId, owner, 'members')).body.members).toEqual(members('owner', 'writer'));
  // `seq` is at least the highest `rev`, so the next commit is after every file.
  expect((await api(spaceId, owner, 'put', { path: '/c', data: 1 })).body.rev).toBeGreaterThan(12);
});

it('S-SS-20: the latch that the backend sets during an import is there after it', async () => {
  const { spaceId, space, importer, importId } = await moving();
  await importer('import', { import: importId, space: { ...space, kind: 'personal' } });
  expect((await asService('backend', 'setLatch', spaceId)).body).toEqual({});
  expect((await asService('backend', 'setLatch', spaceId)).body).toEqual({});
  // The same call of the import again doesn't take it back.
  expect((await importer('import', { import: importId, space: { ...space, kind: 'personal' } })).status).toBe(200);
  await importer('activate');
  const owner = await mint(OWNER);
  expect((await api(spaceId, owner, 'members')).body.kind).toBe('shared');

  // An active space takes it too, and whoever took the space for Private reads it anew. A deleted one doesn't.
  const other = await moving();
  await other.importer('import', { import: other.importId, space: { ...space, kind: 'personal' } });
  await other.importer('activate');
  const feed = await hello(other.spaceId, owner);
  await feed.settle();
  expect((await asService('api', 'setLatch', other.spaceId)).status).toBe(200);
  expect(await feed.closed).toMatchObject(CLOSE.access);
  await other.importer('confirmMoved');
  await api(other.spaceId, owner, 'softDelete');
  expect(await asService('backend', 'setLatch', other.spaceId)).toMatchObject({ status: 409, body: { error: 'conflict', state: 'tombstoned' } });
});

it('S-SS-20: until the move is confirmed, who is in the space and its deletion stay as they are; files change', async () => {
  const { spaceId, begin, importer } = await moving();
  await begin({ members: members('writer') });
  await importer('activate');
  const [owner, writer] = [await mint(OWNER), await mint('user:writer')];
  const feed = await hello(spaceId, writer);
  await feed.settle();
  const changes = [['unshare', { uid: 'user:writer' }], ['setRole', { uid: 'user:x', role: 'reader' }], ['setRole', { uid: 'user:writer', role: 'reader' }], ['softDelete', {}]] as const;
  for (const again of [false, true]) {
    if (again) expect((await importer('activate')).body).toEqual({ state: 'active' });
    for (const [verb, body] of changes) expect(await api(spaceId, owner, verb, body), verb).toMatchObject({ status: 503, body: { error: 'unavailable', retryAfter: 5 } });
    // Whoever may not do it at all hears nothing of the move.
    expect((await api(spaceId, writer, 'unshare', { uid: 'user:writer' })).text).toBe(FORBIDDEN);
  }
  expect((await api(spaceId, owner, 'members')).body.members).toEqual(members('owner', 'writer'));
  expect(await feed.settle()).toEqual([]);
  expect((await api(spaceId, writer, 'put', { path: '/a', data: 1 })).status).toBe(200);

  for (let i = 0; i < 2; i++) expect((await importer('confirmMoved')).body).toEqual({ state: 'active' });
  // Repeating the activation doesn't close it again.
  expect((await importer('activate')).body).toEqual({ state: 'active' });
  for (const [verb, body] of changes) expect((await api(spaceId, owner, verb, body)).status, verb).toBe(200);
  expect(await importer('confirmMoved')).toMatchObject({ status: 200, body: { state: 'tombstoned' } });
});

it('S-SS-20: the database refuses it too: a live space that is imported again, and a change before the confirmation', async () => {
  const { spaceId, begin, importer } = await moving();
  await begin({ members: members('writer') });
  await importer('activate');
  await withCore(spaceId, ({ store }) => {
    for (const sql of [
      "UPDATE space SET state = 'importing'",
      "UPDATE space SET state = 'aborting'",
      "UPDATE space SET import_id = 'another'",
      'UPDATE space SET deleted = 1',
      "INSERT INTO members (uid, role) VALUES ('user:x', 'reader')",
      "UPDATE members SET role = 'reader' WHERE uid = 'user:writer'",
      "DELETE FROM members WHERE uid = 'user:writer'",
    ])
      expect(() => store.exec(sql).toArray(), sql).toThrow();
    store.exec('UPDATE space SET frozen = 0').toArray();
    expect(() => store.exec('UPDATE space SET frozen = 1').toArray()).toThrow();
  });
});

it('S-SS-20: a deleted space arrives deleted', async () => {
  const { spaceId, space, importer, importId } = await moving();
  await importer('import', { import: importId, space: { ...space, deleted: true }, files: [file('/a', 1)] });
  expect((await importer('activate')).body).toEqual({ state: 'tombstoned' });
  expect((await api(spaceId, await mint(OWNER), 'read', { path: '/a' })).text).toBe(FORBIDDEN);
  expect(await importer('import', { import: importId, files: [] })).toMatchObject({ status: 409, body: { state: 'tombstoned' } });
});

it('S-SS-20: a space holds one try, and one that was made here none', async () => {
  const { spaceId, space, importer, begin, importId } = await moving();
  // Without a space there is nothing to continue, and nothing is left behind.
  for (const act of ['activate', 'confirmMoved', 'export', 'setLatch'] as const) expect((await importer(act)).text, act).toBe(FORBIDDEN);
  expect((await importer('import', { import: importId, files: [file('/a', 1)] })).text).toBe(FORBIDDEN);
  expect(await traces(spaceId)).toEqual([]);

  await begin();
  const another = { import: 'another' };
  for (const [act, sent] of [['import', another], ['import', { ...another, space }], ['activate', another], ['confirmMoved', another]] as const) {
    expect(await importer(act, sent), act).toMatchObject({ status: 409, body: { error: 'conflict', state: 'importing', anotherTry: true } });
  }
  expect(await importer('confirmMoved')).toMatchObject({ status: 409, body: { state: 'importing' } });
  // The same first call again is no other try, unless it says something else of the space.
  expect((await begin()).status).toBe(200);
  expect(await importer('import', { import: importId, space: { ...space, owner: 'user:x' } })).toMatchObject({ status: 400 });
  await importer('activate');
  expect(await begin()).toMatchObject({ status: 409, body: { state: 'active' } });

  const here = await newSpace();
  await reservations(here.spaceId);
  expect(await asImporter('import', here.spaceId, { import: importId, space })).toMatchObject({ status: 409, body: { state: 'active', anotherTry: true } });
  expect((await api(here.spaceId, here.owner, 'members')).status).toBe(200);
});

it('S-SS-20: an import brings nothing that the space may not hold', async () => {
  const { spaceId, space, importer, importId } = await moving();
  const wrong = [
    { space: { ...space, kind: 'personal' }, members: members('reader') },
    { space, members: [{ uid: OWNER, role: 'writer' }] },
    { space, members: [{ uid: 'user:x', role: 'king' }] },
    { space, files: [{ path: '/a', data: 1, rev: 0 }] },
    { space, more: 1 },
  ];
  for (const sent of wrong) expect((await importer('import', { import: importId, ...sent })).status, JSON.stringify(sent)).not.toBe(200);
  expect(await traces(spaceId)).toEqual([]);
});

it('S-SS-20: a file whose blob is not reserved for this try, and stored whole, is refused by name', async () => {
  const { spaceId, it, importId, begin, importer } = await moving();
  const files = [
    file('/ok', 1, { blobRef: blob('k1') }),
    file('/unknown', 1, { blobRef: blob('k2') }),
    file('/half', 1, { blobRef: blob('k3') }),
    file('/other', 1, { blobRef: { ...blob('k1'), size: 8 } }),
    file('/old', 1, { blobRef: { md5: 'x', size: 7 } }),
    file('/none', 1),
  ];
  it.reserve(importId, stored('k1'), { key: 'k3', stored: null });
  const refused = await begin({ files });
  expect(refused).toMatchObject({ status: 409, body: { error: 'conflict' } });
  expect(refused.body).toEqual({ error: 'conflict', paths: ['/unknown', '/half', '/other', '/old'] });
  expect(await traces(spaceId)).toEqual([]);

  await begin({ files: [files[0], files[5]] });
  // A key that is gone when the space asks again, and one that is gone when it is handed over.
  for (const at of ['keys', 'handOver'] as const) {
    it.hold = at;
    it.asked.length = 0;
    it.reserve(importId, stored('k1'));
    const activating = importer('activate');
    await it.held(at);
    it.tries.get(importId)!.keys.length = 0;
    it.hold = null;
    expect((await activating).body, at).toEqual({ error: 'conflict', state: 'importing', paths: ['/ok'] });
  }
  expect((await api(spaceId, await mint(OWNER), 'members')).text).toBe(FORBIDDEN);

  it.reserve(importId, stored('k1'), stored('spare'), { key: 'k3', stored: null });
  expect((await importer('activate')).body).toEqual({ state: 'active' });
  expect(it.tries.get(importId)!.state).toBe('released');
  // The space is answerable for all of them now, also for those that no file uses.
  await withCore(spaceId, ({ store }) => {
    expect(store.exec('SELECT key, size, unused_since IS NULL AS used FROM blobs ORDER BY key').toArray()).toEqual([{ key: 'k1', size: 7, used: 1 }, { key: 'k3', size: null, used: 0 }, { key: 'spare', size: 7, used: 0 }]);
  });
});

it('S-SS-20: only one import, activation or abort runs at a time, and it waits five seconds at most', async () => {
  const { it, begin, importer, spaceId } = await moving();
  await begin();
  it.hold = 'handOver';
  const activating = importer('activate');
  await it.held('handOver');
  for (const act of ['import', 'activate', 'abort'] as const) expect(await importer(act), act).toMatchObject({ status: 503, body: { error: 'unavailable' } });
  // Other calls go on.
  expect((await asService('backend', 'setLatch', spaceId)).status).toBe(200);
  it.hold = null;
  expect((await activating).body).toEqual({ state: 'active' });

  const late = await moving();
  await late.begin();
  late.it.fault = { at: 'handOver', how: 'hangs' };
  const began = Date.now();
  expect(await late.importer('activate')).toMatchObject({ status: 503, body: { error: 'unavailable' } });
  expect(Date.now() - began).toBeLessThan(5_900);
  // The answer that comes after that changes nothing.
  await new Promise((done) => setTimeout(done, 1_200));
  expect((await late.importer('export', {})).body.state).toBe('importing');
  late.it.fault = null;
  expect((await late.importer('activate')).body).toEqual({ state: 'active' });
}, 20_000);

it('S-SS-20: an activation that stops at any step is finished by repeating it', async () => {
  for (const at of ['keys', 'handOver', 'release'] as const) {
    for (const how of ['fails', 'fails after'] as const) {
      const { it, importId, begin, importer, spaceId } = await moving();
      it.reserve(importId, stored('k1'));
      await begin({ files: [file('/a', 1, { blobRef: blob('k1') })] });
      it.fault = { at, how };
      expect(await importer('activate'), `${at} ${how}`).toMatchObject({ status: 503, body: { error: 'unavailable' } });
      expect((await importer('export', {})).body.state).toBe(at === 'release' ? 'active' : 'importing');
      it.fault = null;
      expect((await importer('activate')).body, `${at} ${how}`).toEqual({ state: 'active' });
      expect(it.tries.get(importId)!.state).toBe('released');
      expect((await api(spaceId, await mint(OWNER), 'read', { path: '/a' })).status).toBe(200);
    }
  }
});

it('S-SS-20: a restart changes nothing about a move', async () => {
  await keepData();
  const { spaceId, begin, importer } = await moving();
  await begin({ files: [file('/a', 3)] });
  await restart();
  const it = await reservations(spaceId, new FakeReservations());
  expect((await api(spaceId, await mint(OWNER), 'members')).text).toBe(FORBIDDEN);
  expect((await importer('activate')).body).toEqual({ state: 'active' });
  await restart();
  expect(it.asked).toEqual(['keys', 'handOver', 'release']);
  expect((await api(spaceId, await mint(OWNER), 'softDelete')).body.error).toBe('unavailable');
  expect((await importer('confirmMoved')).status).toBe(200);
});
