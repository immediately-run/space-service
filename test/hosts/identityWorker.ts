// identityWorker.ts — the fake identity as a Worker of its own, so that the service reaches it as it
// will reach the real one: by RPC, over a service binding. vitest.config.ts bundles it.
import { WorkerEntrypoint } from 'cloudflare:workers';
import { FakeIdentity, type FakeConfig, type FakeState } from '../lib/identity';

let fake: FakeIdentity | undefined;

export class Internal extends WorkerEntrypoint<{ CONFIG: FakeConfig }> {
  private get identity(): FakeIdentity {
    return (fake ??= new FakeIdentity(this.env.CONFIG));
  }
  getKeys() {
    return this.identity.getKeys();
  }
  sessionLive(token: string) {
    return this.identity.sessionLive(token);
  }
  ciVersion(token: string) {
    return this.identity.ciVersion(token);
  }
  change(to: Partial<FakeState>) {
    this.identity.change(to);
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
