import { hibernate, withCore } from '#host';
import { expect, it } from 'vitest';
import { publishRoom } from '../../src/core/feed';
import type { Ports } from '../../src/core/ports';
import { CEILING, CHANNEL_PART, CLOSE, FRAME, ROOMS_CHANGED, ROOMS_VERSION, helloFrame, ok, type Mark } from '../../src/core/protocol';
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

it('S-SS-17: an edit and a reaction point to their thread, once, and only when stored', async () => {
  const { spaceId, id, owner, w, r2, manage, audience, read } = await channel();
  expect((await manage(w, { op: 'grant', to: ['user:owner'], right: 'rw' })).status).toBe(200);
  const audienceRevision = await audience();
  const post = async (retryKey: string, re?: Mark) => (await api(spaceId, w, 'roomSend', { roomId: id, audienceRevision, retryKey, body: retryKey, ...(re ? { re } : {}) })).body.mark as Mark;
  const event = (token: string, retryKey: string, target: Mark, what: object) => api(spaceId, token, 'roomEvent', { roomId: id, audienceRevision, retryKey, target, event: what });
  const root = await post('root');
  const reply = await post('reply', root);
  const [reader, denied, legacy] = await Promise.all([hello(spaceId, owner, 0, ROOMS_VERSION), hello(spaceId, r2, 0, ROOMS_VERSION), hello(spaceId, owner, 0)]);
  await Promise.all([reader, denied, legacy].map((s) => s.settle()));
  await hibernate(spaceId);

  const edit = { kind: 'edit', expected: reply, body: 'secret edit', originalKey: 'reply' };
  const like = (present: boolean) => ({ kind: 'reaction', name: 'like', present });
  const stored = [
    await event(w, 'e1', reply, edit), // About a reply: the notice names the root, not the target.
    await event(owner, 'e2', root, like(true)),
    await event(owner, 'e3', root, like(false)),
  ];
  expect(stored.map((s) => s.status)).toEqual([200, 200, 200]);
  expect(await reader.settle()).toEqual(stored.map((s) => ({ type: FRAME.room, roomId: id, latest: s.body.mark, threadRoot: root })));

  expect((await event(w, 'e1', reply, edit)).body).toEqual(stored[0].body); // A retry.
  expect((await event(w, 'late', reply, edit)).status).toBe(409); // The revision has been replaced.
  expect((await event(r2, 'foreign', root, like(true))).status).toBe(403);
  expect(await reader.settle()).toEqual([]);

  // Erasing the message and its edit is announced once.
  expect((await api(spaceId, w, 'roomRemove', { roomId: id, mark: reply })).status).toBe(200);
  const last = (await read(owner, { after: stored[2].body.mark })).body.messages[0].mark;
  expect(await reader.settle()).toEqual([{ type: FRAME.room, roomId: id, latest: last, threadRoot: root }]);
  expect((await event(w, 'gone', reply, like(true))).status).toBe(410);
  for (const quiet of [reader, denied, legacy]) expect(await quiet.settle()).toEqual([]);
});

it('S-SS-17: every way to lose a room tells the sockets of who lost it, and only those that asked', async () => {
  const { spaceId, owner, w, r, r2, co, manage, send, role, unshare } = await channel();
  expect((await manage(w, { op: 'grant', to: 'everyone', right: 'r' })).status).toBe(200);
  expect((await manage(w, { op: 'grant', to: ['user:r2'], right: 'r' })).status).toBe(200);
  const [lost, named, anchor, other] = await Promise.all([r, r2, owner, co].map((token) => hello(spaceId, token, 0, ROOMS_VERSION)));
  const legacy = await hello(spaceId, r, 0);
  const all = [lost, named, anchor, other, legacy];
  await Promise.all(all.map((s) => s.settle()));
  const told = async (...who: typeof all) => {
    for (const s of all) expect(await s.settle()).toEqual(who.includes(s) ? [{ type: FRAME.changed, what: ROOMS_CHANGED }] : []);
  };

  expect((await manage(owner, { op: 'restrict', uids: ['user:r'], ceiling: CEILING.none })).status).toBe(200);
  await told(lost);
  await send(w, 'restricted');
  for (const s of [lost, legacy]) expect(await s.settle()).toEqual([]);
  for (const s of [named, anchor, other]) expect(await s.settle()).toHaveLength(1);

  expect((await manage(owner, { op: 'unrestrict', uids: ['user:r'] })).status).toBe(200);
  await told();
  expect((await manage(w, { op: 'withdraw', from: 'everyone' })).status).toBe(200);
  await told(lost, other); // `named` still has a grant of their own.

  // Who changes role or leaves the space loses the socket itself, as without rooms.
  expect((await role('r2', 'writer')).status).toBe(200);
  expect(await named.next()).toEqual({ type: FRAME.access, role: 'writer', seq: 0 });
  expect(await named.closed).toMatchObject({ code: CLOSE.access.code });
  expect((await unshare('r')).status).toBe(200);
  for (const s of [lost, legacy]) {
    expect(await s.next()).toEqual({ type: FRAME.revoked });
    expect(await s.closed).toMatchObject({ code: CLOSE.revoked.code });
  }
  await send(w, 'after');
  expect(await anchor.settle()).toHaveLength(1);
  expect(await other.settle()).toEqual([]);
  for (const s of [lost, named, legacy]) expect(s.drain()).toEqual([]);
});

