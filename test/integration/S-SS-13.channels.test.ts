// S-SS-13 — channels: who may make, see, read and manage one (THREADED_CHAT_SPEC §2, R-TC-1 and
// R-TC-2; MAILBOXES_SPEC R-MB-16; IR-334). S-SS-14 has the messages.
import { expect, it } from 'vitest';
import { RATE_WINDOW_MS, type ChannelChange } from '../../src/core/protocol';
import { channel, switchOn, READ, SEND } from '../lib/channels';
import { api, mint, newPrivateSpace, setClock } from '../lib/harness';
import { withCore } from '#host';

const FORBIDDEN = '{"error":"forbidden"}';
const uids = (...names: string[]) => names.map((n) => `user:${n}`);
/** Any id that no room has. */
const NOWHERE = '00000000-0000-4000-8000-000000000000';

it('S-SS-13: a new channel is its creator’s and the anchor owner’s; everybody else sees a name (G-TC-1)', async () => {
  const { spaceId, id, owner, co, w, r, x, list, read, readers, settings, send } = await channel();
  await send(w, 'secret');
  // Not a co-owner, not a reader: an id and a name, and not one field more.
  for (const token of [co, r]) expect(await list(token)).toEqual([{ id, name: 'release' }]);
  const head = { position: 1, id: expect.any(String) };
  expect(await list(w)).toEqual([{ id, name: 'release', right: 'rw', mayManage: true, revision: 1, audienceRevision: 1, head }]);
  // The anchor owner reads and manages without a grant, and does not write.
  expect(await list(owner)).toEqual([{ id, name: 'release', right: 'r', mayManage: true, revision: 1, audienceRevision: 1, head }]);
  expect((await send(owner, 'from the owner')).text).toBe(FORBIDDEN);

  // Without the right to read, each answer is that of a channel there is none of.
  for (const token of [co, r]) {
    for (const [verb, more] of [['roomRead', {}], ['roomReaders', {}], ['roomAdminInfo', {}], ['roomRemove', { mark: { position: 1, id: 'a' } }], ['roomSend', { retryKey: 'k', body: 'x', audienceRevision: 1 }], ['roomManage', { revision: 1, change: { op: 'archive' } }], ['roomManage', { revision: 9, change: { op: 'archive' } }]] as const) {
      const [there, nowhere] = [await api(spaceId, token, verb, { roomId: id, ...more }), await api(spaceId, token, verb, { roomId: NOWHERE, ...more })];
      expect([there.status, there.text], verb).toEqual([403, FORBIDDEN]);
      expect(nowhere.text, verb).toBe(there.text);
    }
  }
  expect((await api(spaceId, x, 'roomList')).text).toBe(FORBIDDEN);
  expect((await read(w)).body.messages).toHaveLength(1);
  expect((await readers(w)).body).toEqual({ audienceRevision: 1, anchor: 'user:owner', everyone: false, readers: uids('w') });
  expect((await settings(w)).body).toEqual({ revision: 1, name: 'release', creator: 'user:w', archived: false, everyone: null, grants: [{ uid: 'user:w', right: 'rw' }], restrictions: [] });
});

it('S-SS-13: the same create key makes one channel, also at the same moment and after a rename', async () => {
  const { spaceId, id, w, r, create, manage, list } = await channel();
  const at = await Promise.all(Array.from({ length: 6 }, () => create(w, 'key', 'plans')));
  const made = at[0].body.roomId;
  for (const res of at) expect([res.status, res.body]).toEqual([200, { roomId: made }]);
  expect(await list(w)).toHaveLength(2);

  await manage(w, { op: 'rename', name: 'Plans 2027' }, made);
  expect((await create(w, 'key', 'plans')).body).toEqual({ roomId: made });
  // Another name is another request, the new one included. Another person's key is another key.
  for (const name of ['other', 'Plans 2027']) expect([(await create(w, 'key', name)).status, (await create(w, 'key', name)).body]).toEqual([409, { error: 'conflict' }]);
  expect((await create(r, 'key', 'plans')).body.roomId).not.toBe(made);
  // One form of a name: trimmed, and composed. Two channels may have the same.
  expect((await create(w, 'accent', '  re\u0301sume\u0301 ')).status).toBe(200);
  expect((await create(w, 'accent', 'résumé')).status).toBe(200);
  expect((await list(w)).map((c) => c.name).sort()).toEqual(['Plans 2027', 'plans', 'release', 'résumé']);
  expect((await list(w)).map((c) => c.id)).toEqual((await list(w)).map((c) => c.id).sort());
  // Somebody who can no longer read what they made is not told which it was.
  await manage(await mint('user:owner'), { op: 'restrict', uids: uids('w'), ceiling: 'none' });
  expect((await create(w, 'release')).text).toBe(FORBIDDEN);
  expect((await list(w)).find((c) => c.id === id)).toEqual({ id, name: 'release' });
  expect((await api(spaceId, w, 'roomList', { limit: 1 })).body.more).toBe(true);
});

