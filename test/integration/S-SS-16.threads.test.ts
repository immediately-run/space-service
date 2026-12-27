// S-SS-16 — threads in a channel: what a reply belongs to, what a root says about its replies, and
// pages of both that never read the rest (THREADED_CHAT_SPEC §3, R-TC-4; IR-335).
import { expect, it } from 'vitest';
import { KIND, MAX_MESSAGE_BYTES, ROOM_LIMITS, ROOM_READ_BYTES, type Mark, type RoomMessage, type ThreadRoot, type ThreadSummary } from '../../src/core/protocol';
import { REPLIES, ROOTS, send as sendDirect } from '../../src/core/rooms';
import { LAST_REPLY_OF, LATEST_REPLIES } from '../../src/core/threads';
import { channel, switchOn, SEND } from '../lib/channels';
import { api } from '../lib/harness';
import { keepData, restart, withCore } from '#host';

const FORBIDDEN = '{"error":"forbidden"}';
const uids = (...names: string[]) => names.map((n) => `user:${n}`);
const DOC = '/doc';

/** A channel that everyone in the space writes to. */
async function threads(limits: Parameters<typeof channel>[0] = {}) {
  const c = await channel({ senderRoomMessages: 5_000, ...limits });
  await c.manage(c.w, { op: 'grant', to: 'everyone', right: 'rw' });
  const audienceRevision = await c.audience();
  const say = (token: string, body: string, re?: Mark, more: object = {}) => api(c.spaceId, token, 'roomSend', { roomId: c.id, audienceRevision, retryKey: body.slice(0, 100), body, ...(re ? { re } : {}), ...more });
  const said = async (token: string, body: string, re?: Mark) => (await say(token, body, re)).body.mark as Mark;
  const roots = (token: string, more: object = {}) => api(c.spaceId, token, 'readRoots', { roomId: c.id, ...more });
  const thread = (token: string, root: Mark, more: object = {}) => api(c.spaceId, token, 'readThread', { roomId: c.id, root, ...more });
  const remove = (token: string, mark: Mark) => api(c.spaceId, token, 'roomRemove', { roomId: c.id, mark });
  const summaryOf = async (root: Mark): Promise<ThreadSummary> => (await thread(c.owner, root)).body.root.summary;
  return { ...c, audienceRevision, say, said, roots, thread, remove, summaryOf };
}
type Threads = Awaited<ReturnType<typeof threads>>;

/** What each root should say, worked out from the raw log alone. */
async function replay({ read, owner }: Threads): Promise<{ root: Mark; summary: ThreadSummary }[]> {
  const log: RoomMessage[] = [];
  for (let more = true; more; ) {
    const { body } = await read(owner, log.length ? { after: log[log.length - 1].mark } : {});
    log.push(...body.messages);
    more = body.more;
  }
  expect(log.map((m) => m.mark.position)).toEqual(log.map((_, i) => i + 1));
  const ordinary = log.filter((m) => m.kind === KIND.message);
  return ordinary.filter((m) => !m.root).map(({ mark }) => {
    const replies = ordinary.filter((m) => m.root?.id === mark.id && !m.removed).reverse();
    return { root: mark, summary: { replies: replies.length, last: replies[0] ? { mark: replies[0].mark, ts: replies[0].ts } : null, repliers: [...new Set(replies.map((m) => m.sender))].slice(0, 3) } };
  });
}
const listed = async ({ roots, owner }: Threads) => ((await roots(owner)).body.roots as ThreadRoot[]).map(({ mark, summary }) => ({ root: mark, summary }));

