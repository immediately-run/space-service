// S-SS-18 — edits and reactions: what a message says now, how it got there, and that nothing of
// either is left once the message is removed (THREADED_CHAT_SPEC §3, R-TC-5; IR-338).
import { expect, it } from 'vitest';
import { KIND, MAX_MESSAGE_BYTES, REACTIONS, ROOM_LIMITS, type CurrentMessage, type Mark, type Reaction, type RoomMessage } from '../../src/core/protocol';
import { EVENT_COUNTS, REACTIONS_TO } from '../../src/core/events';
import { channel, switchOn, EVENT, READ, SEND } from '../lib/channels';
import { api, type ApiResult } from '../lib/harness';
import { keepData, restart, withCore } from '#host';

const FORBIDDEN = '{"error":"forbidden"}';
const uids = (...names: string[]) => names.map((n) => `user:${n}`);
const DOC = '/doc';

/** A channel that everyone in the space writes to. Unless a key is given, it is the text as sent. */
async function events(limits: Parameters<typeof channel>[0] = {}) {
  const c = await channel(limits);
  const { spaceId, id, owner } = c;
  await c.manage(c.w, { op: 'grant', to: 'everyone', right: 'rw' });
  const audienceRevision = await c.audience();
  const say = (token: string, body: string, re?: Mark, retryKey = body) => api(spaceId, token, 'roomSend', { roomId: id, audienceRevision, retryKey, body, ...(re ? { re } : {}) });
  const said = async (token: string, body: string, re?: Mark, retryKey = body) => (await say(token, body, re, retryKey)).body.mark as Mark;
  const event = (token: string, retryKey: string, target: Mark, what: object, more: object = {}) => api(spaceId, token, 'roomEvent', { roomId: id, audienceRevision, retryKey, target, event: what, ...more });
  const edit = (token: string, target: Mark, originalKey: string, expected: Mark, body: string, retryKey = body) => event(token, retryKey, target, { kind: 'edit', expected, body, originalKey });
  const react = (token: string, retryKey: string, target: Mark, name: Reaction, present = true) => event(token, retryKey, target, { kind: 'reaction', name, present });
  const remove = (token: string, mark: Mark, more: object = {}) => api(spaceId, token, 'roomRemove', { roomId: id, mark, ...more });
  /** Everything that pages of threads show to `token`, in the order of the log. */
  const folded = async (token = owner): Promise<CurrentMessage[]> => {
    const out: CurrentMessage[] = [];
    for (const { summary: _, ...root } of (await api(spaceId, token, 'readRoots', { roomId: id })).body.roots) out.push(root, ...(await api(spaceId, token, 'readThread', { roomId: id, root: root.mark })).body.messages);
    return out.sort((a, b) => a.mark.position - b.mark.position);
  };
  const now = async (mark: Mark, token = owner) => (await folded(token)).find((m) => m.mark.id === mark.id)!;
  const log = async (token = owner): Promise<RoomMessage[]> => {
    const out: RoomMessage[] = [];
    for (let more = true; more; ) {
      const { body } = await c.read(token, out.length ? { after: out[out.length - 1].mark } : {});
      out.push(...body.messages);
      more = body.more;
    }
    return out;
  };
  /** The tables that hold this text. */
  const holding = (text: string) =>
    withCore(spaceId, ({ store }) =>
      store
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'")
        .toArray()
        .filter(({ name }) => JSON.stringify(store.exec(`SELECT * FROM "${name}"`).toArray()).includes(text))
        .map(({ name }) => name),
    );
  /** What the limits count is what is there: messages and events, without what was removed. */
  const countsAgree = () =>
    withCore(spaceId, ({ store }) => {
      const counted = (by: string) => `SELECT ${by} AS k, COUNT(payload) AS messages, COALESCE(SUM(LENGTH(CAST(payload AS BLOB))), 0) AS bytes, COUNT(*) AS total FROM room_messages WHERE retry_key IS NOT NULL GROUP BY ${by} ORDER BY k`;
      expect(store.exec('SELECT sender AS k, messages, bytes, total FROM room_senders WHERE total > 0 ORDER BY k').toArray()).toEqual(store.exec(counted('sender')).toArray());
      const all = store.exec<{ messages: number; bytes: number }>(counted('room_id')).toArray();
      const sum = (key: 'messages' | 'bytes') => all.reduce((n, row) => n + row[key], 0);
      expect(store.exec('SELECT messages, bytes FROM room_space').one()).toEqual({ messages: sum('messages'), bytes: sum('bytes') });
      expect(store.exec('SELECT messages FROM rooms WHERE id = ?', id).one()).toEqual({ messages: sum('messages') });
      expect(store.exec('SELECT sender AS k, messages FROM room_sender_messages ORDER BY k').toArray()).toEqual(store.exec(`SELECT k, messages FROM (${counted('sender')})`).toArray());
    });
  return { ...c, audienceRevision, say, said, event, edit, react, remove, folded, now, log, holding, countsAgree };
}

