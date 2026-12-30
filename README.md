# space-service

Shared spaces on per-space SQLite: **one core, two hosts**.

- **Hosted:** a Cloudflare Worker that verifies the token and routes, and one SQLite-backed
  Durable Object per space and per user.
- **Self-hosted:** one Node process with `node:sqlite`, one database file per space and per user, and
  a queue of turns for each, which reproduces the Durable Object's input gate.

Both run the same runtime-neutral core, unmodified, and **the same conformance suite runs against
both on every change**. That is the condition the design rests on: it is what keeps the hosted
runtime from becoming a lock-in.

The design is `STORE_PORTABILITY_SPEC` §5.5 in `immediately-run/docs`. This repository is the
first slice of it (roadmap items R3-1282 and R3-1283): files with the `rev` compare-and-set and the atomic
commit, roles, Private and Shared spaces, the soft-delete tombstone, the `seq` change feed with
resume, the revocation push, token verification, and the user object that creates spaces.
Invitations, quotas, blobs, the per-user lists and the browser host's adapter are later items. It also holds the drill that
measures the design on both hosts.

## Layout

```
src/core/         runtime-neutral: the whole service
  ports.ts          Store, Clock, Sockets, Scheduler, Config — all a host provides
  protocol.ts       the wire contract: verbs, frames, errors, close codes, limits
  auth.ts           a user's token: what the service configures of the shared verifier, and keeps of its answer
  identity.ts       the port to identity, for what only it can say of a token
  names.ts          the name of every object, `<tenant>:<id>`
  call.ts           the steps of every call that brings a token: check, admit, use up, carry out
  files.ts          file records, the rev CAS, the atomic commit, the change log
  members.ts        roles, Private and Shared, the tombstone
  rights.ts         what a member may do in a room: the one place that decides it
  rooms.ts          the messages of a room, a document's comments or a channel's: positions, retry keys, reading
  channels.ts       channels: making and managing one, its readers, one's own no
  session.ts        any socket: hello and its deadline, token expiry, pings, closes, who gets a frame
  feed.ts           a space's feed on top of it: resume / snapshot, deltas, the revocation push
  space.ts          SpaceCore: one space, or an id that has none; what both hosts instantiate
  user.ts           UserCore: one user; mints the ids of the spaces they create
  http.ts           routes, bearer token, body, response (Fetch API only)
src/cloudflare/   the Worker, the `Space`, `User` and `UsedTokens` Durable Objects, and the MAC between them — wiring
src/local/        the Node host: node:sqlite stores, live objects, queues, http + ws server — wiring
src/client/       the reference client: FeedClient (the feed), createSpace and SpaceClient (the verbs)
src/drill/        the R-STORE-2/3 drill: scenario (pure), report (pure), token minter, stall helper
src/migrations/   the schemas of a space and, in `user/`, of a user, append-only
scripts/          drill CLI, staging-url, cost probe, drill summary, the TypeScript runner
test/integration/ the conformance suite — every file runs on both hosts
test/hosts/       the two hosts the suite runs against
test/unit/        unit tests; the ones that one host alone can run are listed in vitest.config.ts
```

## Running it

```
npm install
npm test            # the suite on both hosts, plus the unit tests
npm run typecheck
```

`npm test` needs nothing but Node 22.13 or later: the Workers runtime runs locally.

To start the Node host:

```
npm start -- --data-dir ./data --public-key-file ./issuer.pub.pem --issuer https://immediately.run/_identity --audience space-service
```

It listens on `127.0.0.1:8787` (`--host`, `--port`) and trusts the keys in `--public-key-file` and no
other: up to three SPKI PEM blocks, so that a new key can be pinned before the old one goes. Without
`--issuer` it takes staging's tokens, as the drill makes them. Each space is one file in the data
directory, `public_.<spaceId>.sqlite`, held exclusively by the process. Files from before the tenant
was part of the name are not found. `users/` holds a file for each user who created a space, named by
the SHA-256 of `<tenant>:<uid>`, and `used-tokens.sqlite` the tokens that work once and were used.
Channels are off unless `--channels read,send` names the parts to switch on; on
Cloudflare the variable `CHANNELS` does the same.

### The vendored package

`@immediately-run/edge-auth`, the one verifier of our tokens, is not on npm yet. `vendor/` holds its
tarball, built from `immediately-run/identity`, and `package.json` names that file. IR-32 publishes the
package. Then the dependency becomes a version, and `vendor/` goes.

## The wire contract