it('S-SS-13: named readers, a read-only grant and everyone in the space, whoever joins later included', async () => {
  const { spaceId, id, owner, w, r, r2, x, manage, read, send, audience, readers, role, unshare } = await channel();
  await send(w, 'before');
  expect((await manage(w, { op: 'grant', to: uids('r'), right: 'r' })).body).toEqual({ revision: 2 });
  expect(await audience()).toBe(2);
  // They see what was said before, and cannot write, whatever they may do with files.
  expect((await read(r)).body.messages).toHaveLength(1);
  expect((await send(r, 'no')).text).toBe(FORBIDDEN);
  expect((await read(r2)).text).toBe(FORBIDDEN);
  await role('r', 'writer');
  expect((await send(r, 'no')).text).toBe(FORBIDDEN);

  // The right to write is no new reader. Nor is taking it away.
  await manage(w, { op: 'grant', to: uids('r'), right: 'rw' });
  expect((await send(r, 'yes')).status).toBe(200);
  await manage(w, { op: 'grant', to: uids('r'), right: 'r' });
  expect((await send(r, 'no')).text).toBe(FORBIDDEN);
  expect(await audience()).toBe(2);

  // Everyone: the strongest grant counts, and somebody who joins reads it all.
  await manage(w, { op: 'grant', to: 'everyone', right: 'rw' });
  expect(await audience()).toBe(3);
  expect((await send(r, 'as one of everyone')).status).toBe(200);
  expect((await read(x)).text).toBe(FORBIDDEN);
  await role('x', 'reader');
  expect(await audience()).toBe(4);
  expect((await read(x)).body.messages).toHaveLength(3);
  // Another role is no new reader, and neither is somebody who leaves.
  await role('x', 'writer');
  expect(await audience()).toBe(4);
  expect((await readers(x)).body).toEqual({ audienceRevision: 4, anchor: 'user:owner', everyone: true, readers: uids('r', 'w') });
  await unshare('x');
  expect(await audience()).toBe(4);

  // Back to those named.
  await manage(owner, { op: 'withdraw', from: 'everyone' });
  expect((await read(r2)).text).toBe(FORBIDDEN);
  expect((await read(r)).status).toBe(200);
  await manage(owner, { op: 'withdraw', from: uids('r', 'r2') });
  expect((await read(r)).text).toBe(FORBIDDEN);
  expect(await audience()).toBe(4);
  // Nobody joins into a channel that is not open to everyone.
  await role('x', 'reader');
  expect(await audience()).toBe(4);
  expect((await api(spaceId, x, 'roomRead', { roomId: id })).text).toBe(FORBIDDEN);
});

