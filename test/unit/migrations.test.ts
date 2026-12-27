// migrations.test.ts (Node only) — a space whose database is older than the code: the counts that
// 0003 starts from are those of the messages already there, 0004 takes no space for Private, 0005
// leaves comments as they are, 0007 makes each message of a channel a thread, and 0008 lets one
// from before it be edited.
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { list } from '../../src/core/channels';
import { migrate } from '../../src/core/db';
import { create } from '../../src/core/members';
import { ROOM_LIMITS, type Mark, type RoomEvent } from '../../src/core/protocol';
import { archivedComments, event, read, readRoots, send } from '../../src/core/rooms';
import { MIGRATIONS } from '../../src/migrations/index';
import { sqliteStore } from '../../src/local/store';

/** A database as the code wrote it when it had the first `n` migrations. */
function databaseAt(n: number) {
  const store = sqliteStore(new DatabaseSync(':memory:'));
  const later = MIGRATIONS.splice(n);
  try {
    migrate(store);
  } finally {
    MIGRATIONS.push(...later);
  }
  return store;
}

it('0003 counts the comments a space already holds', () => {
  const store = databaseAt(2);
  // As 0002's core wrote them; the current one can no longer write to that schema.
  store.script(`
    INSERT INTO space (id, owner) VALUES (1, 'o');
    INSERT INTO rooms (id, subject, is_comments, created_by) VALUES ('a', '/a', 1, 'u'), ('b', '/b', 1, 'v');
  `);
  const add = (room: string, position: number, sender: string, body: string) => {
    store.exec("INSERT INTO room_messages (room_id, position, id, sender, ts, retry_key, kind, form, payload) VALUES (?, ?, 'x', ?, 1, ?, 'message', 1, ?)", room, position, sender, `${room}${position}`, JSON.stringify({ body })).toArray();
    store.exec('UPDATE rooms SET head = ? WHERE id = ?', position, room).toArray();
  };
  add('a', 1, 'u', 'é');
  add('a', 2, 'v', 'two');
  add('b', 1, 'v', 'three');
  migrate(store);

  const bytes = (...bodies: string[]) => bodies.reduce((n, body) => n + Buffer.byteLength(JSON.stringify({ body })), 0);
  expect(store.exec('SELECT comments, messages, bytes FROM room_space').toArray()).toEqual([{ comments: 'members', messages: 3, bytes: bytes('é', 'two', 'three') }]);
  expect(store.exec('SELECT sender, messages, bytes, total FROM room_senders ORDER BY sender').toArray()).toEqual([
    { sender: 'u', messages: 1, bytes: bytes('é'), total: 1 },
    { sender: 'v', messages: 2, bytes: bytes('two', 'three'), total: 2 },
  ]);
  expect(store.exec('SELECT id, messages FROM rooms ORDER BY id').toArray()).toEqual([{ id: 'a', messages: 2 }, { id: 'b', messages: 1 }]);
  expect(store.exec('SELECT room_id, sender, messages FROM room_sender_messages ORDER BY room_id, sender').toArray()).toHaveLength(3);
});

it('0004 makes every older space Shared, keeps its members and its tombstone, and adds nobody', () => {
  for (const [latch, deleted, others] of [[0, 0, []], [0, 0, ['reader']], [1, 0, ['reader', 'writer', 'owner']], [1, 1, []]] as const) {
    const store = databaseAt(3);
    store.exec("INSERT INTO space (id, owner, ever_shared, deleted, seq) VALUES (1, 'o', ?, ?, 7)", latch, deleted).toArray();
    store.exec("INSERT INTO members (uid, role) VALUES ('o', 'owner')").toArray();
    others.forEach((role, i) => store.exec('INSERT INTO members (uid, role) VALUES (?, ?)', `u${i}`, role).toArray());
    const members = () => store.exec('SELECT uid, role FROM members ORDER BY uid').toArray();
    const before = members();
    migrate(store);
    // `ever_shared` is gone: there is one answer to whether a space is Shared.
    expect(store.exec('SELECT * FROM space').toArray()).toEqual([{ id: 1, owner: 'o', deleted, seq: 7, kind: 'shared', purpose: 'ordinary' }]);
    expect(members()).toEqual(before);
  }
});

