// S-SS-14 — messages in a channel: to the readers the sender was shown, once, and apart from
// comments (THREADED_CHAT_SPEC §2, R-TC-1 to R-TC-3; MAILBOXES_SPEC R-MB-5; IR-334).
import { expect, it } from 'vitest';
import { MAX_MESSAGE_BYTES } from '../../src/core/protocol';
import { channel, switchOn, READ, SEND } from '../lib/channels';
import { api, hello } from '../lib/harness';
import { keepData, restart } from '#host';

const FORBIDDEN = '{"error":"forbidden"}';
const uids = (...names: string[]) => names.map((n) => `user:${n}`);
const DOC = '/doc';

it('S-SS-14: a message for the readers there were is not stored for more, until it is confirmed (G-TC-1)', async () => {
  const { w, r, manage, audience, send, texts, readers, role } = await channel();
  const shown = await audience();
  const first = await send(w, 'one', shown);
  expect(first.body).toEqual({ roomId: expect.any(String), mark: { position: 1, id: expect.any(String) } });

  // Somebody gains the right to read between the writing and the sending.
  await manage(w, { op: 'grant', to: uids('r'), right: 'rw' });
  expect([(await send(w, 'two', shown)).status, (await send(w, 'two', shown)).body]).toEqual([409, { error: 'audienceChanged' }]);
  expect(await texts()).toEqual(['one']);
  // What was stored before the change gives its receipt, to exactly the same request.
  expect((await send(w, 'one', shown)).text).toBe(first.text);
  expect((await send(w, 'one')).body).toEqual({ error: 'conflict' });

  // Shown the new readers, they send it again, under the same key.
  const { audienceRevision, readers: now } = (await readers(w)).body;
  expect(now).toEqual(uids('r', 'w'));
  expect((await send(w, 'two', audienceRevision)).body.mark.position).toBe(2);
  // A revision there has not been yet is no better than an old one.
  expect((await send(r, 'three', audienceRevision + 1)).body).toEqual({ error: 'audienceChanged' });

  // Joining a space whose everyone may read is such a gain too.
  await manage(w, { op: 'grant', to: 'everyone', right: 'r' });
  const open = await audience();
  await role('x', 'reader');
  expect((await send(w, 'three', open)).body).toEqual({ error: 'audienceChanged' });
  expect(await texts()).toEqual(['one', 'two']);
});

it('S-SS-14: whoever cannot write learns nothing from the audience, and a stored message only while they can read', async () => {
  const { spaceId, id, owner, w, r, r2, manage, audience, send, texts, unshare, role } = await channel();
  await manage(w, { op: 'grant', to: uids('r'), right: 'rw' });
  const now = await audience();
  for (const revision of [0, now - 1, now, now + 1]) expect((await send(r2, 'guess', revision)).text).toBe(FORBIDDEN);

  const mine = await send(r, 'mine', now);
  // No longer a writer: the receipt, and nothing new.
  await manage(w, { op: 'grant', to: uids('r'), right: 'r' });
  expect((await send(r, 'mine', now)).text).toBe(mine.text);
  expect((await send(r, 'more', now)).text).toBe(FORBIDDEN);
  // No longer a reader: not even that the key was used, whatever is sent under it.
  await manage(w, { op: 'withdraw', from: uids('r') });
  for (const body of ['mine', 'other']) expect((await send(r, 'mine', now, body)).text).toBe(FORBIDDEN);
  expect((await api(spaceId, r, 'roomSend', { subject: DOC, retryKey: 'mine', body: 'mine' })).text).toBe(FORBIDDEN);
  // Nor after leaving and coming back, until they are granted it anew.
  await unshare('r');
  await role('r', 'reader');
  expect((await send(r, 'mine', now)).text).toBe(FORBIDDEN);
  await manage(owner, { op: 'grant', to: uids('r'), right: 'r' });
  expect((await send(r, 'mine', now)).text).toBe(mine.text);
  expect(await texts()).toEqual(['mine']);
  // A removed message is found without a comparison, in its own channel.
  await api(spaceId, r, 'roomRemove', { roomId: id, mark: mine.body.mark });
  expect((await send(r, 'mine', now, 'other')).body).toEqual({ ...mine.body, removed: true });
});