it('S-SS-13: one change is for everybody it names or for nobody, and is made on the settings as they are', async () => {
  const { spaceId, id, w, r, owner, manage, settings, audience, role } = await channel();
  const crowd = Array.from({ length: 99 }, (_, i) => `u${i}`);
  await withCore(spaceId, ({ store }) => crowd.forEach((name) => store.exec("INSERT INTO members (uid, role) VALUES (?, 'reader')", `user:${name}`).toArray()));
  const was = (await settings(w)).body;
  // Not a member, among others who are.
  for (const change of [{ op: 'grant', to: uids('r', 'x'), right: 'r' }, { op: 'restrict', uids: uids('r', 'x'), ceiling: 'none' }, { op: 'restrict', uids: uids('r', 'owner'), ceiling: 'r' }] as ChannelChange[]) {
    expect((await manage(w, change)).body, change.op).toEqual({ error: 'invalid' });
  }
  expect((await settings(w)).body).toEqual(was);

  // A hundred at once are one change and one new audience.
  expect((await manage(w, { op: 'grant', to: uids('w', ...crowd), right: 'r' })).body).toEqual({ revision: 2 });
  expect(await audience()).toBe(2);
  expect((await settings(w)).body.grants).toHaveLength(100);
  // One more is too many. An explicit grant to the anchor owner counts. An existing grant can still change.
  expect((await manage(owner, { op: 'grant', to: uids('r'), right: 'r' })).body).toEqual({ error: 'quotaExceeded', limit: 'channelGrants' });
  expect((await manage(owner, { op: 'grant', to: uids('owner', 'w'), right: 'rw' })).body).toEqual({ error: 'quotaExceeded', limit: 'channelGrants' });
  expect((await manage(owner, { op: 'grant', to: uids('w'), right: 'rw' })).body).toEqual({ revision: 3 });
  expect(await audience()).toBe(2);

  // Decided on settings that have changed since: read them again.
  const change = { op: 'withdraw', from: uids('u1') };
  for (const revision of [2, 4]) expect((await api(spaceId, w, 'roomManage', { roomId: id, revision, change })).body).toEqual({ error: 'conflict' });
  expect((await api(spaceId, w, 'roomManage', { roomId: id, revision: 3, change })).body).toEqual({ revision: 4 });
  // What is so already changes nothing, so it cannot spoil somebody else's change.
  for (const same of [change, { op: 'grant', to: uids('u2'), right: 'r' }, { op: 'rename', name: ' release' }, { op: 'unrestrict', uids: uids('u2') }] as ChannelChange[]) expect((await manage(w, same)).body, same.op).toEqual({ revision: 4 });
  await role('r', 'writer');
  expect((await settings(w)).body.revision).toBe(4);
  expect((await manage(r, { op: 'archive' })).text).toBe(FORBIDDEN);
});

it('S-SS-13: a restriction outlives leaving and coming back; a grant does not', async () => {
  const { owner, w, r, manage, read, send, settings, audience, readers, role, unshare, list, id } = await channel();
  await manage(w, { op: 'grant', to: 'everyone', right: 'rw' });
  await manage(w, { op: 'grant', to: uids('r'), right: 'rw' });
  await manage(w, { op: 'restrict', uids: uids('r'), ceiling: 'r' });
  expect((await read(r)).status).toBe(200);
  expect((await send(r, 'no')).text).toBe(FORBIDDEN);
  await manage(w, { op: 'restrict', uids: uids('r'), ceiling: 'none' });
  expect((await read(r)).text).toBe(FORBIDDEN);
  expect(await list(r)).toEqual([{ id, name: 'release' }]);
  // Being restricted, they are no reader; losing one changes nothing for a message.
  expect((await readers(w)).body.readers).toEqual(uids('w'));
  expect(await audience()).toBe(2);

  const { revision } = (await settings(w)).body;
  await unshare('r');
  expect((await settings(w)).body).toMatchObject({ revision: revision + 1, grants: [{ uid: 'user:w', right: 'rw' }], restrictions: [{ uid: 'user:r', ceiling: 'none', byAnchor: false }] });
  await role('r', 'writer');
  expect((await read(r)).text).toBe(FORBIDDEN);
  // They came back to a channel they cannot read, so it has no new reader.
  expect(await audience()).toBe(2);

  // Lifted, and eased: each is a gain, once.
  await manage(w, { op: 'restrict', uids: uids('r'), ceiling: 'r' });
  expect(await audience()).toBe(3);
  expect((await read(r)).status).toBe(200);
  await manage(w, { op: 'unrestrict', uids: uids('r') });
  expect(await audience()).toBe(3);
  expect((await send(r, 'yes')).status).toBe(200);

  // Somebody held to reading is a new reader when they join.
  await manage(w, { op: 'restrict', uids: uids('r'), ceiling: 'r' });
  await unshare('r');
  await role('r', 'writer');
  expect(await audience()).toBe(4);
  expect((await send(r, 'no')).text).toBe(FORBIDDEN);
  // The right to write for everyone is no new reader.
  await manage(w, { op: 'grant', to: 'everyone', right: 'r' });
  await manage(w, { op: 'grant', to: 'everyone', right: 'rw' });
  expect(await audience()).toBe(4);

  // Lifted for somebody who is not here: nobody gains until they come.
  await manage(w, { op: 'restrict', uids: uids('r'), ceiling: 'none' });
  await unshare('r');
  await manage(w, { op: 'unrestrict', uids: uids('r') });
  expect(await audience()).toBe(4);
  await role('r', 'reader');
  expect(await audience()).toBe(5);
  // A restriction on somebody without a grant is lifted for nothing.
  await manage(owner, { op: 'withdraw', from: 'everyone' });
  await manage(w, { op: 'restrict', uids: uids('r'), ceiling: 'none' });
  await manage(w, { op: 'unrestrict', uids: uids('r') });
  expect(await audience()).toBe(5);
});