/** What every message is now, for one reader, worked out from the raw log alone. */
function replay(log: RoomMessage[], uid: string): CurrentMessage[] {
  return log
    .filter((m) => m.kind === KIND.message)
    .map((m) => {
      const about = log.filter((e) => e.target?.id === m.mark.id && !e.removed);
      const out: CurrentMessage = { ...m };
      const set = new Map<Reaction, Set<string>>(REACTIONS.map((name) => [name, new Set()]));
      for (const { event, mark, sender } of about) {
        if (event!.kind === 'edit') Object.assign(out, { body: event!.body, revision: mark });
        else set.get(event!.name)![event!.present ? 'add' : 'delete'](sender);
      }
      const reactions = [...set].filter(([, who]) => who.size).map(([name, who]) => ({ name, count: who.size, ...(who.has(uid) ? { mine: true as const } : {}) }));
      return { ...out, ...(reactions.length ? { reactions } : {}) };
    });
}

it('S-SS-18: of two edits of one revision, one is stored, and the other learns which it has to replace (G-TC-2)', async () => {
  const { w, r, said, edit, now, log } = await events();
  const a = await said(w, 'first');
  const [one, two] = await Promise.all([edit(w, a, 'first', a, 'one'), edit(w, a, 'first', a, 'two')]);
  const [won, lost] = one.status === 200 ? [one, two] : [two, one];
  const text = won === one ? 'one' : 'two';
  expect(won.body).toEqual({ roomId: expect.any(String), mark: { position: 2, id: expect.any(String) } });
  expect([lost.status, lost.body]).toEqual([409, { error: 'conflict', revision: won.body.mark }]);
  expect(await now(a, r)).toMatchObject({ mark: a, body: text, revision: won.body.mark, sender: 'user:w' });

  // The same request again is answered from what is stored, also after a later edit.
  expect((await edit(w, a, 'first', a, text)).text).toBe(won.text);
  const third = await edit(w, a, 'first', won.body.mark, 'three');
  expect((await edit(w, a, 'first', a, text)).text).toBe(won.text);
  expect(await now(a)).toMatchObject({ body: 'three', revision: third.body.mark });
  // A mark with the right position and another id is no revision, and neither is the message once it was edited.
  for (const expected of [a, won.body.mark, { ...third.body.mark, id: a.id }]) expect((await edit(w, a, 'first', expected, 'four')).body).toEqual({ error: 'conflict', revision: third.body.mark });

  // The log keeps what was sent, and every step after it. The key that proves an edit is in none.
  const raw = await log(w);
  expect(raw.map((m) => [m.kind, m.body])).toEqual([['message', 'first'], ['edit', 'Message edited'], ['edit', 'Message edited']]);
  expect(raw[2]).toEqual({ mark: third.body.mark, sender: 'user:w', ts: expect.any(Number), kind: 'edit', body: 'Message edited', root: a, target: a, event: { kind: 'edit', expected: won.body.mark, body: 'three' }, retryKey: 'three' });
  expect((await log(r))[2]).not.toHaveProperty('retryKey');
  expect(JSON.stringify(raw.slice(1))).not.toContain('first');
});

