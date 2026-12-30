// S-SS-10 — removing a comment, what comments may take up, and who may comment (MAILBOXES_SPEC
// R-MB-10, R-MB-12, R-MB-39; gates G-MB-4, G-MB-21, G-MB-24 and this part of G-MB-2, G-MB-3 and
// G-MB-7).
import { expect, it } from 'vitest';
import { MAX_MESSAGE_BYTES, RATE_WINDOW_MS, ROOM_LIMITS, type RoomLimits, type RoomMessage } from '../../src/core/protocol';
import { api, mint, newPrivateSpace, newSpace, setClock } from '../lib/harness';
import { withCore } from '#host';

const DOC = '/doc';

/** A shared space with documents, a co-owner, a writer and two readers. */
async function commented(limits: Partial<RoomLimits> = {}) {
  const s = await newSpace('co', 'w', 'r', 'r2');
  for (const [name, role] of [['co', 'owner'], ['w', 'writer'], ['r', 'reader'], ['r2', 'reader']]) await api(s.spaceId, s.owner, 'setRole', { uid: `user:${name}`, role });
  await api(s.spaceId, s.owner, 'commit', { changes: [DOC, '/d1', '/d2', '/d3'].map((path) => ({ op: 'put', path, data: 1 })) });
  await withCore(s.spaceId, (core) => {
    core.limits = { ...ROOM_LIMITS, senderRate: 1000, ...limits };
  });
  const send = (token: string, retryKey: string, subject = DOC, body = retryKey) => api(s.spaceId, token, 'roomSend', { subject, retryKey, body });
  const remove = (token: string, sent: { body: any }, retryKey?: string) => api(s.spaceId, token, 'roomRemove', { roomId: sent.body.roomId, mark: sent.body.mark, retryKey });
  const info = async (token: string, subject = DOC) => (await api(s.spaceId, token, 'roomInfo', { subject })).body.room;
  const read = async (token: string, more: object = {}) => (await api(s.spaceId, token, 'roomRead', { roomId: (await info(token)).id, ...more })).body.messages as RoomMessage[];
  return { ...s, send, remove, info, read };
}

/** The stored counts, and the same counts taken from the messages themselves. */
const counts = (spaceId: string) =>
  withCore(spaceId, ({ store }) => {
    const LIVE = "kind = 'message' AND removed = 0";
    const BYTES = 'COALESCE(SUM(LENGTH(CAST(payload AS BLOB))), 0) AS bytes';
    const all = (sql: string) => store.exec(sql).toArray();
    return {
      kept: {
        space: all('SELECT messages, bytes FROM room_space'),
        senders: all('SELECT sender, messages, bytes, total FROM room_senders WHERE total > 0 ORDER BY sender'),
        perRoom: all('SELECT room_id, sender, messages FROM room_sender_messages WHERE messages > 0 ORDER BY room_id, sender'),
        rooms: all('SELECT id, messages FROM rooms ORDER BY id'),
      },
      counted: {
        space: all(`SELECT COUNT(*) AS messages, ${BYTES} FROM room_messages WHERE ${LIVE}`),
        senders: all(`SELECT sender, SUM(removed = 0) AS messages, ${BYTES}, COUNT(*) AS total FROM room_messages WHERE kind = 'message' GROUP BY sender ORDER BY sender`),
        perRoom: all(`SELECT room_id, sender, COUNT(*) AS messages FROM room_messages WHERE ${LIVE} GROUP BY room_id, sender ORDER BY room_id, sender`),
        rooms: all(`SELECT id, (SELECT COUNT(*) FROM room_messages WHERE room_id = rooms.id AND ${LIVE}) AS messages FROM rooms ORDER BY id`),
      },
    };
  });
const countsAgree = async (spaceId: string) => {
  const { kept, counted } = await counts(spaceId);
  expect(kept).toEqual(counted);
};

