// S-SS-9 — comments on a document (MAILBOXES_SPEC §4–§6; gates G-MB-1, G-MB-2, G-MB-7, G-MB-26 and
// the service's part of G-MB-3): contiguous positions, one durable result for each retry key, one
// room for each document, and no silent gap for a reader.
import { expect, it } from 'vitest';
import { MAX_LOCI, MAX_LOCUS_LENGTH, MAX_MESSAGE_BYTES, PAYLOAD_FORMS, PAYLOAD_FORM, ROOM_READ_LIMIT, type Mark, type RoomMessage } from '../../src/core/protocol';
import { api, hello, mint, newSpace, newSpaceId, setClock } from '../lib/harness';
import { withCore } from '#host';

const DOC = '/boards/plan';

/** A shared space with a document, a writer and a reader. */
async function commented() {
  const s = await newSpace('w', 'r');
  await api(s.spaceId, s.owner, 'setRole', { uid: 'user:w', role: 'writer' });
  await api(s.spaceId, s.owner, 'setRole', { uid: 'user:r', role: 'reader' });
  await api(s.spaceId, s.owner, 'put', { path: `${DOC}/board.md`, data: 'board' });
  const send = (token: string, retryKey: string, body: string, more: object = {}) => api(s.spaceId, token, 'roomSend', { subject: DOC, retryKey, body, ...more });
  const read = async (token: string, more: object = {}) => {
    const { room } = (await api(s.spaceId, token, 'roomInfo', { subject: DOC })).body;
    return (await api(s.spaceId, token, 'roomRead', { roomId: room.id, ...more })).body as { messages: RoomMessage[]; more: boolean };
  };
  return { ...s, send, read };
}

const count = (spaceId: string, table: 'rooms' | 'room_messages') => withCore(spaceId, (core) => core.store.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n);

