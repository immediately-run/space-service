// user.ts — one user's core (STORE_PORTABILITY_SPEC §5.5.2): the object that makes the spaces its user
// creates. It is there for every user, and has a database once it has something to keep.
import { randomId } from '@immediately-run/edge-auth';
import { USER_MIGRATIONS } from '../migrations/index';
import { refusal, tokenCheck, type CheckToken } from './auth';
import { carryOut } from './call';
import { migrate } from './db';
import { objectName } from './names';
import type { UserPorts } from './ports';
import { ERROR, OUTAGE_RETRY_AFTER, REPLY_KEPT_MS, fail, ok, parseCreate, type CreateSpace, type Reply } from './protocol';

const digest = async (text: string): Promise<string> => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');

export class UserCore {
  private readonly check: CheckToken;
  private hasSchema: boolean;

  constructor(private readonly ports: UserPorts) {
    this.check = tokenCheck(ports);
    this.hasSchema = !ports.store.empty();
    if (this.hasSchema) migrate(ports.store, USER_MIGRATIONS);
  }

  get store() {
    return this.ports.store;
  }

  /**
   * Create a space. Its id, the row that counts it and the answer are one transaction, and only then
   * is the space made. So the same request again gets the same id and takes no second place, also if
   * the service stopped in between: making the space twice changes nothing.
   */
  async create(token: unknown, body: unknown): Promise<Reply> {
    const q = parseCreate(body);
    const request = q ? await digest(JSON.stringify(['createSpace', { kind: q.kind }])) : '';
    // The check has compared the token with this object's own user, so there is nobody else to refuse.
    const taken = await carryOut(this.ports, this.check, token, () => true, (checked) => {
      if (!checked.ok) return refusal(checked);
      return q ? this.take(q, request) : fail(ERROR.invalid);
    });
    if (!q || taken.status !== 200) return taken;

    const spaceId = taken.body.spaceId as string;
    let made: Reply;
    try {
      made = await this.ports.makeSpace(objectName(this.ports.tenant, spaceId), token, q.kind);
    } catch {
      return fail(ERROR.unavailable, { retryAfter: OUTAGE_RETRY_AFTER });
    }
    if (made.status === 200) return taken;
    // Refused for good. After any other answer the row stays, for the same request to finish.
    if (made.body.error === ERROR.forbidden) await this.ports.turn(() => this.giveBack(spaceId, q.opId));
    return made;
  }

  /** The kept answer to this request, or a new id with its row and its answer. */
  private take(q: CreateSpace, request: string): Reply {
    const { store, clock } = this.ports;
    const now = clock.now();
    const reply = store.transaction(() => {
      if (!this.hasSchema) migrate(store, USER_MIGRATIONS);
      store.exec('DELETE FROM replies WHERE at <= ?', now - REPLY_KEPT_MS).toArray();
      const kept = store.exec<{ request: string; reply: string }>('SELECT request, reply FROM replies WHERE op_id = ?', q.opId).toArray()[0];
      if (kept) return kept.request === request ? ok(JSON.parse(kept.reply) as Reply['body']) : fail(ERROR.invalid);
      const body = { spaceId: randomId(), seq: 0 };
      store.exec('INSERT INTO created_spaces (space_id, created_at) VALUES (?, ?)', body.spaceId, now).toArray();
      store.exec('INSERT INTO replies (op_id, request, reply, at) VALUES (?, ?, ?, ?)', q.opId, request, JSON.stringify(body), now).toArray();
      return ok(body);
    });
    this.hasSchema = true;
    return reply;
  }

  private giveBack(spaceId: string, opId: string): void {
    const { store } = this.ports;
    store.transaction(() => {
      store.exec('DELETE FROM created_spaces WHERE space_id = ?', spaceId).toArray();
      store.exec('DELETE FROM replies WHERE op_id = ?', opId).toArray();
    });
  }
}