it('S-SS-13: the creator manages while a member, not over the anchor owner; a co-owner never does', async () => {
  const { owner, co, w, manage, read, readers, send, settings, role, unshare } = await channel();
  await manage(w, { op: 'grant', to: uids('co'), right: 'rw' });
  // A co-owner of the space who may write here still manages nothing.
  expect((await manage(co, { op: 'rename', name: 'mine' })).text).toBe(FORBIDDEN);
  expect((await settings(co)).text).toBe(FORBIDDEN);
  expect((await manage(w, { op: 'restrict', uids: uids('owner'), ceiling: 'r' })).status).toBe(400);

  await manage(owner, { op: 'restrict', uids: uids('w'), ceiling: 'none' });
  expect((await read(w)).text).toBe(FORBIDDEN);
  // They manage on, blind, and no change lets them back in.
  expect((await settings(w)).body.restrictions).toEqual([{ uid: 'user:w', ceiling: 'none', byAnchor: true }]);
  expect((await manage(w, { op: 'unrestrict', uids: uids('w') })).text).toBe(FORBIDDEN);
  expect((await manage(w, { op: 'restrict', uids: uids('w'), ceiling: 'r' })).text).toBe(FORBIDDEN);
  expect((await manage(w, { op: 'grant', to: 'everyone', right: 'rw' })).status).toBe(200);
  expect((await manage(w, { op: 'grant', to: uids('w'), right: 'rw' })).status).toBe(200);
  expect((await read(w)).text).toBe(FORBIDDEN);

  // What the creator set, the anchor owner may take over; then it is theirs.
  await manage(w, { op: 'restrict', uids: uids('co'), ceiling: 'r' });
  await manage(owner, { op: 'restrict', uids: uids('co'), ceiling: 'r' });
  expect((await manage(w, { op: 'unrestrict', uids: uids('co') })).text).toBe(FORBIDDEN);
  expect((await manage(owner, { op: 'unrestrict', uids: uids('co', 'w') })).status).toBe(200);
  expect((await send(w, 'back')).status).toBe(200);

  // Out of the space, the creator is nobody; back in it, they manage again and read nothing by it.
  await manage(owner, { op: 'withdraw', from: 'everyone' });
  await unshare('w');
  expect((await settings(w)).text).toBe(FORBIDDEN);
  await role('w', 'reader');
  expect((await read(w)).text).toBe(FORBIDDEN);
  expect((await manage(w, { op: 'grant', to: uids('w'), right: 'rw' })).status).toBe(200);
  expect((await read(w)).status).toBe(200);
  // The anchor owner writes once they are granted it.
  await manage(owner, { op: 'grant', to: uids('owner'), right: 'rw' });
  expect((await send(owner, 'hello')).status).toBe(200);
  // They are the anchor among the readers, not one more.
  expect((await readers(owner)).body).toMatchObject({ anchor: 'user:owner', readers: uids('co', 'w') });
});

