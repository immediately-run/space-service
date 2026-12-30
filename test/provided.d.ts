// What vitest.config.ts provides the local project: the run's bindings, and the fake identity's keys.
import 'vitest';
import type { Config } from '../src/core/ports';
import type { FakeConfig } from './lib/identity';

declare module 'vitest' {
  export interface ProvidedContext {
    localConfig: Record<'TOKEN_ISSUER' | 'TOKEN_AUDIENCE' | 'CHANNELS' | 'TOKEN_PUBLIC_KEY_PEM' | 'SERVICE_SIGNING_KEY' | 'IDENTITY_SERVICE_KEYS' | 'TEST_SIGNING_JWK' | 'TEST_SIGNING_PEM' | 'TEST_DRILL_JWK' | 'TEST_CALLERS' | 'TEST_OWNER_JWK', string> & Pick<Config, 'ENVIRONMENT' | 'CALLER_KEYS' | 'OWNER_KEYS'>;
    fakeIdentity: FakeConfig;
  }
}
