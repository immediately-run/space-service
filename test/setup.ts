// setup.ts — every test starts from an empty service, on whichever host the project runs.
import { afterEach, beforeEach, vi } from 'vitest';
import { identity, reset } from '#host';
import { closeFeeds } from './lib/harness';

// The service logs its security events. A test reads them from here.
beforeEach(() => void vi.spyOn(console, 'log').mockImplementation(() => undefined));

afterEach(async () => {
  await closeFeeds();
  await identity({ mode: 'up', ended: [], version: 1 });
  await reset();
});
