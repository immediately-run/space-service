// trust.test.ts (Node only) — whose signatures the hosted service trusts under each configuration in
// the real wrangler.toml: the drill's key under staging's, and under no other (IR-55).
import { exportJWK, exportSPKI, generateKeyPair } from 'jose';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'smol-toml';
import { expect, it } from 'vitest';
import { trustOf, type TrustEnv } from '../../src/cloudflare/trust';
import { STAGING_ISSUER, tokenCheck } from '../../src/core/auth';
import { TENANT } from '../../src/core/names';
import { mint, signer } from '../lib/harness';

interface Settings {
  vars: { TOKEN_ISSUER: string; TOKEN_AUDIENCE: string };
}
const { env: envs, ...top } = parse(readFileSync(resolve(import.meta.dirname, '../../wrangler.toml'), 'utf8')) as unknown as Settings & { env: Record<string, Settings> };
const { staging, ...others } = envs;
/** The top level is what the tests run under. A production environment joins these when it is added. */
const production = { 'the top level': top, ...others };

async function newKey() {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  return { pem: await exportSPKI(publicKey), jwk: await exportJWK(publicKey), signer: await signer(await exportJWK(privateKey)) };
}
const [drill, users] = await Promise.all([newKey(), newKey()]);
const notAsked = () => Promise.reject(new Error('not asked'));
const identity = { getKeys: () => Promise.resolve([users.jwk]), sessionLive: notAsked, ciVersion: notAsked };

const outcome = async (env: TrustEnv, token: string) => {
  const clock = { now: () => Date.now() };
  const checked = await tokenCheck({ config: env, trust: trustOf(env, clock), clock, tenant: TENANT })(token);
  return checked.ok ? 'ok' : checked.error;
};

it("the drill's key is trusted under staging's configuration, beside identity's or without it", async () => {
  const env: TrustEnv = { ...staging.vars, TOKEN_PUBLIC_KEY_PEM: drill.pem };
  const token = (by: typeof drill) => mint('drill:0', { by: by.signer, issuer: staging.vars.TOKEN_ISSUER });
  expect(staging.vars.TOKEN_ISSUER).toBe(STAGING_ISSUER);
  expect(await outcome(env, await token(drill))).toBe('ok');
  expect(await outcome({ ...env, IDENTITY: identity }, await token(drill))).toBe('ok');
  expect(await outcome({ ...env, IDENTITY: identity }, await token(users))).toBe('ok');
  // Until identity is bound, nobody can say whose any other key is.
  expect(await outcome(env, await token(users))).toBe('unavailable');
});

it.each(Object.entries(production))("the drill's key opens nothing under %s, even where the secret is set", async (_, { vars }) => {
  expect(vars.TOKEN_ISSUER).not.toBe(STAGING_ISSUER);
  for (const issuer of [vars.TOKEN_ISSUER, STAGING_ISSUER]) {
    const token = await mint('drill:0', { by: drill.signer, issuer });
    expect(await outcome({ ...vars, TOKEN_PUBLIC_KEY_PEM: drill.pem, IDENTITY: identity }, token)).toBe('auth-required');
    expect(await outcome({ ...vars, TOKEN_PUBLIC_KEY_PEM: drill.pem }, token)).toBe('unavailable');
  }
  expect(await outcome({ ...vars, IDENTITY: identity }, await mint('user:a', { by: users.signer, issuer: vars.TOKEN_ISSUER }))).toBe('ok');
});

it('when identity has no answer, a token is unavailable and never forbidden', async () => {
  const down = { ...identity, getKeys: () => Promise.reject(new Error('down')) };
  const token = await mint('user:a', { by: users.signer });
  expect(await outcome({ ...top.vars, IDENTITY: down }, token)).toBe('unavailable');
  expect(await outcome({ IDENTITY: identity }, token)).toBe('unavailable');
});