The browser host is the only client. Every request carries the **user's access token for this
service**, which identity mints (`IDENTITY_SPEC` §4.1): ES256, `aud` is `space-service` in every
environment, `iss` tells staging from production, `tenant` is `public`, and it lasts ten minutes. It
is never the identity provider's ID token. `@immediately-run/edge-auth` checks it, on both hosts:

- **The keys** come from identity's Worker over the service binding `IDENTITY` on Cloudflare, and are
  pinned on the Node host. Never from a URL or from the token.
- **The set of claims is closed.** A token with a claim the service doesn't know is refused, because
  the claim could be a restriction.
- **For a command line's or CI's token the service asks identity** whether the session is still open,
  or how old the CI allowlist may be. The Node host has no way to ask yet, so there such a token is
  `unavailable`.
- **A CI token works once**, in the whole service. The object that carries out the call uses it up, once
  it has admitted the caller: a `forbidden` that an absent space gives too leaves the token usable.
  When the store of used tokens gives no answer, the call is `unavailable` and changes nothing.
- **No check waits longer than five seconds**, all waits of one call together.

What a refused token gets doesn't depend on the space, so it is the same for an id that names none:

| The token | Verb | Feed |
|---|---|---|
| missing, expired, or signed with a key the service doesn't know | `auth-required` | `auth-required`, close 4411 |
| can't be checked: the keys or identity can't be reached | `unavailable` | `unavailable`, close 4503 |
| wrong in any other way | `forbidden` | `forbidden`, close 4403 |

### Creating a space — `POST /v1/spaces`, `{ kind: 'personal' | 'shared', opId }`

The answer is `{ spaceId, seq: 0 }`, for any token holder, who becomes the anchor owner. **The service
mints the id**: 128 random bits, base64url. A body that names one is `invalid`, or the first caller to
name an id would own it, also that of a space which is still to be imported.

`opId` is required, up to `MAX_OP_ID_LENGTH` (128) characters. The same request with the same `opId` gets the same
answer for 24 hours and makes one space, also if the service stopped in between, so after `unavailable`
or no answer at all, send it again. With another `kind` it is `invalid`.

### Verbs — `POST /v1/spaces/{spaceId}/{verb}`, JSON body, `Authorization: Bearer <token>`

| Verb | Body | Answer | Who |
|---|---|---|---|
| `put` | `{ path, data, basedOn?, opId? }` | `{ seq, rev }` | owner, writer |
| `delete` | `{ path, basedOn?, opId? }` | `{ seq }` | owner, writer |
| `commit` | `{ changes: [{ op: 'put' \| 'delete', path, data?, basedOn? }], opId?, moves? }` | `{ seq, unmoved? }` | owner, writer |
| `read` | `{ path }` | `{ data, rev }` | any member |
| `members` | — | `{ members: [{ uid, role }], kind }` | any member |
| `setRole` | `{ uid, role }` | `{ seq }` | owner |
| `unshare` | `{ uid }` | `{ seq }` | owner |
| `convertSpaceToShared` | — | `{ seq }` | the anchor owner; a co-owner is `forbidden` |
| `softDelete` | — | `{ seq }` | owner |
| `roomInfo` | `{ subject, checkMark? }` | `{ room: null }`, or `{ room: { id, first, last, unreadHead }, markOk? }` | any member |
| `roomSend` | `{ subject, retryKey, body, loci?, re? }` | `{ roomId, mark, removed? }` | any member |
| `roomRead` | `{ roomId, after? \| at?, limit? }` | `{ messages, more }`, or `{ gone: true, first, last }` | any member |
| `roomRemove` | `{ roomId, mark, retryKey? }` | `{}` | the sender; without `retryKey`, the anchor owner too |
| `commentPolicy` | — | `{ who, mayComment, mayManage }` | any member |
| `setCommentPolicy` | `{ who: 'members' \| 'writers' \| 'nobody' }` | `{}` | the anchor owner; a co-owner is `forbidden` |
| `archivedComments` | `{ after?, limit? }` | `{ rooms: [{ id, subject, messages, head }], more }` | the anchor owner; a co-owner is `forbidden` |
| `roomCreate` | `{ createKey, name }` | `{ roomId }` | any member |
| `roomSend`, to a channel | `{ roomId, audienceRevision, retryKey, body }` | `{ roomId, mark, removed? }` | whoever may write there |
| `roomManage` | `{ roomId, revision, change }` | `{ revision }` | the channel's creator, the anchor owner |
| `roomAdminInfo` | `{ roomId }` | `{ revision, name, creator, archived, everyone, grants, restrictions }` | the channel's creator, the anchor owner |
| `roomSelf` | `{ roomId, change?: { declined, revision } }` | `{ declined, revision }` | any member, about themselves |
| `roomList` | `{ after?, limit? }` | `{ channels, more }` | any member |
| `roomReaders` | `{ roomId }` | `{ audienceRevision, anchor, everyone, readers }` | whoever may read there |

