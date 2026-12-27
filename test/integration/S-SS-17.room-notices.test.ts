import { hibernate, withCore } from '#host';
import { expect, it } from 'vitest';
import { CEILING, CHANNEL_PART, CLOSE, FRAME, ROOMS_CHANGED, ROOMS_VERSION, helloFrame, type Mark } from '../../src/core/protocol';
import { channel, switchOn } from '../lib/channels';
import { api, connect, hello, mint, setClock } from '../lib/harness';

it('S-SS-17: pointers only to current readers, including after hibernation', async () => {
  const { spaceId, id, owner, w, r, r2, co, x, manage, send, audience, decline, read } = await channel();
  expect((await manage(w, { op: 'grant', to: ['user:r', 'user:co'], right: 'rw' })).status).toBe(200);
  expect((await decline(co, true)).status).toBe(200);
  const [reader, otherTab, denied, declined, legacy, stranger] = await Promise.all([
    hello(spaceId, r, 0, 99), hello(spaceId, r, 0, ROOMS_VERSION), hello(spaceId, r2, 0, ROOMS_VERSION),
    hello(spaceId, co, 0, ROOMS_VERSION), hello(spaceId, owner, 0), hello(spaceId, x, 0, ROOMS_VERSION),
  ]);
  expect(await stranger.next()).toEqual({ type: FRAME.forbidden });
  expect(await stranger.closed).toMatchObject({ code: CLOSE.forbidden.code });
  expect(await reader.settle()).toEqual([{ type: FRAME.access, role: 'reader', seq: 0, rooms: ROOMS_VERSION, channels: Object.values(CHANNEL_PART) }]);
  await Promise.all([otherTab.settle(), denied.settle(), declined.settle()]);
  expect(await legacy.settle()).toEqual([{ type: FRAME.access, role: 'owner', seq: 0 }]);

  await hibernate(spaceId);
  const a = (await send(w, 'root', undefined, 'private text')).body.mark;
  const root = { type: FRAME.room, roomId: id, latest: a, threadRoot: a };
  expect(await reader.settle()).toEqual([root]);
  expect(await otherTab.settle()).toEqual([root]);
  for (const quiet of [denied, declined, legacy]) expect(await quiet.settle()).toEqual([]);

  const re = async (retryKey: string, parent: Mark) => api(spaceId, w, 'roomSend', { roomId: id, retryKey, body: retryKey, re: parent, audienceRevision: await audience() });
  const b = (await re('reply', a)).body.mark;
  const c = (await re('nested', b)).body.mark;
  expect(await reader.settle()).toEqual([b, c].map((latest) => ({ ...root, latest })));
  expect((await re('nested', b)).body.mark).toEqual(c);
  expect((await re('invalid', { ...b, id: 'wrong' })).status).toBe(410);
  expect(await reader.settle()).toEqual([]);

  const remove = () => api(spaceId, owner, 'roomRemove', { roomId: id, mark: c });
  expect((await remove()).status).toBe(200);
  const last = (await read(owner, { after: c })).body.messages[0].mark;
  expect(await reader.settle()).toEqual([{ ...root, latest: last }]);
  expect((await remove()).status).toBe(200);
  expect(await reader.settle()).toEqual([]);
  await otherTab.settle();

  // The change is applied to the stored grant, not the hibernating socket attachment.
  await hibernate(spaceId);
  const anchor = await hello(spaceId, owner, 0, ROOMS_VERSION);
  await anchor.settle();
  expect((await manage(w, { op: 'restrict', uids: ['user:r'], ceiling: CEILING.read })).status).toBe(200);
  expect(await reader.settle()).toEqual([]); // Still has read.
  expect((await manage(w, { op: 'withdraw', from: ['user:r'] })).status).toBe(200);
  for (const tab of [reader, otherTab]) expect(await tab.settle()).toEqual([{ type: FRAME.changed, what: ROOMS_CHANGED }]);
  for (const quiet of [anchor, denied, declined, legacy]) expect(await quiet.settle()).toEqual([]);
  await hibernate(spaceId);
  await send(w, 'after loss');
  expect(await anchor.settle()).toHaveLength(1);
  for (const quiet of [reader, otherTab, denied, declined, legacy]) expect(await quiet.settle()).toEqual([]);
  expect((await read(r)).status).toBe(403);

  const short = await hello(spaceId, await mint('user:owner', { expiresIn: 120 }), 0, ROOMS_VERSION);
  await short.settle();
  await setClock(spaceId, Date.now() + 121_000);
  await send(w, 'after expiry'); // Expiry is enforced even before the scheduler runs.
  expect(await short.closed).toMatchObject({ code: CLOSE.expired.code });
  expect(short.drain()).toEqual([]);
  const file = (await api(spaceId, owner, 'put', { path: '/file', data: 1 })).body;
  for (const socket of [reader, legacy]) expect(await socket.settle()).toEqual([{ type: FRAME.delta, seq: file.seq, changes: [{ path: '/file', op: 'put', rev: file.rev }] }]);
});

