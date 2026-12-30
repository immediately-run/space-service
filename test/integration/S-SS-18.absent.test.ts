// S-SS-18 — an id that names no space (§5.5.5): every way in answers as it does a stranger, byte for
// byte, and leaves nothing behind.
import { expect, it } from 'vitest';
import { keepData, skip, traces } from '#host';
import { verbPath } from '../../src/core/http';
import { CLOSE, FORBIDDEN_FRAME, HEARTBEAT_FRAME, HELLO_TIMEOUT_MS, VERB, helloFrame } from '../../src/core/protocol';
import { api, connect, foreignSigner, mint, mintCi, newSpace, newSpaceId, post, setClock, tick, type ApiResult } from '../lib/harness';

/** Fields that some verb takes; the others refuse them, but only for a member. */
const FIELDS = { path: '/a', data: 1, uid: 'user:x', role: 'reader', changes: [{ op: 'put', path: '/a', data: 1 }], subject: '/a', retryKey: 'k', body: 'x', roomId: 'r', kind: 'shared' };

it.each(['in memory', 'on disk'])('S-SS-18: no verb and no hello leaves a trace at an id without a space, %s', async (where) => {
  if (where === 'on disk') await keepData();
  const { spaceId: real, x: stranger } = await newSpace('x');
  const absent = newSpaceId();
  const by = await foreignSigner();
  const tokens: Record<string, () => Promise<string | null>> = {
    none: async () => null,
    garbage: async () => 'nope',
    'a valid one': async () => stranger,
    'one that works once': () => mintCi('user:x'),
    'another tenant’s': () => mint('user:x', { tenant: 'other' }),
    'an expired one': () => mint('user:x', { expiresIn: -60 }),
    'a service’s': () => mint('user:x', { audience: 'space-service-internal' }),
    'one by an unknown key': () => mint('user:x', { by }),
  };
  // A verifier asks for the keys at most once a minute, and gives the token that made it ask another
  // answer than the next one. So it asks here, and not between two ids.
  await skip(61_000);
  await api(real, await mint('user:x', { by }), 'members');
  for (const [what, token] of Object.entries(tokens)) {
    for (const verb of Object.values(VERB)) {
      for (const body of [FIELDS, {}, null]) {
        const [a, b] = [await api(absent, await token(), verb, body), await api(real, await token(), verb, body)];
        // The seconds until it asks again run down.
        const answer = ({ status, text }: ApiResult) => [status, text.replace(/"retryAfter":\d+/, '')];
        expect(answer(a), `${verb} with ${what}`).toEqual(answer(b));
        expect(a.status, `${verb} with ${what}`).not.toBe(200);
      }
    }
    const said = [];
    for (const id of [absent, real]) {
      const feed = await connect(id);
      feed.send(helloFrame((await token()) ?? ''));
      said.push([await feed.closed, feed.raw.map((f) => f.replace(/"retryAfter":\d+/, ''))]);
    }
    expect(said[0], `hello with ${what}`).toEqual(said[1]);
  }
  expect(await traces(absent)).toEqual([]);
  expect((await traces(real)).length).toBeGreaterThan(0);
});

it('S-SS-18: a silent socket is closed at the same deadline as on a space, and nothing is stored while it is open', async () => {
  const { spaceId: real } = await newSpace();
  const absent = newSpaceId();
  const start = Date.now();
  for (const id of [absent, real]) {
    await setClock(id, start);
    const [silent, noisy] = [await connect(id), await connect(id)];
    // A ping is answered, and anything else is refused.
    silent.send('{"type":"ping","x":1}');
    expect(await silent.next()).toEqual({ type: 'heartbeat' });
    noisy.send('{{{');
    expect(await noisy.closed).toMatchObject(CLOSE.forbidden);
    expect(noisy.raw).toEqual([FORBIDDEN_FRAME]);
    if (id === absent) expect(await traces(absent)).toEqual([]);

    await setClock(id, start + HELLO_TIMEOUT_MS - 1);
    await tick(id);
    expect(silent.isClosed).toBe(false);
    await setClock(id, start + HELLO_TIMEOUT_MS);
    await tick(id);
    expect(await silent.closed).toMatchObject(CLOSE.forbidden);
    expect(silent.raw).toEqual([HEARTBEAT_FRAME]);
  }
  expect(await traces(absent)).toEqual([]);
});

it('S-SS-18: a header about the caller is worth nothing', async () => {
  const { spaceId } = await newSpace();
  const said = { 'x-space-uid': 'user:owner', 'x-space-exp': String(Date.now() + 60_000) };
  const forged = await post(verbPath(spaceId, 'members'), null, {}, said);
  expect([forged.status, forged.text]).toEqual([401, '{"error":"auth-required"}']);
  // Beside a stranger's token it doesn't make them the owner.
  expect((await post(verbPath(spaceId, 'members'), await mint('user:x'), {}, said)).text).toBe('{"error":"forbidden"}');
});