- `data` is the file record, any JSON value, opaque to the service; at most `MAX_FILE_SIZE`
  (1,000,000) bytes as JSON.
- `basedOn` makes a write conditional on the path's current `rev` (`0`: the path holds no file).
  Without it the write is unconditional, last writer wins.
- A `commit` applies every change or none, bounded at `COMMIT_BOUND` (500) changes, each path at
  most once. A rename is `commit [delete old, put new]`, with `moves` for the comments to follow.
- Every committed changeset takes exactly one `seq`. A file's `rev` is the `seq` of the commit
  that wrote it, so a `rev` is never reused on a path, even across a delete. Treat it as opaque.
- `kind` is `personal` (Private: the anchor owner alone) or `shared`. A creation must say which.
- `setRole` grants a role or changes one. In a Private space it answers `notShared` for anyone but the
  anchor owner, readers included. It never makes the space Shared.
- `convertSpaceToShared` makes a Private space Shared, for good. It adds nobody, and closes the
  owner's feeds after an `access`, so that every client reads the kind again. The service can't see
  whether a person agreed: the host asks first. Repeating it changes nothing.

Errors are `{ error }` with a status:

| `error` | Status | Meaning |
|---|---|---|
| `forbidden` | 403 | anything ungranted — wrong token, no membership, deleted space, absent space — always the identical body |
| `auth-required` | 401 | the token is missing, expired or signed with an unknown key: get a new one and ask once more |
| `conflict` | 409 | a `basedOn` was stale and `paths` names them; a `retryKey` or `createKey` was used for something else; or a `revision` was stale. Nothing was written |
| `boundExceeded` | 413 | a commit over `COMMIT_BOUND` or `MOVES_BOUND`; nothing was written |
| `invalid` | 400 | a granted caller sent a malformed request |
| `notFound` | 404 | a granted caller read a path that holds no file, or commented first on a document that is not there |
| `notShared` | 409 | the space is Private, and the verb needs a Shared one: `setRole`, a comment, or a channel |
| `gone` | 410 | a `re`, or the mark to remove, names no message any more; `first` and `last` are the marks there are |
| `tooLarge` | 413 | one message's content is over `MAX_MESSAGE_BYTES`; `limitBytes` says how much fits |
| `commentsOff` | 403 | the owner does not let this member comment; `who` is the setting |
| `quotaExceeded` | 429 | a new message, channel or change is over the limit named by `limit`; `retryAfter` (seconds) when waiting helps |
| `audienceChanged` | 409 | somebody can read the channel whom the sender was not shown; nothing was stored |
| `unavailable` | 503 | the token can't be checked now, or this part of channels is switched off; `retryAfter` (seconds) |

Authority is decided before the body is looked at, so a caller without the grant gets `forbidden`
whether or not the request was well-formed.

### Comments

`MAILBOXES_SPEC` §4–§6 is the design (IR-196). A document's comments are one **room**, which its
first comment creates. Every member reads it and writes to it, readers included.

- **`subject`** is the document's path: `/`, or `/a/b` with no empty, `.` or `..` part. A document is
  a file, or a folder with a file somewhere below it.
- **A mark is `{ position, id }`.** Positions count from 1 in each room without a gap. The id is
  random, so a mark from before a restore never names the message that has its position now: a
  reader is answered `gone`, and starts again or shows that something is missing.
- **`retryKey` makes a send happen once.** The same key with the same content gets the first receipt,
  for as long as the room exists; with other content it is a `conflict`. The key is looked up before
  anything that can refuse a new message, so a retry is answered although the document was renamed
  or the space is no longer shared. Keys are apart for each sender. The service does not interpret
  them: keeping two apps of one person apart is the host's part of the key.
- **Content is compared in a canonical form with a number** (`PAYLOAD_FORMS`). A stored message is
  compared in the form it was stored in, so a form is never edited once merged.
- **A field that `roomSend` does not know is `invalid`.** Dropping it would lose what a newer caller
  sent, behind a receipt that says it is stored.
