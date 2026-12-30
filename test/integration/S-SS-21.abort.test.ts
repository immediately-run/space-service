// S-SS-21 — a move that is given up (§5.5.3): the space never goes live once its abort began, the keys
// of its copies are noted as unused, and nothing of it is left. The abort of a try that no space holds
// does the second part alone.
import { expect, it } from 'vitest';
import { keepData, restart, traces, withCore } from '#host';
import { CLOSE, HELLO_TIMEOUT_MS } from '../../src/core/protocol';
import { api, connect, create, mint, setClock, tick } from '../lib/harness';
import { asImporter, asService, moving, OWNER, reservations } from '../lib/services';

const FORBIDDEN = '{"error":"forbidden"}';

it.each(['in memory', 'on disk'])('S-SS-21: an abort leaves nothing, and the id can be imported again under another try, %s', async (where) => {
  if (where === 'on disk') await keepData();
  const { spaceId, importId, it, space, begin, importer } = await moving();
  await begin({ files: [{ path: '/a', data: 1, rev: 1 }] });
  for (let i = 0; i < 2; i++) expect((await importer('abort')).body).toEqual({ state: null });
  expect(it.tries.get(importId)!.state).toBe('aborted');
  expect(await traces(spaceId)).toEqual([]);
  expect((await importer('activate')).text).toBe(FORBIDDEN);
  // A first call that arrives after its own abort begins nothing.
  expect(await begin()).toMatchObject({ status: 409, body: { error: 'conflict', finished: true } });
  expect(await traces(spaceId)).toEqual([]);

  const second = { import: 'second' };
  await importer('import', { ...second, space });
  expect((await importer('activate', second)).body).toEqual({ state: 'active' });
  expect((await api(spaceId, await mint(OWNER), 'read', { path: '/a' })).status).toBe(404);
});

it('S-SS-21: an abort that stops at any step keeps the space from going live, and repeating it finishes', async () => {
  await keepData();
  for (const how of ['fails', 'fails after', 'the space stops'] as const) {
    const { spaceId, it, begin, importer, space, importId } = await moving();
    await begin();
    if (how === 'the space stops') it.fault = { at: 'abort', how: 'fails' };
    else it.fault = { at: 'abort', how };
    expect(await importer('abort'), how).toMatchObject({ status: 503, body: { error: 'unavailable' } });
    if (how === 'the space stops') {
      await restart();
      await reservations(spaceId, it);
    }
    it.fault = null;
    expect((await importer('export', {})).body.state).toBe('aborting');
    // Only another abort is taken now, whatever the object that holds the keys says.
    for (const [act, sent] of [['activate', { import: importId }], ['import', { import: importId, space }], ['confirmMoved', { import: importId }]] as const) {
      expect(await importer(act, sent), `${act}, ${how}`).toMatchObject({ status: 409, body: { state: 'aborting' } });
    }
    expect(await asService('backend', 'setLatch', spaceId)).toMatchObject({ status: 409, body: { state: 'aborting' } });
    await withCore(spaceId, ({ store }) => expect(() => store.exec("UPDATE space SET state = 'active'").toArray()).toThrow());
    expect((await api(spaceId, await mint(OWNER), 'members')).text).toBe(FORBIDDEN);
    expect((await importer('abort')).body, how).toEqual({ state: null });
    expect(await traces(spaceId)).toEqual([]);
  }
});

it('S-SS-21: a try that was aborted never goes live, also if that is known only when the keys are handed over', async () => {
  for (const at of ['keys', 'handOver'] as const) {
    const { it, importId, begin, importer } = await moving();
    await begin();
    it.hold = at;
    const activating = importer('activate');
    await it.held(at);
    // As if the space had noted an abort and then been brought back to before it.
    it.tries.set(importId, { keys: [], state: 'aborted' });
    it.hold = null;
    expect(await activating, at).toMatchObject({ status: 409, body: { state: 'importing', finished: true } });
    expect((await importer('abort')).body).toEqual({ state: null });
  }
});

it('S-SS-21: an abort without a space cleans up its copies and leaves nothing in the space', async () => {
  const { spaceId, it, importId, importer } = await moving();
  it.reserve(importId, { key: 'k', stored: null });
  for (let i = 0; i < 2; i++) expect((await importer('abort')).body).toEqual({ state: null });
  expect(it.tries.get(importId)!.state).toBe('aborted');
  // The same answer if nothing was reserved.
  expect((await importer('abort', { import: 'never' })).body).toEqual({ state: null });
  expect(await traces(spaceId)).toEqual([]);
  expect((await api(spaceId, await mint(OWNER), 'members')).text).toBe(FORBIDDEN);
});

it('S-SS-21: the abort of an earlier try leaves the space of a later one as it is, in every state', async () => {
  const { spaceId, it, space, importer } = await moving();
  const later = { import: 'later' };
  await importer('import', { ...later, space });
  const states = [['importing', () => Promise.resolve()], ['active', () => importer('activate', later)], ['active', () => importer('confirmMoved', later)], ['tombstoned', async () => api(spaceId, await mint(OWNER), 'softDelete')]] as const;
  for (const [i, [state, next]] of states.entries()) {
    await next();
    const before = (await importer('export', {})).body;
    expect((await importer('abort', { import: `earlier${i}` })).body).toEqual({ state });
    expect(it.tries.get(`earlier${i}`)!.state).toBe('aborted');
    expect((await importer('export', {})).body).toEqual(before);
    expect(before.state).toBe(state);
  }
  // Its own try can't be aborted any more, and its keys stay where they are.
  expect(await importer('abort', later)).toMatchObject({ status: 409, body: { error: 'conflict', state: 'tombstoned' } });
  expect(it.tries.get('later')!.state).toBe('released');
});

it('S-SS-21: keys that were handed over are not given up for an abort that no space stands behind', async () => {
  const { it, importId, spaceId, importer } = await moving();
  it.tries.set(importId, { keys: [], state: 'released' });
  expect(await importer('abort')).toMatchObject({ status: 409, body: { error: 'conflict', finished: true } });
  expect(it.tries.get(importId)!.state).toBe('released');
  expect(await traces(spaceId)).toEqual([]);
});

it('S-SS-21: an activation that was cut off after it had the keys can still be aborted', async () => {
  const { it, importId, begin, importer } = await moving();
  await begin();
  it.fault = { at: 'handOver', how: 'fails after' };
  expect((await importer('activate')).status).toBe(503);
  it.fault = null;
  expect((await importer('abort')).body).toEqual({ state: null });
  expect(it.tries.get(importId)!.state).toBe('aborted');
});

it('S-SS-21: a space that is created meanwhile is left alone, and a silent socket still has its deadline', async () => {
  const { spaceId, begin, importer } = await moving();
  await begin();
  const start = Date.now();
  await setClock(spaceId, start);
  const silent = await connect(spaceId);
  expect((await importer('abort')).body).toEqual({ state: null });
  await setClock(spaceId, start + HELLO_TIMEOUT_MS);
  await tick(spaceId);
  expect(await silent.closed).toMatchObject(CLOSE.forbidden);
  expect(await traces(spaceId)).toEqual([]);
  // The service never mints this id again, and a creation can't name one.
  const made = await create(await mint(OWNER), { kind: 'shared', opId: 'a' });
  expect((await asImporter('abort', made.body.spaceId, { import: 'x' })).status).toBe(503);
  expect((await api(made.body.spaceId, await mint(OWNER), 'members')).status).toBe(200);
});
