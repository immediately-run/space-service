// channels.ts — channels: who made one, who may read and write it, and what a member is told of it
// (THREADED_CHAT_SPEC §2, R-TC-1 and R-TC-2; IR-334). A channel is a room about no document
// (rooms.ts holds its messages). Its creator, while a member, and the space's anchor owner manage
// it, whether or not they can read it. A co-owner of the space has no part in that.
//
// Every verb is one transaction, and the caller's membership was read in the same turn (space.ts).
// Taking a right away, one's own no and archiving are never held up by a limit or a switch.
import * as members from './members';
import type { Store } from './ports';
import {
  CEILING,
  CHANNEL_PART,
  ERROR,
  FORBIDDEN,
  RIGHT,
  fail,
  ok,
  type ChannelChange,
  type ChannelPart,
  type ChannelRow,
  type Reply,
  type RoomCreate,
  type RoomLimits,
  type RoomManage,
  type RoomPageQuery,
  type RoomSelf,
} from './protocol';
import { SPACE_GRANT, givenRight, grantOf, isAnchor, memberGrant, restrictionOf, rightOf } from './rights';
import { SWITCHED_OFF, ends, overRate } from './rooms';

interface ChannelRecord {
  id: string;
  name: string;
  created_by: string;
  create_name: string;
  archived: number;
  revision: number;
  audience: number;
}

const CHANNEL = 'SELECT id, name, created_by, create_name, archived, revision, audience FROM rooms WHERE is_comments = 0';
const channelById = (store: Store, id: string): ChannelRecord | null =>
  members.isOrdinaryShared(store) ? store.exec<ChannelRecord>(`${CHANNEL} AND id = ?`, id).toArray()[0] ?? null : null;

const mayManage = (store: Store, channel: ChannelRecord, uid: string): boolean => channel.created_by === uid || isAnchor(store, uid);

const setGrant = (store: Store, roomId: string, grantee: string, right: string): unknown =>
  store.exec('INSERT INTO room_grants (room_id, grantee, mode) VALUES (?, ?, ?) ON CONFLICT (room_id, grantee) DO UPDATE SET mode = excluded.mode', roomId, grantee, right).toArray();

/** Make a channel that its creator alone can read, once for each key (R-TC-2). */
export function create(store: Store, uid: string, q: RoomCreate, limits: RoomLimits, on: ReadonlySet<ChannelPart>, now: number): Reply {
  return store.transaction(() => {
    if (!members.isOrdinaryShared(store)) return fail(ERROR.notShared);
    const wait = overRate(store, uid, 'createRate', limits, now);
    if (wait) return wait;

    const before = store.exec<ChannelRecord>(`${CHANNEL} AND created_by = ? AND create_key = ?`, uid, q.createKey).toArray()[0];
    if (before) {
      if (!rightOf(store, before, uid)) return FORBIDDEN;
      return before.create_name === q.name ? ok({ roomId: before.id }) : fail(ERROR.conflict);
    }

    if (!on.has(CHANNEL_PART.send)) return SWITCHED_OFF;
    const { mine, all } = store.exec<{ mine: number; all: number }>('SELECT COUNT(*) AS "all", COALESCE(SUM(created_by = ?), 0) AS mine FROM rooms WHERE is_comments = 0', uid).one();
    if (mine + 1 > limits.creatorChannels) return fail(ERROR.quotaExceeded, { limit: 'creatorChannels' });
    if (all + 1 > limits.spaceChannels) return fail(ERROR.quotaExceeded, { limit: 'spaceChannels' });

    const id = crypto.randomUUID();
    store.exec('INSERT INTO rooms (id, is_comments, created_by, name, create_key, create_name) VALUES (?, 0, ?, ?, ?, ?)', id, uid, q.name, q.createKey, q.name).toArray();
    setGrant(store, id, memberGrant(uid), RIGHT.write);
    return ok({ roomId: id });
  });
}

// ── Managing ────────────────────────────────────────────────────────────────────────────────

/** One row a change would write. `gives` is false when it only takes something away. */
interface Step {
  gives: boolean;
  write(): unknown;
}

const RANK = { [RIGHT.read]: 1, [RIGHT.write]: 2 } as const;
const CEILING_RANK = { [CEILING.none]: 0, [CEILING.read]: 1 } as const;
const UNRESTRICTED = 2;

/**
 * What a change would write, leaving out what is so already, or why nobody may make it. One bad
 * name among several refuses all of them.
 */
