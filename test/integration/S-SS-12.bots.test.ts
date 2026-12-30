// S-SS-12 — what a bot can do here today: nothing as itself (THREADED_CHAT_SPEC §6, R-TC-10,
// G-TC-5; IR-333). The service knows people, by uid. A run's credential opens nothing, and neither
// does a token that says anything beside who its person is. A plain one that reached a bot would let
// it pass for that person.
//
// The first three tests are refusals to keep. Those named "no agent identity" record what is
// missing: IR-346 adds typed agents and a check of the run, and changes them.
import { expect, it } from 'vitest';
import { CLOSE, FORBIDDEN_FRAME, type RoomMessage } from '../../src/core/protocol';
import { api, hello, mint, newSpace } from '../lib/harness';
import { keepData, restart, withCore } from '#host';

const DOC = '/boards/plan.md';
const PROGRAM = 'github.com/example/triage#check';
/** The shape of the backend's run token, with no value of one. */
const RUN_TOKEN = `irrt_${'0'.repeat(64)}`;
/** What a token would say of one instance's run, if the service read it. */
const runClaims = (instance: string) => ({ typ: 'agent', agentId: `${PROGRAM}/${instance}`, runId: `run-${instance}`, triggerId: 'trg_example', pin: 'a'.repeat(40) });

/** A shared space with a document, a writer `w`, and a comment by the owner. */
async function room() {
  const s = await newSpace('w');
  await api(s.spaceId, s.owner, 'setRole', { uid: 'user:w', role: 'writer' });
  await api(s.spaceId, s.owner, 'put', { path: DOC, data: 'plan' });
  const say = (token: string, retryKey: string, body = retryKey) => api(s.spaceId, token, 'roomSend', { subject: DOC, retryKey, body });
  const { roomId } = (await say(s.owner, 'first')).body as { roomId: string };
  const messages = async () => (await api(s.spaceId, s.owner, 'roomRead', { roomId })).body.messages as RoomMessage[];
  return { ...s, roomId, say, messages };
}

it('S-SS-12: a run token, and a signed token that names only an agent, get the forbidden of a stranger', async () => {
  const { spaceId, owner, roomId, say, messages } = await room();
  // The agent's name is a member's, so that only the missing `sub` can refuse its token.
  await api(spaceId, owner, 'setRole', { uid: runClaims('one').agentId, role: 'writer' });
  const refused = {
    'a run token': RUN_TOKEN,
    'an agent with no sub': await mint('', { claims: { ...runClaims('one'), sub: undefined } }),
    'a run for another service': await mint('user:w', { audience: 'net-fetch', claims: runClaims('one') }),
  };
  const stranger = await mint('user:stranger');
  const like = await api(spaceId, stranger, 'roomRead', { roomId });
  expect(like.status).toBe(403);
  for (const [what, token] of Object.entries(refused)) {
    for (const answer of [await api(spaceId, token, 'roomRead', { roomId }), await say(token, 'hello'), await api(spaceId, token, 'read', { path: DOC })]) {
      expect([answer.status, answer.text], what).toEqual([like.status, like.text]);
    }
    const feed = await hello(spaceId, token);
    expect(await feed.closed, what).toMatchObject({ code: CLOSE.forbidden.code });
    expect(feed.raw, what).toEqual([FORBIDDEN_FRAME]);
  }
  expect(await messages()).toHaveLength(1);
});

it('S-SS-12: only a member of this space is served, whatever the token says of an agent', async () => {
  const { spaceId, roomId, say, messages } = await room();
  // The agent's name as `sub`: signed by the platform, and no member.
  for (const claims of [{}, { ...runClaims('one'), role: 'owner', spaceId }]) {
    const outsider = await mint(`agent:${PROGRAM}/one`, { claims });
    expect((await api(spaceId, outsider, 'roomRead', { roomId })).status).toBe(403);
    expect((await say(outsider, 'hello')).status).toBe(403);
  }
  expect(await messages()).toHaveLength(1);
});

