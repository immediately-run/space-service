// session.test.ts — which sockets a frame reaches (src/core/session.ts), on both hosts. The
// scenarios cover the session through a space's feed, where every admitted socket gets every
// frame; this covers the choice for each socket, which no feed makes yet.
import { expect, it } from 'vitest';
import type { Attachment, Ports, Socket } from '../../src/core/ports';
import { CLOSE } from '../../src/core/protocol';
import { end, push } from '../../src/core/session';

const NOW = 1_000_000;

class Fake implements Socket {
  sent: string[] = [];
  code: number | null = null;
  constructor(private a: Attachment | null, private readonly gone = false) {}
  get = () => this.a;
  set = (a: Attachment) => void (this.a = a);
  send(frame: string) {
    if (this.gone) throw new Error('gone');
    this.sent.push(frame);
  }
  close = (code: number) => void (this.code = code);
}

const member = (uid: string, exp = NOW + 5000, gone = false) => new Fake({ uid, role: 'reader', exp }, gone);

function on(...sockets: Fake[]) {
  const wakes: (number | null)[] = [];
  const ports = { clock: { now: () => NOW }, sockets: { list: () => sockets }, scheduler: { set: (at: number | null) => void wakes.push(at) } } as unknown as Ports;
  return { ports, wakes };
}

it('sends a frame only to the sockets the hook picks, and leaves the others open', () => {
  const [ann, ben] = [member('ann'), member('ben')];
  const { ports, wakes } = on(ann, ben);
  push(ports, 'f', (a) => a.uid === 'ann');
  expect([ann.sent, ben.sent]).toEqual([['f'], []]);
  expect([ann.code, ben.code]).toEqual([null, null]);
  expect(wakes).toEqual([]);
});

it('asks the hook only about admitted sockets whose token still holds, and closes the expired', () => {
  const silent = new Fake({ uid: null, role: null, exp: NOW + 100 });
  const [late, closed, ann] = [member('late', NOW), new Fake({ uid: 'closed', role: 'reader', exp: NOW + 5000, closed: true }), member('ann')];
  const { ports, wakes } = on(silent, late, closed, ann);
  const asked: string[] = [];
  push(ports, 'f', (a) => {
    asked.push(a.uid);
    return true;
  });
  expect(asked).toEqual(['ann']);
  expect([silent.sent, late.sent, closed.sent, ann.sent]).toEqual([[], [], [], ['f']]);
  expect([silent.code, late.code, closed.code]).toEqual([null, CLOSE.expired.code, null]);
  expect(wakes).toEqual([NOW + 100]);
});

it('closes a socket that is gone, but only when it had a frame to get', () => {
  const gone = member('ann', NOW + 5000, true);
  const { ports } = on(gone);
  push(ports, 'f', () => false);
  expect(gone.code).toBe(null);
  push(ports, 'f');
  expect(gone.code).toBe(CLOSE.protocol.code);
});

it('ends only the sessions it is told to, each after one last frame', () => {
  const [ann, ben] = [member('ann'), member('ben', NOW + 700)];
  const { ports, wakes } = on(ann, ben);
  end(ports, 'bye', CLOSE.revoked, (a) => a.uid === 'ann');
  push(ports, 'f');
  expect([ann.sent, ben.sent]).toEqual([['bye'], ['f']]);
  expect([ann.code, ben.code]).toEqual([CLOSE.revoked.code, null]);
  expect(wakes).toEqual([NOW + 700]);
});
