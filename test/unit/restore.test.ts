// restore.test.ts (Node only) — a space's database put back from a copy, with no code of ours
// running (MAILBOXES_SPEC R-MB-8, G-MB-3): the positions come round again, and an old mark never
// passes for the message that has its position now.
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, inject, it } from 'vitest';
import { verbPath } from '../../src/core/http';
import { objectName, TENANT } from '../../src/core/names';
import type { Mark, Verb } from '../../src/core/protocol';
import { LocalHost, spaceFile } from '../../src/local/host';
import { mint } from '../lib/harness';

it('a mark from before a restore is gone, after one restore and after a second from the same copy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'space-service-'));
  const file = join(dir, spaceFile(objectName(TENANT, 's')));
  const copy = join(dir, 'copy');
  const token = await mint('user:owner');
  let host = new LocalHost({ dataDir: dir, config: inject('localConfig') });
  const verb = async (name: Verb, body: object = {}) => {
    const res = await host.handle(new Request(`http://x${verbPath('s', name)}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    return (await res.json()) as any;
  };
  const send = (retryKey: string, more: object = {}) => verb('roomSend', { subject: '/doc', retryKey, body: retryKey, ...more });
  const restore = () => {
    host.stop();
    for (const suffix of ['-wal', '-shm']) rmSync(file + suffix, { force: true });
    copyFileSync(copy, file);
    host = new LocalHost({ dataDir: dir, config: inject('localConfig') });
  };
  try {
    await host.core(objectName(TENANT, 's')).create(token, 'shared');
    await verb('put', { path: '/doc', data: 1 });
    await verb('setRole', { uid: 'user:r', role: 'reader' });
    const kept = await send('kept');
    host.stop();
    copyFileSync(file, copy);
    host = new LocalHost({ dataDir: dir, config: inject('localConfig') });

    const lost: Mark[] = [(await send('before the first restore')).mark];
    for (const life of ['first', 'second']) {
      restore();
      const now = (await send(`after the ${life} restore`)).mark as Mark;
      for (const mark of lost) {
        expect(mark.position).toBe(now.position);
        const gone = { gone: true, first: kept.mark, last: now };
        expect(await verb('roomRead', { roomId: kept.roomId, after: mark })).toEqual(gone);
        expect(await verb('roomRead', { roomId: kept.roomId, at: mark })).toEqual(gone);
        expect((await verb('roomInfo', { subject: '/doc', checkMark: mark })).markOk).toBe(false);
        expect(await send('an answer', { re: mark })).toEqual({ error: 'gone', first: kept.mark, last: now });
      }
      // What the copy held is as it was.
      expect((await verb('roomRead', { roomId: kept.roomId, after: kept.mark })).messages).toHaveLength(1);
      lost.push(now);
      // The key of a message the restore lost is free again, and gives a new mark: an id made from
      // the key, the position or the text would repeat here.
      restore();
      const again = (await send(`after the ${life} restore`)).mark as Mark;
      expect(again.position).toBe(now.position);
      expect(again.id).not.toBe(now.id);
    }
  } finally {
    host.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
