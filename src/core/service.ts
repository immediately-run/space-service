// service.ts — a call by another service (IDENTITY_SPEC §5.2, §6.3): which service may call which
// verb, and the owner's manifest that every call of the importer needs beside its token.
import { Budget, FORBIDDEN, isUid, type KeyRing, keyRing, openOwnerSigned, type Pair, type Pairs, type ServiceVerifier, serviceVerifier, toBase64Url, unavailable, type UserVerifier } from '@immediately-run/edge-auth';
import { claimsOf, users, type Claims } from './auth';
import type { Proof, Proved } from './call';
import type { ObjectPorts } from './ports';
import { ACT, SPACE_ID, type Act } from './protocol';

/** One call as it came in. */
export interface ServiceCall {
  act: Act;
  token: string | null;
  /** The token of the user that a service acts for, where the verb needs one. */
  userToken: string | null;
  /** `{ sent, manifest? }`: what the verb is given, and the owner's word for it. */
  body: unknown;
}

export interface ServiceClaims extends Proof {
  act: Act;
  /** The user that the calling service acts for. */
  user: Claims | null;
  sent: unknown;
}

const IMPORTER = 'importer';
/** The move of one space takes minutes. A manifest from last week is for another one. */
const MANIFEST_LIFE_S = 24 * 60 * 60;

/** This service's part of the table in IDENTITY_SPEC §5.2, as far as its verbs are built. */
function pairs(user: UserVerifier): Pairs {
  const space: Pair = { on: (id) => SPACE_ID.test(id) };
  const person: Pair = { on: isUid };
  const services = {
    [ACT.create]: { ...person, user: { verifier: user, isOn: true } },
    [ACT.roleOf]: { ...space, user: { verifier: user, isOn: false } },
    [ACT.setLatch]: space,
  };
  return {
    backend: services,
    api: services,
    [IMPORTER]: {
      [ACT.import]: space,
      [ACT.activate]: space,
      [ACT.confirmMoved]: space,
      [ACT.abort]: space,
      [ACT.export]: space,
      [ACT.setLatch]: space,
      [ACT.setCounters]: person,
    },
  };
}

export interface ServiceCheck {
  /** Its tokens, for the verb and the object that the call names. The Worker in front checks no more. */
  tokens(id: string, call: Omit<ServiceCall, 'body'>, budget?: Budget): ReturnType<ServiceVerifier['verify']>;
  /** All that the object needs, `id` being its own name. */
  call(id: string | null, call: ServiceCall, budget: Budget): Promise<Proved<ServiceClaims>>;
}

export function serviceCheck(p: Pick<ObjectPorts, 'config' | 'trust' | 'clock' | 'tenant'>): ServiceCheck {
  const { CALLER_KEYS: callerKeys, ENVIRONMENT: env, TOKEN_ISSUER: iss, OWNER_KEYS: ownerKeys = [] } = p.config;
  const user = users(p);
  let verifier: ServiceVerifier | undefined;
  async function load(user: UserVerifier): Promise<ServiceVerifier> {
    const keys: Record<string, KeyRing> = {};
    for (const [caller, jwks] of Object.entries(callerKeys ?? {})) keys[caller] = await keyRing(jwks);
    return serviceVerifier({ callee: 'space-service', pairs: pairs(user), keys, now: () => p.clock.now() });
  }

  const tokens: ServiceCheck['tokens'] = async (id, { act, token, userToken }, budget) => {
    if (!user) return unavailable();
    return (verifier ??= await load(user)).verify(token, { act, on: id, userToken }, budget);
  };

  /**
   * `{env, iss, verb, ids, sha256, time}`, signed by an owner. `sha256` is that of the JSON of what is
   * sent. So who has the importer's key can only do what an owner has seen, in the day after they did.
   */
  async function ordered(id: string, act: Act, sent: unknown, manifest: unknown): Promise<boolean> {
    if (!env || !iss) return false;
    const { document, signature } = (manifest ?? {}) as { document: string; signature: string };
    const doc = await openOwnerSigned({ document, signature }, { namespace: 'ir-manifest', ownerKeys, env, iss });
    const age = p.clock.now() / 1000 - (typeof doc?.time === 'number' ? doc.time : NaN);
    return doc?.verb === act && age <= MANIFEST_LIFE_S && age >= -30 && Array.isArray(doc.ids) && doc.ids.includes(id) && doc.sha256 === (await sha256(JSON.stringify(sent ?? null)));
  }

  return {
    tokens,
    async call(id, call, budget) {
      if (id === null) return FORBIDDEN;
      const checked = await tokens(id, call, budget);
      if (!checked.ok) return checked;
      const { act } = call;
      const { sent, manifest } = (call.body ?? {}) as { sent?: unknown; manifest?: unknown };
      const { token, user } = checked;
      if (token.caller === IMPORTER) {
        console.log(JSON.stringify({ securityEvent: 1, kind: 'space-service:importer-called', verb: act, on: id }));
        if (!(await ordered(id, act, sent, manifest))) return FORBIDDEN;
      }
      const claims = user && claimsOf(user);
      return { ok: true, claims: { act, user: claims, sent, exp: Math.min(token.expiresAt, claims?.exp ?? Infinity), uses: [token, ...(claims?.uses ?? [])] } };
    },
  };
}

const sha256 = async (text: string): Promise<string> => toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
