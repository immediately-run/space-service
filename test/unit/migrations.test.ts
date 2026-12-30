// migrations.test.ts (Node only) — a space whose database is older than the code: the counts that
// 0003 starts from are those of the messages already there, 0004 takes no space for Private, and 0005
// leaves comments as they are.
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { list } from '../../src/core/channels';
import { migrate } from '../../src/core/db';
import { archivedComments } from '../../src/core/rooms';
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
    expect(store.exec('SELECT * FROM space').toArray()).toEqual([{ id: 1, owner: 'o', deleted, seq: 7, kind: 'shared', purpose: 'ordinary', state: 'active', import_id: null, frozen: 0 }]);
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
    store.exec("INSERT INTO space (id, owner, kind, purpose) VALUES (1, 'o', 'shared', ?)", purpose).toArray();
    migrate(store);
    expect(store.exec('SELECT purpose FROM space').one()).toEqual({ purpose });
    expect(list(store, 'o', { after: '', limit: 50 }, new Set(['read'])).body).toEqual({ error: 'notShared' });
    expect(() => store.exec("UPDATE space SET purpose = 'ordinary'").toArray()).toThrow();
  }
});
