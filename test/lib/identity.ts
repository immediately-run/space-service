// identity.ts — identity as the tests need it: the port the service asks through (src/core/identity.ts),
// answered with real signatures. On Cloudflare it is a Worker of its own behind the service binding
// (test/hosts/identityWorker.ts); on Node an object in this process.
import { keyRing, type Outcome, serviceVerifier, signAnswer, signingKey } from '@immediately-run/edge-auth';
import type { Identity } from '../../src/core/identity';

export interface FakeConfig {
  /** Public JWKs: what users' tokens are signed with. */
  users: object[];
  /** A private JWK: signs the answers. */
  own: object;
  /** The space service's public JWK. */
  caller: object;
}

/** What a test changes. */
export interface FakeState {
  /** `fails` throws at every question, `hangs` never answers one. */
  mode: 'up' | 'fails' | 'hangs';
  /** Sessions that were ended. */
  ended: string[];
  /** The version of the CI allowlist. */
  version: number;
  /** How far its clock is ahead of the system's. */
  ahead: number;
}

export class FakeIdentity implements Identity {
  private state: FakeState = { mode: 'up', ended: [], version: 1, ahead: 0 };
  constructor(private readonly config: FakeConfig) {}

  change(to: Partial<FakeState>): void {
    this.state = { ...this.state, ...to };
  }

  private async reached(): Promise<void> {
    if (this.state.mode === 'fails') throw new Error('identity is down');
    if (this.state.mode === 'hangs') await new Promise((done) => setTimeout(done, 20_000));
  }

  async getKeys(): Promise<object[]> {
    await this.reached();
    return this.config.users;
  }

  sessionLive(token: string) {
    return this.answer(token, 'sessionLive');
  }
  ciVersion(token: string) {
    return this.answer(token, 'ciVersion');
  }

  private async answer(token: string, act: 'sessionLive' | 'ciVersion'): Promise<Outcome<{ answer: string }>> {
    await this.reached();
    const now = () => Date.now() + this.state.ahead;
    const verifier = serviceVerifier({
      callee: 'identity',
      pairs: { 'space-service': { sessionLive: { on: () => true, sid: true }, ciVersion: { on: 'nothing' } } },
      keys: { 'space-service': await keyRing([this.config.caller]) },
      now,
    });
    const asked = await verifier.verify(token, { act, on: { from: 'token' } });
    if (!asked.ok) return asked;
    const answer = act === 'sessionLive' ? { live: !this.state.ended.includes(asked.token.sid!) } : { version: this.state.version };
    return { ok: true, answer: await signAnswer({ callee: 'identity', key: await signingKey(this.config.own), now }, asked.token, answer) };
  }
}