it('S-SS-13: a person’s own no is theirs alone, holds after they come back, and stops nobody’s message (G-TC-1)', async () => {
  const { spaceId, id, owner, w, r, manage, read, send, decline, audience, readers, settings, list, role, unshare } = await channel({ changeRate: 10 });
  const own = (token: string, change?: object, roomId = id) => api(spaceId, token, 'roomSelf', { roomId, change });
  await manage(w, { op: 'grant', to: uids('r'), right: 'rw' });
  const shown = await audience();
  const known = (await settings(w)).text;
  expect((await own(r)).body).toEqual({ declined: false, revision: 0 });
  expect((await decline(r, true)).body).toEqual({ declined: true, revision: 1 });
  for (const answer of [await read(r), await readers(r), await send(r, 'no')]) expect(answer.text).toBe(FORBIDDEN);
  expect(await list(r)).toEqual([{ id, name: 'release' }]);
  // They are shown as the reader they can be again at any time, and nobody is told.
  expect((await readers(w)).body.readers).toEqual(uids('r', 'w'));
  expect((await settings(w)).text).toBe(known);

  // Ten times there and back: the message written before is stored all the same.
  for (let i = 0; i < 10; i++) {
    expect((await decline(r, false)).status).toBe(200);
    expect((await decline(r, true)).status).toBe(200);
  }
  expect((await send(w, 'undisturbed', shown)).status).toBe(200);
  // The eleventh time back has to wait; a no never does.
  expect((await decline(r, false)).body).toEqual({ error: 'quotaExceeded', limit: 'changeRate', retryAfter: expect.any(Number) });
  expect((await own(r, { declined: true, revision: 21 })).body).toEqual({ declined: true, revision: 21 });
  expect((await own(r, { declined: false, revision: 20 })).body).toEqual({ error: 'conflict' });

  // It lifts no restriction, and no grant lifts it.
  await manage(w, { op: 'restrict', uids: uids('r'), ceiling: 'none' });
  await setClock(spaceId, Date.now() + RATE_WINDOW_MS);
  await decline(r, false);
  expect((await read(r)).text).toBe(FORBIDDEN);
  await manage(w, { op: 'unrestrict', uids: uids('r') });
  expect((await read(r)).status).toBe(200);
  await decline(r, true);
  await unshare('r');
  expect((await own(r)).text).toBe(FORBIDDEN);
  await role('r', 'reader');
  await manage(w, { op: 'grant', to: uids('r'), right: 'r' });
  expect((await read(r)).text).toBe(FORBIDDEN);
  // Without a grant the answer is the same, so it tells nobody that theirs has ended.
  await manage(w, { op: 'withdraw', from: uids('r') });
  expect((await own(r)).body).toMatchObject({ declined: true });
  expect((await own(r, undefined, NOWHERE)).text).toBe(FORBIDDEN);
  // The anchor owner can turn a channel away like anybody, and manages it still.
  await decline(owner, true);
  expect((await read(owner)).text).toBe(FORBIDDEN);
  expect((await settings(owner)).status).toBe(200);
});

it('S-SS-13: an archived channel is read, and cleaned, and never written again', async () => {
  const { id, owner, w, r, manage, read, send, list, readers, spaceId } = await channel();
  const sent = await send(w, 'old');
  await manage(w, { op: 'grant', to: uids('r'), right: 'rw' });
  expect((await manage(w, { op: 'archive' })).body).toEqual({ revision: 3 });
  expect((await manage(w, { op: 'archive' })).body).toEqual({ revision: 3 });
  for (const token of [owner, w, r]) {
    expect((await send(token, 'new')).text).toBe(FORBIDDEN);
    expect((await read(token)).body.messages).toHaveLength(1);
    expect(await list(token)).toMatchObject([{ id, right: 'r', archived: true }]);
  }
  // The receipt of what was stored before, and who can read it, are there still.
  expect((await send(w, 'old', 1)).body).toEqual(sent.body);
  expect((await readers(r)).status).toBe(200);
  // Whoever cannot read it no longer hears of it.
  await manage(w, { op: 'withdraw', from: uids('r') });
  expect(await list(r)).toEqual([]);
  expect((await api(spaceId, w, 'roomRemove', { roomId: id, mark: sent.body.mark })).status).toBe(200);
  expect((await read(w)).body.messages[0]).toMatchObject({ removed: true, body: '' });
});