function steps(store: Store, channel: ChannelRecord, byAnchor: boolean, change: ChannelChange): Step[] | Reply {
  const { id } = channel;
  const isMember = (uid: string) => members.roleOf(store, uid) !== null;
  switch (change.op) {
    case 'rename':
      return change.name === channel.name ? [] : [{ gives: true, write: () => store.exec('UPDATE rooms SET name = ? WHERE id = ?', change.name, id).toArray() }];
    case 'archive':
      return channel.archived ? [] : [{ gives: false, write: () => store.exec('UPDATE rooms SET archived = 1 WHERE id = ?', id).toArray() }];
    case 'grant': {
      if (change.to !== 'everyone' && !change.to.every(isMember)) return fail(ERROR.invalid);
      const grantees = change.to === 'everyone' ? [SPACE_GRANT] : change.to.map(memberGrant);
      return grantees.flatMap((grantee) => {
        const held = grantOf(store, id, grantee);
        return held === change.right ? [] : [{ gives: !held || RANK[change.right] > RANK[held], write: () => setGrant(store, id, grantee, change.right) }];
      });
    }
    case 'withdraw': {
      const grantees = change.from === 'everyone' ? [SPACE_GRANT] : change.from.map(memberGrant);
      return grantees.filter((grantee) => grantOf(store, id, grantee)).map((grantee) => ({ gives: false, write: () => store.exec('DELETE FROM room_grants WHERE room_id = ? AND grantee = ?', id, grantee).toArray() }));
    }
    case 'restrict':
    case 'unrestrict': {
      const ceiling = change.op === 'restrict' ? change.ceiling : null;
      // Somebody who left can still be freed of a restriction, but not given one.
      if (ceiling && !change.uids.every((uid) => isMember(uid) && !isAnchor(store, uid))) return fail(ERROR.invalid);
      const out: Step[] = [];
      for (const uid of change.uids) {
        const held = restrictionOf(store, id, uid);
        // What the anchor owner set is theirs, also where it holds the channel's own creator.
        if (held?.by_anchor && !byAnchor) return FORBIDDEN;
        if (ceiling === null) {
          if (held) out.push({ gives: true, write: () => store.exec('DELETE FROM room_restricts WHERE room_id = ? AND uid = ?', id, uid).toArray() });
        } else if (held?.mode !== ceiling || held.by_anchor !== Number(byAnchor)) {
          out.push({
            gives: CEILING_RANK[ceiling] > (held ? CEILING_RANK[held.mode] : UNRESTRICTED),
            write: () => store.exec('INSERT INTO room_restricts (room_id, uid, mode, by_anchor) VALUES (?, ?, ?, ?) ON CONFLICT (room_id, uid) DO UPDATE SET mode = excluded.mode, by_anchor = excluded.by_anchor', id, uid, ceiling, Number(byAnchor)).toArray(),
          });
        }
      }
      return out;
    }
  }
}

/**
 * One change to a channel's settings, for everybody it names or for nobody. The audience gets a new
 * revision only when somebody gains the right to read, so that a message written for the readers
 * there were is not stored for more (R-TC-1). Everyone in the space is such a gain by itself: it
 * takes in whoever joins later.
 */
export function manage(store: Store, uid: string, q: RoomManage, limits: RoomLimits, on: ReadonlySet<ChannelPart>, now: number): Reply {
  return store.transaction(() => {
    const channel = channelById(store, q.roomId);
    if (!channel || !mayManage(store, channel, uid)) return FORBIDDEN;
    if (q.revision !== channel.revision) return fail(ERROR.conflict);
    const todo = steps(store, channel, isAnchor(store, uid), q.change);
    if ('status' in todo) return todo;
    if (!todo.length) return ok({ revision: channel.revision });

    const { change } = q;
    if (todo.some((step) => step.gives)) {
      if (!on.has(CHANNEL_PART.send)) return SWITCHED_OFF;
      if (change.op === 'grant' && change.to !== 'everyone') {
        const named = new Set([...namedGrants(store, channel.id).map((g) => g.uid), ...change.to]);
        if (named.size > limits.channelGrants) return fail(ERROR.quotaExceeded, { limit: 'channelGrants' });
      }
      const wait = overRate(store, uid, 'changeRate', limits, now);
      if (wait) return wait;
    }

    const named = change.op === 'grant' && change.to !== 'everyone' ? change.to : change.op === 'restrict' || change.op === 'unrestrict' ? change.uids : [];
    const couldNotRead = named.filter((name) => members.roleOf(store, name) && !givenRight(store, channel.id, name));
    const opened = change.op === 'grant' && change.to === 'everyone' && !grantOf(store, channel.id, SPACE_GRANT);
    for (const step of todo) step.write();
    const gained = opened || couldNotRead.some((name) => givenRight(store, channel.id, name));
    store.exec('UPDATE rooms SET revision = revision + 1, audience = audience + ? WHERE id = ?', Number(gained), channel.id).toArray();
    return ok({ revision: channel.revision + 1 });
  });
}