it('S-SS-17: a lost final hint is recovered from the head, independently of roots and file resume', async () => {
  const { spaceId, id, owner, w, send, audience, list, read } = await channel();
  const file = await api(spaceId, owner, 'put', { path: '/file', data: 1 });
  const seq = file.body.seq;
  const feed = await hello(spaceId, owner, seq, ROOMS_VERSION);
  await feed.settle();
  const a = (await send(w, 'A')).body.mark;
  const b = (await send(w, 'B')).body.mark;
  await feed.settle();
  const observed = (await read(owner)).body.messages.at(-1).mark;
  expect(observed).toEqual(b);

  const reply = (await api(spaceId, w, 'roomSend', { roomId: id, retryKey: 'answer A', body: 'A reply', re: a, audienceRevision: await audience() })).body.mark;
  await feed.settle(); // Drop the last hint while keeping the socket open.
  const thread = (root: Mark) => api(spaceId, owner, 'readThread', { roomId: id, root, limit: 1 });
  expect((await thread(b)).body.messages).toEqual([]);
  expect((await list(owner)).find((row) => row.id === id)?.head).toEqual(reply);
  expect((await read(owner, { after: observed, limit: 1 })).body.messages.map((m: { mark: Mark }) => m.mark)).toEqual([reply]);
  expect((await thread(a)).body.messages[0].mark).toEqual(reply);

  feed.close();
  const newer = (await api(spaceId, owner, 'put', { path: '/other', data: 2 })).body;
  const resumed = await hello(spaceId, owner, seq, ROOMS_VERSION);
  expect(await resumed.settle()).toEqual([
    { type: FRAME.access, role: 'owner', seq: newer.seq, rooms: ROOMS_VERSION, channels: Object.values(CHANNEL_PART) },
    { type: FRAME.delta, seq: newer.seq, changes: [{ path: '/other', op: 'put', rev: newer.rev }] },
  ]);
  expect((await read(owner, { after: observed })).body.messages[0].mark).toEqual(reply);
  expect(await resumed.settle()).toEqual([]);
});

it('S-SS-17: event switch, archive and protocol negotiation leave comments independent', async () => {
  const { spaceId, id, owner, w, r, manage, send, decline } = await channel();
  expect((await api(spaceId, owner, 'put', { path: '/doc', data: 1 })).status).toBe(200);
  for (const rooms of [0, 1.5, '1']) {
    const old = await connect(spaceId);
    old.send(JSON.stringify({ ...JSON.parse(helloFrame(owner)), rooms }));
    old.awaitingHello = true;
    expect(await old.settle()).toEqual([{ type: FRAME.access, role: 'owner', seq: 1 }, expect.objectContaining({ type: FRAME.snapshot })]);
    old.close();
  }
  expect((await manage(w, { op: 'grant', to: ['user:r'], right: 'r' })).status).toBe(200);
  await switchOn(spaceId, CHANNEL_PART.read, CHANNEL_PART.send);
  const feed = await hello(spaceId, owner, 1, ROOMS_VERSION);
  const reader = await hello(spaceId, r, 1, ROOMS_VERSION);
  expect(await feed.settle()).toEqual([{ type: FRAME.access, role: 'owner', seq: 1, rooms: ROOMS_VERSION, channels: ['read', 'send'] }]);
  await reader.settle();
  const posted = await send(w, 'silent');
  expect(posted.status).toBe(200);
  expect(await feed.settle()).toEqual([]);
  expect((await decline(r, true)).status).toBe(200);
  expect(await reader.settle()).toEqual([{ type: FRAME.changed, what: ROOMS_CHANGED }]);

  await switchOn(spaceId, CHANNEL_PART.event);
  expect((await manage(w, { op: 'archive' })).status).toBe(200);
  expect(await feed.settle()).toEqual([{ type: FRAME.changed, what: ROOMS_CHANGED }]);
  expect((await api(spaceId, w, 'roomRemove', { roomId: id, mark: posted.body.mark })).status).toBe(200);
  expect(await feed.settle()).toEqual([]);
  await switchOn(spaceId);
  const comments = await hello(spaceId, r, 1, ROOMS_VERSION);
  expect(await comments.settle()).toEqual([{ type: FRAME.access, role: 'reader', seq: 1, rooms: ROOMS_VERSION }]);
  const comment = (await api(spaceId, r, 'roomSend', { subject: '/doc', retryKey: 'c', body: 'comment' })).body;
  for (const tab of [feed, reader, comments]) expect(await tab.settle()).toEqual([{ type: FRAME.room, roomId: comment.roomId, latest: comment.mark }]);

  await withCore(spaceId, (core) => {
    core.store.script("CREATE TRIGGER broken BEFORE UPDATE OF head ON rooms BEGIN SELECT RAISE(ABORT, 'broken'); END");
    expect(() => core.request('roomRemove', { uid: 'user:owner', exp: core.clock.now() + 60_000 }, { roomId: comment.roomId, mark: comment.mark })).toThrow('broken');
    core.store.script('DROP TRIGGER broken');
  });
  expect(await feed.settle()).toEqual([]);
});
