// http.ts — the service's HTTP surface, shared by both hosts: the routes, the bearer token, the
// body and the response. It uses only the Fetch API's Request and Response, which the Workers
// runtime and Node both provide.
import { ERROR, FEED_SEGMENT, MAX_BODY_BYTES, SPACE_ID, fail, isVerb, type Reply, type Verb } from './protocol';

export type Route = { create: true } | { spaceId: string; verb: Verb } | { spaceId: string; feed: true };

/** `POST /v1/spaces` makes a space. */
export const SPACES_PATH = '/v1/spaces';

/** That, `POST /v1/spaces/{spaceId}/{verb}` or `GET /v1/spaces/{spaceId}/feed`; anything else is null. */
export function route(method: string, url: string): Route | null {
  const { pathname } = new URL(url);
  if (pathname === SPACES_PATH) return method === 'POST' ? { create: true } : null;
  const m = /^\/v1\/spaces\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (!m || !SPACE_ID.test(m[1])) return null;
  if (m[2] === FEED_SEGMENT) return method === 'GET' ? { spaceId: m[1], feed: true } : null;
  return method === 'POST' && isVerb(m[2]) ? { spaceId: m[1], verb: m[2] } : null;
}

export const feedPath = (spaceId: string): string => `/v1/spaces/${spaceId}/${FEED_SEGMENT}`;
export const verbPath = (spaceId: string, verb: Verb): string => `/v1/spaces/${spaceId}/${verb}`;

/** The request's bearer token, or null. */
export function bearer(req: Request): string | null {
  const m = /^Bearer (.+)$/.exec(req.headers.get('authorization') ?? '');
  return m ? m[1] : null;
}

/** The request's JSON body; `undefined` when it is absent, too large or not JSON. */
export async function readBody(req: Request): Promise<unknown> {
  if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return undefined;
  if (!req.body) return {};
  const reader = req.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
    return size === 0 ? {} : JSON.parse(text + decoder.decode()) as unknown;
  } catch {
    return undefined;
  }
}

export function respond(reply: Reply): Response {
  return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

/** A path the service does not have: nothing about any space. */
export const notRouted = (): Response => respond(fail(ERROR.notFound));
