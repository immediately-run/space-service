// usedTokens.ts — the store of tokens that work once (STORE_PORTABILITY_SPEC §5.5.5; R-ID-19): one
// object for each token, so that two calls with one token meet in one place, wherever they came in,
// and no call waits for another token's.
import type { ReplayStore, SealedCall } from '@immediately-run/edge-auth';
import { DurableObject } from 'cloudflare:workers';
import { isEmpty } from '../core/db';
import { objectName } from '../core/names';
import { CALL, open, seal } from './calls';
import { durableStore } from './store';

export class UsedTokens extends DurableObject<Env> {
  /** True for the first use. Null, and nothing noted, for a call that this Worker didn't make. */
  async use(sealed: SealedCall): Promise<boolean | null> {
    const args = await open(this.env, CALL.use, this.ctx.id.name, sealed);
    if (!args) return null;
    const { exec } = durableStore(this.ctx.storage);
    // One turn: the table is the note.
    if (!isEmpty(exec)) return false;
    exec('CREATE TABLE used (at INTEGER)');
    await this.ctx.storage.setAlarm(args[0] as number);
    return true;
  }

  /** The token has expired, so nobody has to remember it. */
  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}

/** The store as an object of `tenant` uses it. A throw means that it gave no answer. */
export const usedTokens = (env: Env, tenant: string | null): ReplayStore => ({
  async use(id, keepUntil) {
    const name = objectName(tenant ?? '', id);
    const first = await env.USED_TOKENS.get(env.USED_TOKENS.idFromName(name)).use(await seal(env, CALL.use, name, keepUntil));
    if (first === null) throw new Error('the store of used tokens refused the call');
    return first;
  },
});
