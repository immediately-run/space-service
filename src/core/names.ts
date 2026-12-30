// names.ts — the name of every object (STORE_PORTABILITY_SPEC §5.5.5): `<tenant>:<id>`, built here and
// nowhere else. On Cloudflare it names the Durable Object, on Node the queue and the file. An
// object reads its tenant, and a user object its uid, from its own name and from nothing it is sent.

/** The only tenant until TENANCY_SPEC brings more. A feed is routed to it before its token is seen. */
export const TENANT = 'public';

/** A tenant and a space id never contain `:`, so the first one ends the tenant. A uid does. */
export const objectName = (tenant: string, id: string): string => `${tenant}:${id}`;

/** The tenant and the id in an object's own name. One without a name has neither, and admits nobody. */
export function partsOf(name: string | undefined): { tenant: string; id: string } | null {
  const colon = name?.indexOf(':') ?? -1;
  return name && colon > 0 ? { tenant: name.slice(0, colon), id: name.slice(colon + 1) } : null;
}