it('S-SS-18: a reaction is as its last event says, for each person and name', async () => {
  const { w, r, r2, said, react, now, log } = await events();
  const a = await said(w, 'a');
  const on = await react(r, 'on', a, 'like');
  expect(on.body).toEqual({ roomId: expect.any(String), mark: { position: 2, id: expect.any(String) } });
  await react(r2, 'on', a, 'like');
  await react(r2, 'eyes', a, 'eyes');
  expect((await now(a, r)).reactions).toEqual([{ name: 'like', count: 2, mine: true }, { name: 'eyes', count: 1 }]);
  expect((await now(a, w)).reactions).toEqual([{ name: 'like', count: 2 }, { name: 'eyes', count: 1 }]);

  const off = await react(r, 'off', a, 'like', false);
  expect(off.body.mark.position).toBe(5);
  expect((await now(a, r)).reactions).toEqual([{ name: 'like', count: 1 }, { name: 'eyes', count: 1 }]);
  // A late retry of the first does not set it again.
  expect((await react(r, 'on', a, 'like')).text).toBe(on.text);
  expect((await now(a, r)).reactions).toEqual([{ name: 'like', count: 1 }, { name: 'eyes', count: 1 }]);
  // Said twice under two keys it is two events, and one reaction.
  await react(r, 'again', a, 'like');
  await react(r, 'and again', a, 'like');
  expect((await now(a, r)).reactions![0]).toEqual({ name: 'like', count: 2, mine: true });
  await react(r2, 'off', a, 'like', false);
  await react(r2, 'eyes off', a, 'eyes', false);
  await react(r, 'last', a, 'like', false);
  expect(await now(a, r)).not.toHaveProperty('reactions');
  expect((await log()).filter((m) => m.kind === 'reaction').map((m) => m.body)).toEqual(Array(9).fill('Reaction changed'));
});

it('S-SS-18: one key is one event: any other field is a conflict, and so is a message', async () => {
  const { spaceId, id, owner, w, manage, audienceRevision, say, said, event, edit, react, log, create } = await events();
  const a = await said(w, 'a');
  const b = await said(w, 'b');
  const first = await edit(w, a, 'a', a, 'new', 'key');
  const second = (await edit(w, a, 'a', first.body.mark, 'newer')).body.mark as Mark;
  const like = await react(w, 'like', a, 'like');
  await manage(w, { op: 'grant', to: uids('x'), right: 'r' });
  const other = (await create(w, 'other')).body.roomId as string;

  const conflict = { error: 'conflict' };
  const sent = { kind: 'edit', expected: a, body: 'new', originalKey: 'a' };
  for (const [target, change, more] of [
    [a, { expected: second }, {}],
    [a, { body: 'other' }, {}],
    [a, { originalKey: 'b' }, {}],
    [b, {}, {}],
    [a, {}, { audienceRevision: audienceRevision + 1 }],
    [a, {}, { roomId: other }],
  ] as const) expect((await event(w, 'key', target, { ...sent, ...change }, more)).body).toEqual(conflict);
  expect((await react(w, 'like', a, 'like', false)).body).toEqual(conflict);
  expect((await react(w, 'like', a, 'eyes')).body).toEqual(conflict);
  expect((await react(w, 'key', a, 'like')).body).toEqual(conflict);
  // One key is one thing across messages, comments and events.
  expect((await react(w, 'a', a, 'like')).body).toEqual(conflict);
  expect((await say(w, 'key')).body).toEqual(conflict);
  await api(spaceId, owner, 'put', { path: DOC, data: 1 });
  expect((await api(spaceId, w, 'roomSend', { subject: DOC, retryKey: 'like', body: 'like' })).body).toEqual(conflict);
  await api(spaceId, w, 'roomSend', { subject: DOC, retryKey: 'comment', body: 'comment' });
  expect((await react(w, 'comment', a, 'like')).body).toEqual(conflict);
  expect((await event(w, 'key', a, sent)).text).toBe(first.text);
  expect((await react(w, 'like', a, 'like')).text).toBe(like.text);
  expect(await log()).toHaveLength(5);
  expect(id).not.toBe(other);
});

