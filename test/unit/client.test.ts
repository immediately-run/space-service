// client.test.ts (Node only) — the client's comment calls against the real service: what they send
// is accepted, and what an error carries reaches the caller.
import { expect, inject, it } from 'vitest';
import { SpaceClient } from '../../src/client/spaceClient';
import { MAX_MESSAGE_BYTES } from '../../src/core/protocol';
import { LocalHost } from '../../src/local/host';
import { mint } from '../lib/harness';

it('sends, reads, removes, moves and limits comments, and passes on an error’s details', async () => {
  const host = new LocalHost({ dataDir: ':memory:', config: inject('localConfig') });
  const as = async (uid: string) => {
    const token = await mint(uid);
    return new SpaceClient({ origin: 'http://x', spaceId: 's', token: () => token, fetch: (url, init) => host.handle(new Request(url, init)) });
  };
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