it('S-SS-10: a reader who is past a removed comment learns of it, and it makes nothing unread (G-MB-21)', async () => {
  const { owner, r, w, send, remove, info, read } = await commented();
  const sent = [];
  for (let i = 1; i <= 5; i++) sent.push(await send(r, `m${i}`));
  expect((await info(w)).unreadHead).toEqual(sent[4].body.mark);

  const removed = await remove(r, sent[2], 'm3');
  expect([removed.status, removed.body]).toEqual([200, {}]);
  expect(await read(w, { after: sent[4].body.mark })).toEqual([{ mark: { position: 6, id: expect.any(String) }, sender: 'user:r', ts: expect.any(Number), kind: 'removed', body: 'Message removed', re: sent[2].body.mark }]);
  expect((await info(w)).unreadHead).toEqual(sent[4].body.mark);
  expect((await info(w)).last.position).toBe(6);

  // The place stays: same mark, sender and time, and no content.
  const third = (await read(w))[2];
  expect(third).toEqual({ mark: sent[2].body.mark, sender: 'user:r', ts: expect.any(Number), kind: 'message', body: '', removed: true });

  // Removing the newest one moves the unread mark back.
  await remove(owner, sent[4]);
  expect((await info(w)).unreadHead).toEqual(sent[3].body.mark);
  // Again: nothing happens, and nothing more is announced.
  expect((await remove(owner, sent[4])).status).toBe(200);
  expect((await info(w)).last.position).toBe(7);
  // The announcement says who removed it, not who wrote it.
  expect((await read(w, { after: { position: 6, id: (await read(w))[5].mark.id } }))[0].sender).toBe('user:owner');
});

it('S-SS-10: only the sender with the right key, or the anchor owner without one, removes a comment (G-MB-7)', async () => {
  const { spaceId, owner, co, w, r, send, remove, read } = await commented();
  const first = await send(r, 'app-one/k'); // started the room
  const theirs = await send(w, 'app-one/k');
  const own = await send(owner, 'app-two/k');

  // Not the room's first commenter, not a co-owner, not another reader.
  for (const token of [r, co]) expect((await remove(token, theirs)).status).toBe(403);
  // With a key: the caller's own message under exactly that key, whatever else they may do.
  expect((await remove(owner, theirs, 'app-one/k')).status).toBe(403);
  expect((await remove(owner, own, 'app-one/k')).status).toBe(403);
  expect((await remove(r, first, 'app-one/')).status).toBe(403);
  // A key that cannot be one is refused, not ignored.
  for (const retryKey of ['', null, 7]) expect((await api(spaceId, owner, 'roomRemove', { roomId: theirs.body.roomId, mark: theirs.body.mark, retryKey })).status).toBe(400);
  expect((await read(w)).filter((m) => m.removed)).toEqual([]);

  expect((await remove(owner, own, 'app-two/k')).status).toBe(200);
  expect((await remove(owner, theirs)).status).toBe(200);
  expect((await remove(r, first)).status).toBe(200);
  // Being removed already gives nobody the right to have asked.
  expect((await remove(r, first, 'app-two/k')).status).toBe(403);
  expect((await remove(co, first)).status).toBe(403);
  const messages = await read(w);
  expect(messages.map((m) => m.kind)).toEqual(['message', 'message', 'message', 'removed', 'removed', 'removed']);
  // The service's own messages are not anyone's to remove, the anchor owner's included.
  expect((await remove(owner, { body: { roomId: first.body.roomId, mark: messages[3].mark } })).status).toBe(400);
  await countsAgree(spaceId);
});

it('S-SS-10: a removal under a mark that names nothing is gone, and leaves what has its position (G-MB-3)', async () => {
  const { owner, r, send, remove, read } = await commented();
  const sent = await send(r, 'a');
  const elsewhere = (await send(r, 'b', '/d1')).body.mark;
  for (const mark of [{ position: 1, id: 'from-before-the-restore' }, { position: 2, id: sent.body.mark.id }, elsewhere]) {
    const stale = await remove(owner, { body: { roomId: sent.body.roomId, mark } });
    expect([stale.status, stale.body]).toEqual([410, { error: 'gone', first: sent.body.mark, last: sent.body.mark }]);
  }
  expect((await read(r))[0].body).toBe('a');
});

it('S-SS-10: a removal that fails halfway changes nothing', async () => {
  const { spaceId, r, send, remove, read } = await commented();
  const { roomId, mark } = (await send(r, 'a')).body;
  await withCore(spaceId, (core) => {
    // The content is erased, and then the announcement cannot be stored.
    core.store.script("CREATE TRIGGER broken BEFORE INSERT ON room_messages BEGIN SELECT RAISE(ABORT, 'broken'); END");
    expect(() => core.request('roomRemove', { uid: 'user:r', exp: core.clock.now() + 60_000 }, { roomId, mark })).toThrow('broken');
    core.store.script('DROP TRIGGER broken');
  });
  expect((await read(r)).map((m) => m.body)).toEqual(['a']);
  await countsAgree(spaceId);
  expect((await remove(r, { body: { roomId, mark } })).status).toBe(200);
});

