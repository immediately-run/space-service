-- 0002_rooms.sql — rooms and their messages (MAILBOXES_SPEC §4, §5; IR-196). A room is not a file:
-- it takes no `seq` and writes no change-log row, so nobody learns of a room's activity from a
-- number they can see.
--
-- As in 0001, the core is the gate and the triggers are the second one.

CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  -- The document the room is about. An archived room keeps its last one, for whoever puts it back;
  -- it is no longer found by it.
  subject TEXT NOT NULL,
  is_comments INTEGER NOT NULL CHECK (is_comments IN (0, 1)),           -- set only by the service
  created_by TEXT NOT NULL,                                             -- for limits; gives no rights
  head INTEGER NOT NULL DEFAULT 0 CHECK (head >= 0),                    -- the last message's position
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))        -- kept, read-only, off its path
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
-- form numbered `form`; it is null once the message is removed. `retry_key` is null on the
-- service's own messages.
CREATE TABLE room_messages (
  room_id TEXT NOT NULL REFERENCES rooms (id),
  position INTEGER NOT NULL CHECK (position > 0),
  id TEXT NOT NULL,
  sender TEXT NOT NULL,
  ts INTEGER NOT NULL,
  retry_key TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('message', 'removed')),
  form INTEGER NOT NULL,
  payload TEXT,
  removed INTEGER NOT NULL DEFAULT 0 CHECK (removed IN (0, 1)),
  PRIMARY KEY (room_id, position),
  UNIQUE (sender, retry_key),
  CHECK ((removed = 1) = (payload IS NULL)),
  CHECK ((kind = 'message') = (retry_key IS NOT NULL)),
  CHECK (kind = 'message' OR removed = 0)
);

CREATE TRIGGER room_positions_have_no_gap BEFORE INSERT ON room_messages
WHEN NEW.position <> (SELECT head FROM rooms WHERE id = NEW.room_id) + 1
BEGIN SELECT RAISE(ABORT, 'a message takes the next position'); END;

CREATE TRIGGER room_head_never_decreases BEFORE UPDATE OF head ON rooms
WHEN NEW.head < OLD.head
BEGIN SELECT RAISE(ABORT, 'head never decreases'); END;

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
