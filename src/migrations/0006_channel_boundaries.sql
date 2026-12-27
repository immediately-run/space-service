-- Existing spaces predate contact and proposal provisioning. Only trusted provisioning or
-- restore may add a purpose mark. Joining, converting or accepting never clears one (R-TC-1).
ALTER TABLE space ADD COLUMN purpose TEXT NOT NULL DEFAULT 'ordinary'
  CHECK (purpose IN ('ordinary', 'contact', 'proposal'));

CREATE TRIGGER space_keeps_purpose BEFORE UPDATE OF purpose ON space
WHEN OLD.purpose <> 'ordinary' AND NEW.purpose <> OLD.purpose
BEGIN SELECT RAISE(ABORT, 'a purpose mark is permanent'); END;

CREATE TRIGGER channel_needs_ordinary_space BEFORE INSERT ON rooms
WHEN NEW.is_comments = 0 AND NOT EXISTS (SELECT 1 FROM space WHERE purpose = 'ordinary')
BEGIN SELECT RAISE(ABORT, 'a channel needs an ordinary space'); END;

-- Creation attempts, including retries, cannot exhaust the rate for comments or receipts.
ALTER TABLE room_senders ADD COLUMN create_start INTEGER NOT NULL DEFAULT 0;
ALTER TABLE room_senders ADD COLUMN creates INTEGER NOT NULL DEFAULT 0;
