// The Worker's bindings (wrangler.toml): its settings and secrets, and the Durable Object namespaces.
import type { CallEnv } from './cloudflare/calls';
import type { Space } from './cloudflare/space';
import type { TrustEnv } from './cloudflare/trust';
import type { UsedTokens } from './cloudflare/usedTokens';
import type { User } from './cloudflare/user';

declare global {
  interface Env extends TrustEnv, CallEnv {
    SPACE: DurableObjectNamespace<Space>;
    USER: DurableObjectNamespace<User>;
    USED_TOKENS: DurableObjectNamespace<UsedTokens>;
  }
  // `env` from cloudflare:test is typed as Cloudflare.Env. The test bindings exist only in
  // vitest.config.ts; nothing under src/ reads them.
  namespace Cloudflare {
    interface Env extends globalThis.Env {
      TEST_SIGNING_JWK: string;
      TEST_DRILL_JWK: string;
      TEST_CALLERS: string;
      TEST_OWNER_JWK: string;
    }
  }
}
