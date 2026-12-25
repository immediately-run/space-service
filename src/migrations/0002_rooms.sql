-- 0002_rooms.sql — rooms and their messages (MAILBOXES_SPEC §4, §5; IR-196). A room is not a file:
-- it takes no `seq` and writes no change-log row, so nobody learns of a room's activity from a
-- number they can see.
--
-- As in 0001, the core is the gate and the triggers are the second one.
--
-- The Cloudflare host cannot drop a constraint from a table, only rebuild the table. So what later
-- phases will add to is left open here: the kinds of message, and rooms that are about no document.

CREATE TABLE rooms (
  id TEXT PRIMARY KEY NOT NULL,
  -- The document the room is about. An archived room keeps its last one, for whoever puts it back;
  -- it is no longer found by it.
  subject TEXT,
  is_comments INTEGER NOT NULL CHECK (is_comments IN (0, 1)),           -- set only by the service
  created_by TEXT NOT NULL,                                             -- for limits; gives no rights
  head INTEGER NOT NULL DEFAULT 0 CHECK (head >= 0),                    -- the last message's position
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),       -- kept, read-only, off its path
  CHECK (is_comments = 0 OR subject IS NOT NULL)
);

-- One live comment room for each document (R-MB-21).
CREATE UNIQUE INDEX rooms_one_per_document ON rooms (subject) WHERE is_comments = 1 AND archived = 0;

-- Who may use a room: 'space' is every current member (R-MB-16), 'member:<uid>' is one person. The
-- prefix keeps a uid that reads "space" from being the whole space.
CREATE TABLE room_grants (
  room_id TEXT NOT NULL REFERENCES rooms (id),
  grantee TEXT NOT NULL CHECK (grantee = 'space' OR grantee LIKE 'member:%'),
  mode TEXT NOT NULL CHECK (mode IN ('rw', 'r')),
  PRIMARY KEY (room_id, grantee)
);

-- `position` and `id` together are the message's mark. `payload` is the content in the canonical
-- form numbered `form`; it is null once the message is removed. `retry_key` is null on exactly the
-- messages the service wrote itself. `kind` is the core's list (KIND in protocol.ts).
CREATE TABLE room_messages (
  room_id TEXT NOT NULL REFERENCES rooms (id),
  position INTEGER NOT NULL CHECK (position > 0),
  id TEXT NOT NULL,
  sender TEXT NOT NULL,
  ts INTEGER NOT NULL,
  retry_key TEXT,
  kind TEXT NOT NULL,
  form INTEGER NOT NULL,
  payload TEXT,
  removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
  PRIMARY KEY (room_id, position),
  UNIQUE (sender, retry_key),
  CHECK ((removed = 1) = (payload IS NULL)),
  CHECK (kind <> 'message' OR retry_key IS NOT NULL),
  CHECK (kind <> 'removed' OR (retry_key IS NULL AND removed = 0))
);

-- What can make a room unread: messages that people sent and nobody removed. Without it, a room
-- where one person sends and removes thousands is slow for everyone who asks what is new.
CREATE INDEX room_messages_sent ON room_messages (room_id, position) WHERE retry_key IS NOT NULL AND removed = 0;

CREATE TRIGGER room_positions_have_no_gap BEFORE INSERT ON room_messages
WHEN NEW.position <> (SELECT head FROM rooms WHERE id = NEW.room_id) + 1
BEGIN SELECT RAISE(ABORT, 'a message takes the next position'); END;

CREATE TRIGGER room_head_follows_its_messages BEFORE UPDATE OF head ON rooms
WHEN NEW.head <> OLD.head
  AND (NEW.head <> OLD.head + 1 OR NOT EXISTS (SELECT 1 FROM room_messages WHERE room_id = OLD.id AND position = NEW.head))
BEGIN SELECT RAISE(ABORT, 'head moves to the message just stored'); END;

CREATE TRIGGER room_is_fixed BEFORE UPDATE ON rooms
WHEN NEW.id <> OLD.id OR NEW.is_comments <> OLD.is_comments OR NEW.created_by <> OLD.created_by
BEGIN SELECT RAISE(ABORT, 'a room keeps its id, its kind and its starter'); END;

-- Also what INSERT OR REPLACE would do: it deletes the old row without firing a delete trigger.
CREATE TRIGGER room_retry_key_is_used_once BEFORE INSERT ON room_messages
WHEN EXISTS (SELECT 1 FROM room_messages WHERE sender = NEW.sender AND retry_key = NEW.retry_key)
BEGIN SELECT RAISE(ABORT, 'a retry key is used once'); END;

-- The service may still say in an archived room that a message was removed.
CREATE TRIGGER room_archived_is_read_only BEFORE INSERT ON room_messages
WHEN NEW.retry_key IS NOT NULL AND (SELECT archived FROM rooms WHERE id = NEW.room_id) = 1
BEGIN SELECT RAISE(ABORT, 'an archived room is read-only'); END;

CREATE TRIGGER room_message_is_fixed BEFORE UPDATE ON room_messages
WHEN NEW.room_id <> OLD.room_id OR NEW.position <> OLD.position OR NEW.id <> OLD.id OR NEW.sender <> OLD.sender
  OR NEW.ts <> OLD.ts OR NEW.retry_key IS NOT OLD.retry_key OR NEW.kind <> OLD.kind OR NEW.form <> OLD.form
BEGIN SELECT RAISE(ABORT, 'a message never changes'); END;

-- Content is erased or left alone, never edited and never put back.
CREATE TRIGGER room_message_content_is_only_erased BEFORE UPDATE OF payload ON room_messages
WHEN NEW.payload IS NOT NULL AND NEW.payload IS NOT OLD.payload
BEGIN SELECT RAISE(ABORT, 'content is only erased'); END;

CREATE TRIGGER room_message_is_kept BEFORE DELETE ON room_messages
BEGIN SELECT RAISE(ABORT, 'a message row is never deleted'); END;