it('S-SS-18: an edit is for whoever sent the message, from the app that sent it, and events for whoever may write', async () => {
  const { spaceId, id, owner, w, r, r2, x, manage, readers, audienceRevision, said, event, edit, react, remove, log, now } = await events();
  const a = await said(w, 'a');
  const mine = await said(r, 'mine', a);
  // Another person, the anchor owner, another person who learned the key, and another app of the same person.
  for (const [token, key] of [[r, 'a'], [owner, 'a'], [w, 'mine'], [w, 'A']] as const) expect((await edit(token, a, key, a, 'theirs')).text).toBe(FORBIDDEN);
  // The proof comes before the revision.
  expect((await edit(r, a, 'a', mine, 'theirs')).text).toBe(FORBIDDEN);

  // What a reaction or an edit can be about: an ordinary message of this channel that is still there.
  const like = (await react(r, 'like', a, 'like')).body.mark as Mark;
  const gone = await said(r, 'gone', a);
  await remove(r, gone);
  const raw = await log();
  const last = raw[raw.length - 1].mark;
  await api(spaceId, owner, 'put', { path: DOC, data: 1 });
  const comment = (await api(spaceId, w, 'roomSend', { subject: DOC, retryKey: 'c', body: 'c' })).body;
  for (const target of [like, gone, last, comment.mark, { ...a, id: mine.id }, { ...a, position: 99 }]) {
    expect((await react(r, 'no', target, 'like')).body).toEqual({ error: 'gone', first: a, last });
    expect((await edit(r, target, 'gone', target, 'no')).body).toEqual({ error: 'gone', first: a, last });
  }
  expect((await event(w, 'no', comment.mark, { kind: 'reaction', name: 'like', present: true }, { roomId: comment.roomId })).text).toBe(FORBIDDEN);

  // An event has readers too: whom the sender was not shown stops it.
  const reaction = { kind: 'reaction', name: 'like', present: true };
  expect((await event(r, 'no', gone, reaction, { audienceRevision: audienceRevision - 1 })).body).toEqual({ error: 'audienceChanged' });
  // Somebody who can only read keeps their receipt and stores nothing.
  await manage(w, { op: 'restrict', uids: uids('r'), ceiling: 'r' });
  expect((await react(r, 'like', a, 'like')).body.mark).toEqual(like);
  expect((await react(r, 'like off', a, 'like', false)).text).toBe(FORBIDDEN);
  expect((await edit(r, mine, 'mine', mine, 'more')).text).toBe(FORBIDDEN);
  await manage(w, { op: 'restrict', uids: uids('r2'), ceiling: 'none' });
  for (const token of [r2, x]) expect((await event(token, 'no', a, reaction, { audienceRevision: (await readers(owner)).body.audienceRevision })).text).toBe(FORBIDDEN);
  expect((await event(r2, 'no', a, reaction, { roomId: 'nowhere' })).text).toBe(FORBIDDEN);
  expect((await now(a)).reactions).toEqual([{ name: 'like', count: 1 }]);

  // Nothing outside the schema is dropped quietly, and an agent is still asked by nobody.
  const ed = { kind: 'edit', expected: a, body: 'b', originalKey: 'a' };
  for (const what of [{ ...ed, body: '' }, { ...ed, body: '\ud800' }, { ...ed, expected: 1 }, { ...ed, originalKey: undefined }, { ...ed, name: 'like' }, { ...ed, ask: 'x' }, { ...reaction, name: 'love' }, { ...reaction, present: 1 }, { ...reaction, originalKey: 'a' }, { ...reaction, body: 'x' }, { kind: 'removed' }, { kind: 'message', body: 'x' }, null]) {
    expect((await event(w, 'no', a, what as object)).body).toEqual({ error: 'invalid' });
  }
  for (const more of [{ audienceRevision: undefined }, { target: null }, { retryKey: '' }, { root: a }, { re: a }, { originalKey: 'a' }]) expect((await event(w, 'no', a, reaction, more)).body).toEqual({ error: 'invalid' });
  expect((await event(w, 'no', a, { ...ed, body: 'x'.repeat(MAX_MESSAGE_BYTES) })).body).toEqual({ error: 'tooLarge', limitBytes: MAX_MESSAGE_BYTES });
  expect((await api(spaceId, w, 'roomSend', { roomId: id, audienceRevision, retryKey: 'no', body: 'x', ask: { agentId: 'x' } })).body).toEqual({ error: 'invalid' });
  expect(await log()).toHaveLength(raw.length);
});

