// calls.ts — the calls between this service's own objects (STORE_PORTABILITY_SPEC §5.5.5). Any Worker
// on the account can bind an object and call it, so one that brings no token that proves enough
// carries a MAC, whose key only this Worker holds. It covers the object, the method, everything that
// is sent, and the time.
import { type MacKey, macKey, openCall, sealCall, type SealedCall } from '@immediately-run/edge-auth';
import { systemClock } from './clock';

export interface CallEnv {
  /** Secret: at least 32 random bytes, base64url without padding. */
  SPACE_SERVICE_CALL_KEY?: string;
}

/** Every call there is: the class and its method. */
export const CALL = {
  /** Make this space: the user object minted its id. */
  create: { className: 'Space', method: 'create' },
  /** Note a token that works once. */
  use: { className: 'UsedTokens', method: 'use' },
} as const;
type Call = (typeof CALL)[keyof typeof CALL];

/** The key and not its promise, which would belong to the request that made it. */
let key: MacKey | undefined;
async function callKey(env: CallEnv): Promise<MacKey> {
  if (!env.SPACE_SERVICE_CALL_KEY) throw new Error('SPACE_SERVICE_CALL_KEY is not set');
  return (key ??= await macKey(env.SPACE_SERVICE_CALL_KEY));
}

/** Whether this deployment can call its own objects. */
export const canCall = (env: CallEnv): boolean => Boolean(env.SPACE_SERVICE_CALL_KEY);

export async function seal(env: CallEnv, call: Call, object: string, ...args: unknown[]): Promise<SealedCall> {
  return sealCall(await callKey(env), { ...call, object }, args, systemClock.now());
}

/** What was sent, or null if this Worker didn't just send it to this very object. */
export async function open(env: CallEnv, call: Call, object: string | undefined, sealed: unknown): Promise<unknown[] | null> {
  if (!object || !canCall(env)) return null;
  return openCall(await callKey(env), { ...call, object }, sealed, systemClock.now());
}
