// threads.ts — what a channel's root says about its replies (THREADED_CHAT_SPEC §3, R-TC-4; IR-335):
// how many there are, the last one, and who wrote last. Removed replies do not count. It is kept in
// the transaction that stores or removes a reply, so that listing roots never reads their threads.
import type { Store } from './ports';
import { KIND, type Mark, type ThreadSummary } from './protocol';

/** How many of a thread's latest repliers its root names. */
const REPLIERS = 3;

/** One more reply in a thread. */
export function replied(store: Store, roomId: string, root: number, sender: string, position: number): void {
  store.exec('UPDATE room_messages SET replies = replies + 1 WHERE room_id = ? AND position = ?', roomId, root).toArray();
  store
    .exec(
      'INSERT INTO room_thread_senders (room_id, root, sender, replies, last_reply) VALUES (?, ?, ?, 1, ?) ON CONFLICT (room_id, root, sender) DO UPDATE SET replies = replies + 1, last_reply = excluded.last_reply',
      roomId,
      root,
      sender,
      position,
    )
    .toArray();
}

/** A sender's last reply in a thread that is not removed. */
export const LAST_REPLY_OF = `SELECT MAX(position) FROM room_messages WHERE room_id = ?1 AND thread_root = ?2 AND sender = ?3 AND kind = '${KIND.message}' AND removed = 0 AND thread_root <> position`;

/** One reply less. Its own row says so already. A service from before `0007` removes replies without
 *  counting them here, so a count can be too high. No last reply left means none, whatever the count
 *  says: otherwise the table refuses the row, and nobody can remove the reply (R-MB-12). */
export function unreplied(store: Store, roomId: string, root: number, sender: string): void {
  store.exec('UPDATE room_messages SET replies = replies - 1 WHERE room_id = ? AND position = ?', roomId, root).toArray();
  store.exec(`UPDATE room_thread_senders SET replies = CASE WHEN (${LAST_REPLY_OF}) IS NULL THEN 0 ELSE replies - 1 END, last_reply = (${LAST_REPLY_OF}) WHERE room_id = ?1 AND root = ?2 AND sender = ?3`, roomId, root, sender).toArray();
}

export const LATEST_REPLIES = `SELECT s.sender, m.position, m.id, m.ts FROM room_thread_senders s JOIN room_messages m ON m.room_id = s.room_id AND m.position = s.last_reply
  WHERE s.room_id = ? AND s.root = ? AND s.last_reply IS NOT NULL ORDER BY s.last_reply DESC LIMIT ${REPLIERS}`;

export function summary(store: Store, roomId: string, root: { position: number; replies: number }): ThreadSummary {
  const latest = root.replies ? store.exec<Mark & { sender: string; ts: number }>(LATEST_REPLIES, roomId, root.position).toArray() : [];
  const [last] = latest;
  return { replies: root.replies, last: last ? { mark: { position: last.position, id: last.id }, ts: last.ts } : null, repliers: latest.map((r) => r.sender) };
}
