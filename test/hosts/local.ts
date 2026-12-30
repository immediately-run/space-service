// local.ts — the conformance suite's Node host: the same core on `node:sqlite` behind the
// per-space queues, served on a real port in this process, with the run's bindings.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inject } from 'vitest';
import { feedPath } from '../../src/core/http';
import { askIdentity } from '../../src/core/identity';
import { objectName, TENANT } from '../../src/core/names';
import type { SpaceCore } from '../../src/core/space';
import type { UserCore } from '../../src/core/user';
import { LocalHost, spaceFile } from '../../src/local/host';
import { serve } from '../../src/local/server';
import type { RawSocket } from '../lib/harness';
import { FakeIdentity, type FakeState } from '../lib/identity';

const config = inject('localConfig');

export const HOST = 'local';
export const ISSUER: string = config.TOKEN_ISSUER;
export const AUDIENCE: string = config.TOKEN_AUDIENCE;
export const SIGNING_JWK: string = config.TEST_SIGNING_JWK;
export const DRILL_JWK: string = config.TEST_DRILL_JWK;
export const CALLERS: string = config.TEST_CALLERS;
export const OWNER_JWK: string = config.TEST_OWNER_JWK;
/** Local only: the run's signing key as PKCS#8 PEM, the form the drill reads. */
export const SIGNING_PEM: string = config.TEST_SIGNING_PEM;

const MEMORY = ':memory:';
let dataDir = MEMORY;
let host: LocalHost;
let server: Server;
let port = 0;

const fake = new FakeIdentity(inject('fakeIdentity'));
/** Change what the fake identity does or knows. */
export async function identity(to: Partial<FakeState>): Promise<void> {
  fake.change(to);
}

let ahead = 0;
/** The time as the host reads it. */
export const now = (): number => Date.now() + ahead;
/** Move the host's clock on. It never goes back, because a verifier remembers when it last asked. */
export async function skip(ms: number): Promise<void> {
  ahead += ms;
  await identity({ ahead });
}
const clock = { now };

async function start(): Promise<void> {
  host = new LocalHost({ dataDir, config, clock, identity: askIdentity(fake, { own: config.SERVICE_SIGNING_KEY, identity: config.IDENTITY_SERVICE_KEYS }, clock), alarm: 'manual' });
  server = serve(host);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  port = (server.address() as AddressInfo).port;
}

async function stop(): Promise<void> {
  host.stop();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}

await start();

/** Local only: where the host under test listens. */
export const origin = () => `http://127.0.0.1:${port}`;
/** Local only: the host under test. */
export const current = () => host;

/** A verb request to the host. */
export function call(req: Request): Promise<Response> {
  return host.handle(req);
}

/** A feed socket, over the real listener. */
export function open(spaceId: string): Promise<RawSocket> {
  return new Promise((done, fail) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${feedPath(spaceId)}`);
    ws.addEventListener('open', () => done(ws as unknown as RawSocket));
    ws.addEventListener('error', () => fail(new Error('the feed did not open')));
  });
}

/** Run `fn` with a space's core. */
export async function withCore<T>(spaceId: string, fn: (core: SpaceCore) => Promise<T> | T): Promise<T> {
  return fn(host.core(objectName(TENANT, spaceId)));
}

/** The same for a user's core. */
export async function withUser<T>(uid: string, fn: (core: UserCore) => Promise<T> | T): Promise<T> {
  return fn(host.user(objectName(TENANT, uid)));
}

/** Everything that is stored under a space's id: its file, or what is in its database. */
export async function traces(spaceId: string): Promise<string[]> {
  const name = objectName(TENANT, spaceId);
  if (dataDir !== MEMORY) return readdirSync(dataDir).filter((f) => f.startsWith(spaceFile(name)));
  return host.core(name).store.empty() ? [] : ['a database'];
}

/** Begin again with the databases on disk, for a test that calls `restart`. */
export async function keepData(): Promise<void> {
  await stop();
  dataDir = mkdtempSync(join(tmpdir(), 'space-service-'));
  await start();
}

/** Stop the host and start another on the same databases: nothing in memory survives. */
export async function restart(): Promise<void> {
  if (dataDir === MEMORY) throw new Error('call keepData() before the first space is made');
  await stop();
  await start();
}

export async function reset(): Promise<void> {
  await stop();
  if (dataDir !== MEMORY) rmSync(dataDir, { recursive: true, force: true });
  dataDir = MEMORY;
  await start();
}