it('S-SS-9: 50 concurrent comments from three members take positions 1 to 50, in one room (G-MB-1, G-MB-7)', async () => {
  const { spaceId, owner, w, r, send, read } = await commented();
  const tokens = [owner, w, r];
  const receipts = await Promise.all(Array.from({ length: 50 }, (_, i) => send(tokens[i % 3], `k${i}`, `comment ${i}`)));
  expect(receipts.map((x) => x.status)).toEqual(Array(50).fill(200));
  expect(receipts.map((x) => x.body.mark.position).sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  expect(new Set(receipts.map((x) => x.body.mark.id)).size).toBe(50);
  expect(new Set(receipts.map((x) => x.body.roomId)).size).toBe(1);
  expect(await count(spaceId, 'rooms')).toBe(1);

  const { messages, more } = await read(r);
  expect(more).toBe(false);
  expect(messages.map((m) => m.mark.position)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
  // Each receipt names the message it is the receipt of.
  for (const [i, x] of receipts.entries()) expect(messages[x.body.mark.position - 1]).toMatchObject({ mark: x.body.mark, body: `comment ${i}`, kind: 'message' });
});

it('S-SS-9: a retry gets the first receipt, however late and whatever became of the document (G-MB-2)', async () => {
  const { spaceId, owner, r, send } = await commented();
  const loci = ['object:a', 'object:b'];
  const first = await send(r, 'k', 'remove these?', { loci });
  expect(first.status).toBe(200);
  const now = Date.now();

  expect((await send(r, 'k', 'remove these?', { loci })).text).toBe(first.text);
  // An absent field and an empty one are the same content; a different document path is no difference.
  expect((await send(r, 'k', 'remove these?', { loci, re: null })).text).toBe(first.text);
  expect((await api(spaceId, r, 'roomSend', { subject: '/renamed', retryKey: 'k', body: 'remove these?', loci })).text).toBe(first.text);

  // Any difference in what was sent is a conflict, and stores nothing.
  for (const [body, more] of [['remove those?', { loci }], ['remove these?', {}], ['remove these?', { loci: [...loci].reverse() }], ['remove these?', { loci, re: first.body.mark }]] as const) {
    const changed = await send(r, 'k', body, more);
    expect([changed.status, changed.body]).toEqual([409, { error: 'conflict' }]);
  }
  expect(await count(spaceId, 'room_messages')).toBe(1);

  await api(spaceId, owner, 'delete', { path: `${DOC}/board.md` });
  // The key is the sender's: another member's same key is another message, here a first comment on
  // a document that is gone but has comments.
  expect((await send(owner, 'k', 'mine')).body.mark.position).toBe(2);

  // Thirty days on; a fresh token, as the caller would have.
  await setClock(spaceId, now + 30 * 86_400_000);
  const later = await mint('user:r', { expiresIn: 31 * 86_400 });
  expect((await send(later, 'k', 'remove these?', { loci })).text).toBe(first.text);
});

it('S-SS-9: a message stored in an older form is still compared in that form (G-MB-2)', async () => {
  const { spaceId, r, send, read } = await commented();
  // A second form, as a later version would add one, with new messages still written in the first.
  const next = PAYLOAD_FORM + 1;
  PAYLOAD_FORMS[next] = {
    write: ({ body, loci }) => JSON.stringify([body, loci]),
    read(payload) {
      const [body, loci] = JSON.parse(payload) as [string, string[]];
      return { body, loci, re: null };
    },
  };
  try {
    const first = await send(r, 'k', 'hello', { loci: ['object:a'] });
    await send(r, 'other', 'hello');
    await withCore(spaceId, (core) => {
      const s = core.store;
      const row = s.exec<{ room_id: string; ts: number }>('SELECT room_id, ts FROM room_messages WHERE position = 1').one();
      const head = s.exec<{ head: number }>('SELECT head FROM rooms').one().head;
      s.exec("INSERT INTO room_messages (room_id, position, id, sender, ts, retry_key, kind, form, payload) VALUES (?, ?, 'm', 'user:r', ?, 'in-the-other-form', 'message', ?, ?)", row.room_id, head + 1, row.ts, next, '["hello",["object:a"]]').toArray();
      s.exec('UPDATE rooms SET head = ?', head + 1).toArray();
    });
    expect((await send(r, 'in-the-other-form', 'hello', { loci: ['object:a'] })).body.mark).toEqual({ position: 3, id: 'm' });
    expect((await send(r, 'in-the-other-form', 'hello')).status).toBe(409);
    expect((await send(r, 'k', 'hello', { loci: ['object:a'] })).text).toBe(first.text);
    // Both forms read back as the same message.
    const shown = (await read(r)).messages.map(({ body, loci }) => ({ body, loci }));
    expect(shown[2]).toEqual(shown[0]);
  } finally {
    delete PAYLOAD_FORMS[next];
  }
});

it('S-SS-9: a mark whose id does not match is gone, in every place that takes one (G-MB-3)', async () => {
  const { spaceId, owner, r, send } = await commented();
  const { roomId, mark: first } = (await send(r, 'a', 'one')).body as { roomId: string; mark: Mark };
  const { mark: last } = (await send(r, 'b', 'two', { re: first })).body as { mark: Mark };
  const room = (more: object) => api(spaceId, owner, 'roomRead', { roomId, ...more });

  expect((await room({ after: first })).body.messages.map((m: RoomMessage) => m.body)).toEqual(['two']);
  expect((await room({ at: first })).body).toMatchObject({ messages: [{ body: 'one' }], more: false });
  expect((await room({ after: last })).body).toEqual({ messages: [], more: false });

  // The position exists. It is the id that is another message's, as after a restore.
  for (const stale of [{ position: 1, id: last.id }, { position: 1, id: 'from-before-the-restore' }, { position: 9, id: first.id }]) {
    expect((await room({ after: stale })).body).toEqual({ gone: true, first, last });
    expect((await room({ at: stale })).body).toEqual({ gone: true, first, last });
    expect((await api(spaceId, owner, 'roomInfo', { subject: DOC, checkMark: stale })).body.markOk).toBe(false);
    const answer = await send(owner, 'c', 'three', { re: stale });
    expect([answer.status, answer.body]).toEqual([410, { error: 'gone', first, last }]);
  }
  expect((await api(spaceId, owner, 'roomInfo', { subject: DOC, checkMark: first })).body).toMatchObject({ markOk: true, room: { id: roomId, first, last } });
  // A mark of another room is no mark here.
  await api(spaceId, owner, 'put', { path: '/second', data: 1 });
  const elsewhere = (await api(spaceId, r, 'roomSend', { subject: '/second', retryKey: 'e', body: 'x' })).body.mark;
  expect((await send(owner, 'c', 'three', { re: elsewhere })).status).toBe(410);
  // On a document without comments there is nothing to answer, and no mark to offer instead.
  await api(spaceId, owner, 'put', { path: '/other', data: 1 });
  expect((await api(spaceId, owner, 'roomSend', { subject: '/other', retryKey: 'd', body: 'x', re: first })).body).toEqual({ error: 'gone' });
  expect(await count(spaceId, 'rooms')).toBe(2);
});

it('S-SS-9: a later member reads the whole history; everyone else gets the forbidden of a space that never was (G-MB-26)', async () => {
  const { spaceId, owner, r, send, read } = await commented();
  const { roomId, mark } = (await send(r, 'a', 'early')).body;
  const late = await mint('user:late');
  const never = newSpaceId();
  const calls = [
    ['roomInfo', { subject: DOC }],
    ['roomSend', { subject: DOC, retryKey: 'a', body: 'early' }],
    ['roomRead', { roomId }],
    // Their own message included, for someone who was removed.
    ['roomRemove', { roomId, mark }],
    ['roomRemove', { roomId, mark, retryKey: 'a' }],
    ['commentPolicy', {}],
    ['setCommentPolicy', { who: 'nobody' }],
  ] as const;

  const refused = async (token: string) => {
    for (const [verb, body] of calls) {
      const here = await api(spaceId, token, verb, body);
      const nowhere = await api(never, token, verb, body);
      expect([here.status, here.text], verb).toEqual([nowhere.status, nowhere.text]);
      expect(here.status, verb).toBe(403);
      // Decided before the body is looked at.
      expect((await api(spaceId, token, verb, { nonsense: true })).text).toBe(nowhere.text);
    }
  };
  await refused(late);
  await api(spaceId, owner, 'setRole', { uid: 'user:late', role: 'reader' });
  expect((await read(late)).messages.map((m) => m.body)).toEqual(['early']);

  await api(spaceId, owner, 'unshare', { uid: 'user:r' });
  await refused(r);
  // A member who names a room that does not exist learns no more than that.
  expect((await api(spaceId, late, 'roomRead', { roomId: 'no-such-room' })).text).toBe((await api(never, late, 'roomRead', { roomId })).text);

  // Back in the space, their earlier key still names their earlier message.
  await api(spaceId, owner, 'setRole', { uid: 'user:r', role: 'reader' });
  expect((await send(r, 'a', 'early')).body.mark.position).toBe(1);

  await api(spaceId, owner, 'softDelete');
  await refused(late);
  await refused(owner);
});

it('S-SS-9: a first comment needs a shared space and a document, and otherwise stores nothing', async () => {
  const { spaceId, owner, r } = await newSpace('r');
  await api(spaceId, owner, 'put', { path: '/a/b/c', data: 1 });
  await api(spaceId, owner, 'put', { path: '/x/yz', data: 1 });
  const send = (token: string, subject: string) => api(spaceId, token, 'roomSend', { subject, retryKey: `k${subject}`, body: 'hi' });

  const alone = await send(owner, '/a/b');
  expect([alone.status, alone.body]).toEqual([409, { error: 'notShared' }]);
  expect(await count(spaceId, 'rooms')).toBe(0);

  // One reader is enough to be shared, although it does not set the latch.
  await api(spaceId, owner, 'setRole', { uid: 'user:r', role: 'reader' });
  // `/x/yz` is not below `/x/y`.
  for (const nothing of ['/x/y', '/a/b/c/d', '/z']) {
    const res = await send(r, nothing);
    expect([res.status, res.body], nothing).toEqual([404, { error: 'notFound' }]);
  }
  expect(await count(spaceId, 'rooms')).toBe(0);
  // A file, a folder at any depth above one, and the space itself are documents.
  for (const document of ['/a/b/c', '/a/b', '/a', '/']) expect((await send(r, document)).status, document).toBe(200);
  expect(await count(spaceId, 'rooms')).toBe(4);
  expect((await api(spaceId, r, 'roomInfo', { subject: '/x' })).body).toEqual({ room: null });
});

it('S-SS-9: a retry is answered when the space is no longer shared, and a new comment is not', async () => {
  // Shared with a reader only, so the latch is not set and the space can stop being shared.
  const { spaceId, owner } = await newSpace('r');
  await api(spaceId, owner, 'put', { path: DOC, data: 1 });
  await api(spaceId, owner, 'setRole', { uid: 'user:r', role: 'reader' });
  const send = (retryKey: string) => api(spaceId, owner, 'roomSend', { subject: DOC, retryKey, body: 'one' });
  const sent = await send('a');
  await api(spaceId, owner, 'unshare', { uid: 'user:r' });
  expect((await send('b')).body).toEqual({ error: 'notShared' });
  expect((await send('a')).text).toBe(sent.text);
});

it('S-SS-9: a comment that fails halfway leaves nothing behind', async () => {
  const { spaceId, r, send } = await commented();
  // The message is stored, and then its room cannot be updated.
  await withCore(spaceId, (core) => {
    core.store.script("CREATE TRIGGER broken BEFORE UPDATE OF head ON rooms BEGIN SELECT RAISE(ABORT, 'broken'); END");
    expect(() => core.request('roomSend', { uid: 'user:r', exp: core.clock.now() + 60_000 }, { subject: DOC, retryKey: 'a', body: 'one' })).toThrow('broken');
  });
  expect([await count(spaceId, 'rooms'), await count(spaceId, 'room_messages')]).toEqual([0, 0]);
  await withCore(spaceId, (core) => core.store.script('DROP TRIGGER broken'));
  expect((await send(r, 'a', 'one')).body.mark.position).toBe(1);
});

it('S-SS-9: what is unread leaves out one’s own messages, and only the sender sees a retry key', async () => {
  const { spaceId, owner, w, r, send, read } = await commented();
  const unread = async (token: string) => (await api(spaceId, token, 'roomInfo', { subject: DOC })).body.room.unreadHead;
  const a = (await send(r, 'secret-key', 'one', { loci: ['object:a'] })).body.mark;
  expect(await unread(r)).toBeNull();
  expect(await unread(w)).toEqual(a);
  const b = (await send(w, 'kw', 'two', { re: a })).body.mark;
  expect(await unread(w)).toEqual(a);
  expect(await unread(r)).toEqual(b);
  expect(await unread(owner)).toEqual(b);

  const seen = (await read(w)).messages;
  expect(seen).toEqual([
    { mark: a, sender: 'user:r', ts: expect.any(Number), kind: 'message', body: 'one', loci: ['object:a'] },
    { mark: b, sender: 'user:w', ts: expect.any(Number), kind: 'message', body: 'two', re: a, retryKey: 'kw' },
  ]);
  expect((await read(r)).messages[0].retryKey).toBe('secret-key');
});

it('S-SS-9: a long room is read in pages, by count and by size, without a gap', async () => {
  const { spaceId, r, w, send } = await commented();
  const roomId = (await send(r, 'first', 'x')).body.roomId as string;
  const big = 'x'.repeat(MAX_MESSAGE_BYTES - 11); // {"body":"…"}
  await withCore(spaceId, (core) => {
    const claims = { uid: 'user:w', exp: core.clock.now() + 60_000 };
    core.limits = { ...core.limits, senderRate: 1000 };
    for (let i = 2; i <= ROOM_READ_LIMIT + 5; i++) core.request('roomSend', claims, { subject: DOC, retryKey: `k${i}`, body: i < 100 ? big : `m${i}` });
  });
  const pages: number[][] = [];
  let after: Mark | undefined;
  for (;;) {
    const page = (await api(spaceId, w, 'roomRead', { roomId, after })).body as { messages: RoomMessage[]; more: boolean };
    pages.push(page.messages.map((m) => m.mark.position));
    after = page.messages.at(-1)!.mark;
    if (!page.more) break;
  }
  expect(pages.length).toBeGreaterThan(1);
  expect(pages[0].length).toBeLessThan(ROOM_READ_LIMIT); // stopped by size
  expect(pages.flat()).toEqual(Array.from({ length: ROOM_READ_LIMIT + 5 }, (_, i) => i + 1));
  const small = (await api(spaceId, w, 'roomRead', { roomId, limit: 2 })).body;
  expect([small.messages.length, small.more]).toEqual([2, true]);
});

it('S-SS-9: a comment changes no file, takes no seq and sends nothing on the feed', async () => {
  const { spaceId, owner, r, send } = await commented();
  const feed = await hello(spaceId, owner);
  await feed.settle();
  await send(r, 'a', 'one');
  expect(await feed.settle()).toEqual([]);
  expect((await api(spaceId, owner, 'put', { path: '/next', data: 1 })).body.seq).toBe(2);
});

it('S-SS-9: malformed requests are refused, and one message’s size is bounded', async () => {
  const { spaceId, r, send } = await commented();
  const good = { subject: DOC, retryKey: 'k', body: 'hi' };
  const bad: object[] = [
    { ...good, subject: 'boards/plan' },
    { ...good, subject: '/boards/plan/' },
    { ...good, subject: '/boards//plan' },
    { ...good, subject: '/boards/../boards/plan' },
    { ...good, subject: '/boards/./plan' },
    { ...good, subject: '' },
    { ...good, retryKey: '' },
    { ...good, retryKey: 'k'.repeat(257) },
    { ...good, retryKey: undefined },
    { ...good, body: '' },
    { ...good, body: 7 },
    { ...good, body: '\ud800' },
    { ...good, loci: 'object:a' },
    { ...good, loci: [''] },
    { ...good, loci: ['x'.repeat(MAX_LOCUS_LENGTH + 1)] },
    { ...good, loci: Array(MAX_LOCI + 1).fill('object:a') },
    { ...good, re: { position: 0, id: 'x' } },
    { ...good, re: 'x' },
    { ...good, re: false },
    // What a message is, is the service's to say.
    { ...good, kind: 'message' },
    { ...good, kind: 'removed' },
    // A field from a later version is refused, not dropped behind a receipt.
    { ...good, data: { assign: 'user:w' } },
  ];
  for (const body of bad) expect((await api(spaceId, r, 'roomSend', body)).body, JSON.stringify(body).slice(0, 90)).toEqual({ error: 'invalid' });
  for (const body of [{}, { subject: 'x' }, { subject: DOC, checkMark: 1 }]) expect((await api(spaceId, r, 'roomInfo', body)).status).toBe(400);
  for (const more of [{ limit: 0 }, { limit: ROOM_READ_LIMIT + 1 }, { after: 1 }, { after: { position: 1, id: 'a' }, at: { position: 1, id: 'a' } }]) expect((await api(spaceId, r, 'roomRead', { roomId: 'x', ...more })).status).toBe(400);

  const over = await send(r, 'k', 'é'.repeat(MAX_MESSAGE_BYTES / 2));
  expect([over.status, over.body]).toEqual([413, { error: 'tooLarge', limitBytes: MAX_MESSAGE_BYTES }]);
  expect(await count(spaceId, 'room_messages')).toBe(0);
  expect((await send(r, 'k', 'x', { loci: Array(MAX_LOCI).fill('object:a') })).status).toBe(200);
});

it('S-SS-9: the schema refuses what the core must never do to a message', async () => {
  const { spaceId, r, send } = await commented();
  await send(r, 'a', 'one');
  await send(r, 'b', 'two');
  const { mark, roomId } = (await send(r, 'b2', 'three')).body;
  const raw = (sql: string) =>
    withCore(spaceId, (core) => {
      try {
        core.store.exec(sql).toArray();
        return 'written';
      } catch (e) {
        return String(e);
      }
    });
  const insert = (position: number, sender: string, key: string) =>
    `INSERT INTO room_messages (room_id, position, id, sender, ts, retry_key, kind, form, payload) SELECT id, ${position}, 'x', '${sender}', 1, '${key}', 'message', 1, '{}' FROM rooms`;
  expect(await raw(insert(5, 'user:r', 'c'))).toMatch(/next position/);
  expect(await raw(insert(2, 'user:r', 'c'))).toMatch(/next position/);
  expect(await raw(insert(4, 'user:r', 'a'))).toMatch(/used once/);
  expect(await raw(insert(4, 'user:r', 'a').replace('INSERT', 'INSERT OR REPLACE'))).toMatch(/used once/);
  for (const head of ['0', 'head - 1', 'head + 1', 'head + 7']) expect(await raw(`UPDATE rooms SET head = ${head}`), head).toMatch(/just stored/);
  for (const change of ["id = 'x'", 'is_comments = 0', "created_by = 'user:w'"]) expect(await raw(`UPDATE rooms SET ${change}`), change).toMatch(/a room keeps/);
  for (const change of ["id = 'x'", "sender = 'user:w'", 'ts = 1', "retry_key = 'z'", 'position = 7', 'form = 2']) expect(await raw(`UPDATE room_messages SET ${change} WHERE position = 1`), change).toMatch(/never changes/);
  expect(await raw("UPDATE room_messages SET payload = '{}' WHERE position = 1")).toMatch(/only erased/);
  expect(await raw('DELETE FROM room_messages')).toMatch(/never deleted/);
  expect(await raw("INSERT INTO rooms (id, subject, is_comments, created_by) VALUES ('second', '/boards/plan', 1, 'user:w')")).toMatch(/unique/i);
  // A uid cannot pass for the whole space.
  expect(await raw("INSERT INTO room_grants (room_id, grantee, mode) SELECT id, 'user:w', 'rw' FROM rooms")).toMatch(/constraint/i);
  expect(await raw("INSERT INTO rooms (id, is_comments, created_by) VALUES ('nowhere', 1, 'user:w')")).toMatch(/constraint/i);
  // Archived, a room takes no more messages, and can still be read.
  expect(await raw('UPDATE rooms SET archived = 1')).toBe('written');
  expect(await raw(insert(4, 'user:r', 'c'))).toMatch(/read-only/);
  expect((await api(spaceId, r, 'roomRead', { roomId, at: mark })).body.messages).toHaveLength(1);
  // A room without a grant is no room to a member, whoever they are.
  expect(await raw('DELETE FROM room_grants')).toBe('written');
  expect((await api(spaceId, r, 'roomRead', { roomId, at: mark })).status).toBe(403);
});