- **`unreadHead`** is the last message that can make the room unread for the caller: not their own,
  not a removed one, not one of the service's.
- `retryKey` comes back only on the caller's own messages.
- **A removal erases the content and keeps the place**, and appends a message of kind `removed` whose
  `re` is the mark, so a reader who is already past it learns of it. Removing twice succeeds and
  announces once. With a `retryKey` only the caller's own message under exactly that key goes,
  whatever other rights the caller has: the host sends one for an app.
- **Comments stay at a path until a commit says the document moved** (IR-198), because many a save is a
  delete and a create. `moves` is up to `MOVES_BOUND` (50) pairs `{ from, to }`, each a document or a
  folder; a commit may carry nothing else, and then takes no `seq` and sends no delta. The comments of
  every document at or below `from` follow if it is gone there and is at the new path. The reply lists
  the others in `unmoved`; some of those never move, so a caller must not repeat a move in a loop.
  A pair whose paths are not in the form of a `subject` refuses the commit, so leave out a file that is
  stored under any other path; it has no comments. Comments already at the new path are archived: kept and readable by room id, but off the path.
- **Limits** are `ROOM_LIMITS` (IR-197). They refuse a new message and nothing else: retries, reading,
  removals, membership changes and files go on in a full space. The counts are rows kept in the
  transaction that stores or removes. Removed messages stop counting, except toward `senderTotal`;
  the service's own messages never count. The rate alone is checked before the retry key.

### Channels

`THREADED_CHAT_SPEC` §2 is the design (IR-334). A channel is a room with a name that is about no
document. Its messages are stored, read and removed as comments are, with the same verbs.

- **Only ordinary Shared spaces have channels.** Trusted provisioning records contact or proposal
  purpose at creation. The mark survives acceptance and membership changes. A creation accepts
  only `kind` and `opId`. Migration 0006 treats spaces predating special-purpose provisioning as ordinary.
- **What a member may do** is their strongest grant (their own, or the one to everyone), lowered by a
  restriction on them, and nothing while they decline the channel. The anchor owner reads every
  channel, and nobody restricts them; to write they need a grant. A co-owner gets nothing for being
  one, and the right to write files gives nothing here. `rights.ts` decides this for every verb.
- **A new channel is its creator's alone**, plus the anchor owner. The creator manages it while they are a
  member, whether or not they can read it. Every member can see its id and name while it is open. Readers also
  see the management `revision` and the separate `audienceRevision` in `roomList`.
- **`change`** is one of `{ op: 'rename', name }`, `{ op: 'grant', to, right: 'r' | 'rw' }`,
  `{ op: 'withdraw', from }`, `{ op: 'restrict', uids, ceiling: 'r' | 'none' }`, `{ op: 'unrestrict', uids }`
  and `{ op: 'archive' }`. `to` and `from` are `'everyone'` (whoever joins later included) or up to
  `CHANGE_BOUND` (100) uids. It holds for everybody it names or for nobody. `revision` is that of the
  settings it was decided on. A change to what is so already is answered with the revision there is.
- **What the anchor owner restricted, only they change**, also when it is the channel's creator.
- **Leaving the space ends a person's own grants.** A restriction and a declined channel stay as they are.
- **`audienceRevision` moves only when somebody gains the right to read**: a grant, a lifted
  restriction, or somebody joining a space whose everyone may read. The host shows the readers
  (`roomReaders`) before a message is written, and sends their revision along; a message for an older
  one is `audienceChanged`. A retry of a stored message gets its receipt all the same. Declining
  moves nothing, so nobody can hold up other people's messages with it.
- **`forbidden` hides the channel.** A caller who cannot write gets it before the audience is
  compared, and with the same bytes for an id that no channel has. A member who declined is still among the
  readers, with nothing that says so.
- **An archived channel** is read and cleaned, never written or opened again. Whoever cannot read it is not told of it.
- **Limits** are in `ROOM_LIMITS` too. Empty and archived channels count. Each explicit named grant
  counts, even one to the anchor owner. Channel creation has its own rate of 30 requests per minute,
  including retries. A person makes ten changes a minute, in
  all channels and with `roomSelf` together. One that only takes a right away, archives or declines is never refused for this, and does not count.
- **`read` and `send` are switched on apart from each other.** `send` covers whatever adds something: a
  message, a channel, a change that gives. With both off, receipts of stored messages, removals, `roomAdminInfo`,
  `roomSelf` and taking rights away still work. Comments have no switch.