it('S-SS-16: two threads run through one another, and each pages by itself while the raw log stays whole (G-TC-2)', async () => {
  const t = await threads();
  const { w, r, r2, owner, said, thread, roots, read } = t;
  const a1 = await said(w, 'A1');
  const b2 = await said(r, 'B2');
  const a3 = await said(r, 'A3', a1);
  const a4 = await said(r2, 'A4', a3);
  const b5 = await said(w, 'B5', b2);

  const first = (await thread(owner, a1, { limit: 1 })).body;
  expect(first).toMatchObject({ root: { mark: a1, body: 'A1' }, messages: [{ mark: a3, body: 'A3', re: a1, root: a1 }], last: a3, more: true });
  const second = (await thread(owner, a1, { limit: 1, after: first.last })).body;
  // A reply to a reply keeps what it answers, and is in the thread of the first message.
  expect(second).toMatchObject({ root: { mark: a1 }, messages: [{ mark: a4, body: 'A4', re: a3, root: a1 }], last: a4, more: false });
  expect((await thread(owner, a1, { after: a4 })).body).toMatchObject({ messages: [], last: null, more: false });

  const page = (await roots(owner, { limit: 1 })).body;
  expect(page).toMatchObject({ roots: [{ mark: a1, body: 'A1', summary: { replies: 2, last: { mark: a4 }, repliers: uids('r2', 'r') } }], last: a1, more: true });
  expect(page.roots[0].root).toBeUndefined();
  expect((await roots(owner, { limit: 1, after: page.last })).body).toMatchObject({ roots: [{ mark: b2, summary: { replies: 1, last: { mark: b5 }, repliers: uids('w') } }], last: b2, more: false });

  const raw = (await read(owner)).body.messages as RoomMessage[];
  expect(raw.map((m) => [m.mark.position, m.body])).toEqual([[1, 'A1'], [2, 'B2'], [3, 'A3'], [4, 'A4'], [5, 'B5']]);
  // From a message alone, a reader finds the thread to open.
  expect((await read(owner, { at: a4 })).body.messages[0].root).toEqual(a1);
  // Only its sender is told a message's retry key, here as in the raw log.
  expect([(await thread(r, a1)).body.messages[0].retryKey, (await thread(w, a1)).body.messages[0].retryKey]).toEqual(['A3', undefined]);
});

it('S-SS-16: only a message of this channel that is still there is answered, and nobody says which thread it is', async () => {
  const t = await threads();
  const { spaceId, owner, w, r, create, send, say, said, remove, read, audienceRevision } = t;
  const a = await said(w, 'a');
  const reply = await said(r, 'reply', a);
  await api(spaceId, owner, 'put', { path: DOC, data: 1 });
  const comment = (await api(spaceId, w, 'roomSend', { subject: DOC, retryKey: 'comment', body: 'comment' })).body.mark as Mark;
  const other = (await create(w, 'other')).body.roomId as string;
  const elsewhere = (await send(w, 'elsewhere', undefined, 'elsewhere', other)).body.mark as Mark;
  const removed = await said(r, 'removed', a);
  await remove(r, removed);
  const log = (await read(owner)).body.messages as RoomMessage[];
  const announcement = log[log.length - 1].mark;
  expect(log[log.length - 1]).toMatchObject({ kind: KIND.removed, re: removed });

  const bounds = { error: 'gone', first: a, last: announcement };
  for (const re of [comment, elsewhere, removed, announcement, { position: a.position, id: reply.id }, { position: 99, id: a.id }]) {
    expect((await say(w, 'no', re)).body).toEqual(bounds);
  }
  for (const more of [{ root: a }, { re: a, root: a }, { re: { ...a, root: 1 } }, { re: a.position }, { thread_root: 1 }]) expect((await say(w, 'no', undefined, more)).body).toEqual({ error: 'invalid' });
  // The parent is looked at last: whoever may not write, or saw other readers, is not told of it.
  expect((await say(w, 'no', removed, { audienceRevision: audienceRevision - 1 })).body).toEqual({ error: 'audienceChanged' });
  expect(((await read(owner)).body.messages as RoomMessage[]).length).toBe(log.length);

  // A root that is removed closes its thread, also to an answer to a reply that is still there.
  const late = await say(r, 'late', a);
  await remove(w, a);
  expect((await say(r, 'more', a)).body.error).toBe('gone');
  expect((await say(r, 'more', reply)).body.error).toBe('gone');
  // What was stored before still gives its receipt, with the same parent and with no other.
  expect((await say(r, 'late', a)).text).toBe(late.text);
  expect((await say(r, 'late', reply)).body).toEqual({ error: 'conflict' });
  expect((await say(r, 'late')).body).toEqual({ error: 'conflict' });
});

