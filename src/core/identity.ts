// identity.ts — the service's one way to ask identity something (IDENTITY_SPEC §5.3, §6.2): the port
// that the entry point `Internal` of identity's Worker implements, and that a test fakes.
import { Budget, type Liveness, identityLiveness, type KeyRing, keyRing, type Outcome, type SigningKey, signingKey } from '@immediately-run/edge-auth';
import type { Clock } from './ports';

export interface Identity {
  /** The public keys that users' tokens are signed with now. */
  getKeys(): Promise<readonly unknown[]>;
  /** The questions. Each takes a service token and nothing else, and gives a signed answer. */
  sessionLive(token: string): Promise<Outcome<{ answer: string }>>;
  ciVersion(token: string): Promise<Outcome<{ answer: string }>>;
}

/** This service's own private key, and the public keys that identity signs its answers with. */
export interface ServiceKeys {
  /** A private JWK. */
  own?: string;
  /** A JSON array of public JWKs. */
  identity?: string;
}

/** The questions about a session and the CI allowlist, or null if the service can't ask them. */
export function askIdentity(identity: Pick<Identity, 'sessionLive' | 'ciVersion'>, keys: ServiceKeys, clock: Clock): Liveness | null {
  const { own, identity: theirs } = keys;
  if (!own || !theirs) return null;
  const send = async (token: string, { act }: { act: string }) => {
    const said = await (act === 'ciVersion' ? identity.ciVersion(token) : identity.sessionLive(token));
    if (!said.ok) throw new Error(`identity refused the question: ${said.error}`);
    return said.answer;
  };
  let loaded: { key: SigningKey; ring: KeyRing } | undefined;
  // A key that doesn't parse throws here, which the verifier takes as no answer.
  const questions = async () => {
    loaded ??= { key: await signingKey(JSON.parse(own)), ring: await keyRing(JSON.parse(theirs) as unknown[]) };
    return identityLiveness({ caller: 'space-service', key: loaded.key, now: () => clock.now() }, { keys: loaded.ring, send }, () => new Budget());
  };
  return {
    sessionLive: async (uid, sid) => (await questions()).sessionLive(uid, sid),
    ciVersion: async () => (await questions()).ciVersion(),
  };
}