it('S-SS-18: an event adds no reply, names no replier, and leaves both lists of threads as they were', async () => {
  const { spaceId, id, owner, w, r, r2, said, edit, react, now } = await events();
  const a = await said(w, 'a');
  const reply = await said(r, 'reply', a);
  const roots = async () => (await api(spaceId, owner, 'readRoots', { roomId: id })).body;
  const before = (await roots()).roots[0].summary;
  expect(before).toMatchObject({ replies: 1, last: { mark: reply }, repliers: uids('r') });
  const like = (await react(r2, 'like', a, 'like')).body.mark as Mark;
  await react(r2, 'like reply', reply, 'like');
  await edit(r, reply, 'reply', reply, 'better');
  await edit(w, a, 'a', a, 'A');
  const { roots: all, last, more } = await roots();
  expect([all.length, all[0].summary, last, more]).toEqual([1, before, a, false]);
  const thread = (await api(spaceId, owner, 'readThread', { roomId: id, root: a })).body;
  expect(thread).toMatchObject({ root: { body: 'A' }, messages: [{ mark: reply, body: 'better', reactions: [{ name: 'like', count: 1 }] }], last: reply });
  // An event is in no page of a thread and answers nothing.
  expect((await api(spaceId, owner, 'readThread', { roomId: id, root: a, after: like })).body).toEqual({ error: 'invalid' });
  expect((await api(spaceId, owner, 'readRoots', { roomId: id, after: like })).body).toEqual({ error: 'invalid' });
  expect((await api(spaceId, w, 'roomSend', { roomId: id, audienceRevision: (await api(spaceId, owner, 'roomReaders', { roomId: id })).body.audienceRevision, retryKey: 'to it', body: 'x', re: like })).body.error).toBe('gone');
  expect(await now(reply)).toMatchObject({ body: 'better', root: a });
});

// Six places are taken when the race starts, so the edit finds one more or none.
it.each([
  { places: 7, sentFirst: 'edit' },
  { places: 7, sentFirst: 'removal' },
  { places: 6, sentFirst: 'edit' },
  { places: 6, sentFirst: 'removal' },
])('S-SS-18: a channel of $places messages removes one while it is edited, $sentFirst sent first: no text, no reaction, and one announcement (G-TC-2)', async ({ places, sentFirst }) => {
  const { w, r, r2, owner, said, edit, react, remove, now, log, read, holding, countsAgree } = await events({ roomMessages: places });
  const secret = () => `secret-${crypto.randomUUID()}`;
  const [original, second, racing] = [secret(), secret(), secret()];
  const kept = await said(r, 'kept');
  const a = await said(w, original, kept, 'a');
  const first = (await edit(w, a, 'a', a, second, 'e1')).body.mark as Mark;
  await react(r, 'like', a, 'like');
  await react(r2, 'like', a, 'like');
  await react(w, 'kept', kept, 'thanks');
  expect(await holding(second)).toEqual(['room_messages']);

  // The edit takes the last place, or is told that there is none, or comes too late.
  const editing = () => edit(w, a, 'a', first, racing, 'e2');
  let edited: ApiResult, removed: ApiResult;
  if (sentFirst === 'edit') [edited, removed] = await Promise.all([editing(), remove(owner, a)]);
  else [removed, edited] = await Promise.all([remove(owner, a), editing()]);
  expect(removed.status).toBe(200);
  expect(['gone', places === 7 ? undefined : 'quotaExceeded']).toContain(edited.body.error);
  for (const text of [original, second, racing]) expect(await holding(text)).toEqual([]);
  const raw = await log(r);
  expect(raw.filter((m) => m.kind === KIND.removed)).toMatchObject([{ re: a }]);
  const about = raw.filter((m) => m.target?.id === a.id);
  expect(about.length).toBe(edited.status === 200 ? 4 : 3);
  for (const m of about) expect(m).toEqual({ mark: m.mark, sender: m.sender, ts: m.ts, kind: m.kind, body: '', root: kept, target: a, removed: true, ...(m.sender === 'user:r' ? { retryKey: 'like' } : {}) });
  expect(await now(a)).toMatchObject({ removed: true, body: '' });
  expect(await now(a)).not.toHaveProperty('reactions');
  expect(await now(a)).not.toHaveProperty('revision');
  expect((await now(kept)).reactions).toEqual([{ name: 'thanks', count: 1 }]);
  await countsAgree();

  // Every retry finds that its message is removed, whatever it says now. Nothing brings it back.
  expect((await editing()).body).toMatchObject(edited.status === 200 ? { mark: edited.body.mark, removed: true } : { error: 'gone' });
  expect((await edit(w, a, 'a', a, second, 'e1')).body).toMatchObject({ mark: first, removed: true });
  expect((await edit(w, a, 'other', a, 'other text', 'e1')).body).toMatchObject({ mark: first, removed: true });
  expect((await react(r, 'like', a, 'like', false)).body).toMatchObject({ removed: true });
  const length = (await log()).length;
  expect((await edit(w, a, 'a', first, 'back')).body.error).toBe('gone');
  expect((await react(r, 'back', a, 'eyes')).body.error).toBe('gone');
  await remove(owner, a);
  expect((await read(owner)).body.messages).toHaveLength(length);
  // An event alone is removed by nobody: taking a reaction back is another event.
  const thanks = raw.find((m) => m.target?.id === kept.id)!.mark;
  for (const token of [w, owner]) expect((await remove(token, thanks)).body).toEqual({ error: 'invalid' });
});