it('S-SS-16: a removed root keeps its thread, and a removed reply the ones below it', async () => {
  const t = await threads();
  const { w, r, r2, owner, said, thread, roots, remove, summaryOf } = t;
  const a = await said(w, 'a');
  const middle = await said(r, 'middle', a);
  const below = await said(r2, 'below', middle);
  await remove(r, middle);
  expect((await thread(owner, a)).body.messages).toMatchObject([{ mark: middle, removed: true, body: '', root: a }, { mark: below, body: 'below', re: middle, root: a }]);
  expect(await summaryOf(a)).toMatchObject({ replies: 1, last: { mark: below }, repliers: uids('r2') });

  await remove(w, a);
  expect((await roots(owner)).body.roots).toMatchObject([{ mark: a, removed: true, body: '', summary: { replies: 1, last: { mark: below } } }]);
  expect((await thread(owner, a)).body.messages.map((m: RoomMessage) => m.mark)).toEqual([middle, below]);
  // The last one can still be removed. Then nothing is left to say.
  await remove(r2, below);
  await remove(r2, below);
  expect(await summaryOf(a)).toEqual({ replies: 0, last: null, repliers: [] });
});

it('S-SS-16: what roots say is what the raw log says, after removals, retries, a failure and a restart', async () => {
  await keepData();
  const t = await threads();
  const { spaceId, id, owner, w, r, r2, co, audienceRevision, say, said, remove, read } = t;
  const people = [w, r, r2, co, owner];
  const all: { mark: Mark; by: string; root: Mark }[] = [];
  const gone = new Set<string>();
  // Always the same numbers, so that a failure can be run again.
  let seed = 7;
  const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 60; i++) {
    const by = people[pick(people.length)];
    const live = all.filter((m) => !gone.has(m.mark.id));
    const open = live.filter((m) => !gone.has(m.root.id));
    if (live.length > 5 && pick(3) === 0) {
      const m = live[pick(live.length)];
      await remove(pick(2) ? m.by : owner, m.mark);
      gone.add(m.mark.id);
    } else {
      const parent = i > 2 && open.length ? open[pick(open.length)] : null;
      const mark = await said(by, `m${i}`, parent?.mark);
      if (pick(4) === 0) expect((await say(by, `m${i}`, parent?.mark)).body.mark).toEqual(mark);
      all.push({ mark, by, root: parent?.root ?? mark });
    }
    if (i % 12 === 11) expect(await listed(t)).toEqual(await replay(t));
  }
  const settled = await listed(t);
  // The scenario did reach what it is about.
  expect(settled.some(({ summary }) => summary.repliers.length === 3)).toBe(true);
  expect(all.some((m) => gone.has(m.mark.id) && m.root.id !== m.mark.id)).toBe(true);

  // A write that fails halfway leaves nothing: no message, no count, no removal.
  const before = (await read(owner)).text;
  const reply = all.find((m) => !gone.has(m.mark.id) && !gone.has(m.root.id) && m.root.id !== m.mark.id)!;
  await withCore(spaceId, (core) => {
    core.store.script("CREATE TRIGGER broken BEFORE UPDATE OF head ON rooms BEGIN SELECT RAISE(ABORT, 'broken'); END");
    const as = (uid: string) => ({ uid, exp: core.clock.now() + 60_000 });
    expect(() => core.request('roomSend', as('user:w'), { roomId: id, audienceRevision, retryKey: 'lost', body: 'lost', re: reply.mark })).toThrow('broken');
    expect(() => core.request('roomRemove', as('user:owner'), { roomId: id, mark: reply.mark })).toThrow('broken');
  });
  await withCore(spaceId, (core) => core.store.script('DROP TRIGGER broken'));
  expect((await read(owner)).text).toBe(before);
  expect(await listed(t)).toEqual(settled);

  await restart();
  expect(await listed(t)).toEqual(settled);
  expect(await replay(t)).toEqual(settled);
});

