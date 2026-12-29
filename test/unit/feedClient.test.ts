// feedClient.test.ts (Node only) — the reference client's fail-closed watchdog and its resume,
// on fake timers. The frames it is fed are built by the protocol's own builders.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FeedClient, type FeedEvents, type RevokedReason } from '../../src/client/feedClient';
import { FORBIDDEN_FRAME, HEARTBEAT_FRAME, PING_FRAME, REVOKED_FRAME, ROOMS_CHANGED_FRAME, ROOMS_VERSION, ROOM_REFRESH_INTERVAL_MS, accessFrame, deltaFrame, helloFrame, roomFrame, snapshotFrame } from '../../src/core/protocol';

class FakeSocket {
  static all: FakeSocket[] = [];
  sent: string[] = [];
  closed = false;
  private listeners: Record<string, ((event: any) => void)[]> = {};
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  addEventListener(type: string, fn: (event: any) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  emit(type: string, event: any = {}) {
    for (const fn of this.listeners[type] ?? []) fn(event);
  }
  frame(data: string) {
    this.emit('message', { data });
  }
}

const clock = { now: () => Date.now() };
let revoked: RevokedReason[];
let log: string[];
const events: FeedEvents = {
  revoked: (reason) => revoked.push(reason),
  snapshot: (docs, seq) => log.push(`snapshot ${seq} ${docs.map((d) => d.path).join(',')}`),
  delta: (d, own) => log.push(`delta ${d.seq}${own ? ' own' : ''}`),
  access: (role, seq) => log.push(`access ${role} ${seq}`),
};
const make = (extra: { sinceSeq?: number; events?: FeedEvents } = {}) => new FeedClient({ url: 'ws://x/feed', WebSocket: FakeSocket, clock, token: () => 'tok', events, ...extra });
/** The client's current socket, opened. */
async function opened(): Promise<FakeSocket> {
  await vi.advanceTimersByTimeAsync(0);
  const socket = FakeSocket.all.at(-1)!;
  socket.emit('open');
  return socket;
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  revoked = [];
  log = [];
});
afterEach(() => vi.useRealTimers());

it('59 s of silence keeps the client live; 60 s emits revoked(channel-lost)', async () => {
  const client = make();
  client.start();
  const socket = await opened();
  expect(socket.sent).toEqual([helloFrame('tok')]);

  await vi.advanceTimersByTimeAsync(59_000);
  expect(revoked).toEqual([]);
  // It has been pinging all along; silence is the service's, not the client's.
  expect(socket.sent.filter((f) => f === PING_FRAME)).toHaveLength(2);

  await vi.advanceTimersByTimeAsync(1_000);
  expect(revoked).toEqual(['channel-lost']);
  expect(socket.closed).toBe(true);
  // Terminal: no reconnect, no second report.
  await vi.advanceTimersByTimeAsync(600_000);
  expect(revoked).toEqual(['channel-lost']);
  expect(FakeSocket.all).toHaveLength(1);
});

it('a heartbeat resets the timer', async () => {
  const client = make();
  client.start();
  const socket = await opened();
  socket.frame(accessFrame('reader', 0));
  await vi.advanceTimersByTimeAsync(30_000);
  socket.frame(HEARTBEAT_FRAME);
  await vi.advanceTimersByTimeAsync(59_999);
  expect(revoked).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(revoked).toEqual(['channel-lost']);
});

