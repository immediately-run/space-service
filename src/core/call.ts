// call.ts — the steps of every call that brings a user's token (STORE_PORTABILITY_SPEC §5.5.5), a verb
// or a hello, on a space or a user object.
import { AUTH_REQUIRED, Budget, FORBIDDEN, type Refusal, useUp } from '@immediately-run/edge-auth';
import { live, type Checked, type CheckToken, type Claims } from './auth';
import type { ObjectPorts } from './ports';

/**
 * Check the token, and finish with its claims or with the refusal. `finish` runs as one turn, so what
 * it reads still holds when it writes, and it decides for itself whether the caller may.
 *
 * A token that works once is used up in between, and only for a caller whom `admits` lets through:
 * otherwise a token that was sent to somebody else's space would still work if there was no space,
 * and tell the two apart. `admits` changes nothing. No turn is held while the call waits, so `finish`
 * looks again.
 */
export async function carryOut<T>(ports: ObjectPorts, check: CheckToken, token: unknown, admits: (claims: Claims) => boolean, finish: (checked: Checked) => T): Promise<T> {
  const budget = new Budget();
  const checked = await check(token, budget);
  if (!checked.ok) return ports.turn(() => finish(checked));
  const { claims } = checked;
  const expired = () => !live(claims, ports.clock.now());
  if (claims.useId !== null) {
    const refused: Refusal | null =
      (await ports.turn(() => (expired() ? AUTH_REQUIRED : admits(claims) ? null : FORBIDDEN))) ?? (await useUp({ useId: claims.useId, expiresAt: claims.exp }, ports.usedTokens, budget));
    if (refused) return ports.turn(() => finish(refused));
  }
  return ports.turn(() => finish(expired() ? AUTH_REQUIRED : checked));
}