it('S-SS-18: removing gives back what the edits and reactions took, once, to each who sent them', async () => {
  const { w, r, owner, said, say, edit, react, remove, now, countsAgree } = await events({ roomMessages: 4 });
  const a = await said(w, 'a');
  await react(r, 'like', a, 'like');
  await edit(w, a, 'a', a, 'é'.repeat(100), 'edit');
  await said(r, 'b');
  const full = { error: 'quotaExceeded', limit: 'roomMessages' };
  // Taking a reaction back needs a place as well. The reader was told so before they set it.
  expect((await react(r, 'off', a, 'like', false)).body).toEqual(full);
  expect((await now(a)).reactions).toEqual([{ name: 'like', count: 1 }]);
  expect((await react(r, 'like', a, 'like')).status).toBe(200);
  await countsAgree();
  await remove(owner, a);
  await remove(owner, a);
  await countsAgree();
  for (const body of ['c', 'd', 'e']) expect((await say(r, body)).status).toBe(200);
  expect((await say(r, 'f')).body).toEqual(full);
  await countsAgree();
});

it('S-SS-18: every limit and the rate count an event as a message', async () => {
  const { spaceId, w, r, said, react } = await events();
  const a = await said(w, 'a');
  const like = (n: number) => react(r, `like ${n}`, a, 'like', n % 2 === 0);
  const under = (limits: Partial<typeof ROOM_LIMITS>) =>
    withCore(spaceId, (core) => {
      core.limits = { ...ROOM_LIMITS, ...limits };
    });
  await like(0);
  for (const [limit, at] of [['senderTotal', 1], ['senderMessages', 1], ['senderBytes', 100], ['senderRoomMessages', 1], ['roomMessages', 2], ['spaceMessages', 2], ['spaceBytes', 100]] as const) {
    await under({ [limit]: at });
    expect((await like(1)).body).toEqual({ error: 'quotaExceeded', limit });
  }
  await under({ senderRate: 1 });
  expect((await like(0)).body).toEqual({ error: 'quotaExceeded', limit: 'senderRate', retryAfter: expect.any(Number) });
});

it('S-SS-18: an archived channel takes no event and still loses a message with all of its own', async () => {
  const { spaceId, w, r, owner, manage, said, edit, react, remove, now, holding, countsAgree } = await events();
  const a = await said(w, 'a');
  const text = `secret-${crypto.randomUUID()}`;
  const edited = await edit(w, a, 'a', a, text, 'edit');
  const like = await react(r, 'like', a, 'like');
  await manage(w, { op: 'archive' });
  expect((await react(r, 'off', a, 'like', false)).text).toBe(FORBIDDEN);
  expect((await edit(w, a, 'a', edited.body.mark, 'more')).text).toBe(FORBIDDEN);
  expect([(await react(r, 'like', a, 'like')).text, (await edit(w, a, 'a', a, text, 'edit')).text]).toEqual([like.text, edited.text]);
  expect(await now(a)).toMatchObject({ body: text, reactions: [{ name: 'like', count: 1 }] });
  await switchOn(spaceId, READ);
  expect((await remove(owner, a)).status).toBe(200);
  expect(await holding(text)).toEqual([]);
  expect(await now(a)).toMatchObject({ removed: true, body: '' });
  expect((await react(r, 'like', a, 'like')).body).toEqual({ ...like.body, removed: true });
  await countsAgree();
});

