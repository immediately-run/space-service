// call.ts — the steps of every call that brings a token (STORE_PORTABILITY_SPEC §5.5.5), a user's or a
// service's, a verb or a hello, on a space or a user object.
import { AUTH_REQUIRED, Budget, FORBIDDEN, type Refusal, useUp } from '@immediately-run/edge-auth';
import { live } from './auth';
import type { ObjectPorts } from './ports';

/** What the checked tokens of one call come down to. */
export interface Proof {
  /** When the first of them expires (epoch milliseconds). */
  exp: number;
  /** Those that work once, in the order in which they are used up. */
  uses: { useId: string; expiresAt: number }[];
}
export type Proved<P extends Proof> = { ok: true; claims: P } | Refusal;

/**
 * Check the tokens, and finish with their claims or with the refusal. `finish` runs as one turn, so
 * what it reads still holds when it writes, and it decides for itself whether the caller may.
 *
 * A token that works once is used up in between, and only for a caller whom `admits` lets through:
 * otherwise a token that was sent to somebody else's space would still work if there was no space,
 * and tell the two apart. `admits` changes nothing. No turn is held while the call waits, so `finish`
 * looks again.
 */
export async function carryOut<P extends Proof, T>(ports: ObjectPorts, check: (budget: Budget) => Promise<Proved<P>>, admits: (claims: P) => boolean, finish: (checked: Proved<P>) => T): Promise<T> {
  const budget = new Budget();
  const checked = await check(budget);
  if (!checked.ok) return ports.turn(() => finish(checked));
  const { claims } = checked;
  const expired = () => !live(claims, ports.clock.now());
  if (claims.uses.length) {
    let refused: Refusal | null = await ports.turn(() => (expired() ? AUTH_REQUIRED : admits(claims) ? null : FORBIDDEN));
    for (const use of claims.uses) refused ??= await useUp(use, ports.usedTokens, budget);
    if (refused) {
      const why = refused;
      return ports.turn(() => finish(why));
    }
  }
  return ports.turn(() => finish(expired() ? AUTH_REQUIRED : checked));
}