it('S-SS-10: nothing of a removed comment is left in any table', async () => {
  const { spaceId, r, w, send, remove } = await commented();
  const secret = `secret-${crypto.randomUUID()}`;
  const sent = await api(spaceId, r, 'roomSend', { subject: DOC, retryKey: 'k', body: secret, loci: [`object:${secret}`] });
  await send(w, 'other');
  const holding = () =>
    withCore(spaceId, ({ store }) =>
      store
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'")
        .toArray()
        .filter(({ name }) => JSON.stringify(store.exec(`SELECT * FROM "${name}"`).toArray()).includes(secret))
        .map(({ name }) => name),
    );
  expect(await holding()).toEqual(['room_messages']);
  await remove(r, sent, 'k');
  expect(await holding()).toEqual([]);
});

it('S-SS-10: a retry is answered when the room is full, the comment was removed and comments are off (G-MB-2)', async () => {
  const { spaceId, owner, r, w, send, remove } = await commented({ roomMessages: 2 });
  const kept = await send(r, 'kept');
  const erased = await send(r, 'erased');
  expect((await send(w, 'new')).body).toEqual({ error: 'quotaExceeded', limit: 'roomMessages' });
  expect((await send(r, 'kept')).text).toBe(kept.text);

  await remove(r, erased, 'erased');
  await api(spaceId, owner, 'setCommentPolicy', { who: 'nobody' });
  expect((await send(r, 'kept')).text).toBe(kept.text);
  expect((await send(r, 'erased')).body).toEqual({ ...erased.body, removed: true });
  // Nothing is compared with a removed message, so nothing invites posting it again.
  expect((await send(r, 'erased', DOC, 'other words')).body).toEqual({ ...erased.body, removed: true });
});

it('S-SS-10: one member at a limit stops nobody else, in one document or across many (G-MB-4)', async () => {
  const { spaceId, owner, r, r2, send, remove, info } = await commented({ senderRoomMessages: 3, senderMessages: 5, senderRooms: 3 });
  // One document, until refused.
  const sent = [];
  for (let i = 0; i < 3; i++) sent.push(await send(r, `a${i}`));
  const full = await send(r, 'a3');
  expect([full.status, full.body]).toEqual([429, { error: 'quotaExceeded', limit: 'senderRoomMessages' }]);
  expect((await send(r2, 'b')).status).toBe(200);
  // Across many.
  expect((await send(r, 'c1', '/d1')).status).toBe(200);
  expect((await send(r, 'c2', '/d2')).status).toBe(200);
  expect((await send(r, 'c3', '/d2')).body.limit).toBe('senderMessages');
  for (const subject of [DOC, '/d1', '/d2', '/d3']) expect((await send(r2, `d${subject}`, subject)).status, subject).toBe(200);
  expect((await api(spaceId, owner, 'put', { path: DOC, data: 2 })).status).toBe(200);

  // Removing makes room, whoever removes. The refused send works with the key it had.
  await remove(owner, sent[0]);
  expect((await send(r, 'a3')).status).toBe(200);
  expect((await info(r2)).last.position).toBe(7);
  await countsAgree(spaceId);
});

it('S-SS-10: rooms started count while they hold a comment; everything ever sent always counts (G-MB-4)', async () => {
  const { spaceId, r, r2, send, remove } = await commented({ senderRooms: 2, senderTotal: 4 });
  const one = await send(r, 'k1', '/d1');
  await send(r, 'k2', '/d2');
  expect((await send(r, 'k3', '/d3')).body).toEqual({ error: 'quotaExceeded', limit: 'senderRooms' });
  // Another's room is not one they started.
  expect((await send(r2, 'x', DOC)).status).toBe(200);
  expect((await send(r, 'k4', DOC)).status).toBe(200);
  await remove(r, one, 'k1');
  const three = await send(r, 'k3', '/d3');
  expect(three.status).toBe(200);
  // Four stored, one of them removed: it still counts toward this one limit.
  await remove(r, three, 'k3');
  expect((await send(r, 'k5', '/d3')).body).toEqual({ error: 'quotaExceeded', limit: 'senderTotal' });
  await countsAgree(spaceId);
});

