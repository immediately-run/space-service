// main.ts — start the space service as a Node process (STORE_PORTABILITY_SPEC §10.1, Model A):
//
//   npm start -- --data-dir ./data --public-key-file ./platform.pub.pem --audience space-service [--issuer <iss>] [--port 8787] [--host 127.0.0.1] [--channels read,send]
//     [--caller-keys-file ./callers.json --owner-keys-file ./owners.pub --environment <name>]
//
// It trusts the public keys in --public-key-file, up to three PEM blocks, and no other. They are
// pinned: a new key of the issuer needs a restart. Without --issuer, tokens are staging's.
//
// The last three let other services in: a JSON object with each caller's public JWKs, the owners' OpenSSH
// public keys, one on each line, and the environment that a document they sign must name.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pemRing, STAGING_ISSUER } from '../core/auth';
import { LocalHost } from './host';
import { serve } from './server';

const { values } = parseArgs({
  options: {
    'data-dir': { type: 'string' },
    'public-key-file': { type: 'string' },
    audience: { type: 'string' },
    issuer: { type: 'string', default: STAGING_ISSUER },
    port: { type: 'string', default: '8787' },
    host: { type: 'string', default: '127.0.0.1' },
    channels: { type: 'string' },
    'caller-keys-file': { type: 'string' },
    'owner-keys-file': { type: 'string' },
    environment: { type: 'string' },
  },
});

const missing = (['data-dir', 'public-key-file', 'audience'] as const).filter((k) => !values[k]);
if (missing.length) {
  console.error(`space-service: missing ${missing.map((k) => `--${k}`).join(', ')}`);
  process.exit(2);
}

const pem = readFileSync(values['public-key-file']!, 'utf8');
// A file without a usable key stops the start, instead of a service that refuses everybody.
await pemRing(pem);
const text = (file: string | undefined) => (file === undefined ? undefined : readFileSync(file, 'utf8'));
const callers = text(values['caller-keys-file']);
const host = new LocalHost({
  dataDir: values['data-dir']!,
  config: {
    TOKEN_PUBLIC_KEY_PEM: pem,
    TOKEN_ISSUER: values.issuer,
    TOKEN_AUDIENCE: values.audience!,
    CHANNELS: values.channels,
    CALLER_KEYS: callers === undefined ? undefined : (JSON.parse(callers) as Record<string, object[]>),
    OWNER_KEYS: text(values['owner-keys-file'])?.split('\n').filter((line) => line.trim() !== ''),
    ENVIRONMENT: values.environment,
  },
});
const server = serve(host);
server.listen(Number(values.port), values.host, () => {
  console.log(`space-service: listening on http://${values.host}:${values.port} (data in ${values['data-dir']})`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close();
    server.closeAllConnections();
    host.stop();
    process.exit(0);
  });
}
