// The numbered schema migrations, applied in order before a space serves. A migration is never
// edited once merged: a change is a new file and a new entry here.
import init from './0001_init.sql';
import rooms from './0002_rooms.sql';
import roomLimits from './0003_room_limits.sql';
import spaceKind from './0004_space_kind.sql';
import channels from './0005_channels.sql';
import boundaries from './0006_channel_boundaries.sql';
import moving from './0007_import.sql';
import user from './user/0001_init.sql';

export interface Migration {
  version: number;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  { version: 1, sql: init },
  { version: 2, sql: rooms },
  { version: 3, sql: roomLimits },
  { version: 4, sql: spaceKind },
  { version: 5, sql: channels },
  { version: 6, sql: boundaries },
  { version: 7, sql: moving },
];

/** The same for a user's database. */
export const USER_MIGRATIONS: Migration[] = [{ version: 1, sql: user }];
