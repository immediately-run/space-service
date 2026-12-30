// S-SS-7 — identity at the service (§5.5.5): one verifier, and one answer for each kind of bad token,
// whatever the id. Every token is signed by a real signer; the bad ones are bad in exactly one way each.
import { expect, it } from 'vitest';
import { now, skip } from '#host';
import { AUTH_REQUIRED_FRAME, CLOSE, FORBIDDEN_FRAME, FRAME, HELLO_TIMEOUT_MS } from '../../src/core/protocol';
import { api, connect, foreignSigner, hello, mint, newSpace, newSpaceId, runKey, setClock, tick } from '../lib/harness';

it('S-SS-7: a wrong token and a non-member get the identical forbidden; a missing or expired one is told to get a new one', async () => {
  const { spaceId, owner } = await newSpace();
  await api(spaceId, owner, 'put', { path: '/secret', data: 1 });
  const forged = { ...(await foreignSigner()), kid: (await runKey()).kid };
  const plain = [FORBIDDEN_FRAME, CLOSE.forbidden, 403, '{"error":"forbidden"}'] as const;
  const renew = [AUTH_REQUIRED_FRAME, CLOSE.authRequired, 401, '{"error":"auth-required"}'] as const;
  const refused: Record<string, readonly [string, readonly [string, { code: number; reason: string }, number, string]]> = {
    'wrong audience': [await mint('user:owner', { audience: 'api' }), plain],
    'wrong issuer': [await mint('user:owner', { issuer: 'https://staging.immediately.run/_identity' }), plain],
    'forged signature': [await mint('user:owner', { by: forged }), plain],
    'no exp': [await mint('user:owner', { claims: { exp: undefined } }), plain],
    'no tenant': [await mint('user:owner', { claims: { tenant: undefined } }), plain],
    'another tenant': [await mint('user:owner', { tenant: 'other' }), plain],
    'more than ten minutes': [await mint('user:owner', { expiresIn: 601 }), plain],
    'non-member': [await mint('user:stranger'), plain],
    garbage: ['not.a.token', plain],
    expired: [await mint('user:owner', { expiresIn: -5 }), renew],
  };

  // The same bytes and the same close for a space that is there and for an id that names none.
  for (const id of [spaceId, newSpaceId()]) {
    for (const [why, [token, [frame, close, status, text]]] of Object.entries(refused)) {
      const feed = await hello(id, token);
      expect(await feed.closed, why).toMatchObject(close);
      expect(feed.raw, why).toEqual([frame]);
      const res = await api(id, token, 'read', { path: '/secret' });
      expect([res.status, res.text], why).toEqual([status, text]);
    }
    const none = await api(id, null, 'read', { path: '/secret' });
    expect([none.status, none.text]).toEqual([401, '{"error":"auth-required"}']);
  }
  expect((await api(newSpaceId(), owner, 'read', { path: '/secret' })).text).toBe('{"error":"forbidden"}');
});

it('S-SS-7: a key the service does not know asks for a new token, whether or not there is a space', async () => {
  const { spaceId } = await newSpace();
  const token = await mint('user:owner', { by: await foreignSigner() });
  for (const id of [spaceId, newSpaceId()]) {
    // The service asks identity about an unknown key once a minute, and says `unavailable` in between.
    await skip(61_000);
    expect((await api(id, token, 'read', { path: '/' })).text).toBe('{"error":"auth-required"}');
    await skip(61_000);
    const feed = await hello(id, token);
    expect(await feed.closed).toMatchObject(CLOSE.authRequired);
    expect(feed.raw).toEqual([AUTH_REQUIRED_FRAME]);
  }
});

it('S-SS-7: a socket closes at its token exp, on the fake clock', async () => {
  const { spaceId } = await newSpace();
  const start = now();
  const short = await mint('user:owner', { expiresIn: 120 });
  const long = await mint('user:owner', { expiresIn: 600 });
  const expiring = await hello(spaceId, short);
  const staying = await hello(spaceId, long);
  await expiring.settle();
  await staying.settle();

  await setClock(spaceId, start + 110_000);
  await tick(spaceId);
  expect(await expiring.settle()).toEqual([]);

  await setClock(spaceId, start + 125_000);
  await tick(spaceId);
  expect(await expiring.closed).toMatchObject({ code: CLOSE.expired.code });
  expect(await staying.settle()).toEqual([]);

  // The core holds verbs to its own clock too: the short token is past its exp there.
  expect((await api(spaceId, short, 'put', { path: '/late', data: 1 })).status).toBe(401);
  expect((await api(spaceId, long, 'put', { path: '/on-time', data: 1 })).status).toBe(200);
  expect(await staying.next()).toMatchObject({ type: FRAME.delta, seq: 1 });
  // And so is a hello with it.
  const late = await hello(spaceId, short);
  expect(await late.next()).toEqual({ type: FRAME.authRequired });
});

it('S-SS-7: a socket that never says hello is closed at the deadline; a second hello is a protocol error', async () => {
  const { spaceId, owner } = await newSpace();
  const start = now();
  const silent = await connect(spaceId);
  await setClock(spaceId, start + HELLO_TIMEOUT_MS + 2000);
  await tick(spaceId);
  expect(await silent.closed).toMatchObject({ code: CLOSE.forbidden.code });
  expect(silent.raw).toEqual([]);

  await setClock(spaceId, now());
  const feed = await hello(spaceId, owner);
  await feed.settle();
  feed.send(JSON.stringify({ type: FRAME.hello, token: owner }));
  expect(await feed.closed).toMatchObject({ code: CLOSE.protocol.code });
});
