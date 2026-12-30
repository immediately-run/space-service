// S-SS-22 — a call by another service (§5.5.5; IDENTITY_SPEC §5.2, §6.3): its token names the verb and
// the object and works once, and the importer also needs an owner's word for what it sends.
import { expect, it, vi } from 'vitest';
import { keepData, now, restart, skip, traces, withCore, withUser } from '#host';
import { servicePath, USER_TOKEN_HEADER } from '../../src/core/http';
import { ACT, isSpaceAct } from '../../src/core/protocol';
import { api, create, mint, mintCi, newSpace, newSpaceId, post } from '../lib/harness';
import { asImporter, asService, manifest, moving, OWNER, serviceToken, signedByOwner, type Caller } from '../lib/services';

const FORBIDDEN = '{"error":"forbidden"}';
const AUTH = '{"error":"auth-required"}';

it('S-SS-22: each service has its own verbs, and a user has none', async () => {
  const { spaceId, owner } = await newSpace();
  const allowed: Record<Caller, string[]> = {
    backend: [ACT.create, ACT.roleOf, ACT.setLatch],
    api: [ACT.create, ACT.roleOf, ACT.setLatch],
    importer: [ACT.import, ACT.activate, ACT.confirmMoved, ACT.abort, ACT.export, ACT.setLatch, ACT.setCounters],
    backup: [],
  };
  for (const act of Object.values(ACT)) {
    const on = isSpaceAct(act) ? spaceId : OWNER;
    for (const caller of Object.keys(allowed) as Caller[]) {
      const sent = { kind: 'shared', opId: `${caller}` };
      const body = { sent, manifest: caller === 'importer' ? await manifest(act, on, sent) : undefined };
      const res = await post(servicePath(on, act), await serviceToken(caller, act, on), body, { [USER_TOKEN_HEADER]: owner });
      if (allowed[caller].includes(act)) expect(res.status, `${caller} ${act}`).not.toBe(403);
      else expect(res.text, `${caller} ${act}`).toBe(FORBIDDEN);
    }
    expect((await post(servicePath(on, act), owner, {})).text, act).toMatch(/forbidden|auth-required/);
    expect((await post(servicePath(on, act), null, {})).text, act).toBe(AUTH);
  }
});

it('S-SS-22: a token is for one verb on one object, and works once, also after a restart', async () => {
  await keepData();
  const [{ spaceId }, other] = [await newSpace(), await newSpace()];
  const latch = (on: string, token: string) => post(servicePath(on, 'setLatch'), token, {});
  const token = await serviceToken('backend', 'setLatch', spaceId);
  expect((await latch(other.spaceId, token)).text).toBe(FORBIDDEN);
  expect((await latch(spaceId, await serviceToken('backend', 'roleOf', spaceId))).text).toBe(FORBIDDEN);
  // Neither used it up.
  expect((await latch(spaceId, token)).status).toBe(200);
  await restart();
  expect((await latch(spaceId, token)).text).toBe(FORBIDDEN);
  const old = await serviceToken('backend', 'setLatch', spaceId);
  await skip(61_000);
  expect((await latch(spaceId, old)).text).toBe(AUTH);
});

it('S-SS-22: where there is no space a token is not used up, except by an abort or the start of an import', async () => {
  const { spaceId, importId, space, begin } = await moving();
  const used: string[] = [];
  const note = () =>
    withCore(spaceId, (core) => {
      (core as unknown as { ports: { usedTokens: object } }).ports.usedTokens = { use: async (id: string) => (used.push(id), true) };
    });
  await note();
  for (const act of ['activate', 'confirmMoved', 'export', 'setLatch'] as const) expect((await asImporter(act, spaceId, { import: importId })).text).toBe(FORBIDDEN);
  await asImporter('import', spaceId, { import: importId });
  await asService('backend', 'roleOf', spaceId, { user: await mint(OWNER) });
  expect(used).toEqual([]);
  await asImporter('abort', spaceId, { import: 'never' });
  await asImporter('import', spaceId, { import: importId, space });
  expect(used).toHaveLength(2);
  expect((await begin()).status).toBe(200);
});