it('heartbeats on a socket that was never admitted do not keep the mount alive', async () => {
  const client = make();
  client.start();
  const socket = await opened();
  for (let t = 0; t < 59_000; t += 1_000) {
    socket.frame(HEARTBEAT_FRAME);
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(revoked).toEqual([]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(revoked).toEqual(['channel-lost']);
});

it('being admitted and dropped, over and over, still fails closed at 60 s', async () => {
  const client = make();
  client.start();
  for (let i = 0; i < 400 && !revoked.length; i++) {
    const socket = await opened();
    socket.frame(accessFrame('reader', 7));
    socket.emit('close', { code: 4400 });
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(revoked).toEqual(['channel-lost']);
  // It backed off rather than hammering: a handful of attempts, not hundreds.
  expect(FakeSocket.all.length).toBeLessThan(40);
});

it('a socket that keeps failing to connect still fails closed at 60 s', async () => {
  const client = make();
  client.start();
  for (let i = 0; i < 100 && !revoked.length; i++) {
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.all.at(-1)!.emit('close', { code: 1006 });
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(revoked).toEqual(['channel-lost']);
  expect(FakeSocket.all.length).toBeGreaterThan(5);
});

it('resumes from its last seq after a disconnect, and tells its own writes by opId', async () => {
  const client = make();
  client.start();
  const first = await opened();
  first.frame(accessFrame('writer', 0));
  first.frame(snapshotFrame(0, [{ path: '/a', rev: 1, data: '1' }], true));
  first.frame(snapshotFrame(0, [{ path: '/b', rev: 1, data: '2' }], false));
  client.track('mine');
  first.frame(deltaFrame(1, [{ path: '/a', op: 'put', rev: 1 }], 'mine'));
  first.frame(deltaFrame(2, [{ path: '/a', op: 'put', rev: 2 }], 'theirs'));
  expect(log).toEqual(['access writer 0', 'snapshot 0 /a,/b', 'delta 1 own', 'delta 2']);

  // The role changed: access, then the service closes the socket. The client comes back.
  first.frame(accessFrame('reader', 2));
  first.emit('close', { code: 4409 });
  await vi.advanceTimersByTimeAsync(250);
  const second = await opened();
  expect(second).not.toBe(first);
  expect(second.sent).toEqual([helloFrame('tok', 2)]);
  second.frame(accessFrame('reader', 3));
  // A replayed delta at or below its seq is not delivered twice.
  second.frame(deltaFrame(2, [{ path: '/a', op: 'put', rev: 2 }]));
  second.frame(deltaFrame(3, [{ path: '/c', op: 'put', rev: 3 }]));
  expect(log.slice(4)).toEqual(['access reader 2', 'access reader 3', 'delta 3']);
  expect(client.role).toBe('reader');
  expect(revoked).toEqual([]);
  client.stop();
});

it('revoked and forbidden frames are terminal', async () => {
  for (const [frame, reason] of [[REVOKED_FRAME, 'revoked'], [FORBIDDEN_FRAME, 'forbidden']] as const) {
    revoked = [];
    const client = make();
    client.start();
    const socket = await opened();
    socket.frame(frame);
    socket.emit('close', { code: 4410 });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(revoked).toEqual([reason]);
    expect(FakeSocket.all.at(-1)).toBe(socket);
  }
});

it('coalesces room hints, refreshes after loss without touching seq, and drops stale generations', async () => {
  const roomRefresh = vi.fn();
  const roomAccessChanged = vi.fn();
  const client = make({ sinceSeq: 7, events: { ...events, roomRefresh, roomAccessChanged } });
  const access = accessFrame('reader', 7, { rooms: ROOMS_VERSION });
  const hint = (roomId: string) => roomFrame({ roomId, latest: { position: 100, id: 'm' } });
  client.start();
  const socket = await opened();
  expect(socket.sent).toEqual([helloFrame('tok', 7, ROOMS_VERSION)]);
  socket.frame(access);
  await vi.advanceTimersByTimeAsync(0);
  expect(roomRefresh.mock.calls).toEqual([[0, []]]);

  for (const id of ['A', 'B', 'A']) socket.frame(hint(id));
  await vi.advanceTimersByTimeAsync(0);
  expect(roomRefresh.mock.calls.at(-1)).toEqual([0, ['A', 'B']]);
  // No later hint arrives. The poll still asks for all watched heads.
  await vi.advanceTimersByTimeAsync(ROOM_REFRESH_INTERVAL_MS);
  expect(roomRefresh.mock.calls.at(-1)).toEqual([0, []]);

  socket.frame(hint('stale'));
  socket.frame(ROOMS_CHANGED_FRAME);
  expect(client.roomAccessGeneration).toBe(1);
  expect(roomAccessChanged.mock.calls).toEqual([[1]]);
  await vi.advanceTimersByTimeAsync(0);
  expect(roomRefresh.mock.calls.at(-1)).toEqual([1, []]);
  client.refreshRooms(); // Focus.
  await vi.advanceTimersByTimeAsync(0);
  expect(roomRefresh.mock.calls.slice(-2)).toEqual([[1, []], [1, []]]);

  socket.frame(hint('disconnecting'));
  socket.emit('close');
  expect(client.roomAccess).toBeNull();
  expect(client.roomAccessGeneration).toBe(2);
  await vi.advanceTimersByTimeAsync(250);
  const resumed = await opened();
  expect(resumed.sent).toEqual([helloFrame('tok', 7, ROOMS_VERSION)]);
  resumed.frame(access);
  await vi.advanceTimersByTimeAsync(0);
  expect(roomRefresh.mock.calls.at(-1)).toEqual([2, []]);
  expect(client.seq).toBe(7);

  resumed.frame(hint('pending on stop'));
  client.stop();
  expect(client.roomAccess).toBeNull();
  expect(roomAccessChanged.mock.calls).toEqual([[1], [2], [3]]);
  expect(vi.getTimerCount()).toBe(0);
});

it('advances the access generation without a roomAccessChanged listener', async () => {
  const roomRefresh = vi.fn();
  const client = make({ events: { ...events, roomRefresh } });
  const access = accessFrame('writer', 0, { rooms: ROOMS_VERSION });
  client.start();
  const socket = await opened();
  socket.frame(access);
  await vi.advanceTimersByTimeAsync(0);
  expect(roomRefresh.mock.calls).toEqual([[0, []]]);

  socket.frame(ROOMS_CHANGED_FRAME);
  expect(client.roomAccessGeneration).toBe(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(roomRefresh.mock.calls.at(-1)).toEqual([1, []]);

  socket.emit('close');
  expect(client.roomAccessGeneration).toBe(2);
  await vi.advanceTimersByTimeAsync(250);
  const resumed = await opened();
  resumed.frame(access);
  await vi.advanceTimersByTimeAsync(0);
  expect(roomRefresh.mock.calls.at(-1)).toEqual([2, []]);

  resumed.frame(accessFrame('reader', 0));
  expect(client.roomAccessGeneration).toBe(3);
  resumed.emit('close');
  expect(client.roomAccessGeneration).toBe(3);
  client.stop();
});

it('does not enable room refresh on a legacy service or on the final access frame of a downgrade', async () => {
  const roomRefresh = vi.fn();
  const client = make({ events: { ...events, roomRefresh } });
  client.start();
  const old = await opened();
  old.frame(accessFrame('writer', 0));
  client.refreshRooms();
  await vi.advanceTimersByTimeAsync(ROOM_REFRESH_INTERVAL_MS);
  expect(client.roomAccess).toBeNull();
  expect(roomRefresh).not.toHaveBeenCalled();
  old.emit('close');
  await vi.advanceTimersByTimeAsync(250);
  const socket = await opened();
  socket.frame(accessFrame('writer', 0, { rooms: ROOMS_VERSION }));
  socket.frame(accessFrame('reader', 0));
  await vi.advanceTimersByTimeAsync(0);
  expect(client.role).toBe('reader');
  expect(client.roomAccess).toBeNull();
  expect(roomRefresh).not.toHaveBeenCalled();
  client.stop();
});

it('a roomAccessChanged listener that throws keeps neither revoked nor the reconnect from happening', async () => {
  const roomRefresh = vi.fn();
  const roomAccessChanged = vi.fn(() => {
    throw new Error('listener');
  });
  const client = make({ events: { ...events, roomRefresh, roomAccessChanged } });
  const access = accessFrame('reader', 0, { rooms: ROOMS_VERSION });
  client.start();
  const socket = await opened();
  socket.frame(access);
  await vi.advanceTimersByTimeAsync(0);

  expect(() => socket.frame(JSON.stringify({ ...JSON.parse(ROOMS_CHANGED_FRAME), since: 1 }))).toThrow('listener'); // With a field of a later version.
  await vi.advanceTimersByTimeAsync(0);
  expect(roomRefresh.mock.calls.at(-1)).toEqual([1, []]);

  expect(() => socket.emit('close')).toThrow('listener');
  await vi.advanceTimersByTimeAsync(250);
  const resumed = await opened();
  expect(FakeSocket.all).toHaveLength(2);
  resumed.frame(access);
  expect(() => resumed.frame(REVOKED_FRAME)).toThrow('listener');
  expect(revoked).toEqual(['revoked']);
  expect(vi.getTimerCount()).toBe(0);
});

it('a roomAccessChanged listener may stop the client, or start it again', async () => {
  let client: FeedClient;
  let react = () => client.stop();
  client = make({ events: { ...events, roomRefresh: () => {}, roomAccessChanged: () => react() } });
  const access = accessFrame('reader', 0, { rooms: ROOMS_VERSION });
  client.start();
  const socket = await opened();
  socket.frame(access);
  socket.frame(ROOMS_CHANGED_FRAME);
  expect(vi.getTimerCount()).toBe(0);

  client.start();
  (await opened()).frame(access);
  react = () => {
    react = () => {};
    client.stop();
    client.start();
  };
  FakeSocket.all.at(-1)!.emit('close');
  await vi.advanceTimersByTimeAsync(1000);
  expect(FakeSocket.all).toHaveLength(3); // One connection for the loss, not a second from the retry.
  client.stop();
});