it('S-SS-16: the last replier removed, the one before is the last, however much was removed between them', async () => {
  const t = await threads();
  const { w, r, r2, co, said, remove, summaryOf } = t;
  const a = await said(w, 'a');
  const replies = [];
  for (const [who, body] of [[r, 'r1'], [r2, 'r2'], [co, 'co1'], [w, 'w1'], [r, 'r3'], [r, 'r4']] as const) replies.push(await said(who, body, a));
  const [, , , w1, r3, r4] = replies;
  expect(await summaryOf(a)).toMatchObject({ replies: 6, last: { mark: r4 }, repliers: uids('r', 'w', 'co') });
  await remove(r, r4);
  expect(await summaryOf(a)).toMatchObject({ replies: 5, last: { mark: r3 }, repliers: uids('r', 'w', 'co') });
  await remove(r, r3);
  // `r` is still there, with the first reply, but three others wrote after that.
  expect(await summaryOf(a)).toMatchObject({ replies: 4, last: { mark: w1 }, repliers: uids('w', 'co', 'r2') });
});

it('S-SS-16: after an older version removed a reply, every other reply can still be removed', async () => {
  const t = await threads();
  const { spaceId, id, owner, w, r, r2, said, remove, thread, summaryOf } = t;
  const a = await said(w, 'a');
  /** What the version before `0007` does to a reply: it knows nothing of the counts for threads. */
  const removeAsBefore = (mark: Mark) =>
    withCore(spaceId, (core) => core.store.exec('UPDATE room_messages SET payload = NULL, removed = 1 WHERE room_id = ? AND position = ?', id, mark.position).toArray());

  // One had two replies, and the older version removed the first.
  const first = await said(r, 'first', a);
  const second = await said(r, 'second', a);
  await removeAsBefore(first);
  // The other had one, which the older version removed, and answered again.
  await removeAsBefore(await said(r2, 'only', a));
  const again = await said(r2, 'again', a);
  expect(await summaryOf(a)).toMatchObject({ last: { mark: again }, repliers: uids('r2', 'r') });

  // The sender's own removal, and the owner's.
  expect((await remove(r, second)).status).toBe(200);
  expect(await summaryOf(a)).toMatchObject({ last: { mark: again }, repliers: uids('r2') });
  expect((await remove(owner, again)).status).toBe(200);
  expect(await summaryOf(a)).toMatchObject({ last: null, repliers: [] });
  expect((await thread(owner, a)).body.messages.map((m: RoomMessage) => m.body)).toEqual(['', '', '', '']);

  // They are counted from none again.
  const later = await said(r, 'later', a);
  expect(await summaryOf(a)).toMatchObject({ last: { mark: later }, repliers: uids('r') });
  expect((await remove(r, later)).status).toBe(200);
});

