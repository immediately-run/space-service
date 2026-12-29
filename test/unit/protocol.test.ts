// protocol.test.ts — the wire contract's parsers and frame builders, on both hosts.
import { expect, it } from 'vitest';
import {
  COMMIT_BOUND,
  FRAME,
  MAX_FILE_SIZE,
  MAX_PATH_BYTES,
  CHANNEL_FORM,
  PAYLOAD_FORM,
  EVENT_FORM,
  PAYLOAD_FORMS,
  channelParts,
  accessFrame,
  deltaFrame,
  helloFrame,
  parseClientFrame,
  parseCommit,
  parseServerFrame,
  parseSetRole,
  parseSingle,
  snapshotFrame,
  type Content,
} from '../../src/core/protocol';
import { route } from '../../src/core/http';

it('parses a put, keeping the record as JSON text', () => {
  expect(parseSingle({ path: '/a', data: { k: [1, 'é'] }, basedOn: 3, opId: 'x' }, 'put')).toEqual({ changes: [{ op: 'put', path: '/a', data: '{"k":[1,"é"]}', basedOn: 3 }], opId: 'x' });
  expect(parseSingle({ path: '/a', data: null }, 'put')).toEqual({ changes: [{ op: 'put', path: '/a', data: 'null' }], opId: undefined });
  expect(parseSingle({ path: '/a' }, 'delete')).toEqual({ changes: [{ op: 'delete', path: '/a' }], opId: undefined });
});

it('writes a comment’s content as exactly these bytes, for ever', () => {
  // Stored messages hold these bytes, and retries are compared with them. If this test fails, do
  // not change it: add a form with the next number.
  const re = { position: 7, id: 'b0' };
  const golden: [Content, string][] = [
    [{ body: 'hi', loci: [], re: null }, '{"body":"hi"}'],
    [{ body: 'hi', loci: ['object:b', 'object:a'], re: null }, '{"body":"hi","loci":["object:b","object:a"]}'],
    [{ body: 'hi', loci: [], re }, '{"body":"hi","re":{"id":"b0","position":7}}'],
    [{ body: 'é😀 "\\/\0\n\u2028', loci: ['ü'], re }, '{"body":"é😀 \\"\\\\/\\u0000\\n\u2028","loci":["ü"],"re":{"id":"b0","position":7}}'],
  ];
  for (const [content, bytes] of golden) {
    expect(PAYLOAD_FORMS[1].write(content)).toBe(bytes);
    expect(PAYLOAD_FORMS[1].read(bytes)).toEqual(content);
  }
  expect(PAYLOAD_FORM).toBe(1);
});

it('writes a channel message’s content as exactly these bytes, for ever', () => {
  // As above: a failure here asks for a form with the next number.
  const content: Content = { body: 'é "hi"', loci: [], re: null, audience: 3 };
  expect(PAYLOAD_FORMS[2].write(content)).toBe('{"audience":3,"body":"é \\"hi\\""}');
  expect(PAYLOAD_FORMS[2].read(PAYLOAD_FORMS[2].write(content))).toEqual(content);
  // Since threads: the same bytes for a message that answers nothing.
  expect(PAYLOAD_FORMS[3].write(content)).toBe(PAYLOAD_FORMS[2].write(content));
  const reply: Content = { ...content, re: { position: 7, id: 'a' } };
  expect(PAYLOAD_FORMS[3].write(reply)).toBe('{"audience":3,"body":"é \\"hi\\"","re":{"id":"a","position":7}}');
  for (const c of [content, reply]) expect(PAYLOAD_FORMS[3].read(PAYLOAD_FORMS[3].write(c))).toEqual(c);
  expect(CHANNEL_FORM).toBe(3);
});

it('writes an edit’s and a reaction’s content as exactly these bytes, for ever', () => {
  // As above. The key that proves an edit is not in them.
  const base = { body: '', loci: [], re: null, audience: 3, target: { position: 7, id: 'a' } };
  const golden: [number, Content, string][] = [
    [EVENT_FORM.edit, { ...base, event: { kind: 'edit', expected: { position: 9, id: 'b' }, body: 'é "hi"' } }, '{"audience":3,"body":"é \\"hi\\"","expected":{"id":"b","position":9},"target":{"id":"a","position":7}}'],
    [EVENT_FORM.reaction, { ...base, event: { kind: 'reaction', name: 'like', present: false } }, '{"audience":3,"name":"like","present":false,"target":{"id":"a","position":7}}'],
  ];
  for (const [form, content, bytes] of golden) {
    expect(PAYLOAD_FORMS[form].write(content)).toBe(bytes);
    expect(PAYLOAD_FORMS[form].read(bytes)).toEqual(content);
  }
  expect(EVENT_FORM).toEqual({ edit: 4, reaction: 5 });
});

it('switches on the parts of channels that are named, and nothing for a name it does not know', () => {
  const on = (setting?: string) => [...channelParts(setting)];
  for (const none of [undefined, '', 'reads', 'all', 'true', 'READ']) expect(on(none), String(none)).toEqual([]);
  expect(on('send')).toEqual(['send']);
  expect(on(' send, read ,later')).toEqual(['read', 'send']);
  expect(on('event')).toEqual(['event']);
});

