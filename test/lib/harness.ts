// harness.ts — what the scenarios share, on either host: real tokens from a real signer, verb
// calls, and feed sockets whose frames a test reads one at a time.
import { randomId } from '@immediately-run/edge-auth';
import { base64url, calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, SignJWT, type JWK } from 'jose';
import { AUDIENCE, ISSUER, SIGNING_JWK, call, now, open, withCore } from '#host';
import { SPACES_PATH, verbPath } from '../../src/core/http';
import { FRAME, PING_FRAME, helloFrame, parseServerFrame, type ServerFrame, type SpaceKind, type Verb } from '../../src/core/protocol';

/** The WebSocket API both hosts' test sockets share. */
export interface RawSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (event: { code: number; reason: string }) => void): void;
}

/** An id as the service mints them, of no space. */
export const newSpaceId = randomId;
const nowSeconds = () => Math.floor(now() / 1000);

type SigningKey = Parameters<SignJWT['sign']>[0];
interface Signer {
  kid: string;
  key: SigningKey;
}

/** A private JWK as a signer, with the `kid` that identity would give it. */
export async function signer(jwk: JWK): Promise<Signer> {
  return { kid: await calculateJwkThumbprint(jwk), key: (await importJWK(jwk, 'ES256')) as SigningKey };
}
/** A key that nobody trusts. */
export const foreignSigner = async (): Promise<Signer> => signer(await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey));
let runSigner: Promise<Signer> | undefined;
export const runKey = (): Promise<Signer> => (runSigner ??= signer(JSON.parse(SIGNING_JWK) as JWK));

export interface MintOptions {
  /** Seconds from now; negative for a token already expired. Default 600, the longest there is. */
  expiresIn?: number;
  issuer?: string;
  audience?: string;
  tenant?: string;
  /** Sign with this key instead of the run's. */
  by?: Signer;
  /** Claims that differ from those of a person's token; one that is `undefined` is left out. */
  claims?: Record<string, unknown>;
}

/** A `jti` or a `sid`. */
export const tokenId = (): string => base64url.encode(crypto.getRandomValues(new Uint8Array(16)));

/** A token as identity mints it for this service (IDENTITY_SPEC §4.1), signed with the run's key. */
export async function mint(uid: string, o: MintOptions = {}): Promise<string> {
  const { kid, key } = o.by ?? (await runKey());
  const exp = nowSeconds() + (o.expiresIn ?? 600);
  const claims = {
    iss: o.issuer ?? ISSUER,
    aud: o.audience ?? AUDIENCE,
    sub: uid,
    tenant: o.tenant ?? 'public',
    iat: Math.min(nowSeconds(), exp - 60),
    exp,
    jti: tokenId(),
    sid: tokenId(),
    provider: 'github',
    login: uid,
    ...o.claims,
  };
  return new SignJWT(claims).setProtectedHeader({ alg: 'ES256', typ: 'JWT', kid }).sign(key);
}

/** A CI job's token for `uid`, which works once. */
export const mintCi = (uid: string): Promise<string> => mint(uid, { claims: { ci: true, ci_version: 1, sid: undefined, provider: undefined, login: undefined } });

export interface ApiResult {
  status: number;
  body: any;
  text: string;
}

/** One verb, as its caller. */
export const api = (spaceId: string, token: string | null, verb: Verb, body: unknown = {}): Promise<ApiResult> => post(verbPath(spaceId, verb), token, body);
/** A creation. */
export const create = (token: string | null, body: unknown): Promise<ApiResult> => post(SPACES_PATH, token, body);

export async function post(path: string, token: string | null, body: unknown, headers: Record<string, string> = {}): Promise<ApiResult> {
  const res = await call(
    new Request(`https://space.test${path}`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json', ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body),
    }),
  );
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}

const feeds = new Set<Feed>();

