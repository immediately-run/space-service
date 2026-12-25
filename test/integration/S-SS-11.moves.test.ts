// S-SS-11 — comments and documents that move (MAILBOXES_SPEC R-MB-41; the service's part of gate
// G-MB-22, and the renamed document of G-MB-2): comments stay at their path until a commit says
// that the document moved, and no move loses any.
import { expect, it } from 'vitest';
import { MOVES_BOUND, ROOM_LIMITS, type Move, type RoomMessage } from '../../src/core/protocol';
import { follow } from '../../src/core/rooms';
import { api, hello, newSpace } from '../lib/harness';
import { withCore } from '#host';

/** A shared space holding `paths`, a writer and a reader. */
async function holding(...paths: string[]) {
  const s = await newSpace('w', 'r');
  await api(s.spaceId, s.owner, 'setRole', { uid: 'user:w', role: 'writer' });
  await api(s.spaceId, s.owner, 'setRole', { uid: 'user:r', role: 'reader' });
  await api(s.spaceId, s.owner, 'commit', { changes: paths.map(put) });
  const comment = async (subject: string, body = `on ${subject}`) => {
    const sent = await api(s.spaceId, s.r, 'roomSend', { subject, retryKey: body, body });
    expect(sent.status, subject).toBe(200);
    return sent;
  };
  const commit = (body: { changes?: object[]; moves?: unknown }, token = s.w) => api(s.spaceId, token, 'commit', body);
  /** The comments at a path, or null where there is no room. */
  const at = async (subject: string) => {
    const { room } = (await api(s.spaceId, s.r, 'roomInfo', { subject })).body;
    if (!room) return null;
    return ((await api(s.spaceId, s.r, 'roomRead', { roomId: room.id })).body.messages as RoomMessage[]).map((m) => m.body);
  };
  return { ...s, comment, commit, at };
}

const put = (path: string) => ({ op: 'put', path, data: path });
const del = (path: string) => ({ op: 'delete', path });
const move = (from: string, to: string): Move => ({ from, to });

it('S-SS-11: a save that deletes and creates the file keeps its comments, in one commit or two (G-MB-22)', async () => {
  const { comment, commit, at, spaceId, w } = await holding('/doc', '/board/main');
  await comment('/doc');
  await comment('/board');
  await commit({ changes: [del('/doc'), put('/other')] });
  // Nothing is there now, and the comments wait at the path.
  expect(await at('/doc')).toEqual(['on /doc']);
  await commit({ changes: [put('/doc')] });
  expect(await at('/doc')).toEqual(['on /doc']);

  // One commit that replaces the only file of a folder document.
  await commit({ changes: [del('/board/main'), put('/board/main2')] });
  expect(await at('/board')).toEqual(['on /board']);
  // The host's own save: a delete, then a put.
  await api(spaceId, w, 'delete', { path: '/board/main2' });
  await api(spaceId, w, 'put', { path: '/board/main2', data: 1 });
  expect(await at('/board')).toEqual(['on /board']);
});

it('S-SS-11: without moves a rename leaves the comments, even with the same content, and the reply is as before', async () => {
  const { comment, commit, at } = await holding('/doc');
  await comment('/doc');
  const renamed = await commit({ changes: [del('/doc'), { op: 'put', path: '/new', data: '/doc' }] });
  expect(renamed.body).toEqual({ seq: 2 });
  expect([await at('/doc'), await at('/new')]).toEqual([['on /doc'], null]);
  // Said later, alone, it finishes: no seq and no delta.
  expect((await commit({ moves: [move('/doc', '/new')] })).body).toEqual({ seq: 2, unmoved: [] });
  expect([await at('/doc'), await at('/new')]).toEqual([null, ['on /doc']]);
});

it('S-SS-11: a folder takes the comments of everything in it along, at every depth, and of nothing beside it', async () => {
  const { comment, commit, at } = await holding('/a/b/one', '/a/b/deep/er/two', '/a/bc', '/a/b0', '/a/b-c');
  const inside = ['/a/b', '/a/b/one', '/a/b/deep', '/a/b/deep/er/two'];
  const beside = ['/a', '/a/bc', '/a/b0', '/a/b-c'];
  for (const subject of [...inside, ...beside]) await comment(subject);
  const res = await commit({ changes: [del('/a/b/one'), del('/a/b/deep/er/two'), put('/x/y/one'), put('/x/y/deep/er/two')], moves: [move('/a/b', '/x/y')] });
  expect(res.body).toEqual({ seq: 2, unmoved: [] });
  for (const subject of inside) {
    expect(await at(subject), subject).toBeNull();
    expect(await at(subject.replace('/a/b', '/x/y')), subject).toEqual([`on ${subject}`]);
  }
  for (const subject of beside) expect(await at(subject), subject).toEqual([`on ${subject}`]);
});

