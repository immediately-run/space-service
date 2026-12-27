// S-SS-15 — channel boundaries on both hosts (IR-334, R-TC-1–2 and R-MB-5).
import { expect, it } from 'vitest';
import { call, withCore } from '#host';
import { verbPath } from '../../src/core/http';
import { ROOM_LIMITS } from '../../src/core/protocol';
import { channel, switchOn } from '../lib/channels';
import { api, mint, newSpace, newSpaceId, setClock } from '../lib/harness';

it('S-SS-15: the public create verb cannot set or certify purpose', async () => {
  const owner = await mint('user:owner');
  for (const purpose of ['contact', 'proposal', 'ordinary']) {
    const spaceId = newSpaceId();
    expect((await api(spaceId, owner, 'create', { kind: 'shared', purpose })).status).toBe(400);
    expect((await api(spaceId, owner, 'roomCreate', { createKey: 'key', name: 'plans' })).status).toBe(403);
  }
});

it.each(['contact', 'proposal'])('S-SS-15: a restored %s mark blocks channels and old receipts even after a join', async (purpose) => {
  const { spaceId, id, owner, w, x, create, send, role } = await channel();
  const { mark } = (await send(w, 'sent')).body;
  // Simulate restoring a purpose mark alongside stale channel data. No invitation service runs here.
  await withCore(spaceId, ({ store }) => {
    store.exec('UPDATE space SET purpose = ?', purpose).toArray();
    expect(() => store.exec("UPDATE space SET purpose = 'ordinary'").toArray()).toThrow();
    expect(() => store.exec("INSERT INTO rooms (id, is_comments, created_by, name, create_key, create_name) VALUES ('new', 0, 'user:w', 'a', 'a', 'a')").toArray()).toThrow();
  });
  expect((await create(w, 'release')).body).toEqual({ error: 'notShared' });
  expect((await role('x', 'reader')).status).toBe(200);
  for (const token of [owner, w, x]) {
    expect((await create(token, 'another')).body).toEqual({ error: 'notShared' });
    expect((await api(spaceId, token, 'roomList')).body).toEqual({ error: 'notShared' });
  }
  for (const [verb, fields] of [
    ['roomAdminInfo', {}], ['roomReaders', {}], ['roomSelf', {}], ['roomRead', {}],
    ['roomManage', { revision: 1, change: { op: 'archive' } }], ['roomRemove', { mark }],
  ] as const) {
    expect((await api(spaceId, w, verb, { roomId: id, ...fields })).status, verb).toBe(403);
  }
  for (const key of ['sent', 'new']) expect((await send(w, key, 1)).status).toBe(403);
});

it('S-SS-15: the channel form cannot recover a comment receipt by id, even after removal', async () => {
  const { spaceId, owner, w } = await channel();
  await api(spaceId, owner, 'put', { path: '/doc', data: 1 });
  const comment = { subject: '/doc', retryKey: 'comment', body: 'same' };
  const { roomId, mark } = (await api(spaceId, w, 'roomSend', comment)).body;
  const retry = (body: string) => api(spaceId, w, 'roomSend', { roomId, audienceRevision: 1, retryKey: comment.retryKey, body });
  expect((await retry('same')).body).toEqual({ error: 'conflict' });
  expect((await api(spaceId, w, 'roomRemove', { roomId, mark })).status).toBe(200);
  for (const body of ['same', 'other']) expect((await retry(body)).status).toBe(409);
  expect((await api(spaceId, w, 'roomSend', comment)).body.mark).toEqual(mark);
});

it('S-SS-15: every admitted named reader has an exact, disclosable identity', async () => {
  const { spaceId, w, id, manage, role, readers, send, read } = await channel();
  const bad = 'person\0more';
  const token = await mint('user:' + bad);
  expect((await api(newSpaceId(), token, 'create', { kind: 'shared' })).status).toBe(403);
  expect((await role(bad, 'reader')).status).toBe(400);
  expect((await manage(w, { op: 'grant', to: ['user:' + bad], right: 'r' })).status).toBe(400);
  expect((await role('person', 'reader')).status).toBe(200);
  expect((await manage(w, { op: 'grant', to: ['user:person'], right: 'r' })).status).toBe(200);
  const audience = (await readers(w)).body;
  expect(audience.readers).toEqual(['user:person', 'user:w']);
  expect((await send(w, 'sample', audience.audienceRevision)).status).toBe(200);
  expect((await api(spaceId, token, 'roomRead', { roomId: id })).status).toBe(403);
  expect((await read(await mint('user:person'))).body.messages[0].body).toBe('sample');
});

it('S-SS-15: invalid wire bytes store nothing and leave the retry key free', async () => {
  const { spaceId, w, id, send, texts } = await channel();
  const body = new TextEncoder().encode(JSON.stringify({ roomId: id, audienceRevision: 1, retryKey: 'raw', body: 'hi~' }));
  body[body.indexOf(126)] = 255;
  const res = await call(new Request('https://space.test' + verbPath(spaceId, 'roomSend'), {
    method: 'POST', headers: { authorization: 'Bearer ' + w, 'content-type': 'application/json' }, body,
  }));
  expect(res.status).toBe(400);
  expect(await texts()).toEqual([]);
  expect((await send(w, 'raw', 1, 'valid')).status).toBe(200);
  expect(await texts()).toEqual(['valid']);
});

it('S-SS-15: extra fields on a request or its mark never read or erase a message', async () => {
  const { spaceId, w, id, send, read, texts } = await channel();
  const { mark } = (await send(w, 'sample')).body;
  const extra = { ...mark, unknown: true };
  for (const fields of [{ sender: 'other' }, { kind: 'message' }, { after: extra }, { at: extra }]) {
    expect((await read(w, fields)).status).toBe(400);
  }
  for (const fields of [{ mark, sender: 'other' }, { mark, kind: 'message' }, { mark: extra }]) {
    expect((await api(spaceId, w, 'roomRemove', { roomId: id, ...fields })).status).toBe(400);
  }
  expect(await texts()).toEqual(['sample']);
});

it('S-SS-15: refused creates cannot exhaust sends or receipt recovery with channels off', async () => {
  const { spaceId, owner } = await newSpace();
  await api(spaceId, owner, 'put', { path: '/doc', data: 1 });
  await setClock(spaceId, Date.now());
  await switchOn(spaceId);
  const create = () => api(spaceId, owner, 'roomCreate', { createKey: 'news', name: 'plan' });
  for (let i = 0; i < ROOM_LIMITS.createRate; i++) expect((await create()).status).toBe(503);
  expect((await create()).body).toMatchObject({ error: 'quotaExceeded', limit: 'createRate' });
  const send = () => api(spaceId, owner, 'roomSend', { subject: '/doc', retryKey: 'comment', body: 'first' });
  const first = await send();
  expect(first.status).toBe(200);
  expect((await send()).body).toEqual(first.body);
});

it('S-SS-15: readers see the new settings revision after a rename without an audience change', async () => {
  const { id, manage, w, r, list } = await channel();
  expect((await manage(w, { op: 'rename', name: 'other' })).body.revision).toBe(2);
  expect((await list(w))[0]).toMatchObject({ revision: 2, audienceRevision: 1 });
  expect(await list(r)).toEqual([{ id, name: 'other' }]);
});
