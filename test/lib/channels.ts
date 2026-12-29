// channels.ts — what the channel scenarios share: a Shared space with its people, and one channel.
import { CHANNEL_PART, ROOM_LIMITS, type ChannelChange, type ChannelPart, type ChannelRow, type RoomLimits } from '../../src/core/protocol';
import { api, newSpace, type ApiResult } from './harness';
import { withCore } from '#host';

/**
 * A shared space whose anchor owner is `owner`, with a co-owner, a writer `w`, two readers and
 * somebody who is not in it, `x`. `w` made the channel `id`. Only the scenarios about limits keep
 * the real ones per minute.
 */
export async function channel(limits: Partial<RoomLimits> = {}) {
  const s = await newSpace('co', 'w', 'r', 'r2', 'x');
  const { spaceId } = s;
  for (const [name, role] of [['co', 'owner'], ['w', 'writer'], ['r', 'reader'], ['r2', 'reader']]) await api(spaceId, s.owner, 'setRole', { uid: `user:${name}`, role });
  await withCore(spaceId, (core) => {
    core.limits = { ...ROOM_LIMITS, senderRate: 1000, createRate: 1000, changeRate: 1000, ...limits };
  });
  const create = (token: string, createKey: string, name = createKey) => api(spaceId, token, 'roomCreate', { createKey, name });
  const id = (await create(s.w, 'release')).body.roomId as string;
  const settings = (token: string, roomId = id) => api(spaceId, token, 'roomAdminInfo', { roomId });
  /** One change, on the settings as they are now. */
  const manage = async (token: string, change: ChannelChange, roomId = id): Promise<ApiResult> => api(spaceId, token, 'roomManage', { roomId, revision: (await settings(s.owner, roomId)).body.revision, change });
  const readers = (token: string, roomId = id) => api(spaceId, token, 'roomReaders', { roomId });
  const audience = async (roomId = id) => (await readers(s.owner, roomId)).body.audienceRevision as number;
  /** Send with the audience as it is now, or with one the sender was shown before. */
  const send = async (token: string, retryKey: string, audienceRevision?: number, body = retryKey, roomId = id) => api(spaceId, token, 'roomSend', { roomId, audienceRevision: audienceRevision ?? (await audience(roomId)), retryKey, body });
  const read = (token: string, more: object = {}) => api(spaceId, token, 'roomRead', { roomId: id, ...more });
  const texts = async () => ((await read(s.owner)).body.messages as { body: string }[]).map((m) => m.body);
  const list = async (token: string) => (await api(spaceId, token, 'roomList')).body.channels as ChannelRow[];
  /** Set or clear the caller's own no. */
  const decline = async (token: string, declined: boolean) => api(spaceId, token, 'roomSelf', { roomId: id, change: { declined, revision: (await api(spaceId, token, 'roomSelf', { roomId: id })).body.revision } });
  const role = (name: string, to: string) => api(spaceId, s.owner, 'setRole', { uid: `user:${name}`, role: to });
  const unshare = (name: string) => api(spaceId, s.owner, 'unshare', { uid: `user:${name}` });
  return { ...s, id, create, settings, manage, readers, audience, send, read, texts, list, decline, role, unshare };
}

/** Switch on exactly these parts of channels. */
export const switchOn = (spaceId: string, ...parts: ChannelPart[]): Promise<void> =>
  withCore(spaceId, (core) => {
    core.channels = new Set(parts);
  });
export const { read: READ, send: SEND, event: EVENT } = CHANNEL_PART;