- **`archivedComments` is no part of this**: it lists the comments that a move put away, so that the
  anchor owner can find and remove them. Show it to a person, never to an app.

### The feed — `GET /v1/spaces/{spaceId}/feed`, a WebSocket per mounted space

```
→ hello { token, sinceSeq? }
← access { role, seq }                          first answer to a hello
← snapshot { seq, docs: [{ path, data, rev }], more? }    with no sinceSeq, or one the log no longer reaches
← delta { seq, changes: [{ path, op, rev }], opId? }      one per committed changeset, in order
← access { role, seq }   then close 4409        the socket's uid changed role: reconnect and resume
← revoked                then close 4410        the uid lost access, or the space was deleted
← forbidden              then close 4403        the hello was refused
← auth-required          then close 4411        a new token is needed: reconnect with one
← unavailable { retryAfter }   then close 4503  the token can't be checked now: reconnect after so many seconds
→ ping   ← heartbeat
          close 4401                            the socket's token reached its exp: refresh and resume
```

- **Resume.** `hello { sinceSeq }` replays every later delta exactly once, in order. The log keeps
  the last `FEED_RETENTION` (256) commits; an older `sinceSeq` gets a fresh snapshot instead.
- **Echo.** A delta carries the `opId` of the write that caused it, so a holder tells its own
  write from a remote one.
- **Deltas carry no data.** A delta names what changed; the holder reads what it needs with `read`.
- **Revocation.** A role change, an unshare or a soft delete commits, pushes `access` or
  `revoked` to the affected sockets and closes them, all in one turn. No delta reaches a socket
  after its authority changed.
- **Fail closed.** The holder treats a feed with no frame for 60 s as revoked; the reference
  client does this (`revoked('channel-lost')`). The service answers each `ping` with a
  `heartbeat`, on Cloudflare without waking the object.
- **A socket has ten seconds** to send a hello. Once it has, the check's own limit of five seconds
  counts instead, so a late hello still gets its answer. A second hello is a protocol error.

## How it holds together

- **The core is synchronous.** `Store` is synchronous on both hosts, so every verb is one
  transaction and one turn: the commit, its delta to every socket, and — for a membership change
  — the push and the close. A call waits only for the check of its token and for the store of used tokens,
  and what it does afterwards looks at everything again.
- **Every object checks the token itself.** Any Worker on the account can bind and call it, so a header
  that says who the caller is proves nothing, and there is none. An object takes only tokens of the
  tenant in its own name, and a user's only those of that user.
- **Creation takes two objects.** The user's mints the id and stores it with the answer in one
  transaction. Then it calls the space's, with the caller's token and a MAC over the id, which proves
  that this service minted it. The space's object accepts the same creation twice. On Node both objects
  are in one process, and there is no MAC.
- **An id without a space leaves nothing behind.** Its object refuses every caller like a stranger and
  writes nothing, no schema either, until a creation comes.
- **The space's database is the only authority.** Every check that grants anything reads the
  space's own tables in the turn that acts on it.
- **The schema is the second gate.** Triggers make the states the core must never produce
  unwritable: a Shared space never becomes Private, nobody but the anchor owner is a member of a
  Private one, the anchor owner stays an owner, `rev` and `seq` never decrease, a member who leaves
  keeps no grant to a room.
- **Hibernation.** On Cloudflare, sockets are accepted through the hibernation API; the uid, role
  and token expiry are serialised onto each socket, and one alarm is kept at the earliest expiry.

## The scenarios

Every scenario runs in the `cloudflare` project and in the `local` project. Inputs come from the
real producer: log rows, deltas and snapshots are made by calling the service's verbs, and tokens
are signed by a real signer with a key made for the run.