it('0005 leaves the comments of an older space as they are, archived ones too', () => {
  const store = databaseAt(4);
  store.script(`
    INSERT INTO space (id, owner, deleted, seq, kind) VALUES (1, 'o', 0, 0, 'shared');
    INSERT INTO members (uid, role) VALUES ('o', 'owner'), ('u', 'reader');
    INSERT INTO rooms (id, subject, is_comments, created_by) VALUES ('a', '/a', 1, 'u'), ('b', '/b', 1, 'u');
    INSERT INTO room_grants (room_id, grantee, mode) VALUES ('a', 'space', 'rw'), ('b', 'space', 'rw');
    UPDATE rooms SET archived = 1 WHERE id = 'b';
  `);
  const rooms = () => store.exec('SELECT id, subject, is_comments, archived FROM rooms ORDER BY id').toArray();
  const before = rooms();
  migrate(store);
  expect(rooms()).toEqual(before);
  expect(store.exec('SELECT DISTINCT name, create_key, create_name FROM rooms').toArray()).toEqual([{ name: null, create_key: null, create_name: null }]);
  const page = { after: '', limit: 50 };
  expect(list(store, 'u', page, new Set(['read'])).body).toEqual({ channels: [], more: false });
  expect(archivedComments(store, page).body).toEqual({ rooms: [{ id: 'b', subject: '/b', messages: 0, head: null }], more: false });
});

it('0006 preserves the purpose recorded by trusted provisioning', () => {
  for (const purpose of ['contact', 'proposal'] as const) {
    const store = databaseAt(6);
    expect(create(store, 'o', 'shared', purpose)).toBe(true);
    expect(store.exec('SELECT purpose FROM space').one()).toEqual({ purpose });
    expect(list(store, 'o', { after: '', limit: 50 }, new Set(['read'])).body).toEqual({ error: 'notShared' });
    expect(() => store.exec("UPDATE space SET purpose = 'ordinary'").toArray()).toThrow();
  }
});

it('0007 makes every message of an older channel a thread of its own, and leaves comments alone', () => {
  const store = databaseAt(6);
  store.script(`
    INSERT INTO space (id, owner, deleted, seq, kind) VALUES (1, 'o', 0, 0, 'shared');
    INSERT INTO members (uid, role) VALUES ('o', 'owner');
    INSERT INTO rooms (id, is_comments, created_by, name, create_key, create_name) VALUES ('c', 0, 'o', 'c', 'c', 'c');
    INSERT INTO rooms (id, subject, is_comments, created_by) VALUES ('d', '/d', 1, 'o');
    INSERT INTO room_grants (room_id, grantee, mode) VALUES ('c', 'member:o', 'rw'), ('d', 'space', 'rw');
  `);
  // As 0006's core wrote them: a message, one that was removed since, and the announcement of that.
  const add = (room: string, position: number, key: string | null, form: number, payload: string | null) => {
    store.exec('INSERT INTO room_messages (room_id, position, id, sender, ts, retry_key, kind, form, payload, removed) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)', room, position, `${room}${position}`, 'o', key, key ? 'message' : 'removed', form, payload, payload ? 0 : 1).toArray();
    store.exec('UPDATE rooms SET head = ? WHERE id = ?', position, room).toArray();
  };
  add('c', 1, 'k1', 2, '{"audience":1,"body":"one"}');
  add('c', 2, 'k2', 2, null);
  add('c', 3, null, 1, '{"body":"Message removed","re":{"id":"c2","position":2}}');
  add('d', 1, 'k3', 1, '{"body":"first"}');
  add('d', 2, 'k4', 1, '{"body":"second","re":{"id":"d1","position":1}}');
  const on = new Set(['read', 'send'] as const);
  const raw = (roomId: string) => read(store, 'o', { roomId, limit: 100 }, on).body;
  migrate(store);

  const none = { replies: 0, last: null, repliers: [] };
  expect(readRoots(store, 'o', { roomId: 'c', limit: 100 }, on).body).toMatchObject({ roots: [{ body: 'one', summary: none }, { removed: true, summary: none }], last: { position: 2, id: 'c2' }, more: false });
  expect(raw('c').messages).toHaveLength(3);
  expect(raw('d').messages).toMatchObject([{ body: 'first' }, { body: 'second', re: { position: 1, id: 'd1' } }]);
  expect(store.exec("SELECT COUNT(*) AS n FROM room_messages WHERE room_id = 'd' AND thread_root IS NOT NULL").one()).toEqual({ n: 0 });

  // A retry finds what the older core stored, and is not taken for it once it answers something.
  const one: Mark = { position: 1, id: 'c1' };
  const say = (retryKey: string, body: string, re: Mark | null) => send(store, 'o', 'owner', { roomId: 'c', retryKey, content: { body, loci: [], re, audience: 1 } }, ROOM_LIMITS, on, 2).body;
  expect(say('k1', 'one', null)).toEqual({ roomId: 'c', mark: one });
  expect(say('k1', 'one', one)).toEqual({ error: 'conflict' });
  store.script("INSERT INTO room_space (id, messages, bytes) SELECT 1, 0, 0 WHERE NOT EXISTS (SELECT 1 FROM room_space)");
  expect(say('k5', 'a reply', one)).toEqual({ roomId: 'c', mark: { position: 4, id: expect.any(String) } });
  expect(readRoots(store, 'o', { roomId: 'c', limit: 1 }, on).body).toMatchObject({ roots: [{ summary: { replies: 1, repliers: ['o'] } }], more: true });

  // The second gate: what the core never writes cannot be written.
  const insert = (room: string, position: number, kind: string, root: number | null) => () => store.exec("INSERT INTO room_messages (room_id, position, id, sender, ts, retry_key, kind, form, payload, thread_root) VALUES (?, ?, 'x', 'o', 1, 'x', ?, 3, '{}', ?)", room, position, kind, root).toArray();
  expect(insert('c', 5, 'message', null)).toThrow('only there');
  expect(insert('d', 3, 'message', 3)).toThrow('only there');
  for (const root of [3, 4, 9]) expect(insert('c', 5, 'message', root)).toThrow('starts at a message');
  expect(insert('c', 5, 'removed', 5)).toThrow('starts at a message');
  expect(() => store.exec("UPDATE room_messages SET thread_root = 2 WHERE room_id = 'c' AND position = 4").toArray()).toThrow('stays in its thread');
});

