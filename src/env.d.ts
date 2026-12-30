// The Worker's bindings (wrangler.toml): its settings and secrets, and the Durable Object namespace.
import type { TrustEnv } from './cloudflare/trust';

declare global {
  interface Env extends TrustEnv {
    SPACE: DurableObjectNamespace;
  }
  // `env` from cloudflare:test is typed as Cloudflare.Env. The test bindings exist only in
  // vitest.config.ts; nothing under src/ reads them.
  namespace Cloudflare {
    interface Env extends globalThis.Env {
      TEST_SIGNING_JWK: string;
      TEST_DRILL_JWK: string;
    }
  }
}
