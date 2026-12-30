// auth.ts — identity at the service (STORE_PORTABILITY_SPEC §5.5.5; IDENTITY_SPEC §4–§6): who a token
// speaks for, and until when. Every check of a token is @immediately-run/edge-auth's, on both hosts;
// this file says what the service configures and what it keeps of the answer.
//
// An answer other than yes is decided before anything looks for the space, so it is the same for
// every id (P7). A check that can't be made is `unavailable`, never yes.
import { type Budget, FORBIDDEN as WRONG, type KeyRing, type KeySource, keyRing, type Liveness, pinnedKeys, type Refusal, unavailable, type UserToken, type UserVerifier, userVerifier } from '@immediately-run/edge-auth';
import type { Proof, Proved } from './call';
import type { ObjectPorts } from './ports';
import { ERROR, FORBIDDEN, fail, type Reply } from './protocol';

/** Staging's identity. The drill signs in its name, and only staging's configuration names it. */
export const STAGING_ISSUER = 'https://staging.immediately.run/_identity';

/** A caller: who, and until when (epoch milliseconds). */
export interface Caller {
  uid: string;
  exp: number;
}

/** What the service keeps of a verified token. */
export interface Claims extends Caller, Proof {
  tenant: string;
}

export type Checked = Proved<Claims>;
export type CheckToken = (token: unknown, budget?: Budget) => Promise<Checked>;

/** Whose signatures a host trusts, and whom it can ask about a session or the CI allowlist. */
export interface Trust {
  keys: KeySource;
  /** Null when identity can't be asked. A token that needs it asked is then `unavailable`. */
  identity: Liveness | null;
}

type Checker = Pick<ObjectPorts, 'config' | 'trust' | 'clock' | 'tenant'>;

/** The verifier of users' tokens, or null if the service isn't configured to have one. */
export function users(p: Checker): UserVerifier | null {
  const { TOKEN_ISSUER: issuer, TOKEN_AUDIENCE: audience } = p.config;
  if (!issuer || !audience) return null;
  // The library refuses, by a throw, an audience that no user's token may have.
  return userVerifier({ issuer, audience: audience as 'space-service', keys: p.trust.keys, identity: p.trust.identity, now: () => p.clock.now(), tenants: p.tenant === null ? [] : [p.tenant] });
}

/** A CI token works once, so it has a name to be used up under. */
export const claimsOf = ({ uid, tenant, expiresAt, useId }: UserToken): Claims => ({ uid, tenant, exp: expiresAt, uses: useId === null ? [] : [{ useId, expiresAt }] });

/**
 * The service's one check of a user's token. `tenant`, and for a user object `uid`, are those in the
 * object's own name: a token of anybody else is refused like any wrong one.
 */
export function tokenCheck(p: Checker & { uid?: string }): CheckToken {
  const verifier = users(p);
  if (!verifier) return () => Promise.resolve(unavailable());
  return async (token, budget) => {
    const checked = await verifier.verify(token, budget);
    if (!checked.ok) return checked;
    if (p.uid !== undefined && p.uid !== checked.token.uid) return WRONG;
    return { ok: true, claims: claimsOf(checked.token) };
  };
}

/** Whether verified tokens still hold at `now`: the core's own check, on its own clock. */
export const live = ({ exp }: { exp: number }, now: number): boolean => Number.isFinite(exp) && exp > now;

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