it('S-SS-22: the importer needs a manifest that an owner signed for exactly this call', async () => {
  const { spaceId, importId, space } = await moving();
  const sent = { import: importId, space };
  const at = Math.floor(now() / 1000);
  const good = await manifest('import', spaceId, sent);
  const wrong: Record<string, unknown> = {
    nothing: undefined,
    'no signature': { document: good.document },
    'another document': { ...good, document: good.document.replace(spaceId, newSpaceId()) },
    'an id that is not in it': await manifest('import', spaceId, sent, { ids: [newSpaceId()] }),
    'another verb': await manifest('import', spaceId, sent, { verb: 'activate' }),
    'another environment': await manifest('import', spaceId, sent, { env: 'staging' }),
    'another issuer': await manifest('import', spaceId, sent, { iss: 'https://staging.immediately.run/_identity' }),
    'other content': await manifest('import', spaceId, { ...sent, files: [] }),
    'last week’s': await manifest('import', spaceId, sent, { time: at - 24 * 60 * 60 - 1 }),
    'next week’s': await manifest('import', spaceId, sent, { time: at + 60 }),
    'no time': await manifest('import', spaceId, sent, { time: undefined }),
    'another purpose': await signedByOwner(JSON.parse(good.document), 'ir-roles'),
  };
  const call = async (body: unknown) => post(servicePath(spaceId, 'import'), await serviceToken('importer', 'import', spaceId), body);
  for (const [what, m] of Object.entries(wrong)) expect((await call({ sent, manifest: m })).text, what).toBe(FORBIDDEN);
  expect(await traces(spaceId)).toEqual([]);
  // One manifest may name a whole batch, and the same call may be repeated with it.
  const batch = await manifest('import', spaceId, sent, { ids: [newSpaceId(), spaceId], time: at - 23 * 60 * 60 });
  for (let i = 0; i < 2; i++) expect((await call({ sent, manifest: batch })).status).toBe(200);
});

it('S-SS-22: every call of the importer is a security event, a refused one too, and no other service’s is', async () => {
  const { spaceId } = await newSpace();
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  log.mockClear();
  await asService('backend', 'setLatch', spaceId);
  expect(log).not.toHaveBeenCalled();
  await asImporter('setLatch', spaceId);
  await post(servicePath(spaceId, 'abort'), await serviceToken('importer', 'abort', spaceId), {});
  expect(log.mock.calls.map(([line]) => JSON.parse(line as string) as unknown)).toEqual(
    ['setLatch', 'abort'].map((verb) => ({ securityEvent: 1, kind: 'space-service:importer-called', verb, on: spaceId })),
  );
});

it('S-SS-22: roleOf answers for the user whose token comes with it, and only if the space admits them', async () => {
  const { spaceId, owner, x } = await newSpace('x');
  const roleOf = (user?: string) => asService('backend', 'roleOf', spaceId, { user });
  expect((await roleOf(owner)).body).toEqual({ role: 'owner' });
  expect((await roleOf(x)).text).toBe(FORBIDDEN);
  expect((await roleOf()).text).toBe(AUTH);
  expect((await roleOf(await mint(OWNER, { tenant: 'other' }))).text).toBe(FORBIDDEN);
  // A CI token is used up with it, unless the space refuses the user: then neither token is.
  const [ci, stranger] = [await mintCi(OWNER), await mintCi('user:x')];
  expect((await roleOf(ci)).status).toBe(200);
  expect((await roleOf(ci)).text).toBe(FORBIDDEN);
  const once = await serviceToken('backend', 'roleOf', spaceId);
  const ask = (user: string) => post(servicePath(spaceId, 'roleOf'), once, {}, { [USER_TOKEN_HEADER]: user });
  expect((await ask(stranger)).text).toBe(FORBIDDEN);
  expect((await ask(owner)).status).toBe(200);
  expect((await ask(owner)).text).toBe(FORBIDDEN);
});

it('S-SS-22: a service creates a space for the user whose token it has, once for each opId', async () => {
  const owner = await mint(OWNER);
  const sent = { kind: 'shared', opId: 'mount 1' };
  const made = await asService('backend', 'create', OWNER, { sent, user: owner });
  expect(made.body).toMatchObject({ seq: 0 });
  expect((await asService('backend', 'create', OWNER, { sent, user: owner })).body).toEqual(made.body);
  expect((await create(owner, sent)).body).toEqual(made.body);
  expect((await api(made.body.spaceId, owner, 'members')).body.members).toEqual([{ uid: OWNER, role: 'owner' }]);
  // For somebody else it creates none.
  expect((await asService('backend', 'create', OWNER, { sent, user: await mint('user:x') })).text).toBe(FORBIDDEN);
  expect((await asService('backend', 'create', OWNER, { sent })).text).toBe(AUTH);
});

it('S-SS-22: the spaces that a user created elsewhere are noted once each, also where nothing is stored yet', async () => {
  const spaces = [{ spaceId: 'one', createdAt: 5 }, { spaceId: 'two', createdAt: 6 }];
  const rows = () => withUser(OWNER, ({ store }) => store.exec('SELECT space_id, created_at FROM created_spaces ORDER BY created_at').toArray());
  for (let i = 0; i < 2; i++) expect((await asImporter('setCounters', OWNER, { spaces })).body).toEqual({});
  const both = [{ space_id: 'one', created_at: 5 }, { space_id: 'two', created_at: 6 }];
  expect(await rows()).toEqual(both);
  expect((await asImporter('setCounters', OWNER, { spaces: [...spaces, { spaceId: 'three', createdAt: 7 }] })).status).toBe(200);
  expect(await rows()).toEqual([...both, { space_id: 'three', created_at: 7 }]);
  // No row says which app made it.
  expect((await asImporter('setCounters', OWNER, { spaces: [{ spaceId: 'four', createdAt: 7, app: 'x' }] })).status).toBe(400);
});
