// auth.ts — identity at the service (STORE_PORTABILITY_SPEC §5.5.5; IDENTITY_SPEC §4–§6): who a token
// speaks for, and until when. Every check of a token is @immediately-run/edge-auth's, on both hosts;
// this file says what the service configures and what it keeps of the answer.
//
// An answer other than yes is decided before anything looks for the space, so it is the same for
// every id (P7). A check that can't be made is `unavailable`, never yes.
import { type Budget, type KeyRing, type KeySource, keyRing, type Liveness, pinnedKeys, type Refusal, unavailable, userVerifier } from '@immediately-run/edge-auth';
import type { Clock, Config } from './ports';
import { ERROR, FORBIDDEN, fail, type Reply } from './protocol';

/** Staging's identity. The drill signs in its name, and only staging's configuration names it. */
export const STAGING_ISSUER = 'https://staging.immediately.run/_identity';

/** A caller: who, and until when (epoch milliseconds). */
export interface Caller {
  uid: string;
  exp: number;
}

/** What the service keeps of a verified token. */
export interface Claims extends Caller {
  tenant: string;
}

export type Checked = { ok: true; claims: Claims } | Refusal;
export type CheckToken = (token: unknown, budget?: Budget) => Promise<Checked>;

/** Whose signatures a host trusts, and whom it can ask about a session or the CI allowlist. */
export interface Trust {
  keys: KeySource;
  /** Null when identity can't be asked. A token that needs it asked is then `unavailable`. */
  identity: Liveness | null;
}

/** The service's one check of a user's token. */
export function tokenCheck(p: { config: Config; trust: Trust; clock: Clock }): CheckToken {
  const { TOKEN_ISSUER: issuer, TOKEN_AUDIENCE: audience } = p.config;
  if (!issuer || !audience) return () => Promise.resolve(unavailable());
  // The library refuses, by a throw, an audience that no user's token may have.
  const verifier = userVerifier({ issuer, audience: audience as 'space-service', keys: p.trust.keys, identity: p.trust.identity, now: () => p.clock.now() });
  return async (token, budget) => {
    const checked = await verifier.verify(token, budget);
    if (!checked.ok) return checked;
    const { uid, tenant, expiresAt, useId } = checked.token;
    // It works once, and nothing here remembers a used one yet.
    if (useId !== null) return unavailable();
    return { ok: true, claims: { uid, tenant, exp: expiresAt } };
  };
}

/** Whether a verified token still holds at `now`: the core's own check, on its own clock. */
export const live = (caller: Caller, now: number): boolean => Number.isFinite(caller.exp) && caller.exp > now;

export const AUTH_REQUIRED: Reply = fail(ERROR.authRequired);

/** A refused token as a verb's answer. */
export function refusal(r: Refusal): Reply {
  if (r.error === 'auth-required') return AUTH_REQUIRED;
  return r.error === 'unavailable' ? fail(ERROR.unavailable, { retryAfter: r.retryAfter }) : FORBIDDEN;
}

const P256 = { name: 'ECDSA', namedCurve: 'P-256' } as const;

/** The public keys in `pem`: up to three SPKI blocks, one after another. Throws if there is none. */
export async function pemRing(pem: string): Promise<KeyRing> {
  const blocks = [...pem.matchAll(/-----BEGIN PUBLIC KEY-----([\sA-Za-z0-9+/=]+)-----END PUBLIC KEY-----/g)];
  if (!blocks.length) throw new Error('no public key in the PEM text');
  return keyRing(
    await Promise.all(
      blocks.map(async ([, base64]) => {
        const der = Uint8Array.from(atob(base64.replace(/\s/g, '')), (c) => c.charCodeAt(0));
        return crypto.subtle.exportKey('jwk', await crypto.subtle.importKey('spki', der, P256, true, ['verify']));
      }),
    ),
  );
}

/** Keys pinned in the configuration. Without a readable one, nothing can be checked. */
export function pemKeys(pem: string | undefined): KeySource {
  let keys: KeySource | undefined;
  return {
    async find(kid, budget) {
      // The keys are kept and not the promise: in a Worker, that belongs to the request that made it.
      keys ??= pinnedKeys(pem ? await pemRing(pem).catch(() => new Map()) : new Map());
      return keys.find(kid, budget);
    },
  };
}
