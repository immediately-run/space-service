-- user/0001_init.sql — one user's database (STORE_PORTABILITY_SPEC §5.5.2, §5.5.3).
-- A migration is never edited once merged: a change is a new file and a new entry in ../index.ts.

-- One row for each space that this user created.
CREATE TABLE created_spaces (
  space_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);

-- The answers to this user's changes, for a request that is sent again. `request` is the SHA-256 of
-- the verb and the body: an op_id belongs to one request.
CREATE TABLE replies (
  op_id TEXT PRIMARY KEY,
  request TEXT NOT NULL,
  reply TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX replies_by_age ON replies (at);
