-- 0004_space_kind.sql — whether a space is Private or Shared, stored (FILE_SHARING_SPEC §4; IR-71).
-- 'personal' is Private: nobody but the anchor owner is in it. The kind replaces the `ever_shared`
-- latch, which missed a space that was shared only with readers.
--
-- Every space from before this migration becomes Shared: nothing recorded a reader who was removed
-- again, so none can be shown to have been Private all along. That lets nobody in. It is also the
-- column's default, so a space whose kind somebody forgets to say is never taken for Private.
ALTER TABLE space ADD COLUMN kind TEXT NOT NULL DEFAULT 'shared' CHECK (kind IN ('personal', 'shared'));

DROP TRIGGER space_latch_is_write_once;
DROP TRIGGER members_insert_needs_latch;
DROP TRIGGER members_update_needs_latch;
ALTER TABLE space DROP COLUMN ever_shared;

CREATE TRIGGER space_stays_shared BEFORE UPDATE OF kind ON space
WHEN OLD.kind = 'shared' AND NEW.kind <> 'shared'
BEGIN SELECT RAISE(ABORT, 'a shared space stays shared'); END;

-- INSERT OR REPLACE deletes the old row without firing a delete trigger.
CREATE TRIGGER space_row_is_not_replaced BEFORE INSERT ON space
WHEN EXISTS (SELECT 1 FROM space)
BEGIN SELECT RAISE(ABORT, 'the space row is never replaced'); END;

-- An UPDATE needs no trigger: the only row it could change is the anchor owner's, which 0001 protects.
CREATE TRIGGER members_insert_needs_shared BEFORE INSERT ON members
WHEN (SELECT kind FROM space) = 'personal' AND (NEW.uid <> (SELECT owner FROM space) OR NEW.role <> 'owner')
BEGIN SELECT RAISE(ABORT, 'a private space has no member but its owner'); END;

CREATE TRIGGER room_grants_insert_needs_shared BEFORE INSERT ON room_grants
WHEN (SELECT kind FROM space) = 'personal' AND NEW.grantee <> 'member:' || (SELECT owner FROM space)
BEGIN SELECT RAISE(ABORT, 'a private space grants a room to nobody else'); END;

CREATE TRIGGER room_grants_update_needs_shared BEFORE UPDATE ON room_grants
WHEN (SELECT kind FROM space) = 'personal' AND NEW.grantee <> 'member:' || (SELECT owner FROM space)
BEGIN SELECT RAISE(ABORT, 'a private space grants a room to nobody else'); END;
