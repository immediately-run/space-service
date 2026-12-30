// vitest.config.ts — the space service under test on both hosts (STORE_PORTABILITY_SPEC §5.5.6,
// §9 must-establish): the `cloudflare` project runs the suite in the Workers runtime against the
// Worker and its Durable Objects; the `local` project runs every integration scenario again
// against the Node host, plus the tests only Node can run.
//
// Every key is made here, per run, and exists only in these bindings: wrangler.toml names no key, so
// no deployment ever trusts a test key. The run's key is identity's: on Cloudflare the service gets it
// from a fake identity behind the service binding, on Node it is pinned.
import { defineConfig, type Plugin } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { build } from 'esbuild';
import { exportJWK, exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The tests only the local project runs, because they need Node (fake timers, the request
 * queue, the file system, a child process). Unit tests only: an integration scenario that runs
 * on one host is no conformance suite, and test/unit/hosts.test.ts fails the run if one is
 * ever listed here or excluded below.
 */
export const NODE_ONLY = [
  'test/unit/feedClient.test.ts',
  'test/unit/queue.test.ts',
  'test/unit/hosts.test.ts',
  'test/unit/client.test.ts',
  'test/unit/localHost.test.ts',
  'test/unit/migrations.test.ts',
  'test/unit/restore.test.ts',
  'test/unit/report.test.ts',
  'test/unit/mint.test.ts',
  'test/unit/stagingUrl.test.ts',
  'test/unit/trust.test.ts',
  'test/unit/costProbe.test.ts',
];
/** And those that only the cloudflare project runs: the promises of the objects themselves. */
export const WORKERS_ONLY = ['test/unit/objects.test.ts'];
const INTEGRATION = 'test/integration/**/*.test.ts';
const UNIT = 'test/unit/**/*.test.ts';
/** What each project runs, exported for test/unit/hosts.test.ts. */
export const PROJECTS = {
  cloudflare: { include: [INTEGRATION, UNIT], exclude: [...NODE_ONLY] },
  local: { include: [INTEGRATION, UNIT], exclude: [...WORKERS_ONLY] },
};

async function newKey() {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  return { publicPem: await exportSPKI(publicKey), privatePem: await exportPKCS8(privateKey), publicJwk: await exportJWK(publicKey), privateJwk: await exportJWK(privateKey) };
}

/** The fake identity, bundled as the Worker behind the service binding. */
async function identityWorker(): Promise<string> {
  const { outputFiles } = await build({
    entryPoints: [resolve(import.meta.dirname, 'test/hosts/identityWorker.ts')],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    external: ['cloudflare:workers'],
    write: false,
  });
  return outputFiles[0].text;
}

/** Schema migrations load as text, as wrangler's Text rule bundles them. */
const textModules: Plugin = {
  name: 'space-service-text-modules',
  enforce: 'pre',
  load(id) {
    const file = id.split('?')[0];
    return file.endsWith('.sql') ? `export default ${JSON.stringify(readFileSync(file, 'utf8'))};` : null;
  },
};

const host = (name: string) => ({ '#host': resolve(import.meta.dirname, `test/hosts/${name}.ts`) });

/** An owner's Ed25519 key, and its line as `ssh-keygen` writes it. */
function newOwner() {
  const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const wire = (b: Uint8Array) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  const blob = Buffer.concat([wire(Buffer.from('ssh-ed25519')), wire(Buffer.from(jwk.x!, 'base64url'))]);
  return { jwk, line: `ssh-ed25519 ${blob.toString('base64')} test` };
}

const [users, drill, service, identity, backend, api, importer, backup] = await Promise.all(Array.from({ length: 8 }, newKey));
const owner = newOwner();
const fakeIdentity = { users: [users.publicJwk], own: identity.privateJwk, caller: service.publicJwk };
const bindings = {
  TOKEN_ISSUER: 'https://immediately.run/_identity',
  TOKEN_AUDIENCE: 'space-service',
  // Channels are on here and off in every deployment; a scenario switches them off again.
  CHANNELS: 'read,send',
  SERVICE_SIGNING_KEY: JSON.stringify(service.privateJwk),
  IDENTITY_SERVICE_KEYS: JSON.stringify([identity.publicJwk]),
  ENVIRONMENT: 'test',
  CALLER_KEYS: { backend: [backend.publicJwk], api: [api.publicJwk], importer: [importer.publicJwk], backup: [backup.publicJwk] },
  OWNER_KEYS: [owner.line],
  TEST_CALLERS: JSON.stringify({ backend: backend.privateJwk, api: api.privateJwk, importer: importer.privateJwk, backup: backup.privateJwk }),
  TEST_OWNER_JWK: JSON.stringify(owner.jwk),
  TEST_SIGNING_JWK: JSON.stringify(users.privateJwk),
  TEST_DRILL_JWK: JSON.stringify(drill.privateJwk),
};
const miniflare = {
  // The drill's key as staging has it. This is no staging configuration, so it must open nothing.
  bindings: { ...bindings, TOKEN_PUBLIC_KEY_PEM: drill.publicPem, SPACE_SERVICE_CALL_KEY: randomBytes(32).toString('base64url') },
  serviceBindings: { IDENTITY: { name: 'identity', entrypoint: 'Internal' } },
  workers: [{ name: 'identity', modules: true, script: await identityWorker(), compatibilityDate: '2026-09-01', bindings: { CONFIG: fakeIdentity } }],
};

export default defineConfig({
  test: {
    testTimeout: 30_000,
    projects: [
      {
        plugins: [cloudflareTest(async () => ({ wrangler: { configPath: './wrangler.toml' }, miniflare }))],
        resolve: { alias: host('cloudflare') },
        test: {
          name: 'cloudflare',
          setupFiles: ['./test/setup.ts'],
          include: PROJECTS.cloudflare.include,
          exclude: PROJECTS.cloudflare.exclude,
        },
      },
      {
        plugins: [textModules],
        resolve: { alias: host('local') },
        test: {
          name: 'local',
          environment: 'node',
          setupFiles: ['./test/setup.ts'],
          include: PROJECTS.local.include,
          exclude: PROJECTS.local.exclude,
          provide: { localConfig: { ...bindings, TOKEN_PUBLIC_KEY_PEM: users.publicPem, TEST_SIGNING_PEM: users.privatePem }, fakeIdentity },
        },
      },
    ],
  },
});
