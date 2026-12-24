// migrations.test.ts (Node only) — a space whose database is older than the code: the counts that
// 0003 starts from are those of the messages already there.
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { migrate } from '../../src/core/db';
import { MIGRATIONS } from '../../src/migrations/index';
import { sqliteStore } from '../../src/local/store';

it('0003 counts the comments a space already holds', () => {
  const store = sqliteStore(new DatabaseSync(':memory:'));
  const later = MIGRATIONS.splice(2);
  try {
    migrate(store);
  } finally {
    MIGRATIONS.push(...later);
  }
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
