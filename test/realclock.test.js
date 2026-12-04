// -----------------------------------------------------------------------------
// On the real clock (sped up 100 times): the reads keep their period, and a
// stopped app leaves no timer and makes no call.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { NetroApp } from '../src/app.js';
import { registerHandlers } from '../src/handlers.js';
import { NetroClient } from '../src/netro/client.js';
import { MemoryStore, emptyData } from '../src/store.js';
import { measurePeriod, realClock, spyOn } from './kit/clock.mjs';
import { CONTROLLER_KEY, fakeNetro } from './helpers/fakeNetro.js';
import { memoryLogger } from './helpers/app.js';

test('real clock: one read per interval, nothing after stop()', async (t) => {
  const clock = realClock({ speed: 100 });
  const net = fakeNetro(clock);
  const gladys = createFakeGladys({
    selector: 'netro',
    config: { controller_serial: CONTROLLER_KEY, poll_interval: 120 },
  });
  const logger = memoryLogger();
  const app = new NetroApp({
    gladys,
    logger,
    client: new NetroClient({ request: net.request }),
    store: new MemoryStore(emptyData(), clock.now),
    timers: clock.timers,
    now: clock.now,
    monotonic: clock.monotonic,
  });
  t.after(async () => {
    await app.stop();
    clock.close();
  });
  registerHandlers(gladys, app, logger);
  const spy = spyOn(app, 'readController', clock);
  await gladys.connect();
  await measurePeriod(spy, { count: 4, period: 120_000 });
  await app.stop();
  const calls = net.calls.length;
  await clock.sleep(300_000);
  assert.equal(net.calls.length, calls, 'no call after stop()');
});