it('S-SS-16: a mark that no message has is gone, and one of another list is refused', async () => {
  const t = await threads();
  const { spaceId, owner, w, r, x, id, said, roots, thread, manage, remove } = t;
  const a = await said(w, 'a');
  const reply = await said(r, 'reply', a);
  const b = await said(w, 'b');
  const inB = await said(r, 'in b', b);
  await remove(r, inB);
  const last = { position: 5, id: expect.any(String) };
  const announcement = (await api(spaceId, owner, 'roomRead', { roomId: id, after: inB })).body.messages[0].mark as Mark;
  // The position was used again after a restore: the same number, another message.
  const reused = { position: a.position, id: crypto.randomUUID() };
  const isGone = { gone: true, first: a, last };
  expect((await roots(owner, { after: reused })).body).toEqual(isGone);
  expect((await thread(owner, reused)).body).toEqual(isGone);
  expect((await thread(owner, a, { after: { ...reply, id: b.id } })).body).toEqual(isGone);

  const invalid = { error: 'invalid' };
  for (const after of [reply, announcement]) expect((await roots(owner, { after })).body).toEqual(invalid);
  for (const root of [reply, announcement]) expect((await thread(owner, root)).body).toEqual(invalid);
  for (const after of [b, inB, announcement]) expect((await thread(owner, a, { after })).body).toEqual(invalid);
  for (const more of [{ at: a }, { limit: 0 }, { limit: 101 }, { limit: null }, { after: null }, { extra: 1 }]) {
    expect((await roots(owner, more)).body).toEqual(invalid);
    expect((await thread(owner, a, more)).body).toEqual(invalid);
  }
  expect((await api(spaceId, owner, 'readThread', { roomId: id })).body).toEqual(invalid);

  // Whoever cannot read the channel gets one answer, whatever they ask; comments have no threads.
  await manage(w, { op: 'withdraw', from: 'everyone' });
  await api(spaceId, owner, 'put', { path: DOC, data: 1 });
  const comments = (await api(spaceId, w, 'roomSend', { subject: DOC, retryKey: 'c', body: 'c' })).body;
  for (const token of [r, x]) {
    for (const mark of [a, reply, reused]) expect([(await roots(token, { after: mark })).text, (await thread(token, mark)).text]).toEqual([FORBIDDEN, FORBIDDEN]);
  }
  expect((await api(spaceId, w, 'readRoots', { roomId: comments.roomId })).text).toBe(FORBIDDEN);
  expect((await api(spaceId, w, 'readThread', { roomId: comments.roomId, root: comments.mark })).text).toBe(FORBIDDEN);

  // An archived channel is still read; with reading switched off, none is.
  await manage(w, { op: 'archive' });
  expect((await roots(w)).body.roots).toHaveLength(2);
  await switchOn(spaceId, SEND);
  expect([(await roots(w)).status, (await thread(w, a)).status]).toEqual([503, 503]);
  expect((await roots(r)).text).toBe(FORBIDDEN);
});

it('S-SS-16: a row of the service that points into a thread is no message of it', async () => {
  const t = await threads();
  const { spaceId, id, owner, w, r, say, said, thread, summaryOf } = t;
  const a = await said(w, 'a');
  const reply = await said(r, 'reply', a);
  // No verb writes such a row yet. Events will (IR-338), and the schema allows it already.
  const event: Mark = { position: 3, id: 'event' };
  await withCore(spaceId, (core) => {
    core.store.exec("INSERT INTO room_messages (room_id, position, id, sender, ts, kind, form, payload, thread_root) VALUES (?, ?, ?, 'user:w', 1, ?, 1, ?, ?)", id, event.position, event.id, KIND.removed, JSON.stringify({ body: 'event' }), a.position).toArray();
    core.store.exec('UPDATE rooms SET head = ? WHERE id = ?', event.position, id).toArray();
  });
  const after = await said(w, 'after', a);
  expect(after.position).toBe(event.position + 1);
  expect((await say(r, 'no', event)).body.error).toBe('gone');
  expect((await thread(owner, a, { after: event })).body).toEqual({ error: 'invalid' });
  expect((await thread(owner, a)).body.messages.map((m: RoomMessage) => m.mark)).toEqual([reply, after]);
  expect(await summaryOf(a)).toMatchObject({ replies: 2, last: { mark: after } });
});