| Id | File | What it proves |
|---|---|---|
| S-SS-1 | `S-SS-1.resume.test.ts` | Over a log of 300 real commits, every `sinceSeq` replays exactly the later deltas in order; a `sinceSeq` below retention gets a snapshot. |
| S-SS-2 | `S-SS-2.downgrade.test.ts` | A downgraded writer's open socket gets `access` with the committed `seq`, is closed, and receives no later delta. An unshared member gets `revoked`. Only an owner changes membership, never the anchor owner's. |
| S-SS-3 | `S-SS-3.delete.test.ts` | `softDelete` sends `revoked` to every socket; afterwards every hello and verb is `forbidden` for everyone, byte-identical to a space that never existed. |
| S-SS-4 | `S-SS-4.cas.test.ts` | A stale `basedOn` is `conflict`. A commit with one stale entry applies nothing and logs nothing. A commit of `COMMIT_BOUND + 1` is `boundExceeded`. Malformed writes are refused whole. |
| S-SS-5 | `S-SS-5.rename.test.ts` | `commit [delete old, put new]` is one delta; observers arriving during it see the old path or the new one, never both or neither. |
| S-SS-6 | `S-SS-6.kind.test.ts` | A space is created Private or Shared. A Private one admits nobody else, a reader included. Only the anchor owner converts it, which closes every session and adds nobody, and it stays Shared when everybody has left. Raw statements that would admit somebody, go back to Private or replace the space's row fail on the schema's triggers. |
| S-SS-7 | `S-SS-7.token.test.ts` | A wrong audience, issuer or tenant, a forged signature, a missing `exp` and a non-member all get the identical `forbidden`; a missing or expired token and an unknown key get `auth-required`. Both are the same for an id that names no space. A socket closes at its token's `exp` on the fake clock. |
| S-SS-8 | `S-SS-8.echo.test.ts` | A delta carries its writer's `opId`, live and replayed. |
| S-SS-9 | `S-SS-9.comments.test.ts` | Concurrent comments take contiguous positions in one room. A retry gets the first receipt; other content is a `conflict`. A mark whose id does not match is `gone`. A later member reads the whole history; a removed one gets the `forbidden` of a space that never was. |
| S-SS-10 | `S-SS-10.moderation.test.ts` | A removal leaves no text in any table and reaches readers who are past it. Only the sender with the right key, or the anchor owner, removes. One member at a limit stops nobody else; a full space still allows everything but new comments. Only the anchor owner sets who may comment. |
| S-SS-11 | `S-SS-11.moves.test.ts` | Comments survive a save that deletes and creates. They follow a declared move of a document or a folder, in one commit or several; one that stops halfway loses none and can be finished. Arriving where there are comments archives those. A stale commit moves nothing. |
| S-SS-12 | `S-SS-12.bots.test.ts` | A bot can do nothing as itself. A run token is refused like a stranger, and so is a token that says anything of an agent or a run. Two instances with one person's token are one sender. A removed member stays refused after a restart; its unspent token works again if it is let back in. |
| S-SS-13 | `S-SS-13.channels.test.ts` | A new channel is its creator's and the anchor owner's; everybody else sees a name and gets the `forbidden` of a channel there is none of. One key makes one channel, also at once and after a rename. A change is for all it names or nobody. A restriction and a person's own no outlive leaving and coming back; a grant does not. Only what gives is limited or switched off. |
| S-SS-14 | `S-SS-14.channel-sends.test.ts` | A message for the readers there were is not stored for more until it is sent again with the new audience; one stored before gets its receipt. One key is one message across comments and channels. At a limit, or switched off, everything but new messages goes on. The anchor owner finds and removes archived comments. |
| S-SS-15 | `S-SS-15.channel-boundaries.test.ts` | Permanent purpose marks block channel access after a join. Invalid identities, wire bytes, extra fields and cross-form receipts fail. Creation has its own rate. Readers see both revisions. |
| S-SS-16 | `S-SS-16.identity.test.ts` | A command line's token is `forbidden` once its session has ended. When identity can't be asked, the answer is `unavailable` for every id, within five seconds, also for a hello that came just before the deadline. The drill's key opens nothing where the issuer is not staging's. |

| S-SS-17 | `S-SS-17.create.test.ts` | The service mints the id and refuses one that is sent. The same request, at once, after a restart or after a creation that stopped halfway, gets one space and takes one place. A refused one stores nothing. |
| S-SS-18 | `S-SS-18.absent.test.ts` | Every verb and hello, with every kind of token, answers at an id without a space as it does a stranger, byte for byte, and leaves no table, file or alarm. A header about the caller is worth nothing. |
| S-SS-19 | `S-SS-19.once.test.ts` | A CI token works once in the whole service, also after a restart and when it is used twice at once. A `forbidden` leaves it usable. A stranger never hears that the store of used tokens is down. A member who is removed while the token is noted is refused. |

