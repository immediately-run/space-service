-- 0007_import.sql — a space that moves here from another store (STORE_PORTABILITY_SPEC §5.5.3; IR-69).
--
-- `importing` is sealed: only the importer reaches the space. `aborting` is the same on its way out,
-- and nothing leads from there but the deletion of the whole database. `deleted` says whether an
-- active space is a tombstone, and what an imported one becomes when it is activated.
ALTER TABLE space ADD COLUMN state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('importing', 'aborting', 'active'));
-- The try at the move that this space holds, for good. Null for a space that was made here.
ALTER TABLE space ADD COLUMN import_id TEXT CHECK (state = 'active' OR import_id IS NOT NULL);
-- Until the old copy is known to be closed, the members and the tombstone stay as they were moved.
ALTER TABLE space ADD COLUMN frozen INTEGER NOT NULL DEFAULT 0 CHECK (frozen IN (0, 1));

-- The blobs that this space is answerable for. One that wasn't stored whole has no hash and no size.
CREATE TABLE blobs (
  key TEXT PRIMARY KEY NOT NULL,
  sha256 TEXT,
  size INTEGER,
  unused_since INTEGER                                                  -- null while a file uses it
);

CREATE TRIGGER space_state_never_goes_back BEFORE UPDATE OF state ON space
WHEN NEW.state <> OLD.state AND OLD.state <> 'importing'
BEGIN SELECT RAISE(ABORT, 'only an import becomes something else'); END;

CREATE TRIGGER space_keeps_its_import BEFORE UPDATE OF import_id ON space
WHEN NEW.import_id IS NOT OLD.import_id
BEGIN SELECT RAISE(ABORT, 'a space holds one try at its move'); END;

CREATE TRIGGER space_is_frozen_once BEFORE UPDATE OF frozen ON space
WHEN NEW.frozen > OLD.frozen
BEGIN SELECT RAISE(ABORT, 'only an import freezes a space'); END;

CREATE TRIGGER space_frozen_keeps_its_tombstone BEFORE UPDATE OF deleted ON space
WHEN OLD.frozen = 1 AND NEW.deleted <> OLD.deleted
BEGIN SELECT RAISE(ABORT, 'the move is not finished'); END;

CREATE TRIGGER members_frozen_insert BEFORE INSERT ON members
WHEN EXISTS (SELECT 1 FROM space WHERE state = 'active' AND frozen = 1)
BEGIN SELECT RAISE(ABORT, 'the move is not finished'); END;

CREATE TRIGGER members_frozen_update BEFORE UPDATE ON members
WHEN EXISTS (SELECT 1 FROM space WHERE state = 'active' AND frozen = 1)
BEGIN SELECT RAISE(ABORT, 'the move is not finished'); END;

CREATE TRIGGER members_frozen_delete BEFORE DELETE ON members
WHEN EXISTS (SELECT 1 FROM space WHERE state = 'active' AND frozen = 1)
BEGIN SELECT RAISE(ABORT, 'the move is not finished'); END;
