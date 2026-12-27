-- 0007_threads.sql — threads in channels (THREADED_CHAT_SPEC §3, R-TC-4; IR-335). A message that
-- answers nothing is the root of its own thread; a reply takes the root of what it answers. The
-- order of the room stays one count of positions. Comments and the service's own messages are in no
-- thread, and nothing here reads or changes them.
--
-- As in 0001, the core is the gate and the triggers are the second one.

-- The position of the thread's root: a root's own.
ALTER TABLE room_messages ADD COLUMN thread_root INTEGER;
-- The message that an event is about. No message has one until there are events (IR-338).
ALTER TABLE room_messages ADD COLUMN target_position INTEGER;
-- On a root: its replies that are not removed.
ALTER TABLE room_messages ADD COLUMN replies INTEGER NOT NULL DEFAULT 0 CHECK (replies >= 0 AND (replies = 0 OR thread_root IS position));

-- Whatever is in a channel so far answers nothing: the service refused a parent.
UPDATE room_messages SET thread_root = position WHERE kind = 'message' AND room_id IN (SELECT id FROM rooms WHERE is_comments = 0);

-- One person's replies in one thread. The latest `last_reply` is the thread's own last reply.
CREATE TABLE room_thread_senders (
  room_id TEXT NOT NULL REFERENCES rooms (id),
  root INTEGER NOT NULL,
  sender TEXT NOT NULL,
  replies INTEGER NOT NULL CHECK (replies >= 0),                        -- not removed
  last_reply INTEGER,                                                   -- the last of those
  PRIMARY KEY (room_id, root, sender),
  CHECK ((replies = 0) = (last_reply IS NULL))
);
CREATE INDEX room_thread_senders_latest ON room_thread_senders (room_id, root, last_reply) WHERE last_reply IS NOT NULL;

CREATE INDEX room_messages_roots ON room_messages (room_id, position) WHERE thread_root = position;
CREATE INDEX room_messages_threads ON room_messages (room_id, thread_root, position) WHERE kind = 'message' AND thread_root IS NOT NULL;
-- A person's reply before the one that is removed, however many others were removed since.
CREATE INDEX room_messages_thread_senders ON room_messages (room_id, thread_root, sender, position) WHERE kind = 'message' AND removed = 0 AND thread_root <> position;

CREATE TRIGGER room_thread_is_the_channels BEFORE INSERT ON room_messages
WHEN NEW.kind = 'message' AND (NEW.thread_root IS NULL) <> (SELECT is_comments FROM rooms WHERE id = NEW.room_id)
BEGIN SELECT RAISE(ABORT, 'a message is in a thread in a channel, and only there'); END;

CREATE TRIGGER room_thread_has_a_root BEFORE INSERT ON room_messages
WHEN (NEW.thread_root <> NEW.position AND NOT EXISTS (SELECT 1 FROM room_messages WHERE room_id = NEW.room_id AND position = NEW.thread_root AND thread_root = position))
  OR (NEW.thread_root = NEW.position AND NEW.kind <> 'message')
BEGIN SELECT RAISE(ABORT, 'a thread starts at a message of its room'); END;

CREATE TRIGGER room_message_keeps_its_thread BEFORE UPDATE ON room_messages
WHEN NEW.thread_root IS NOT OLD.thread_root OR NEW.target_position IS NOT OLD.target_position
BEGIN SELECT RAISE(ABORT, 'a message stays in its thread'); END;