it('S-SS-18: events are switched on by themselves', async () => {
  const { spaceId, r, r2, w, say, said, react, now, manage } = await events();
  const a = await said(w, 'a');
  const like = await react(r, 'like', a, 'like');
  const off = [503, { error: 'unavailable', retryAfter: 60 }];
  const answer = ({ status, body }: ApiResult) => [status, body];
  await switchOn(spaceId, READ, SEND);
  expect(answer(await react(r, 'off', a, 'like', false))).toEqual(off);
  expect((await react(r, 'like', a, 'like')).text).toBe(like.text);
  expect((await say(r, 'more')).status).toBe(200);
  expect((await now(a)).reactions).toEqual([{ name: 'like', count: 1 }]);
  await switchOn(spaceId, READ, EVENT);
  expect((await react(r, 'off', a, 'like', false)).status).toBe(200);
  expect(answer(await say(r, 'even more'))).toEqual(off);
  // Whoever may not write is not told which parts are on.
  await switchOn(spaceId);
  await manage(w, { op: 'withdraw', from: 'everyone' });
  expect((await react(r2, 'like', a, 'like')).text).toBe(FORBIDDEN);
});

it('S-SS-18: what a message says now is what the raw log says, after races, removals, a failure and a restart', async () => {
  await keepData();
  const t = await events({ senderRoomMessages: 5_000 });
  const { spaceId, id, w, r, r2, co, owner, audienceRevision, said, edit, react, remove, folded, log, countsAgree } = t;
  const people: [string, string][] = [[w, 'user:w'], [r, 'user:r'], [r2, 'user:r2'], [co, 'user:co'], [owner, 'user:owner']];
  const all: { mark: Mark; by: string; key: string; revision: Mark }[] = [];
  const agree = async () => {
    const raw = await log();
    expect(raw.map((m) => m.mark.position)).toEqual(raw.map((_, i) => i + 1));
    for (const [token, uid] of people.slice(1, 3)) expect(await folded(token)).toEqual(replay(await log(token), uid));
  };
  // Always the same numbers, so that a failure can be run again.
  let seed = 11;
  const pick = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  let edits = 0;
  for (let i = 0; i < 90; i++) {
    // A space kept on disk is opened anew between requests, and then has the real limits. Begin the minute again.
    if (i % 5 === 0) await withCore(spaceId, (core) => core.store.exec('UPDATE room_senders SET sends = 0').toArray());
    const [token] = people[pick(people.length)];
    const m = all.length ? all[pick(all.length)] : null;
    const what = i < 4 ? 0 : pick(10);
    if (!m || what < 2) {
      const mark = await said(token, `m${i}`, m && pick(2) ? m.mark : undefined);
      if (mark) all.push({ mark, by: token, key: `m${i}`, revision: mark });
    } else if (what < 5) {
      const [one, two] = await Promise.all([edit(m.by, m.mark, m.key, m.revision, `e${i}`), edit(m.by, m.mark, m.key, m.revision, `f${i}`)]);
      expect([one.status, two.status].sort()).toEqual([200, 409]);
      m.revision = (one.status === 200 ? one : two).body.mark;
      edits++;
    } else if (what < 9) {
      const send = () => react(token, `r${i}`, m.mark, REACTIONS[i % 3], i % 4 !== 0);
      expect((await send()).text).toBe((await send()).text);
    } else {
      await Promise.all([remove(m.by, m.mark), edit(m.by, m.mark, m.key, m.revision, `late${i}`), react(r, `late${i}`, m.mark, 'eyes')]);
      all.splice(all.indexOf(m), 1);
    }
    if (i % 15 === 14) await agree();
  }
  await agree();
  await countsAgree();
  // The scenario did reach what it is about.
  const settled = await folded(r);
  expect(edits).toBeGreaterThan(10);
  expect(settled.some((m) => m.removed)).toBe(true);
  expect(settled.some((m) => m.revision && m.reactions?.some((x) => x.mine))).toBe(true);

  // A write that fails halfway leaves nothing: no event, no new text, no count, and no half removal.
  const before = await log();
  const m = all.find(({ mark }) => settled.some((s) => s.mark.id === mark.id && s.revision && s.reactions))!;
  await withCore(spaceId, (core) => {
    core.store.script("CREATE TRIGGER broken BEFORE UPDATE OF messages ON rooms BEGIN SELECT RAISE(ABORT, 'broken'); END");
    const uid = people.find(([token]) => token === m.by)![1];
    const as = { uid, exp: core.clock.now() + 60_000 };
    const send = (event: object) => core.request('roomEvent', as, { roomId: id, audienceRevision, retryKey: 'lost', target: m.mark, event });
    expect(() => send({ kind: 'edit', expected: m.revision, body: 'lost', originalKey: m.key })).toThrow('broken');
    for (const present of [true, false]) expect(() => send({ kind: 'reaction', name: 'like', present })).toThrow('broken');
    expect(() => core.request('roomRemove', as, { roomId: id, mark: m.mark })).toThrow('broken');
  });
  await withCore(spaceId, (core) => core.store.script('DROP TRIGGER broken'));
  expect(await log()).toEqual(before);
  expect(await folded(r)).toEqual(settled);
  await countsAgree();

  await restart();
  expect(await folded(r)).toEqual(settled);
  await agree();
}, 60_000);

