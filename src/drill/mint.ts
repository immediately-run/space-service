// mint.ts — the drill's token minter (STORE_PORTABILITY_SPEC §5.5.5, §5.5.7): tokens with the claims
// that identity gives a user's token (IDENTITY_SPEC §4.1), signed with the drill's own key. The key
// is used here and nowhere else: it is never logged, never returned and never part of a report.
import { randomId, signingKey, signJws } from '@immediately-run/edge-auth';
import { STAGING_ISSUER } from '../core/auth';
import { TENANT } from '../core/names';
import type { Clock } from '../core/ports';

/** What a token for this service carries, in every environment. The issuer tells them apart. */
export const DRILL_AUDIENCE = 'space-service';
export const DRILL_TOKEN_TTL_SECONDS = 600;

export type Mint = (uid: string) => Promise<string>;

/** The PKCS#8 PEM of an ES256 private key, as a key to sign with. */
async function keyOf(pem: string) {
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s/g, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  return signingKey(await crypto.subtle.exportKey('jwk', key));
}

/** A minter over the PKCS#8 PEM of an ES256 private key. Tokens are reused for half their life. */
export async function minter(PRIVATE_KEY_PEM: string, clock: Clock, { audience = DRILL_AUDIENCE, issuer = STAGING_ISSUER }: { audience?: string; issuer?: string } = {}): Promise<Mint> {
  const key = await keyOf(PRIVATE_KEY_PEM);
  const cache = new Map<string, { token: Promise<string>; until: number }>();
  return (uid) => {
    const now = clock.now();
    const hit = cache.get(uid);
    if (hit && hit.until > now) return hit.token;
    const iat = Math.floor(now / 1000);
    const claims = { iss: issuer, aud: audience, sub: uid, tenant: TENANT, iat, exp: iat + DRILL_TOKEN_TTL_SECONDS, jti: randomId(), sid: randomId(), provider: 'drill', login: uid };
    const token = signJws(claims, 'JWT', key);
    cache.set(uid, { token, until: now + (DRILL_TOKEN_TTL_SECONDS * 1000) / 2 });
    return token;
  };
}