it('S-SS-14: one key is one message, whether a comment or in either of two channels', async () => {
  const { spaceId, owner, w, create, send, texts, manage } = await channel();
  await api(spaceId, owner, 'put', { path: DOC, data: 1 });
  const second = (await create(w, 'second')).body.roomId as string;
  const comment = (retryKey: string, body = retryKey, subject = DOC) => api(spaceId, w, 'roomSend', { subject, retryKey, body });
  const conflict = { error: 'conflict' };

  const inChannel = await send(w, 'a', 1);
  const onDocument = await comment('b');
  expect((await comment('a')).body).toEqual(conflict);
  expect((await send(w, 'b', 1)).body).toEqual(conflict);
  expect((await send(w, 'a', 1, 'a', second)).body).toEqual(conflict);
  expect((await send(w, 'a', 1, 'other')).body).toEqual(conflict);
  // The same after a removal: the place is compared, the text is not.
  await api(spaceId, w, 'roomRemove', { roomId: inChannel.body.roomId, mark: inChannel.body.mark });
  expect((await send(w, 'a', 1, 'a', second)).body).toEqual(conflict);
  expect((await comment('a')).body).toEqual(conflict);
  // A comment is found from any path, as before.
  expect((await comment('b', 'b', '/renamed')).body).toEqual(onDocument.body);

  // Neither shows up in the other, and only a comment follows its document's setting.
  expect((await api(spaceId, owner, 'roomInfo', { subject: DOC })).body.room.id).toBe(onDocument.body.roomId);
  expect((await api(spaceId, owner, 'roomList')).body.channels.map((c: { name: string }) => c.name).sort()).toEqual(['release', 'second']);
  await api(spaceId, owner, 'setCommentPolicy', { who: 'nobody' });
  expect((await comment('c')).status).toBe(403);
  expect((await send(w, 'c')).status).toBe(200);
  expect(await texts()).toEqual(['', 'Message removed', 'c']);
  // The comments of a document have no settings, no readers and no no.
  for (const verb of ['roomAdminInfo', 'roomReaders', 'roomSelf'] as const) expect((await api(spaceId, owner, verb, { roomId: onDocument.body.roomId })).text, verb).toBe(FORBIDDEN);
  expect((await api(spaceId, owner, 'roomManage', { roomId: onDocument.body.roomId, revision: 1, change: { op: 'archive' } })).text).toBe(FORBIDDEN);
  // And no message goes there by the room's id.
  expect((await api(spaceId, owner, 'roomSend', { roomId: onDocument.body.roomId, audienceRevision: 1, retryKey: 'd', body: 'd' })).text).toBe(FORBIDDEN);
  expect((await manage(w, { op: 'archive' }, second)).status).toBe(200);
});

it('S-SS-14: a field the service has no check for is refused, and so is another author', async () => {
  const { spaceId, id, w, send, texts } = await channel();
  const mark = (await send(w, 'one')).body.mark;
  const ok = { roomId: id, audienceRevision: 1, retryKey: 'k', body: 'x' };
  for (const more of [{ re: null }, { re: mark.position }, { re: { ...mark, root: 1 } }, { root: mark }, { ask: { agentId: 'a' } }, { confirmation: 'c' }, { loci: ['a'] }, { subject: DOC }, { sender: 'user:owner' }, { kind: 'removed' }, { audienceRevision: undefined }, { audienceRevision: -1 }, { audienceRevision: '1' }, { retryKey: '' }, { body: '' }, { body: '\ud800' }, { roomId: null }, { roomId: '' }]) {
    expect((await api(spaceId, w, 'roomSend', { ...ok, ...more })).body, JSON.stringify(more)).toEqual({ error: 'invalid' });
  }
  // Nothing was stored under the key, so the send that says which message it answers goes through.
  expect((await api(spaceId, w, 'roomSend', { ...ok, re: mark })).body).toMatchObject({ mark: { position: mark.position + 1 } });
  expect((await api(spaceId, w, 'roomSend', { subject: DOC, retryKey: 'k', body: 'x', audienceRevision: 1 })).body).toEqual({ error: 'invalid' });
  // The largest message counts the audience as part of it.
  const room = MAX_MESSAGE_BYTES - JSON.stringify({ audience: 1, body: '' }).length;
  expect((await send(w, 'large', 1, 'x'.repeat(room + 1))).body).toEqual({ error: 'tooLarge', limitBytes: MAX_MESSAGE_BYTES });
  expect((await send(w, 'large', 1, 'x'.repeat(room))).status).toBe(200);
  expect(await texts()).toHaveLength(3);
  // The audience is between the sender and the service: no reader is given it with the message.
  const stored = (await api(spaceId, w, 'roomRead', { roomId: id, limit: 1 })).body.messages[0];
  expect(stored).toEqual({ mark, sender: 'user:w', ts: expect.any(Number), kind: 'message', body: 'one', retryKey: 'one' });
});