Unit tests: `objects.test.ts` (Workers runtime only: the Durable Objects called directly, without a token, with forged headers and without the MAC; after hibernation), `protocol.test.ts` and `session.test.ts` (which sockets a frame reaches; both hosts), `client.test.ts` (the client's comment and channel calls and what it passes on from an error), `restore.test.ts` (a database file put back twice; old marks are `gone`), `migrations.test.ts` (a space older than the code), `feedClient.test.ts` (the 60 s watchdog, resume,
echo), `queue.test.ts` (each object's queue), `hosts.test.ts` (no scenario runs on one host only),
and the drill's: `report.test.ts` (the scenario run against the local host with 200 writes, then
summarized), `mint.test.ts`, `stagingUrl.test.ts`, `trust.test.ts` (which keys each configuration in
`wrangler.toml` trusts: the drill's under staging's only), `costProbe.test.ts`; and `localHost.test.ts` (an absent space is indistinguishable on the feed,
case-safe file names, databases open only while in use, used tokens).

## The drill

The drill is the measurement `STORE_PORTABILITY_SPEC` §5.5.7 asks for (roadmap item R3-1283): one
mounted space, one feed per member, 200 writes at a steady rate, a role downgrade, a delete, and
a 60-second channel loss — over a real network, against a real host.

```
npm run drill -- --target <url> --key-file <private-key.pem> --members <n> [--writes 200] [--interval-ms 50] [--audience <aud>] [--issuer <iss>]
```

It prints one `DrillReport` as JSON on stdout:

| Field | What it is |
|---|---|
| `deltaLatencyMs` | from the owner sending a `put` to each member's feed receiving its delta: p50, p95, max |
| `ackLatencyMs` | from sending a `put` to its HTTP answer |
| `deltasDelivered` | deltas received, of `writes × members` |
| `accessAfterSetRole` | latency from the downgrade request to the member's `access`; whether it came before every later delta; what the member's next write got |
| `revokedAfterDelete` | latency from the delete request to each feed's `revoked`; how many feeds got it; whether it came after each feed's last delta |
| `channelLoss` | what ended a feed that was cut off without notice, and how long after its last frame |
| `framesPerSubscriber` | frames received per member, by type |

The drill measures and records. There is no threshold in it, and none in the test suite: the
numbers are for a person to read.

The channel-loss leg stops reading from one feed's TCP socket, so nothing arrives and nothing
says so; that feed's own watchdog is what ends it. The leg takes the full 60 seconds, so a drill
run takes a little over a minute.

**The key.** `--key-file` is the PKCS#8 PEM of an ES256 private key whose public half the target
trusts. The drill signs its tokens with it (`sub` `drill:<n>`, ten minutes, in the name of staging's
issuer) and never prints, logs or reports it.

To drill a Node host on your machine:

```
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out drill.pem
openssl pkey -in drill.pem -pubout -out drill.pub.pem
npm start -- --data-dir ./data --public-key-file drill.pub.pem --audience space-service --port 8787 &
npm run drill -- --target http://127.0.0.1:8787 --key-file drill.pem --members 3
```

### Staging and the workflows

- `wrangler.toml` `[env.staging]` is the only deployment and the one home of its route, name and
  audience; `scripts/staging-url.mjs` reads them from there. There is no production environment.
- `.github/workflows/deploy-staging.yml` — on push to `main`, after the suite: `wrangler deploy
  --env staging`, then sets the Worker secret `TOKEN_PUBLIC_KEY_PEM` from `DRILL_PUBLIC_KEY_PEM`.
  Staging trusts that key beside identity's. A Worker whose `TOKEN_ISSUER` is not staging's ignores
  it, even if somebody sets the secret there (`src/cloudflare/trust.ts`).
- **Identity on staging is not bound yet**, because a binding to a Worker that doesn't exist fails the
  deploy. Until then only the drill's tokens work there, and any other is `unavailable`. Once
  identity's Worker is deployed, add its binding and the keys of its answers to `wrangler.toml` and to
  `bindings.allow.json`, and set the secret `SERVICE_SIGNING_KEY`, this service's own private JWK,
  whose public half identity pins:

  ```toml
  [[env.staging.services]]
  binding = "IDENTITY"
  service = "identity-staging"
  entrypoint = "Internal"
  ```

  `IDENTITY_SERVICE_KEYS` in `[env.staging.vars]` is a JSON array of public JWKs.
- **`SPACE_SERVICE_CALL_KEY`** is a secret that no workflow sets: 32 random bytes, base64url without
  padding, for the MAC between the Worker's own objects. Without it nobody can create a space, and the
  drill fails at its first step with `unavailable`.
- `.github/workflows/drill.yml` — on demand: starts the Node host on the runner, drills it,
  drills the staging Worker, reads the staging run's cost, uploads `drill-report.json`
  (`{ local, staging, cost }`) and writes a summary table.
