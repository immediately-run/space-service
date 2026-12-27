// client.test.ts (Node only) — the client's comment and channel calls against the real service: what
// they send is accepted, and what an error carries reaches the caller.
import { expect, inject, it } from 'vitest';
import { SpaceClient } from '../../src/client/spaceClient';
import { MAX_MESSAGE_BYTES } from '../../src/core/protocol';
import { LocalHost } from '../../src/local/host';
import { mint } from '../lib/harness';

/** A host of its own, and a client of it for each person. */
function service(more: object = {}) {
  const host = new LocalHost({ dataDir: ':memory:', config: { ...inject('localConfig'), ...more } });
  const as = async (uid: string) => {
    const token = await mint(uid);
    return new SpaceClient({ origin: 'http://x', spaceId: 's', token: () => token, fetch: (url, init) => host.handle(new Request(url, init)) });
  };
  return { host, as };
}

it('sends, reads, removes, moves and limits comments, and passes on an error’s details', async () => {
  const { host, as } = service();
  const [owner, reader] = [await as('user:owner'), await as('user:r')];
  try {
    await owner.create('personal');
    await owner.put('/doc', 1);
    expect(await owner.roomSend({ subject: '/doc', retryKey: 'k', body: 'x' })).toEqual({ ok: false, error: 'notShared' });
    expect(await owner.setRole('user:r', 'reader')).toEqual({ ok: false, error: 'notShared' });
    expect(await owner.convertSpaceToShared()).toEqual({ ok: true, seq: 1 });
    await owner.setRole('user:r', 'reader');
    expect(await owner.members()).toMatchObject({ ok: true, kind: 'shared' });
    expect(await reader.roomInfo('/doc')).toEqual({ ok: true, room: null });

    const sent = await reader.roomSend({ subject: '/doc', retryKey: 'k', body: 'hi', loci: ['object:a'] });
    if (!sent.ok) throw new Error(sent.error);
    const { roomId, mark } = sent;
    expect(await owner.roomInfo('/doc', mark)).toEqual({ ok: true, markOk: true, room: { id: roomId, first: mark, last: mark, unreadHead: mark } });
    expect(await owner.roomRead(roomId, { at: mark })).toMatchObject({ ok: true, more: false, messages: [{ body: 'hi', loci: ['object:a'] }] });
    const lost = { position: 1, id: 'lost' };
    expect(await owner.roomRead(roomId, { after: lost })).toEqual({ ok: true, gone: true, first: mark, last: mark });

    expect(await owner.roomRemove(roomId, lost)).toEqual({ ok: false, error: 'gone', first: mark, last: mark });
    expect(await reader.roomSend({ subject: '/doc', retryKey: 'long', body: 'x'.repeat(MAX_MESSAGE_BYTES) })).toEqual({ ok: false, error: 'tooLarge', limitBytes: MAX_MESSAGE_BYTES });
    expect(await owner.commit([{ op: 'delete', path: '/doc' }, { op: 'put', path: '/new', data: 1, basedOn: 9 }])).toEqual({ ok: false, error: 'conflict', paths: ['/new'] });
    expect(await owner.commit([{ op: 'delete', path: '/doc' }, { op: 'put', path: '/new', data: 1 }], { moves: [{ from: '/doc', to: '/new' }] })).toEqual({ ok: true, seq: 2, unmoved: [] });

    expect(await owner.setCommentPolicy('writers')).toEqual({ ok: true });
    expect(await reader.commentPolicy()).toEqual({ ok: true, who: 'writers', mayComment: false, mayManage: false });
    expect(await reader.roomSend({ subject: '/new', retryKey: 'k2', body: 'x' })).toEqual({ ok: false, error: 'commentsOff', who: 'writers' });
    expect(await reader.roomRemove(roomId, mark, 'k')).toEqual({ ok: true });
    for (let i = 0; i < 27; i++) await reader.roomSend({ subject: '/new', retryKey: 'k', body: 'hi' });
    expect(await reader.roomSend({ subject: '/new', retryKey: 'k', body: 'hi' })).toMatchObject({ ok: true, removed: true });
    expect(await reader.roomSend({ subject: '/new', retryKey: 'k', body: 'hi' })).toEqual({ ok: false, error: 'quotaExceeded', limit: 'senderRate', retryAfter: expect.any(Number) });
  } finally {
    host.stop();
  }
});