it('S-SS-13: channels are counted, the empty and the archived ones included', async () => {
  const { spaceId, owner, w, r, create, manage, list, id } = await channel({ creatorChannels: 3, spaceChannels: 5 });
  await manage(w, { op: 'archive' });
  for (const key of ['2', '3']) expect((await create(w, key)).status).toBe(200);
  expect((await create(w, '4')).body).toEqual({ error: 'quotaExceeded', limit: 'creatorChannels' });
  for (const key of ['4', '5']) expect((await create(r, key)).status).toBe(200);
  expect((await create(r, '6')).body).toEqual({ error: 'quotaExceeded', limit: 'spaceChannels' });
  // One that was made is found again at the limit.
  expect((await create(w, '3')).status).toBe(200);

  const all = await list(owner);
  expect(all).toHaveLength(5);
  // Pages of two, each from the last id of the one before.
  const pages: string[][] = [];
  for (let after: string | undefined, more = true; more; ) {
    const page = (await api(spaceId, owner, 'roomList', { after, limit: 2 })).body;
    pages.push(page.channels.map((c: { id: string }) => c.id));
    ({ more } = page);
    after = pages[pages.length - 1].at(-1);
  }
  expect(pages.map((p) => p.length)).toEqual([2, 2, 1]);
  expect(pages.flat()).toEqual(all.map((c) => c.id));
  // What a page leaves out does not count as more to come: `r` is not shown the archived one.
  const named = (await api(spaceId, r, 'roomList', { limit: 4 })).body;
  expect([named.channels.length, named.more, named.channels.some((c: { id: string }) => c.id === id)]).toEqual([4, false, false]);
});

it('S-SS-13: changes that give are limited by the minute; taking away, archiving and a no are not (G-TC-1)', async () => {
  const { spaceId, id, owner, w, r, manage, decline, create } = await channel({ changeRate: 10 });
  const NOW = Date.now();
  await setClock(spaceId, NOW);
  // Any change that is not only a loss: a name, a grant, a wider one, an eased restriction, one lifted.
  const giving: ChannelChange[] = [
    { op: 'rename', name: 'a' },
    { op: 'grant', to: uids('r'), right: 'r' },
    { op: 'grant', to: uids('r', 'r2'), right: 'rw' },
    { op: 'grant', to: 'everyone', right: 'r' },
    { op: 'restrict', uids: uids('r', 'r2'), ceiling: 'none' },
    { op: 'restrict', uids: uids('r'), ceiling: 'r' },
    { op: 'unrestrict', uids: uids('r2') },
    { op: 'rename', name: 'b' },
    { op: 'rename', name: 'c' },
    { op: 'rename', name: 'd' },
    { op: 'rename', name: 'e' },
  ];
  for (const change of giving) expect((await manage(w, change)).status, JSON.stringify(change)).toBe(200);
  await setClock(spaceId, NOW + 1500);
  const wait = { error: 'quotaExceeded', limit: 'changeRate', retryAfter: 59 };
  expect((await manage(w, { op: 'rename', name: 'f' })).body).toEqual(wait);
  // It is counted for the person, in every channel, and not for anybody else.
  const other = (await create(w, 'other')).body.roomId;
  expect((await manage(w, { op: 'rename', name: 'f' }, other)).body).toEqual(wait);
  expect((await manage(owner, { op: 'rename', name: 'g' })).status).toBe(200);

  for (const change of [{ op: 'grant', to: uids('r'), right: 'r' }, { op: 'restrict', uids: uids('r2'), ceiling: 'r' }, { op: 'restrict', uids: uids('r2'), ceiling: 'none' }, { op: 'withdraw', from: 'everyone' }, { op: 'withdraw', from: uids('r') }, { op: 'archive' }] as ChannelChange[]) {
    expect((await manage(w, change)).status, JSON.stringify(change)).toBe(200);
  }
  expect((await decline(w, true)).status).toBe(200);
  expect((await decline(w, false)).body).toEqual(wait);
  expect((await decline(r, false)).status).toBe(200);
  await setClock(spaceId, NOW + RATE_WINDOW_MS);
  expect((await manage(w, { op: 'rename', name: 'h' })).status).toBe(200);
  // Creation retries count against the separate creation rate.
  await withCore(spaceId, (core) => {
    core.limits = { ...core.limits, createRate: 1 };
  });
  expect((await create(w, 'other')).status).toBe(200);
  expect((await create(w, 'other')).body).toMatchObject({ error: 'quotaExceeded', limit: 'createRate' });
  expect((await api(spaceId, owner, 'roomAdminInfo', { roomId: id })).body.name).toBe('h');
});