- Both run in the `staging` environment and fail at their first step, naming the secret, when
  one they need is unset: `CLOUDFLARE_API_TOKEN`, `DRILL_PUBLIC_KEY_PEM`, and for the drill
  `DRILL_PRIVATE_KEY_PEM`.
- `scripts/cost-probe.mjs` asks Cloudflare's GraphQL Analytics API for the staging Worker's and
  its objects' requests and duration over the run. When the API refuses or has nothing, the
  report says `cost: unavailable — <reason>` and the run stays green. It never estimates.

## Decisions made while building

These go beyond, or differ from, the letter of R3-1282. Each is small; each is here so it is not
rediscovered.

- **`access` is also the hello's first answer.** The spec's frame list has no acknowledgement of
  an accepted hello, and a resume with nothing to replay would otherwise say nothing. `access
  { role, seq }` announces the role the socket holds; sent again before a close, it announces
  the change.
- **The `Sockets` port is per socket**, not per uid (`list()` of sockets with `get`/`set`/`send`/
  `close`): a hello is answered on one socket, before that socket has a uid.
- **The Worker verifies a verb's token before an object is started, and the object verifies it again.** A
  browser cannot put a header on a WebSocket, so a feed's token arrives in the `hello` frame, as the spec's
  protocol has it, and only the object sees it. One consequence: a feed upgrade instantiates the
  space's object before any token is seen.
- **Whether a caller with a CI token is admitted is found out by trying.** The verb runs in a transaction
  that is always undone and tells no socket. What a verb looks at before it refuses differs from verb to
  verb, and a second copy of it could drift.
- **A silent socket at an id without a space waits on a timer, not on the alarm.** An alarm is a write.
  The timer keeps the object awake for the ten seconds that such a socket has.
- **A used token has an object of its own**, not a row in a shared one: no call waits for another's, and
  its alarm deletes it all.
- **Snapshots are chunked** (`more`), so one frame never has to hold a whole space.
- **`rev` is the commit's `seq`.** It is monotonic per path, as required, and also unique across
  a delete and re-create, which a per-file counter is not.
- **Authority changes do not take a `seq`.** `seq` counts file changesets; `access` carries the
  `seq` the socket had been sent up to.
- **Retention is a count** (`FEED_RETENTION`). The spec's age bound waits for the measured numbers.
- **On the Node host, an object's file is made by its first write**, so probing ids creates no files.
- **A space's database is open only while in use** on the Node host: it closes when no socket is
  on it and reopens on the next request, so the process does not accumulate open files.
- **File names are case-safe.** Space ids differ by case; on the Node host each capital is
  written as `_` plus its lower-case letter, so two ids never share a file on any file system.
- **The client's watchdog counts only an admitted socket's frames.** A heartbeat on a socket
  whose hello was never accepted, or an `access` that is followed by a drop, does not keep a
  mount alive.
- **`opId` is a hint, not a proof.** Any writer can send any `opId`; a holder that needs to know
  a delta is its own should also compare the `seq` its write was answered with.
- **Known limit: a stuck space still answers pings.** Heartbeats are answered outside the core
  on both hosts (that is what lets an object hibernate), so a holder's watchdog proves the
  connection, not that the space is processing requests.
- **Spaces from before `0004_space_kind.sql` are Shared**, also those with only their owner in them. Nothing
  had recorded a reader who was removed again, so none could be shown to have been Private all along.
- **A comment's `subject` is held to one spelling; a file's path is not.** File paths stay as opaque as
  they were. A host that writes them without a leading `/` gets a space where nothing can be
  commented on, so the adapter (IR-75) must write `/a/b`.
- **An archived room keeps its last path**, out of reach by it, so that whoever lists archived
  discussions can say what they were about.
- **`roomCreate` counts toward the rate of sends**, not that of changes: it stores something, and the number of
  channels is limited anyway.
- **A message with a `re` is refused in a channel** until threads (IR-335) check what it answers. That
  will be a payload form with the next number.
- **`roomSelf` answers for a channel the caller has no grant to.** Refusing would tell somebody who
  declined that their grant has ended.
- **The staging route needs a DNS record.** `[env.staging]` uses a zone route, as Baton does, so
  the hostname must resolve through Cloudflare before the first drill.
- **The cost probe's query is unverified against the live API.** Its dataset and field names
  follow Cloudflare's documentation; no token was available to run it. If a name is wrong the
  report says `unavailable` with the API's own message, which names the field.