/** The grants to people, by uid. */
const namedGrants = (store: Store, roomId: string): { uid: string; right: string }[] =>
  store.exec<{ uid: string; right: string }>('SELECT SUBSTR(grantee, ?) AS uid, mode AS right FROM room_grants WHERE room_id = ? AND grantee <> ? ORDER BY grantee', memberGrant('').length + 1, roomId, SPACE_GRANT).toArray();

/** A channel's settings, for whoever manages it: nothing that was said in it, and nobody's own no. */
export function adminInfo(store: Store, uid: string, roomId: string): Reply {
  const channel = channelById(store, roomId);
  if (!channel || !mayManage(store, channel, uid)) return FORBIDDEN;
  const restrictions = store.exec<{ uid: string; mode: string; by_anchor: number }>('SELECT uid, mode, by_anchor FROM room_restricts WHERE room_id = ? ORDER BY uid', roomId).toArray();
  return ok({
    revision: channel.revision,
    name: channel.name,
    creator: channel.created_by,
    archived: channel.archived === 1,
    everyone: grantOf(store, roomId, SPACE_GRANT),
    grants: namedGrants(store, roomId),
    restrictions: restrictions.map((r) => ({ uid: r.uid, ceiling: r.mode, byAnchor: r.by_anchor === 1 })),
  });
}

// ── One's own no ────────────────────────────────────────────────────────────────────────────

/**
 * Whether the caller declined this channel, and their change of it. Any member may ask about any
 * channel, granted or not: refusing would tell somebody who declined that their grant has ended.
 */
export function self(store: Store, uid: string, q: RoomSelf, limits: RoomLimits, now: number): Reply {
  return store.transaction(() => {
    if (!channelById(store, q.roomId)) return FORBIDDEN;
    const row = store.exec<{ declined: number; revision: number }>('SELECT declined, revision FROM room_declines WHERE room_id = ? AND uid = ?', q.roomId, uid).toArray()[0];
    const held = { declined: row?.declined === 1, revision: row?.revision ?? 0 };
    if (!q.change) return ok(held);
    if (q.change.revision !== held.revision) return fail(ERROR.conflict);
    if (q.change.declined === held.declined) return ok(held);
    if (!q.change.declined) {
      const wait = overRate(store, uid, 'changeRate', limits, now);
      if (wait) return wait;
    }
    const next = { declined: q.change.declined, revision: held.revision + 1 };
    store
      .exec(
        'INSERT INTO room_declines (room_id, uid, declined, revision) VALUES (?, ?, ?, ?) ON CONFLICT (room_id, uid) DO UPDATE SET declined = excluded.declined, revision = excluded.revision',
        q.roomId,
        uid,
        Number(next.declined),
        next.revision,
      )
      .toArray();
    return ok(next);
  });
}

// ── Reading about channels ──────────────────────────────────────────────────────────────────

/**
 * The space's channels, in the order of their ids. A member who cannot read one is told its id and
 * name and nothing else, and not even that once it is archived. There are never more than
 * `spaceChannels`, so one page may look at all of them.
 */
export function list(store: Store, uid: string, q: RoomPageQuery, on: ReadonlySet<ChannelPart>): Reply {
  if (!members.isOrdinaryShared(store)) return fail(ERROR.notShared);
  if (!on.has(CHANNEL_PART.read)) return SWITCHED_OFF;
  const rows = store.exec<ChannelRecord>(`${CHANNEL} AND id > ? ORDER BY id`, q.after).toArray().flatMap((channel): ChannelRow[] => {
    const { id, name } = channel;
    const right = rightOf(store, channel, uid);
    if (!right) return channel.archived ? [] : [{ id, name }];
    return [{ id, name, right, mayManage: mayManage(store, channel, uid), revision: channel.revision, audienceRevision: channel.audience, head: ends(store, id).last ?? null, ...(channel.archived ? { archived: true as const } : {}) }];
  });
  return ok({ channels: rows.slice(0, q.limit), more: rows.length > q.limit });
}

/**
 * Who can read a channel, for somebody who can: what a sender is shown before they write, with the
 * revision to send along. Somebody who declined is among them, with nothing that says so.
 */
export function readers(store: Store, uid: string, roomId: string, on: ReadonlySet<ChannelPart>): Reply {
  const channel = channelById(store, roomId);
  if (!channel || !rightOf(store, channel, uid)) return FORBIDDEN;
  if (!on.has(CHANNEL_PART.read)) return SWITCHED_OFF;
  const people = namedGrants(store, roomId).map((g) => g.uid);
  return ok({
    audienceRevision: channel.audience,
    anchor: members.spaceRow(store)!.owner,
    everyone: grantOf(store, roomId, SPACE_GRANT) !== null,
    readers: people.filter((name) => !isAnchor(store, name) && givenRight(store, roomId, name)),
  });
}