it('S-SS-13: malformed requests are refused whole, and a private space has no channels', async () => {
  const { spaceId, id, w, settings } = await channel();
  const was = (await settings(w)).body;
  const bad: [string, unknown[]][] = [
    ['roomCreate', [{ name: 'a' }, { createKey: '', name: 'a' }, { createKey: 'k'.repeat(257), name: 'a' }, { createKey: 'k', name: 'a', to: 'everyone' }, ...['', '  ', 'a\u0000b', 'a\nb', 'a\u202eb', 'a\u2066b', 'a\u200fb', '\ud800', 'é'.repeat(33), 7, null].map((name) => ({ createKey: 'k', name }))]],
    ['roomManage', [{ op: 'close' }, {}, null, { op: 'rename' }, { op: 'rename', name: 'a\nb' }, { op: 'archive', now: true }, { op: 'grant', to: 'space', right: 'r' }, { op: 'grant', to: [], right: 'r' }, { op: 'grant', to: ['user:r', 'user:r'], right: 'r' }, { op: 'grant', to: ['user:r'], right: 'none' }, { op: 'grant', to: ['user:r', ''], right: 'r' }, { op: 'grant', to: ['user:r'], right: 'r', by: 'user:owner' }, { op: 'grant', to: Array.from({ length: 101 }, (_, i) => `u${i}`), right: 'r' }, { op: 'withdraw', from: 'user:r' }, { op: 'withdraw', from: ['user:w'], right: 'rw' }, { op: 'restrict', uids: ['user:r'], ceiling: 'rw' }, { op: 'restrict', uids: 'everyone', ceiling: 'r' }, { op: 'restrict', uids: ['user:r'], ceiling: 'r', byAnchor: true }, { op: 'unrestrict', uids: [] }, { op: 'unrestrict', uids: ['user:r'], ceiling: 'r' }].map((change) => ({ roomId: id, revision: 1, change }))],
    ['roomManage', [{ roomId: id, change: { op: 'archive' } }, { roomId: id, revision: 1.5, change: { op: 'archive' } }, { revision: 1, change: { op: 'archive' } }, { roomId: id, revision: 1, change: { op: 'archive' }, uid: 'user:owner' }]],
    ['roomSelf', [{}, { roomId: id, uid: 'user:r' }, ...[null, {}, { declined: 1, revision: 0 }, { declined: true }, { declined: true, revision: 0, uid: 'user:r' }].map((change) => ({ roomId: id, change }))]],
    ['roomList', [{ limit: 0 }, { limit: 51 }, { after: '' }, { after: 7 }, { all: true }]],
    ['roomReaders', [{}, { roomId: '' }, { roomId: id, declined: true }]],
    ['roomAdminInfo', [{}, { roomId: 7 }, { roomId: id, more: 1 }]],
  ];
  for (const [verb, bodies] of bad) for (const body of bodies) expect((await api(spaceId, w, verb as 'roomList', body)).body, `${verb} ${JSON.stringify(body)}`).toEqual({ error: 'invalid' });
  expect((await settings(w)).body).toEqual(was);
  // The longest name there may be.
  expect((await api(spaceId, w, 'roomCreate', { createKey: 'k', name: 'é'.repeat(32) })).status).toBe(200);

  const alone = await newPrivateSpace();
  for (const [verb, body] of [['roomCreate', { createKey: 'k', name: 'a' }], ['roomList', {}]] as const) expect((await api(alone.spaceId, alone.owner, verb, body)).body).toEqual({ error: 'notShared' });
  expect((await api(alone.spaceId, alone.owner, 'roomAdminInfo', { roomId: id })).text).toBe(FORBIDDEN);
});