/** A feed socket as a test reads it. */
export class Feed {
  /** Every frame received, as text, in order. */
  readonly raw: string[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  isClosed = false;
  private readonly queue: ServerFrame[] = [];
  private waiter: (() => void) | null = null;

  constructor(private readonly ws: RawSocket) {
    feeds.add(this);
    ws.addEventListener('message', (event) => {
      const frame = parseServerFrame(event.data);
      if (!frame) throw new Error(`not a frame: ${String(event.data)}`);
      this.raw.push(event.data as string);
      this.queue.push(frame);
      this.waiter?.();
    });
    this.closed = new Promise((done) =>
      ws.addEventListener('close', (event) => {
        this.isClosed = true;
        this.waiter?.();
        done({ code: event.code, reason: event.reason });
      }),
    );
  }

  send(text: string): void {
    this.ws.send(text);
  }

  /** Set by `hello()`: the answer to a hello is awaited before anything is called settled. */
  awaitingHello = false;

  /** Wait, without reading, until a frame has arrived or the socket has closed. */
  private async arrived(): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!this.raw.length && !this.isClosed) {
      if (Date.now() > deadline) throw new Error('no answer to the hello within 5 s');
      await new Promise<void>((done) => {
        const timer = setTimeout(done, 50);
        this.waiter = () => {
          clearTimeout(timer);
          done();
        };
      });
      this.waiter = null;
    }
  }

  /** The next frame; fails if the socket closes or five seconds pass first. */
  async next(): Promise<ServerFrame> {
    const deadline = Date.now() + 5000;
    while (!this.queue.length) {
      if (this.isClosed) throw new Error('the feed closed with no further frame');
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('no frame within 5 s');
      await new Promise<void>((done) => {
        const timer = setTimeout(done, left);
        this.waiter = () => {
          clearTimeout(timer);
          done();
        };
      });
      this.waiter = null;
    }
    return this.queue.shift()!;
  }

  /** Frames already received and not yet read. */
  drain(): ServerFrame[] {
    return this.queue.splice(0);
  }

  /**
   * Everything the service has sent so far: ping, then read up to the heartbeat that answers
   * it. Frames sent before the ping was handled arrive before the heartbeat. Fails if the socket
   * closes first.
   */
  async settle(): Promise<ServerFrame[]> {
    // A hello is verified asynchronously while a ping is answered at once, so the ping is sent
    // only after the hello's first frame is here; the rest of its answer was sent in that turn.
    if (this.awaitingHello) await this.arrived();
    this.awaitingHello = false;
    this.send(PING_FRAME);
    const out: ServerFrame[] = [];
    for (;;) {
      const frame = await this.next();
      if (frame.type === FRAME.heartbeat) return out;
      out.push(frame);
    }
  }

  close(): void {
    feeds.delete(this);
    if (this.isClosed) return;
    try {
      this.ws.close(1000, 'done');
    } catch {
      // Already closing.
    }
  }
}

/** An open feed socket that has said nothing yet. */
export async function connect(spaceId: string): Promise<Feed> {
  return new Feed(await open(spaceId));
}

/** A feed socket that has sent its hello. */
export async function hello(spaceId: string, token: string, sinceSeq?: number): Promise<Feed> {
  const feed = await connect(spaceId);
  feed.send(helloFrame(token, sinceSeq));
  feed.awaitingHello = true;
  return feed;
}

/** Close every feed a test left open, and wait until each is closed. */
export async function closeFeeds(): Promise<void> {
  const open = [...feeds];
  for (const feed of open) feed.close();
  await Promise.all(open.map((f) => Promise.race([f.closed, new Promise((done) => setTimeout(done, 1000))])));
}

/** Put a space's core on a fixed clock (epoch milliseconds). */
export function setClock(spaceId: string, at: number): Promise<void> {
  return withCore(spaceId, (core) => {
    core.clock = { now: () => at };
  });
}

/** Run the wake-up the core asked for, now. */
export function tick(spaceId: string): Promise<void> {
  return withCore(spaceId, (core) => core.alarm());
}

type NewSpace<U extends string> = { spaceId: string; owner: string } & Record<U, string>;

/** A new Shared space with its owner, and tokens for whoever else the scenario names. */
export const newSpace = <const U extends string>(...others: U[]): Promise<NewSpace<U>> => createSpace('shared', others);
/** The same, Private. */
export const newPrivateSpace = <const U extends string>(...others: U[]): Promise<NewSpace<U>> => createSpace('personal', others);

async function createSpace<U extends string>(kind: SpaceKind, others: U[]): Promise<NewSpace<U>> {
  const owner = await mint('user:owner');
  const created = await create(owner, { kind, opId: tokenId() });
  if (created.status !== 200) throw new Error(`create failed: ${created.text}`);
  const { spaceId } = created.body as { spaceId: string };
  const tokens: Record<string, string> = {};
  for (const name of others) tokens[name] = await mint(`user:${name}`);
  return { spaceId, owner, ...tokens } as NewSpace<U>;
}