it('S-SS-11: a rename in three commits ends with every comment moved; stopped halfway, it loses none (G-MB-22)', async () => {
  const files = ['1', '2', '3'];
  const moves = [move('/old', '/new')];
  const step = (i: string) => ({ changes: [del(`/old/${i}`), put(`/new/${i}`)], moves });
  const pair = (i: string) => move(`/old/${i}`, `/new/${i}`);
  for (const stopped of [false, true]) {
    const { comment, commit, at } = await holding(...files.map((i) => `/old/${i}`));
    for (const subject of ['/old', ...files.map((i) => `/old/${i}`)]) await comment(subject);
    // The folder itself is still at both paths, so its own comments wait too.
    expect((await commit(step('1'))).body.unmoved).toEqual([move('/old', '/new'), pair('2'), pair('3')]);
    expect((await commit(step('2'))).body.unmoved).toEqual([move('/old', '/new'), pair('3')]);
    if (stopped) {
      expect([await at('/old'), await at('/old/3'), await at('/new/1'), await at('/new/2')]).toEqual([['on /old'], ['on /old/3'], ['on /old/1'], ['on /old/2']]);
      await commit({ changes: [del('/old/3'), put('/new/3')] });
      expect((await commit({ moves })).body.unmoved).toEqual([]);
    } else {
      expect((await commit(step('3'))).body.unmoved).toEqual([]);
    }
    expect(await at('/new')).toEqual(['on /old']);
    for (const i of files) expect([await at(`/old/${i}`), await at(`/new/${i}`)]).toEqual([null, [`on /old/${i}`]]);
  }
});

it('S-SS-11: arriving where there are comments puts those away, readable, and lowers their starter’s count (G-MB-22)', async () => {
  const { spaceId, r, w, owner, comment, commit, at } = await holding('/doc', '/target', '/third');
  await withCore(spaceId, (core) => {
    core.limits = { ...ROOM_LIMITS, senderRooms: 2 };
  });
  await comment('/doc');
  const theirs = await comment('/target');
  expect((await api(spaceId, r, 'roomSend', { subject: '/third', retryKey: 't', body: 't' })).body.limit).toBe('senderRooms');

  expect((await commit({ changes: [del('/doc'), put('/target')], moves: [move('/doc', '/target')] })).body.unmoved).toEqual([]);
  expect([await at('/doc'), await at('/target')]).toEqual([null, ['on /doc']]);
  // Kept as it was: read by whoever knows it, under the same marks.
  const { roomId, mark } = theirs.body;
  expect((await api(spaceId, w, 'roomRead', { roomId, at: mark })).body.messages[0].body).toBe('on /target');
  // Its sender still gets the receipt of what they sent there (G-MB-2).
  expect((await comment('/target')).text).toBe(theirs.text);
  // New comments go to the room that has the path.
  expect((await api(spaceId, r, 'roomSend', { subject: '/target', retryKey: 'n', body: 'n' })).body.roomId).not.toBe(roomId);
  // The starter has room for one more; and a removal works in what was put away.
  await comment('/third');
  expect((await api(spaceId, owner, 'roomRemove', { roomId, mark })).status).toBe(200);
});

it('S-SS-11: a retry with the old path gets the first receipt after a rename onto comments (G-MB-2)', async () => {
  const { spaceId, r, comment, commit } = await holding('/doc', '/target');
  const sent = await comment('/doc');
  await comment('/target');
  await commit({ changes: [del('/doc'), put('/target')], moves: [move('/doc', '/target')] });
  expect((await comment('/doc')).text).toBe(sent.text);
  expect((await api(spaceId, r, 'roomInfo', { subject: '/target' })).body.room.id).toBe(sent.body.roomId);
});

it('S-SS-11: comments of a document deleted before its folder moved stay behind, each time', async () => {
  const { comment, commit, at } = await holding('/old/kept', '/old/deleted');
  await comment('/old/kept');
  await comment('/old/deleted');
  await commit({ changes: [del('/old/deleted')] });
  const body = { changes: [del('/old/kept'), put('/new/kept')], moves: [move('/old', '/new')] };
  const left = [move('/old/deleted', '/new/deleted')];
  expect((await commit(body)).body.unmoved).toEqual(left);
  expect((await commit({ moves: body.moves })).body.unmoved).toEqual(left);
  expect([await at('/old/deleted'), await at('/new/kept')]).toEqual([['on /old/deleted'], ['on /old/kept']]);
});

it('S-SS-11: a move that says something untrue moves nothing', async () => {
  const { comment, commit, at } = await holding('/doc', '/copy');
  await comment('/doc');
  // Still at the old path; and not at the new one.
  expect((await commit({ moves: [move('/doc', '/copy')] })).body.unmoved).toEqual([move('/doc', '/copy')]);
  expect((await commit({ changes: [del('/doc')], moves: [move('/doc', '/nowhere')] })).body.unmoved).toEqual([move('/doc', '/nowhere')]);
  expect(await at('/doc')).toEqual(['on /doc']);
  // A document without comments is not listed: there is nothing to say about it.
  expect((await commit({ moves: [move('/no', '/such')] })).body.unmoved).toEqual([]);
});