it('0008 changes no message of an older space, and one of a channel can be edited and reacted to', () => {
  const store = databaseAt(7);
  store.script(`
    INSERT INTO space (id, owner, deleted, seq, kind) VALUES (1, 'o', 0, 0, 'shared');
    INSERT INTO members (uid, role) VALUES ('o', 'owner');
    INSERT INTO rooms (id, is_comments, created_by, name, create_key, create_name) VALUES ('c', 0, 'o', 'c', 'c', 'c');
    INSERT INTO rooms (id, subject, is_comments, created_by) VALUES ('d', '/d', 1, 'o');
    INSERT INTO room_grants (room_id, grantee, mode) VALUES ('c', 'member:o', 'rw'), ('d', 'space', 'rw');
  `);
  // As 0007's core wrote them.
  const add = (room: string, key: string, form: number, payload: string, root: number | null) => {
    store.exec("INSERT INTO room_messages (room_id, position, id, sender, ts, retry_key, kind, form, payload, thread_root) VALUES (?, 1, ?, 'o', 1, ?, 'message', ?, ?, ?)", room, `${room}1`, key, form, payload, root).toArray();
    store.exec('UPDATE rooms SET head = 1 WHERE id = ?', room).toArray();
  };
  add('c', 'k1', 3, '{"audience":1,"body":"one"}', 1);
  add('d', 'k2', 1, '{"body":"first"}', null);
  const rows = () => store.exec('SELECT room_id, position, id, retry_key, kind, form, payload, removed, thread_root, target_position FROM room_messages ORDER BY room_id').toArray();
  const before = rows();
  migrate(store);
  expect(rows()).toEqual(before);

  store.script("INSERT INTO room_space (id, messages, bytes) SELECT 1, 0, 0 WHERE NOT EXISTS (SELECT 1 FROM room_space)");
  const on = new Set(['read', 'event'] as const);
  const one: Mark = { position: 1, id: 'c1' };
  const about = (roomId: string, retryKey: string, target: Mark, what: RoomEvent) =>
    event(store, 'o', { roomId, retryKey, originalKey: 'k1', content: { body: '', loci: [], re: null, audience: 1, target, event: what } }, ROOM_LIMITS, on, 2).body;
  const edited = about('c', 'e1', one, { kind: 'edit', expected: one, body: 'better' });
  about('c', 'e2', one, { kind: 'reaction', name: 'eyes', present: true });
  expect(about('d', 'e3', { position: 1, id: 'd1' }, { kind: 'reaction', name: 'eyes', present: true })).toEqual({ error: 'forbidden' });
  expect(readRoots(store, 'o', { roomId: 'c', limit: 100 }, on).body.roots).toMatchObject([{ mark: one, body: 'better', revision: edited.mark, reactions: [{ name: 'eyes', count: 1, mine: true }] }]);
});
