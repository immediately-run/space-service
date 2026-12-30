// trust.ts — whose signatures the hosted service trusts (STORE_PORTABILITY_SPEC §5.5.5): identity's
// keys, over the service binding. On staging the drill's own key too, because the drill has nobody to
// sign in as.
import { boundKeys, type KeySource, pinnedKeys } from '@immediately-run/edge-auth';
import { pemKeys, STAGING_ISSUER, type Trust } from '../core/auth';
import { askIdentity, type Identity } from '../core/identity';
import type { Clock, Config } from '../core/ports';
import { systemClock } from './clock';

export interface TrustEnv extends Config {
  /** Identity's Worker. Without it, only the drill's tokens can be checked, and only on staging. */
  IDENTITY?: Identity;
  /** Secret: this service's own private key, as a JWK. It signs the questions to identity. */
  SERVICE_SIGNING_KEY?: string;
  /** The public keys of identity's answers: a JSON array of JWKs. */
  IDENTITY_SERVICE_KEYS?: string;
}

/**
 * The drill's key counts only where the issuer is staging's. A Worker that names another issuer
 * ignores it, even if somebody sets the secret there, and one that names staging's admits no user of
 * production.
 */
export function trustOf(env: TrustEnv, clock: Clock): Trust {
  const { IDENTITY: identity } = env;
  const users = identity ? boundKeys(() => identity.getKeys(), () => clock.now()) : pinnedKeys(new Map());
  return {
    keys: env.TOKEN_ISSUER === STAGING_ISSUER ? either(pemKeys(env.TOKEN_PUBLIC_KEY_PEM), users) : users,
    identity: identity ? askIdentity(identity, { own: env.SERVICE_SIGNING_KEY, identity: env.IDENTITY_SERVICE_KEYS }, clock) : null,
  };
}

const either = (first: KeySource, second: KeySource): KeySource => ({
  async find(kid, budget) {
    const found = await first.find(kid, budget);
    return found.is === 'known' ? found : second.find(kid, budget);
  },
});

let shared: Trust | undefined;
/** One for the whole isolate, so that its objects share identity's keys instead of each asking. */
export const isolateTrust = (env: TrustEnv): Trust => (shared ??= trustOf(env, systemClock));