it('S-SS-14: a full channel or space takes no message, and everything else goes on', async () => {
  const { spaceId, id, owner, w, r, manage, send, decline } = await channel({ roomMessages: 2, spaceMessages: 3 });
  await api(spaceId, owner, 'put', { path: DOC, data: 1 });
  const comment = (token: string, retryKey: string) => api(spaceId, token, 'roomSend', { subject: DOC, retryKey, body: retryKey });
  const said = await comment(r, 'c1');
  await manage(w, { op: 'grant', to: uids('r'), right: 'rw' });
  const sent = await send(w, 'm1', 2);
  await send(r, 'm2', 2);
  expect((await send(w, 'm3', 2)).body).toEqual({ error: 'quotaExceeded', limit: 'roomMessages' });
  expect((await comment(r, 'c2')).body).toEqual({ error: 'quotaExceeded', limit: 'spaceMessages' });

  // Retries, rights, one's own no, files and the comments that are there.
  expect((await send(w, 'm1', 2)).text).toBe(sent.text);
  expect((await manage(w, { op: 'withdraw', from: uids('r') })).status).toBe(200);
  expect((await decline(r, true)).status).toBe(200);
  const move = { changes: [{ op: 'delete', path: DOC }, { op: 'put', path: '/new', data: 1 }], moves: [{ from: DOC, to: '/new' }] };
  expect((await api(spaceId, owner, 'commit', move)).body).toEqual({ seq: 2, unmoved: [] });
  expect((await api(spaceId, r, 'roomRemove', { roomId: said.body.roomId, mark: said.body.mark })).status).toBe(200);
  expect((await comment(r, 'c2')).status).toBe(404);
  expect((await api(spaceId, r, 'roomSend', { subject: '/new', retryKey: 'c2', body: 'c2' })).status).toBe(200);
  // Making room in the channel lets the next one in.
  expect((await api(spaceId, owner, 'roomRemove', { roomId: id, mark: sent.body.mark })).status).toBe(200);
  expect((await send(w, 'm3')).status).toBe(200);
  expect((await send(w, 'm4')).body).toMatchObject({ error: 'quotaExceeded' });
});

it('S-SS-14: a channel does not count as a document somebody commented on first, nor the reverse', async () => {
  const { spaceId, owner, w, create, send } = await channel({ senderRooms: 1, creatorChannels: 2 });
  await api(spaceId, owner, 'commit', { changes: ['/a', '/b'].map((path) => ({ op: 'put', path, data: 1 })) });
  const comment = (subject: string) => api(spaceId, w, 'roomSend', { subject, retryKey: subject, body: 'x' });
  expect((await send(w, 'one')).status).toBe(200);
  expect((await comment('/a')).status).toBe(200);
  expect((await comment('/b')).body).toEqual({ error: 'quotaExceeded', limit: 'senderRooms' });
  const second = (await create(w, 'second')).body.roomId;
  expect((await send(w, 'two', 1, 'two', second)).status).toBe(200);
});

it('S-SS-14: switched off, sending or reading stops by itself, and a stored message gives its receipt (G-TC-8)', async () => {
  const { spaceId, id, owner, w, r, manage, send, read } = await channel();
  await api(spaceId, owner, 'put', { path: DOC, data: 1 });
  await manage(w, { op: 'grant', to: uids('r'), right: 'r' });
  const sent = await send(w, 'one', 2);
  const off = { error: 'unavailable', retryAfter: expect.any(Number) };

  await switchOn(spaceId, READ);
  expect([(await send(w, 'two', 2)).status, (await send(w, 'two', 2)).body]).toEqual([503, off]);
  // Also when the audience is out of date: nobody is asked to confirm what cannot be sent.
  expect((await send(w, 'two', 1)).body).toEqual(off);
  expect((await send(r, 'two', 2)).text).toBe(FORBIDDEN);
  expect((await send(w, 'one', 2)).text).toBe(sent.text);
  expect((await read(r)).body.messages).toHaveLength(1);

  await switchOn(spaceId, SEND);
  expect((await read(r)).body).toEqual(off);
  expect((await send(w, 'two', 2)).status).toBe(200);

  await switchOn(spaceId);
  expect((await send(w, 'one', 2)).text).toBe(sent.text);
  expect((await api(spaceId, w, 'roomRemove', { roomId: id, mark: sent.body.mark })).status).toBe(200);
  // Comments never had a switch.
  const said = await api(spaceId, r, 'roomSend', { subject: DOC, retryKey: 'c', body: 'c' });
  expect((await api(spaceId, r, 'roomRead', { roomId: said.body.roomId })).body.messages).toHaveLength(1);
});