it('S-SS-10: removing and commenting again is no way past the limit on rooms (G-MB-4)', async () => {
  const { spaceId, r, r2, send, remove } = await commented({ senderRooms: 2 });
  const documents = [DOC, '/d1', '/d2', '/d3'];
  for (const d of documents) await remove(r, await send(r, `first${d}`, d));
  const again = [];
  for (const d of documents) again.push((await send(r, `again${d}`, d)).status);
  expect(again).toEqual([200, 200, 429, 429]);
  // The emptied rooms are open to everyone else.
  expect((await send(r2, 'x', '/d3')).status).toBe(200);
  await countsAgree(spaceId);
});

it('S-SS-10: limits on size count what is stored now, for a member and for the space (G-MB-4)', async () => {
  // In UTF-8 bytes: `é` is two.
  const size = (body: string) => new TextEncoder().encode(JSON.stringify({ body })).length;
  const { spaceId, r, r2, send, remove } = await commented({ senderBytes: size('é'.repeat(100)), spaceBytes: size('é'.repeat(100)) + size('yy') });
  expect((await send(r, 'too large', DOC, 'é'.repeat(101))).body.limit).toBe('senderBytes');
  const large = await send(r, 'large', DOC, 'é'.repeat(100));
  expect(large.status).toBe(200);
  expect((await send(r, 'more', DOC, 'y')).body.limit).toBe('senderBytes');
  expect((await send(r2, 'fits', DOC, 'yy')).status).toBe(200);
  expect((await send(r2, 'over', DOC, 'y')).body.limit).toBe('spaceBytes');
  await remove(r, large, 'large');
  expect((await send(r2, 'over', DOC, 'y')).status).toBe(200);
  await countsAgree(spaceId);
});

it('S-SS-10: a space full of comments still allows removals, membership changes, files and retries (G-MB-4)', async () => {
  const { spaceId, owner, w, r, r2, send, remove, read } = await commented({ spaceMessages: 3 });
  const sent = await send(r, 'a');
  await send(w, 'b');
  await send(r2, 'c');
  for (const token of [r, w, owner]) expect((await send(token, 'd')).body).toEqual({ error: 'quotaExceeded', limit: 'spaceMessages' });
  expect((await send(r, 'a')).text).toBe(sent.text);
  expect((await api(spaceId, owner, 'put', { path: '/new', data: 1 })).status).toBe(200);
  expect((await api(spaceId, owner, 'unshare', { uid: 'user:r2' })).status).toBe(200);
  expect((await api(spaceId, owner, 'setCommentPolicy', { who: 'writers' })).status).toBe(200);
  expect((await remove(owner, sent)).status).toBe(200);
  expect(await read(w)).toHaveLength(4);
  // The removal's own announcement did not take the place it freed.
  expect((await send(w, 'd')).status).toBe(200);
  await countsAgree(spaceId);
});

it('S-SS-10: of two reasons to refuse a comment, the answer is always the first', async () => {
  const { spaceId, owner, co, w, r, r2, send } = await commented({ spaceMessages: 1 });
  const post = (token: string, more: object) => api(spaceId, token, 'roomSend', { subject: DOC, retryKey: 'new', body: 'new', ...more });
  await send(r, 'a');
  const stale = { position: 9, id: 'x' };
  expect((await post(r, { re: stale })).body.error).toBe('gone'); // and full
  expect((await post(r, { subject: '/nothing' })).body.error).toBe('notFound'); // and full
  await api(spaceId, owner, 'setCommentPolicy', { who: 'nobody' });
  expect((await post(r, { subject: '/nothing' })).body.error).toBe('commentsOff');
  expect((await post(r, { re: stale })).body.error).toBe('commentsOff');

  const alone = await newPrivateSpace();
  await api(alone.spaceId, alone.owner, 'setCommentPolicy', { who: 'nobody' });
  expect((await api(alone.spaceId, alone.owner, 'roomSend', { subject: '/nothing', retryKey: 'k', body: 'x' })).body.error).toBe('notShared');
  // Who may set the policy comes before what they ask for.
  for (const token of [co, w, r2]) expect((await api(spaceId, token, 'setCommentPolicy', { who: 'everyone' })).status).toBe(403);
});

it('S-SS-10: a room at its own limit still allows removals, and then a new comment', async () => {
  const { r, w, send, remove } = await commented({ roomMessages: 2 });
  const sent = await send(r, 'a');
  await send(r, 'b');
  expect((await send(w, 'c')).body.limit).toBe('roomMessages');
  expect((await remove(r, sent, 'a')).status).toBe(200);
  expect((await send(w, 'c')).status).toBe(200);
});