it("S-SS-12: a member's token that also names an agent is refused, not taken for the person's", async () => {
  const { say, messages } = await room();
  // A claim the service doesn't know may be a restriction, so it doesn't pass over it (IDENTITY_SPEC §6.1).
  for (const [claim, value] of Object.entries({ ...runClaims('one'), runExpiresAt: 1 })) {
    const sent = await say(await mint('user:w', { claims: { [claim]: value } }), 'from a run');
    expect([sent.status, sent.text], claim).toEqual([403, '{"error":"forbidden"}']);
  }
  expect(await messages()).toHaveLength(1);
  expect((await say(await mint('user:w'), 'from the person')).status).toBe(200);
});

it('S-SS-12: no agent identity: two instances that act for one person are one sender, and share its retry keys', async () => {
  const { say, messages } = await room();
  const [one, two] = [await mint('user:w'), await mint('user:w')];
  const first = await say(one, 'k', 'the answer');
  // The second instance is handed the first one's receipt, and refused a key of its own.
  expect((await say(two, 'k', 'the answer')).text).toBe(first.text);
  expect((await say(two, 'k', 'another answer')).status).toBe(409);
  expect((await messages()).map((m) => m.sender)).toEqual(['user:owner', 'user:w']);
});

it('S-SS-12: no agent identity: a member named like an agent is an ordinary writer, and two of them are two members', async () => {
  const { spaceId, owner, say, messages } = await room();
  const uids = ['one', 'two'].map((i) => `agent:${PROGRAM}/${i}`);
  const tokens = await Promise.all(uids.map((uid) => mint(uid)));
  for (const uid of uids) expect((await api(spaceId, owner, 'setRole', { uid, role: 'writer' })).status).toBe(200);
  // Told apart by uid alone: the same key is two messages.
  for (const token of tokens) expect((await say(token, 'k', 'hello')).status).toBe(200);
  expect((await messages()).slice(1).map((m) => m.sender)).toEqual(uids);
  // Nothing holds one to replies: it writes files, and gets the deltas of everybody's.
  const feed = await hello(spaceId, tokens[1]);
  await feed.settle();
  feed.drain();
  expect((await api(spaceId, tokens[0], 'put', { path: '/anything', data: 1 })).status).toBe(200);
  expect(await feed.next()).toMatchObject({ type: 'delta', changes: [{ path: '/anything', op: 'put' }] });
});

it('S-SS-12: a removed member is refused at once, also after a restart, and its unspent token works again if it is let back in', async () => {
  await keepData();
  const { spaceId, owner, roomId, say } = await room();
  const [one, two] = ['one', 'two'].map((i) => `agent:${PROGRAM}/${i}`);
  const [token, other] = [await mint(one), await mint(two)];
  for (const uid of [one, two]) await api(spaceId, owner, 'setRole', { uid, role: 'writer' });
  const sent = await say(token, 'k', 'before');
  expect(sent.status).toBe(200);
  const feed = await hello(spaceId, token);
  await feed.settle();

  expect((await api(spaceId, owner, 'unshare', { uid: one })).status).toBe(200);
  await feed.closed;
  const refused = async () => {
    expect((await api(spaceId, token, 'roomRead', { roomId })).status).toBe(403);
    // Not even the receipt of what it sent before.
    expect((await say(token, 'k', 'before')).text).toBe('{"error":"forbidden"}');
    expect((await api(spaceId, other, 'roomRead', { roomId })).status).toBe(200);
  };
  await refused();
  // A mark in memory, which only a real restart takes away.
  await withCore(spaceId, (core) => Object.assign(core, { mark: true }));
  const marked = () => withCore(spaceId, (core) => 'mark' in core);
  expect(await marked()).toBe(true);
  await restart();
  expect(await marked()).toBe(false);
  await refused();

  // No agent identity: the token carries no generation, so a new admission revives it.
  await api(spaceId, owner, 'setRole', { uid: one, role: 'reader' });
  expect((await say(token, 'k', 'before')).text).toBe(sent.text);
});