it('S-SS-16: in a full channel a sparse thread and the roots are found by their indexes', async () => {
  const t = await threads();
  const { spaceId, id, owner, thread, roots, audienceRevision, remove } = t;
  const full = ROOM_LIMITS.roomMessages;
  // In one turn: through the verb's own function, without a request for each.
  const marks = await withCore(spaceId, (core) => {
    const limits = { ...ROOM_LIMITS, senderRate: 1e9, senderRoomMessages: 1e9 };
    const out: Mark[] = [];
    core.store.transaction(() => {
      for (let i = 1; i <= full; i++) {
        // The first message has four replies, far apart; the second has most of the others.
        const re = i === 1 || i % 50 === 2 ? null : i % 1000 === 0 ? out[0] : out[1];
        const { body } = sendDirect(core.store, 'user:w', 'writer', { roomId: id, retryKey: `k${i}`, content: { body: `m${i}`, loci: [], re, audience: audienceRevision } }, limits, core.channels, 1);
        out.push(body.mark as Mark);
      }
    });
    return out;
  });
  expect(marks[full - 1].position).toBe(full);
  const sparse = (await thread(owner, marks[0])).body;
  expect(sparse.messages.map((m: RoomMessage) => m.mark.position)).toEqual([1000, 2000, 3000, 4000, 5000]);
  expect(sparse.root.summary).toMatchObject({ replies: 5, last: { mark: marks[full - 1] } });
  expect((await roots(owner)).body).toMatchObject({ more: true, roots: { length: 100 } });

  const plan = (sql: string, ...params: unknown[]) => withCore(spaceId, (core) => core.store.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).toArray().map((s) => s.detail));
  const plans = {
    roots: await plan(ROOTS, id, 0, 10),
    replies: await plan(REPLIES, id, 1, 1, 10),
    latest: await plan(LATEST_REPLIES, id, 1),
    lastOf: await plan(LAST_REPLY_OF, id, 1, 'user:w'),
  };
  for (const steps of Object.values(plans)) expect(steps.filter((s) => /^SCAN|TEMP B-TREE/.test(s))).toEqual([]);
  expect(plans.roots[0]).toMatch(/^SEARCH m USING INDEX room_messages_roots \(room_id=\? AND position>\?\)/);
  expect(plans.replies[0]).toMatch(/^SEARCH m USING INDEX room_messages_threads \(room_id=\? AND thread_root=\? AND position>\?\)/);
  expect(plans.latest[0]).toMatch(/^SEARCH s USING INDEX room_thread_senders_latest \(room_id=\? AND root=\?/);
  expect(plans.lastOf[0]).toMatch(/^SEARCH room_messages USING INDEX room_messages_thread_senders \(room_id=\? AND thread_root=\? AND sender=\?/);

  await remove(owner, marks[full - 1]);
  expect((await thread(owner, marks[0])).body.root.summary).toMatchObject({ replies: 4, last: { mark: marks[3999] } });
}, 60_000);

it('S-SS-16: a page of the largest messages stays within its bytes, its root included, and none is left out', async () => {
  const t = await threads();
  const { w, r, owner, said, thread, roots, read } = t;
  // Two bytes in the answer for each of these, and one in what is counted per character.
  const big = (i: number) => `${i}`.padEnd((MAX_MESSAGE_BYTES - 200) / 2, '"');
  const a = await said(w, big(0));
  for (let i = 1; i <= 70; i++) await said(i % 2 ? w : r, big(i), a);
  for (let i = 71; i <= 140; i++) await said(w, big(i));

  const follow = async (fetch: (after?: Mark) => Promise<{ text: string; body: any }>, rows: string) => {
    const seen: number[] = [];
    for (let after: Mark | undefined, more = true; more; ) {
      const { text, body } = await fetch(after);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(ROOM_READ_BYTES);
      if (body.more) expect(Buffer.byteLength(text)).toBeGreaterThan(ROOM_READ_BYTES - 2 * MAX_MESSAGE_BYTES);
      seen.push(...body[rows].map((m: RoomMessage) => m.mark.position));
      after = body[rows].at(-1).mark;
      more = body.more;
    }
    return seen;
  };
  const upTo = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
  expect(await follow((after) => thread(owner, a, after ? { after } : {}), 'messages')).toEqual(upTo(2, 71));
  expect(await follow((after) => roots(owner, after ? { after } : {}), 'roots')).toEqual([1, ...upTo(72, 141)]);
  expect(await follow((after) => read(owner, after ? { after } : {}), 'messages')).toEqual(upTo(1, 141));
}, 60_000);