it.each(['contact', 'proposal'])('S-SS-17: a space marked %s has no channel notices, not even of a removal', async (purpose) => {
  const { spaceId, id, owner, w, send } = await channel();
  const { mark } = (await send(w, 'before')).body;
  const feed = await hello(spaceId, w, 0, ROOMS_VERSION);
  await feed.settle();
  // As S-SS-15 does it: no invitation service runs here.
  await withCore(spaceId, ({ store }) => void store.exec('UPDATE space SET purpose = ?', purpose).toArray());
  expect((await api(spaceId, owner, 'roomRemove', { roomId: id, mark })).status).toBe(403);
  await withCore(spaceId, (core) => {
    publishRoom((core as unknown as { ports: Ports }).ports, { ...ok(), notice: { roomId: id, latest: mark } }, core.channels);
  });
  expect(await feed.settle()).toEqual([]);
});

it('S-SS-17: a channel notice goes with the read switch; archive and negotiation leave comments independent', async () => {
  const { spaceId, id, owner, w, r, co, manage, send, audience, decline } = await channel();
  expect((await api(spaceId, owner, 'put', { path: '/doc', data: 1 })).status).toBe(200);
  for (const rooms of [0, 1.5, '1']) {
    const old = await connect(spaceId);
    old.send(JSON.stringify({ ...JSON.parse(helloFrame(owner)), rooms }));
    old.awaitingHello = true;
    expect(await old.settle()).toEqual([{ type: FRAME.access, role: 'owner', seq: 1 }, expect.objectContaining({ type: FRAME.snapshot })]);
    old.close();
  }
  expect((await manage(w, { op: 'grant', to: ['user:r'], right: 'r' })).status).toBe(200);
  const audienceRevision = await audience(); // Not to be had once `read` is off.
  await switchOn(spaceId, CHANNEL_PART.send, CHANNEL_PART.event);
  const feed = await hello(spaceId, owner, 1, ROOMS_VERSION);
  const reader = await hello(spaceId, r, 1, ROOMS_VERSION);
  expect(await feed.settle()).toEqual([{ type: FRAME.access, role: 'owner', seq: 1, rooms: ROOMS_VERSION, channels: ['send', 'event'] }]);
  await reader.settle();
  const posted = await send(w, 'silent', audienceRevision);
  expect(posted.status).toBe(200);
  expect(await feed.settle()).toEqual([]);
  // Edits switched off keep no message from being live.
  await switchOn(spaceId, CHANNEL_PART.read, CHANNEL_PART.send);
  const live = (await send(w, 'live')).body.mark;
  for (const tab of [feed, reader]) expect(await tab.settle()).toEqual([{ type: FRAME.room, roomId: id, latest: live, threadRoot: live }]);
  expect((await decline(r, true)).status).toBe(200);
  expect(await reader.settle()).toEqual([{ type: FRAME.changed, what: ROOMS_CHANGED }]);

  // Archiving ends the notices and takes no right away. Losing that right later is still told.
  expect((await manage(w, { op: 'grant', to: ['user:co'], right: 'r' })).status).toBe(200);
  const later = await hello(spaceId, co, 1, ROOMS_VERSION);
  await later.settle();
  expect((await manage(w, { op: 'archive' })).status).toBe(200);
  for (const tab of [feed, later]) expect(await tab.settle()).toEqual([]);
  expect((await manage(w, { op: 'withdraw', from: ['user:co'] })).status).toBe(200);
  expect(await later.settle()).toEqual([{ type: FRAME.changed, what: ROOMS_CHANGED }]);
  later.close();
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
