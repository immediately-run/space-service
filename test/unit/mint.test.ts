// mint.test.ts (Node only) — the drill's tokens are ones the service's own verifier accepts,
// under the matching public key and no other.
import { exportSPKI, generateKeyPair } from 'jose';
import { expect, inject, it } from 'vitest';
import { SIGNING_PEM } from '#host';
import { TENANT } from '../../src/core/names';
import { pemKeys, STAGING_ISSUER, tokenCheck } from '../../src/core/auth';
import { DRILL_AUDIENCE, DRILL_TOKEN_TTL_SECONDS, minter } from '../../src/drill/mint';

const matching = inject('localConfig').TOKEN_PUBLIC_KEY_PEM;
const check = (token: string, now: number, { pem = matching, issuer = STAGING_ISSUER } = {}) =>
  tokenCheck({ config: { TOKEN_ISSUER: issuer, TOKEN_AUDIENCE: DRILL_AUDIENCE }, trust: { keys: pemKeys(pem), identity: null }, clock: { now: () => now }, tenant: TENANT })(token);

it('a minted token verifies against the matching public key, and fails against another', async () => {
  const now = Date.now();
  const mint = await minter(SIGNING_PEM, { now: () => now });
  const token = await mint('drill:1');

  const claims = { uid: 'drill:1', tenant: 'public', useId: null, exp: (Math.floor(now / 1000) + DRILL_TOKEN_TTL_SECONDS) * 1000 };
  expect(await check(token, now)).toEqual({ ok: true, claims });

  const other = await exportSPKI((await generateKeyPair('ES256')).publicKey);
  expect(await check(token, now, { pem: other })).toMatchObject({ ok: false, error: 'auth-required' });
  // During a rotation both keys are pinned.
  expect(await check(token, now, { pem: `${other}\n${matching}` })).toMatchObject({ ok: true });
  // The issuer binds it too, and so do the audience and its expiry.
  expect(await check(token, now, { issuer: 'https://immediately.run/_identity' })).toMatchObject({ ok: false, error: 'forbidden' });
  const elsewhere = await minter(SIGNING_PEM, { now: () => now }, { audience: 'api' });
  expect(await check(await elsewhere('drill:1'), now)).toMatchObject({ ok: false, error: 'forbidden' });
  expect(await check(token, now + DRILL_TOKEN_TTL_SECONDS * 1000)).toMatchObject({ ok: false, error: 'auth-required' });
});

it('a token is reused for half its life, then minted again', async () => {
  let now = Date.now();
  const mint = await minter(SIGNING_PEM, { now: () => now });
  const first = await mint('drill:0');
  expect(await mint('drill:0')).toBe(first);
  expect(await mint('drill:1')).not.toBe(first);
  now += (DRILL_TOKEN_TTL_SECONDS * 1000) / 2 + 1000;
  const second = await mint('drill:0');
  expect(second).not.toBe(first);
  expect(await check(second, now)).toMatchObject({ ok: true, claims: { uid: 'drill:0' } });
});