it('S-SS-14: a channel takes no seq and sends no frame, and holds after a restart', async () => {
  await keepData();
  const { spaceId, w, r, manage, send, read, decline, list, settings } = await channel();
  const feed = await hello(spaceId, r);
  await feed.settle();
  await manage(w, { op: 'grant', to: uids('r', 'r2'), right: 'rw' });
  await manage(w, { op: 'restrict', uids: uids('r2'), ceiling: 'none' });
  await decline(r, true);
  const sent = await send(w, 'one', 2);
  expect(await feed.settle()).toEqual([]);
  const before = [await list(w), await list(r), (await settings(w)).body];

  await restart();
  expect([await list(w), await list(r), (await settings(w)).body]).toEqual(before);
  expect((await read(r)).text).toBe(FORBIDDEN);
  expect((await send(w, 'one', 2)).text).toBe(sent.text);
  expect((await send(w, 'two', 1)).body).toEqual({ error: 'audienceChanged' });
});

it('S-SS-14: the anchor owner alone finds the comments that a move put away, and removes them', async () => {
  const { spaceId, owner, co, w, r, manage } = await channel({ spaceMessages: 4 });
  await manage(w, { op: 'archive' });
  const docs = ['/a', '/b', '/c'];
  await api(spaceId, owner, 'commit', { changes: [...docs, '/live'].map((path) => ({ op: 'put', path, data: 1 })) });
  const say = (subject: string) => api(spaceId, r, 'roomSend', { subject, retryKey: subject, body: 'x' });
  const put: { roomId: string; mark: { position: number; id: string } }[] = [];
  for (const path of docs) put.push((await say(path)).body);
  await say('/live');
  // Each moves onto the next, whose comments are put away; the last has nowhere to go.
  const onto = (from: string, to: string) => api(spaceId, owner, 'commit', { changes: [{ op: 'delete', path: from }], moves: [{ from, to }] });
  await onto('/a', '/b');
  await onto('/b', '/c');

  const all = (await api(spaceId, owner, 'archivedComments')).body;
  const row = (sent: { roomId: string; mark: object }, subject: string, messages = 1) => ({ id: sent.roomId, subject, messages, head: sent.mark });
  expect(all.more).toBe(false);
  expect(all.rooms).toHaveLength(2);
  expect(all.rooms).toEqual(expect.arrayContaining([row(put[1], '/b'), row(put[2], '/c')]));
  const one = (await api(spaceId, owner, 'archivedComments', { limit: 1 })).body;
  expect(one).toEqual({ rooms: [all.rooms[0]], more: true });
  expect((await api(spaceId, owner, 'archivedComments', { limit: 1, after: one.rooms[0].id })).body).toEqual({ rooms: [all.rooms[1]], more: false });
  for (const token of [co, w, r]) expect((await api(spaceId, token, 'archivedComments')).text).toBe(FORBIDDEN);
  expect((await api(spaceId, owner, 'archivedComments', { limit: 51 })).status).toBe(400);
  expect((await api(spaceId, owner, 'roomList')).body.channels).toHaveLength(1);

  // In a full space, and with channels switched off.
  await switchOn(spaceId);
  expect((await say('/new')).status).toBe(404);
  expect((await api(spaceId, owner, 'roomRemove', { roomId: put[1].roomId, mark: put[1].mark })).status).toBe(200);
  const left = (await api(spaceId, owner, 'archivedComments')).body.rooms.find((room: { id: string }) => room.id === put[1].roomId);
  expect(left).toMatchObject({ messages: 0, head: { position: 2 } });
});
