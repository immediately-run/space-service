// names.ts — the name of every object (STORE_PORTABILITY_SPEC §5.5.5): `<tenant>:<id>`, built here and
// nowhere else. On Cloudflare it names the Durable Object, on Node the queue and the file.

/** The only tenant until TENANCY_SPEC brings more. A feed is routed to it before its token is seen. */
export const TENANT = 'public';

/** A tenant and a space id never contain `:`, so the first one ends the tenant. A uid does. */
export const objectName = (tenant: string, id: string): string => `${tenant}:${id}`;