it('makes, manages, lists, declines and writes to a channel', async () => {
  const { host, as } = service();
  const [owner, reader] = [await as('user:owner'), await as('user:r')];
  try {
    await owner.create('shared');
    await owner.setRole('user:r', 'reader');
    const made = await reader.roomCreate('key', 'plans');
    if (!made.ok) throw new Error(made.error);
    const { roomId } = made;
    expect(await owner.roomManage(roomId, 1, { op: 'grant', to: 'everyone', right: 'rw' })).toEqual({ ok: true, revision: 2 });
    expect(await owner.roomReaders(roomId)).toEqual({ ok: true, audienceRevision: 2, anchor: 'user:owner', everyone: true, readers: ['user:r'] });
    expect(await owner.channelSend({ roomId, audienceRevision: 1, retryKey: 'k', body: 'hi' })).toEqual({ ok: false, error: 'audienceChanged' });
    const sent = await owner.channelSend({ roomId, audienceRevision: 2, retryKey: 'k', body: 'hi' });
    if (!sent.ok) throw new Error(sent.error);
    expect(await reader.roomAdminInfo(roomId)).toEqual({ ok: true, revision: 2, name: 'plans', creator: 'user:r', archived: false, everyone: 'rw', grants: [{ uid: 'user:r', right: 'rw' }], restrictions: [] });
    expect(await reader.roomSelf(roomId)).toEqual({ ok: true, declined: false, revision: 0 });
    expect(await owner.roomList({ limit: 1 })).toEqual({ ok: true, more: false, channels: [{ id: roomId, name: 'plans', right: 'rw', mayManage: true, revision: 2, audienceRevision: 2, head: sent.mark }] });
    expect(await reader.roomSelf(roomId, { declined: true, revision: 0 })).toEqual({ ok: true, declined: true, revision: 1 });
    expect(await reader.roomList()).toEqual({ ok: true, more: false, channels: [{ id: roomId, name: 'plans' }] });
    const reply = await owner.channelSend({ roomId, audienceRevision: 2, retryKey: 'k2', body: 'also', re: sent.mark });
    if (!reply.ok) throw new Error(reply.error);
    expect(await owner.readRoots(roomId, { limit: 1 })).toMatchObject({ ok: true, roots: [{ mark: sent.mark, summary: { replies: 1 } }], last: sent.mark, more: false });
    expect(await owner.readThread(roomId, sent.mark)).toMatchObject({ ok: true, root: { mark: sent.mark }, messages: [{ body: 'also', re: sent.mark }], last: reply.mark, more: false });
    const edit = (retryKey: string, body: string) => owner.channelEvent({ roomId, audienceRevision: 2, retryKey, target: sent.mark, event: { kind: 'edit', expected: sent.mark, body, originalKey: 'k' } });
    const edited = await edit('e', 'hello');
    if (!edited.ok) throw new Error(edited.error);
    expect(await edit('e2', 'hey')).toEqual({ ok: false, error: 'conflict', revision: edited.mark });
    await owner.channelEvent({ roomId, audienceRevision: 2, retryKey: 'like', target: sent.mark, event: { kind: 'reaction', name: 'like', present: true } });
    expect(await owner.readRoots(roomId)).toMatchObject({ ok: true, roots: [{ mark: sent.mark, body: 'hello', revision: edited.mark, reactions: [{ name: 'like', count: 1, mine: true }] }] });
    expect(await owner.archivedComments()).toEqual({ ok: true, rooms: [], more: false });
  } finally {
    host.stop();
  }
});

it('has no channels on a service that was not told to have them', async () => {
  const { host, as } = service({ CHANNELS: undefined });
  const owner = await as('user:owner');
  try {
    await owner.create('shared');
    const off = { ok: false, error: 'unavailable', retryAfter: expect.any(Number) };
    expect(await owner.roomList()).toEqual(off);
    expect(await owner.roomCreate('key', 'plans')).toEqual(off);
  } finally {
    host.stop();
  }
});
