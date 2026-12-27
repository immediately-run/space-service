-- 0008_events.sql — edits and reactions in channels (THREADED_CHAT_SPEC §3, R-TC-5; IR-338). Each is
-- a message of its own in the room's log, with its own mark, that is about an ordinary message:
-- `target_position` (0007) is that message, `thread_root` its thread. An original's row still never
-- changes. What its events make of it is kept beside it, so that a page of messages reads no log.
--
-- As in 0001, the core is the gate and the triggers are the second one.

-- On an ordinary message: the position of its last edit, whose text is the current one.
ALTER TABLE room_messages ADD COLUMN revision INTEGER;

-- The reactions that are set now. One that is taken back has no row.
CREATE TABLE room_reactions (
  room_id TEXT NOT NULL REFERENCES rooms (id),
  target INTEGER NOT NULL,
  name TEXT NOT NULL,                                                   -- REACTIONS in protocol.ts
  sender TEXT NOT NULL,
  PRIMARY KEY (room_id, target, name, sender)
);

CREATE INDEX room_messages_events ON room_messages (room_id, target_position, position) WHERE target_position IS NOT NULL;

CREATE TRIGGER room_event_is_about_a_message BEFORE INSERT ON room_messages
WHEN (NEW.kind IN ('edit', 'reaction')) <> (NEW.target_position IS NOT NULL)
  OR (NEW.target_position IS NOT NULL AND (NEW.retry_key IS NULL OR NOT EXISTS (
    SELECT 1 FROM room_messages t WHERE t.room_id = NEW.room_id AND t.position = NEW.target_position
      AND t.kind = 'message' AND t.removed = 0 AND t.thread_root = NEW.thread_root AND (NEW.kind <> 'edit' OR t.sender = NEW.sender))))
BEGIN SELECT RAISE(ABORT, 'an event is about a message that is there, and an edit is its sender''s'); END;

CREATE TRIGGER room_revision_is_the_last_edit BEFORE UPDATE OF revision ON room_messages
WHEN NEW.revision IS NOT OLD.revision AND (NEW.revision IS NULL OR NEW.revision <= COALESCE(OLD.revision, OLD.position)
  OR NOT EXISTS (SELECT 1 FROM room_messages e WHERE e.room_id = OLD.room_id AND e.position = NEW.revision AND e.target_position = OLD.position AND e.kind = 'edit' AND e.removed = 0))
BEGIN SELECT RAISE(ABORT, 'a message goes to a later edit of its own'); END;

CREATE TRIGGER room_reaction_is_to_a_message BEFORE INSERT ON room_reactions
WHEN NOT EXISTS (SELECT 1 FROM room_messages WHERE room_id = NEW.room_id AND position = NEW.target AND kind = 'message' AND removed = 0 AND thread_root IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'a reaction is to a message that is there'); END;

-- Whatever removes a message, the text of its edits and its reactions go with it. The core has done
-- so before, and has counted them; a version from before this one has not.
CREATE TRIGGER room_events_go_with_their_message AFTER UPDATE OF removed ON room_messages
WHEN NEW.removed = 1 AND NEW.kind = 'message' AND NEW.thread_root IS NOT NULL
BEGIN
  UPDATE room_messages SET payload = NULL, removed = 1 WHERE room_id = NEW.room_id AND target_position = NEW.position AND removed = 0;
  DELETE FROM room_reactions WHERE room_id = NEW.room_id AND target = NEW.position;
END;