it('S-SS-13: with channels switched off nothing new is made, and rights are still taken away (G-TC-8)', async () => {
  const { spaceId, id, owner, w, r, create, manage, readers, settings, decline } = await channel();
  await manage(w, { op: 'grant', to: uids('r', 'r2'), right: 'rw' });
  const off = [503, { error: 'unavailable', retryAfter: expect.any(Number) }];
  const is = async (answer: Promise<{ status: number; body: unknown }>) => [(await answer).status, (await answer).body];
  const page = (token: string) => api(spaceId, token, 'roomList');
  await manage(w, { op: 'grant', to: uids('r2'), right: 'r' });
  const giving: ChannelChange[] = [{ op: 'rename', name: 'n' }, { op: 'grant', to: 'everyone', right: 'r' }, { op: 'grant', to: uids('r2'), right: 'rw' }];

  await switchOn(spaceId, READ);
  expect((await page(w)).body.channels).toHaveLength(1);
  expect((await readers(w)).status).toBe(200);
  expect(await is(create(w, 'new'))).toEqual(off);
  for (const change of giving) expect(await is(manage(w, change)), change.op).toEqual(off);
  // What was made before is found again.
  expect((await create(w, 'release')).body).toEqual({ roomId: id });

  await switchOn(spaceId, SEND);
  expect(await is(page(w))).toEqual(off);
  expect(await is(readers(w))).toEqual(off);
  expect((await create(w, 'new')).status).toBe(200);

  await switchOn(spaceId);
  // Somebody who may not know is told the same as ever.
  expect((await readers(await mint('user:co'))).text).toBe(FORBIDDEN);
  expect((await settings(w)).status).toBe(200);
  for (const change of [{ op: 'withdraw', from: uids('r') }, { op: 'restrict', uids: uids('r2'), ceiling: 'none' }, { op: 'archive' }] as ChannelChange[]) expect((await manage(w, change)).status, change.op).toBe(200);
  expect((await decline(r, true)).status).toBe(200);
  expect((await settings(owner)).body).toMatchObject({ archived: true, grants: [{ uid: 'user:r2' }, { uid: 'user:w' }] });
});

it('S-SS-13: the schema refuses what the core must never write', async () => {
  const { spaceId, id, w, manage } = await channel();
  await manage(w, { op: 'archive' });
  const alone = await newPrivateSpace();
  const room = "INSERT INTO rooms (id, is_comments, created_by, name, create_key, create_name) VALUES ('new', 0, 'user:owner', 'n', 'k', 'n')";
  const refused: [string, string, RegExp][] = [
    [alone.spaceId, room, /needs a shared space/],
    [spaceId, `UPDATE rooms SET archived = 0 WHERE id = '${id}'`, /stays archived/],
    [spaceId, `UPDATE rooms SET audience = audience - 1 WHERE id = '${id}'`, /never decreases/],
    [spaceId, `UPDATE rooms SET revision = revision - 1 WHERE id = '${id}'`, /never decreases/],
    [spaceId, `UPDATE rooms SET name = NULL WHERE id = '${id}'`, /CHECK/],
    [spaceId, `INSERT INTO room_grants (room_id, grantee, mode) VALUES ('${id}', 'member:user:x', 'r')`, /only a member/],
    [spaceId, "DELETE FROM members WHERE uid = 'user:w'", /keeps no room grant/],
    [spaceId, `INSERT INTO room_restricts (room_id, uid, mode, by_anchor) VALUES ('${id}', 'user:owner', 'r', 1)`, /nobody restricts/],
    [spaceId, "INSERT INTO rooms (id, is_comments, created_by, name, create_key, create_name) VALUES ('new', 0, 'user:w', 'n', 'release', 'n')", /UNIQUE/],
    [spaceId, "INSERT INTO rooms (id, subject, is_comments, created_by, name) VALUES ('new', '/d', 1, 'user:w', 'n')", /CHECK/],
  ];
  for (const [where, sql, why] of refused) {
    const said = await withCore(where, ({ store }) => {
      try {
        store.exec(sql).toArray();
        return 'nothing';
      } catch (e) {
        return String(e);
      }
    });
    expect(said, sql).toMatch(why);
  }
});