it('S-SS-18: the events of one message are found by their index, and the schema refuses what the core never writes', async () => {
  const { spaceId, id, w, r, said, edit, react, now, holding } = await events();
  const a = await said(w, 'a');
  const b = await said(r, 'b', a);
  const text = `secret-${crypto.randomUUID()}`;
  const edited = (await edit(w, a, 'a', a, text, 'edit')).body.mark as Mark;
  const like = (await react(r, 'like', a, 'like')).body.mark as Mark;
  await withCore(spaceId, ({ store }) => {
    const plan = (sql: string, ...params: unknown[]) => store.exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).toArray().map((s) => s.detail);
    expect(plan(EVENT_COUNTS, id, 1)[0]).toMatch(/^SEARCH room_messages USING INDEX room_messages_events \(room_id=\? AND target_position=\?\)/);
    expect(plan(REACTIONS_TO, id, 1, 'user:r')).toEqual([expect.stringMatching(/^SEARCH room_reactions USING (COVERING )?INDEX \S+ \(room_id=\? AND target=\?\)/)]);

    const insert = (kind: string, target: number | null, more: { root?: number; sender?: string; key?: string | null } = {}) => () =>
      store
        .exec("INSERT INTO room_messages (room_id, position, id, sender, ts, retry_key, kind, form, payload, thread_root, target_position) VALUES (?, 5, 'x', ?, 1, ?, ?, 4, '{}', ?, ?)", id, more.sender ?? 'user:w', more.key === undefined ? 'x' : more.key, kind, more.root ?? 1, target)
        .toArray();
    const about = 'an event is about a message';
    for (const kind of ['edit', 'reaction']) for (const target of [null, 3, 4, 9]) expect(insert(kind, target)).toThrow(about);
    expect(insert('message', 1)).toThrow(about);
    expect(insert('edit', 1, { sender: 'user:r' })).toThrow(about);
    expect(insert('edit', 1, { key: null })).toThrow(about);
    expect(insert('reaction', 1, { root: 2 })).toThrow();
    const run = (sql: string) => () => store.exec(sql, id).toArray();
    for (const to of ['NULL', '1', '2', '3 - 1', String(like.position)]) expect(run(`UPDATE room_messages SET revision = ${to} WHERE room_id = ? AND position = 1`)).toThrow('later edit of its own');
    expect(run(`UPDATE room_messages SET revision = ${edited.position} WHERE room_id = ? AND position = ${b.position}`)).toThrow('later edit of its own');
    expect(run("INSERT INTO room_reactions (room_id, target, name, sender) VALUES (?, 3, 'like', 'user:w')")).toThrow('to a message that is there');
  });

  // What a version before `0008` does to a message: it knows nothing of its events. Their text goes all the same.
  await withCore(spaceId, (core) => core.store.exec('UPDATE room_messages SET payload = NULL, removed = 1 WHERE room_id = ? AND position = ?', id, a.position).toArray());
  expect(await holding(text)).toEqual([]);
  const left = await now(a);
  expect(left).toMatchObject({ removed: true, body: '' });
  expect([left.revision, left.reactions]).toEqual([undefined, undefined]);
  expect((await edit(w, a, 'a', a, text, 'edit')).body).toEqual({ roomId: id, mark: edited, removed: true });
});
