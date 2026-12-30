// services.ts — other services as the scenarios need them: their tokens, an owner's manifests as
// `ssh-keygen -Y sign` makes them, a space that is being moved here, and the object that reserves the
// keys of its blobs, which IR-73 builds.
import { signingKey, signServiceToken, toBase64Url } from '@immediately-run/edge-auth';
import type { JWK } from 'jose';
import { CALLERS, ISSUER, OWNER_JWK, now, withCore } from '#host';
import { servicePath, USER_TOKEN_HEADER } from '../../src/core/http';
import type { Reservations, Reserved } from '../../src/core/ports';
import type { Act } from '../../src/core/protocol';
import { newSpaceId, post, tokenId, type ApiResult } from './harness';

export type Caller = 'backend' | 'api' | 'importer' | 'backup';
type Bytes = Uint8Array<ArrayBuffer>;

/** A token for one call. */
export async function serviceToken(caller: Caller, act: Act, on: string): Promise<string> {
  const key = await signingKey((JSON.parse(CALLERS) as Record<Caller, object>)[caller]);
  return (await signServiceToken({ caller, key, now }, { callee: 'space-service', act, on })).token;
}

const text = (s: string): Bytes => new Uint8Array(new TextEncoder().encode(s));
function join(...parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  parts.reduce((at, p) => (out.set(p, at), at + p.length), 0);
  return out;
}
/** SSH's encoding of a string. */
function wire(b: Bytes): Bytes {
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, b.length);
  return join(size, b);
}
const base64 = (b: Bytes): string => btoa(String.fromCharCode(...b));

/** What an owner signs, with an SSH signature over it. */
export async function signedByOwner(doc: unknown, namespace = 'ir-manifest'): Promise<{ document: string; signature: string }> {
  const jwk = JSON.parse(OWNER_JWK) as JWK;
  const document = JSON.stringify(doc);
  const key = await crypto.subtle.importKey('jwk', jwk as { kty: string }, { name: 'Ed25519' }, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-512', text(document)));
  const mark = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key, join(text('SSHSIG'), ...[text(namespace), text(''), text('sha512'), digest].map(wire))));
  const type = wire(text('ssh-ed25519'));
  const publicKey = join(type, wire(Uint8Array.from(atob(jwk.x!.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))));
  const blob = join(text('SSHSIG'), new Uint8Array([0, 0, 0, 1]), wire(publicKey), wire(text(namespace)), wire(text('')), wire(text('sha512')), wire(join(type, wire(mark))));
  return { document, signature: `-----BEGIN SSH SIGNATURE-----\n${base64(blob).replace(/.{1,70}/g, '$&\n')}-----END SSH SIGNATURE-----\n` };
}

/** The manifest for one call, with whatever a test makes wrong about it. */
export async function manifest(act: Act, on: string, sent: unknown, wrong: Record<string, unknown> = {}) {
  const sha256 = toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', text(JSON.stringify(sent ?? null)))));
  return signedByOwner({ env: 'test', iss: ISSUER, verb: act, ids: [on], sha256, time: Math.floor(now() / 1000), ...wrong });
}

/** One call of the backend or the API Worker, for a user if the verb needs one. */
export async function asService(caller: Caller, act: Act, on: string, o: { sent?: unknown; user?: string } = {}): Promise<ApiResult> {
  return post(servicePath(on, act), await serviceToken(caller, act, on), { sent: o.sent }, o.user === undefined ? {} : { [USER_TOKEN_HEADER]: o.user });
}

/** One call of the importer, with an owner's word for it. */
export async function asImporter(act: Act, on: string, sent: unknown = null): Promise<ApiResult> {
  return post(servicePath(on, act), await serviceToken('importer', act, on), { sent, manifest: await manifest(act, on, sent) });
}

/** The stand-in for the object that reserves blobs: it answers, or it doesn't, or late. */
export class FakeReservations implements Reservations {
  readonly tries = new Map<string, { keys: Reserved[]; state: 'open' | 'handed over' | 'released' | 'aborted' }>();
  /** Every question, in order. */
  readonly asked: string[] = [];
  /** What happens at the question with this name instead of an answer. */
  fault: { at: keyof Reservations; how: 'fails' | 'fails after' | 'hangs' } | null = null;
  /** The question with this name waits for its answer until a test takes this away. */
  hold: keyof Reservations | null = null;

  /** Wait until the question with this name is asked and held. */
  async held(name: keyof Reservations): Promise<void> {
    while (!this.asked.includes(name)) await new Promise((next) => setTimeout(next, 5));
  }

  reserve(importId: string, ...keys: Reserved[]): void {
    this.tries.set(importId, { keys, state: 'open' });
  }
  private at(importId: string) {
    if (!this.tries.has(importId)) this.reserve(importId);
    return this.tries.get(importId)!;
  }
  private async answer<T>(name: keyof Reservations, fn: () => T): Promise<T> {
    this.asked.push(name);
    const { fault } = this;
    if (fault?.at === name && fault.how === 'fails') throw new Error('no answer');
    if (fault?.at === name && fault.how === 'hangs') await new Promise((done) => setTimeout(done, 6_000));
    // By looking, because in workerd one request may not wait for another's promise.
    while (this.hold === name) await new Promise((next) => setTimeout(next, 5));
    const out = fn();
    if (fault?.at === name && fault.how === 'fails after') throw new Error('the answer was lost');
    return out;
  }

  keys(importId: string) {
    return this.answer('keys', () => (this.at(importId).state === 'aborted' ? ('aborted' as const) : this.at(importId).keys));
  }
  handOver(importId: string) {
    return this.answer('handOver', () => {
      const it = this.at(importId);
      if (it.state === 'aborted') return 'aborted' as const;
      it.state = 'handed over';
      return it.keys;
    });
  }
  release(importId: string) {
    return this.answer('release', () => {
      const it = this.at(importId);
      if (it.state === 'handed over') it.state = 'released';
    });
  }
  abort(importId: string, held: boolean) {
    return this.answer('abort', () => {
      const it = this.at(importId);
      if (!held && it.state !== 'open' && it.state !== 'aborted') return 'finished' as const;
      it.state = 'aborted';
      return 'noted' as const;
    });
  }
}

/** Put a stand-in before the space object of `spaceId`. A restart takes it away again. */
export async function reservations(spaceId: string, it = new FakeReservations()): Promise<FakeReservations> {
  await withCore(spaceId, (core) => {
    (core as unknown as { ports: { reservations: Reservations } }).ports.reservations = it;
  });
  return it;
}

export const OWNER = 'user:owner';

/** An id as Firestore gave it, a try at its move, and the stand-in. */
export async function moving() {
  const spaceId = newSpaceId();
  const it = await reservations(spaceId);
  const importId = tokenId();
  const space = { owner: OWNER, kind: 'shared', deleted: false };
  const importer = (act: Act, sent: unknown = { import: importId }) => asImporter(act, spaceId, sent);
  /** The first call of a try, with whatever it brings. */
  const begin = (more: Record<string, unknown> = {}) => importer('import', { import: importId, space, ...more });
  return { spaceId, importId, it, space, importer, begin };
}
