-- 0005_channels.sql — channels: rooms with a name that are about no document (THREADED_CHAT_SPEC §2;
-- IR-334). A channel is a room whose `is_comments` is 0. Comment rooms get none of what is added
-- here, so no comment ever shows up in a channel, or the reverse.
--
-- As in 0001, the core is the gate and the triggers are the second one.

ALTER TABLE rooms ADD COLUMN name TEXT CHECK ((name IS NULL) = (is_comments = 1));
-- What its creator asked for, so that asking again under the same key finds it, also after a rename.
ALTER TABLE rooms ADD COLUMN create_key TEXT CHECK ((create_key IS NULL) = (is_comments = 1));
ALTER TABLE rooms ADD COLUMN create_name TEXT CHECK ((create_name IS NULL) = (is_comments = 1));
-- `revision` moves with every change to the channel's settings. `audience` moves only when somebody
-- gains the right to read (R-TC-1). Both count for this room alone.
ALTER TABLE rooms ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE rooms ADD COLUMN audience INTEGER NOT NULL DEFAULT 1;

CREATE UNIQUE INDEX rooms_one_per_create_key ON rooms (created_by, create_key) WHERE is_comments = 0;
CREATE INDEX rooms_channels ON rooms (id) WHERE is_comments = 0;
CREATE INDEX rooms_archived_comments ON rooms (id) WHERE is_comments = 1 AND archived = 1;

-- The most a person may do, whatever they are granted. It outlives their membership (R-MB-16).
CREATE TABLE room_restricts (
  room_id TEXT NOT NULL REFERENCES rooms (id),
  uid TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('r', 'none')),
  by_anchor INTEGER NOT NULL CHECK (by_anchor IN (0, 1)),               -- then only the anchor owner changes it
  PRIMARY KEY (room_id, uid)
);

-- A person's own no to a channel. Only they set or clear it, and it has a revision of its own.
CREATE TABLE room_declines (
  room_id TEXT NOT NULL REFERENCES rooms (id),
  uid TEXT NOT NULL,
  declined INTEGER NOT NULL CHECK (declined IN (0, 1)),
  revision INTEGER NOT NULL,
  PRIMARY KEY (room_id, uid)
);

-- One person's changes to channels in the current window, apart from what they send.
ALTER TABLE room_senders ADD COLUMN change_start INTEGER NOT NULL DEFAULT 0;
ALTER TABLE room_senders ADD COLUMN changes INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER room_channel_needs_shared BEFORE INSERT ON rooms
WHEN NEW.is_comments = 0 AND (SELECT kind FROM space) <> 'shared'
BEGIN SELECT RAISE(ABORT, 'a channel needs a shared space'); END;

CREATE TRIGGER room_revisions_never_decrease BEFORE UPDATE ON rooms
WHEN NEW.revision < OLD.revision OR NEW.audience < OLD.audience
BEGIN SELECT RAISE(ABORT, 'a revision never decreases'); END;

CREATE TRIGGER room_channel_stays_archived BEFORE UPDATE OF archived ON rooms
WHEN OLD.is_comments = 0 AND OLD.archived = 1 AND NEW.archived = 0
BEGIN SELECT RAISE(ABORT, 'an archived channel stays archived'); END;

-- A grant to a person ends with their membership, so coming back brings none of it back. In a private
-- space 0004 already refuses everybody but the anchor owner.
CREATE TRIGGER room_grants_need_a_member BEFORE INSERT ON room_grants
WHEN (SELECT kind FROM space) = 'shared' AND NEW.grantee LIKE 'member:%' AND NOT EXISTS (SELECT 1 FROM members WHERE 'member:' || uid = NEW.grantee)
BEGIN SELECT RAISE(ABORT, 'only a member is granted a room'); END;

CREATE TRIGGER members_leave_no_room_grant BEFORE DELETE ON members
WHEN EXISTS (SELECT 1 FROM room_grants WHERE grantee = 'member:' || OLD.uid)
BEGIN SELECT RAISE(ABORT, 'a member who leaves keeps no room grant'); END;

CREATE TRIGGER room_restricts_spare_the_anchor BEFORE INSERT ON room_restricts
WHEN NEW.uid = (SELECT owner FROM space)
BEGIN SELECT RAISE(ABORT, 'nobody restricts the anchor owner'); END;