it('S-SS-10: one member’s sends are bounded in time, retries included', async () => {
  const { spaceId, r2, send } = await commented({ senderRate: 3 });
  const start = Date.now();
  // Minted a while ago, or the clock that is set back below would find it to be from the future.
  const r = await mint('user:r', { expiresIn: 480, claims: { iat: Math.floor(start / 1000) - 90 } });
  await setClock(spaceId, start);
  for (const key of ['a', 'a', 'b']) expect((await send(r, key)).status).toBe(200);
  await setClock(spaceId, start + 10_500);
  for (const key of ['a', 'c']) {
    const wait = await send(r, key);
    expect([wait.status, wait.body]).toEqual([429, { error: 'quotaExceeded', limit: 'senderRate', retryAfter: 50 }]);
  }
  expect((await send(r2, 'a')).status).toBe(200);
  await setClock(spaceId, start + RATE_WINDOW_MS);
  expect((await send(r, 'c')).status).toBe(200);
  // The window does not start again with each send, so someone who writes steadily is never held up.
  for (let i = 1; i <= 6; i++) {
    await setClock(spaceId, start + (2 + i / 2) * RATE_WINDOW_MS);
    expect((await send(r, `steady${i}`)).status).toBe(200);
  }
  // A clock set back does not lock anyone out until it catches up.
  await setClock(spaceId, start - RATE_WINDOW_MS);
  for (const key of ['d', 'e', 'f']) expect((await send(r, key)).status).toBe(200);
});

it('S-SS-10: the anchor owner alone decides who may comment, at once and everywhere (G-MB-24)', async () => {
  const { spaceId, owner, co, w, r, send, remove, read } = await commented();
  const sent = await send(r, 'before');
  const set = (token: string, who: unknown) => api(spaceId, token, 'setCommentPolicy', { who });
  const policy = async (token: string) => (await api(spaceId, token, 'commentPolicy')).body;
  expect(await policy(r)).toEqual({ who: 'members', mayComment: true, mayManage: false });
  // A co-owner's role is `owner` too, and is not enough.
  for (const token of [co, w, r]) expect((await set(token, 'nobody')).status).toBe(403);
  for (const who of ['everyone', undefined, 'toString']) expect((await set(owner, who)).status).toBe(400);

  expect((await set(owner, 'writers')).status).toBe(200);
  expect(await policy(r)).toEqual({ who: 'writers', mayComment: false, mayManage: false });
  expect(await policy(co)).toEqual({ who: 'writers', mayComment: true, mayManage: false });
  expect((await send(w, 'w1')).status).toBe(200);
  // On a document with comments, and on one without.
  for (const subject of [DOC, '/d1']) {
    const refused = await send(r, `r${subject}`, subject);
    expect([refused.status, refused.body]).toEqual([403, { error: 'commentsOff', who: 'writers' }]);
  }

  await set(owner, 'nobody');
  expect(await policy(owner)).toEqual({ who: 'nobody', mayComment: false, mayManage: true });
  for (const [token, subject] of [[owner, DOC], [owner, '/d1'], [w, DOC]]) expect((await send(token, `n${subject}`, subject)).body).toEqual({ error: 'commentsOff', who: 'nobody' });
  // Reading and removing go on.
  expect((await read(r)).map((m) => m.body)).toEqual(['before', 'w1']);
  expect((await remove(r, sent, 'before')).status).toBe(200);
  await set(owner, 'members');
  expect((await send(r, 'after')).status).toBe(200);
});

it('S-SS-10: the limits a member meets leave every other member room', () => {
  // The relations the design rests on, whatever the numbers become.
  expect(ROOM_LIMITS.senderRoomMessages * 5).toBeLessThanOrEqual(ROOM_LIMITS.roomMessages);
  expect(ROOM_LIMITS.senderMessages * 5).toBeLessThanOrEqual(ROOM_LIMITS.spaceMessages);
  expect(ROOM_LIMITS.senderBytes * 5).toBeLessThanOrEqual(ROOM_LIMITS.spaceBytes);
  expect(ROOM_LIMITS.senderTotal).toBeGreaterThanOrEqual(ROOM_LIMITS.senderMessages);
  expect(MAX_MESSAGE_BYTES).toBeLessThan(ROOM_LIMITS.senderBytes);
});
