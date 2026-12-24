-- 0003_room_limits.sql — who may comment, and what is counted against the limits (MAILBOXES_SPEC
-- R-MB-10, R-MB-39; IR-197). The counts are kept in the transaction that stores or removes a
-- message, so a send never counts messages. They count messages that are not removed, except
-- `total`; the service's own messages are never counted.

CREATE TABLE room_space (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  comments TEXT NOT NULL DEFAULT 'members' CHECK (comments IN ('members', 'writers', 'nobody')),
  messages INTEGER NOT NULL CHECK (messages >= 0),
  bytes INTEGER NOT NULL CHECK (bytes >= 0)
);

CREATE TABLE room_senders (
  sender TEXT PRIMARY KEY,
  messages INTEGER NOT NULL DEFAULT 0 CHECK (messages >= 0),
  bytes INTEGER NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  total INTEGER NOT NULL DEFAULT 0 CHECK (total >= messages),           -- removed messages included
  window_start INTEGER NOT NULL DEFAULT 0,                              -- the rate's current window
  sends INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE room_sender_messages (
  room_id TEXT NOT NULL REFERENCES rooms (id),
  sender TEXT NOT NULL,
  messages INTEGER NOT NULL CHECK (messages >= 0),
  PRIMARY KEY (room_id, sender)
);

ALTER TABLE rooms ADD COLUMN messages INTEGER NOT NULL DEFAULT 0 CHECK (messages >= 0);
-- A room counts for whoever started it while it is on its path and holds a message.
CREATE INDEX rooms_counted_for_starter ON rooms (created_by) WHERE archived = 0 AND messages > 0;

-- What is there already. Nothing could be removed before this migration.
INSERT INTO room_space (id, messages, bytes) SELECT 1, COUNT(*), COALESCE(SUM(LENGTH(CAST(payload AS BLOB))), 0) FROM room_messages;
INSERT INTO room_senders (sender, messages, bytes, total) SELECT sender, COUNT(*), SUM(LENGTH(CAST(payload AS BLOB))), COUNT(*) FROM room_messages GROUP BY sender;
INSERT INTO room_sender_messages (room_id, sender, messages) SELECT room_id, sender, COUNT(*) FROM room_messages GROUP BY room_id, sender;
UPDATE rooms SET messages = (SELECT COUNT(*) FROM room_messages WHERE room_id = rooms.id);