it('refuses malformed writes', () => {
  for (const body of [null, [], 'x', {}, { path: 1, data: 1 }, { path: '/a\0', data: 1 }, { path: '/a', data: 1, basedOn: 1.5 }, { path: '/a', data: 1, opId: '' }, { path: '/a', data: 1, opId: 7 }]) {
    expect(parseSingle(body, 'put'), JSON.stringify(body)).toBeNull();
  }
  // Limits count UTF-8 bytes, not characters.
  expect(parseSingle({ path: 'é'.repeat(MAX_PATH_BYTES / 2), data: 1 }, 'put')).not.toBeNull();
  expect(parseSingle({ path: 'é'.repeat(MAX_PATH_BYTES / 2 + 1), data: 1 }, 'put')).toBeNull();
  expect(parseSingle({ path: '/a', data: 'é'.repeat((MAX_FILE_SIZE - 2) / 2) }, 'put')).not.toBeNull();
  expect(parseSingle({ path: '/a', data: 'é'.repeat((MAX_FILE_SIZE - 2) / 2 + 1) }, 'put')).toBeNull();
  // A lone surrogate would be stored as U+FFFD, where two different paths become one.
  expect(parseSingle({ path: '/\ud800', data: 1 }, 'put')).toBeNull();
  expect(parseCommit({ changes: [{ op: 'put', path: '/\ud800', data: 1 }, { op: 'put', path: '/\ud801', data: 1 }] })).toBeNull();
  expect(parseSingle({ path: '/😀', data: '\ud800' }, 'put')).not.toBeNull();
});

it('parses a commit, each path once, within the bound', () => {
  const change = (i: number) => ({ op: 'put', path: `/${i}`, data: i });
  expect(parseCommit({ changes: [change(1), { op: 'delete', path: '/2', basedOn: 0 }] })).toEqual({
    changes: [{ op: 'put', path: '/1', data: '1' }, { op: 'delete', path: '/2', basedOn: 0 }],
    opId: undefined,
  });
  expect(parseCommit({ changes: Array.from({ length: COMMIT_BOUND + 1 }, (_, i) => change(i)) })).toBe('boundExceeded');
  expect(parseCommit({ changes: [change(1), change(1)] })).toBeNull();
  expect(parseCommit({ changes: [] })).toBeNull();
  expect(parseCommit({ changes: [{ path: '/1', data: 1 }] })).toBeNull();
});

it('parses roles strictly', () => {
  expect(parseSetRole({ uid: 'google:1', role: 'writer' })).toEqual({ uid: 'google:1', role: 'writer' });
  expect(parseSetRole({ uid: 'google:1', role: 'admin' })).toBeNull();
  expect(parseSetRole({ uid: '', role: 'reader' })).toBeNull();
});

it('round-trips every frame through its builder and parser', () => {
  expect(parseClientFrame(helloFrame('t', 5))).toEqual({ type: FRAME.hello, token: 't', sinceSeq: 5 });
  expect(parseClientFrame(helloFrame('t'))).toEqual({ type: FRAME.hello, token: 't' });
  expect(parseClientFrame(JSON.stringify({ type: FRAME.hello, token: 't', sinceSeq: -1 }))).toBeNull();
  expect(parseClientFrame(JSON.stringify({ type: FRAME.delta }))).toBeNull();
  expect(parseClientFrame('{')).toBeNull();
  expect(parseClientFrame(new ArrayBuffer(4))).toBeNull();

  expect(parseServerFrame(accessFrame('reader', 9))).toEqual({ type: FRAME.access, role: 'reader', seq: 9 });
  expect(parseServerFrame(deltaFrame(2, [{ path: '/a', op: 'put', rev: 2 }], 'op'))).toEqual({ type: FRAME.delta, seq: 2, opId: 'op', changes: [{ path: '/a', op: 'put', rev: 2 }] });
  expect(parseServerFrame(deltaFrame(2, [], null))).toEqual({ type: FRAME.delta, seq: 2, changes: [] });
  // A snapshot splices each record's stored JSON text in as it is.
  expect(parseServerFrame(snapshotFrame(3, [{ path: '/"q"', rev: 1, data: '{"a":"\\u00e9"}' }], true))).toEqual({ type: FRAME.snapshot, seq: 3, more: true, docs: [{ path: '/"q"', rev: 1, data: { a: 'é' } }] });
  expect(parseServerFrame(JSON.stringify({ type: FRAME.hello, token: 't' }))).toBeNull();
});

it('routes only the verbs and the feed', () => {
  expect(route('POST', 'https://x/v1/spaces/abc_-1/put')).toEqual({ spaceId: 'abc_-1', verb: 'put' });
  expect(route('GET', 'https://x/v1/spaces/abc/feed')).toEqual({ spaceId: 'abc', feed: true });
  for (const [method, path] of [['GET', '/v1/spaces/abc/put'], ['POST', '/v1/spaces/abc/feed'], ['POST', '/v1/spaces/abc/constructor'], ['POST', '/v1/spaces/a.b/put'], ['POST', '/v1/spaces/abc/put/x'], ['POST', '/']]) {
    expect(route(method, `https://x${path}`), path).toBeNull();
  }
});