it('S-SS-11: a stale commit moves no comments, and only writers move any', async () => {
  const { r, comment, commit, at } = await holding('/doc', '/new');
  await comment('/doc');
  await commit({ changes: [del('/doc')] });
  const stale = await commit({ changes: [{ ...put('/new'), basedOn: 0 }], moves: [move('/doc', '/new')] });
  expect([stale.status, stale.body]).toEqual([409, { error: 'conflict', paths: ['/new'] }]);
  expect((await commit({ moves: [move('/doc', '/new')] }, r)).body).toEqual({ error: 'forbidden' });
  expect([await at('/doc'), await at('/new')]).toEqual([['on /doc'], null]);
});

it('S-SS-11: when comments cannot be moved because of a fault, the files do not change either', async () => {
  const { spaceId, w, comment, commit, at } = await holding('/doc');
  await comment('/doc');
  const body = { changes: [del('/doc'), put('/new')], moves: [move('/doc', '/new')] };
  await withCore(spaceId, (core) => {
    core.store.script("CREATE TRIGGER broken BEFORE UPDATE OF subject ON rooms BEGIN SELECT RAISE(ABORT, 'broken'); END");
    expect(() => core.request('commit', { uid: 'user:w', exp: core.clock.now() + 60_000 }, body)).toThrow('broken');
    core.store.script('DROP TRIGGER broken');
  });
  expect((await api(spaceId, w, 'read', { path: '/new' })).status).toBe(404);
  expect(await at('/doc')).toEqual(['on /doc']);
  // Nor was a seq used up.
  expect((await commit(body)).body).toEqual({ seq: 2, unmoved: [] });
});

it('S-SS-11: a move does not read every room of the space', async () => {
  const { spaceId } = await holding('/doc');
  await withCore(spaceId, (core) => {
    // The plan of the very statement that `follow` runs.
    let sql = '';
    const spy = { ...core.store, exec: ((q: string, ...p: never[]) => ((sql = q), core.store.exec(q, ...p))) as typeof core.store.exec };
    follow(spy, [move('/old', '/new')]);
    const plan = core.store.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, '/old', '/old/', '/old0').toArray().map((r) => r.detail);
    expect(plan.filter((d) => d.includes('rooms'))).toHaveLength(2);
    expect(plan.join()).not.toMatch(/SCAN/);
  });
});

it('S-SS-11: a commit with moves is one delta, and one with only moves is none', async () => {
  const { spaceId, r, comment, commit } = await holding('/doc');
  await comment('/doc');
  const feed = await hello(spaceId, r);
  await feed.settle();
  await commit({ changes: [del('/doc'), put('/new')], moves: [move('/doc', '/new')] });
  expect((await feed.settle()).filter((f) => f.type === 'delta')).toEqual([
    { type: 'delta', seq: 2, changes: [{ path: '/doc', op: 'delete', rev: 2 }, { path: '/new', op: 'put', rev: 2 }] },
  ]);
  await commit({ changes: [], moves: [move('/new', '/doc')] });
  expect(await feed.settle()).toEqual([]);
  expect((await commit({ changes: [put('/x')] })).body).toEqual({ seq: 3 });
});

it('S-SS-11: malformed and ambiguous moves refuse the whole commit', async () => {
  const { spaceId, w, comment, commit, at } = await holding('/doc');
  await comment('/doc');
  const good = move('/doc', '/new');
  const bad: unknown[] = [
    'x',
    [null],
    [{ from: '/doc' }],
    [move('/', '/new')],
    [move('/doc', '/')],
    [move('doc', '/new')],
    [move('/doc', '/new/')],
    [move('/doc', '/doc')],
    [move('/doc', '/doc/in')],
    [move('/doc/in', '/doc')],
    [good, good],
    [good, move('/new', '/newer')],
    [good, move('/doc/in', '/else')],
    [good, move('/else', '/new/in')],
  ];
  for (const moves of bad) expect((await commit({ changes: [del('/doc'), put('/new')], moves })).body, JSON.stringify(moves)).toEqual({ error: 'invalid' });
  for (const body of [{}, { moves: [] }, { changes: [], moves: [] }, { changes: [] }, { changes: 'x', moves: [good] }]) expect((await commit(body as object)).body, JSON.stringify(body)).toEqual({ error: 'invalid' });
  const many = (n: number) => Array.from({ length: n }, (_, i) => move(`/f${i}`, `/t${i}`));
  expect((await commit({ moves: many(MOVES_BOUND + 1) })).body).toEqual({ error: 'boundExceeded' });
  expect((await commit({ moves: many(MOVES_BOUND) })).status).toBe(200);
  // `/doc-2` only starts like `/doc`.
  expect((await commit({ moves: [move('/doc-2', '/else'), good] })).status).toBe(200);
  expect((await api(spaceId, w, 'read', { path: '/doc' })).status).toBe(200);
  expect(await at('/doc')).toEqual(['on /doc']);
});
