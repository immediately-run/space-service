// S-SS-16 — what only identity can say (§5.5.5; IDENTITY_SPEC §6.2): whether a session is still open.
// The answers come before the space is looked for, so every id gets the same one, also in an outage.
import { expect, it } from 'vitest';
import { DRILL_JWK, identity, now, skip } from '#host';
import { STAGING_ISSUER } from '../../src/core/auth';
import { CLOSE, FORBIDDEN_FRAME, FRAME, HELLO_TIMEOUT_MS, helloFrame, unavailableFrame } from '../../src/core/protocol';
import { api, connect, hello, mint, newSpace, newSpaceId, setClock, signer, tick, tokenId } from '../lib/harness';

const UNAVAILABLE = { error: 'unavailable', retryAfter: 5 };

it("S-SS-16: a command line's token works while its session is open, and is forbidden once that has ended", async () => {
  const { spaceId } = await newSpace();
  const sid = tokenId();
  const token = await mint('user:owner', { claims: { cli: true, sid } });
  expect((await api(spaceId, token, 'put', { path: '/a', data: 1 })).status).toBe(200);
  await identity({ ended: [sid] });
  // An answer is kept for half a minute.
  await skip(31_000);
  for (const id of [spaceId, newSpaceId()]) {
    expect((await api(id, token, 'read', { path: '/a' })).text).toBe('{"error":"forbidden"}');
    const feed = await hello(id, token);
    expect(await feed.closed).toMatchObject(CLOSE.forbidden);
    expect(feed.raw).toEqual([FORBIDDEN_FRAME]);
  }
});

it('S-SS-16: when identity cannot be asked, the answer is unavailable, for every id and never forbidden', async () => {
  const { spaceId, owner } = await newSpace();
  await identity({ mode: 'fails' });
  for (const id of [spaceId, newSpaceId()]) {
    for (const uid of ['user:owner', 'user:stranger']) {
      const token = await mint(uid, { claims: { cli: true } });
      const res = await api(id, token, 'read', { path: '/a' });
      expect([res.status, res.body], uid).toEqual([503, UNAVAILABLE]);
      const feed = await hello(id, token);
      expect(await feed.closed, uid).toMatchObject(CLOSE.unavailable);
      expect(feed.raw, uid).toEqual([unavailableFrame(5)]);
    }
  }
  // A token that identity has nothing to say about still works.
  expect((await api(spaceId, owner, 'put', { path: '/a', data: 1 })).status).toBe(200);
});

it('S-SS-16: a hello waits five seconds for identity and is then answered, though the deadline for a silent socket has passed', async () => {
  const { spaceId } = await newSpace();
  await identity({ mode: 'hangs' });
  const start = now();
  await setClock(spaceId, start);
  const feed = await connect(spaceId);
  await feed.settle();
  await setClock(spaceId, start + HELLO_TIMEOUT_MS - 500);
  feed.send(helloFrame(await mint('user:owner', { claims: { cli: true } })));
  await feed.settle();
  await setClock(spaceId, start + HELLO_TIMEOUT_MS + 500);
  await tick(spaceId);
  expect(feed.isClosed).toBe(false);
  // Longer than `next` waits.
  await feed.closed;
  expect(await feed.next()).toEqual({ type: FRAME.unavailable, retryAfter: 5 });
  expect(await feed.closed).toMatchObject(CLOSE.unavailable);
}, 15_000);

it("S-SS-16: the drill's key opens nothing where the issuer is not staging's", async () => {
  const { spaceId } = await newSpace();
  const by = await signer(JSON.parse(DRILL_JWK));
  for (const issuer of [undefined, STAGING_ISSUER]) {
    const token = await mint('user:owner', { by, issuer });
    await skip(61_000);
    expect((await api(spaceId, token, 'members')).text).toBe('{"error":"auth-required"}');
  }
});
