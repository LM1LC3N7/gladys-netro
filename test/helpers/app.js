// -----------------------------------------------------------------------------
// NetroApp with the SDK's fake Gladys, the exact handlers of the container
// (src/handlers.js), the fake Netro API behind the client's `request`, a memory
// store and the virtual clock of the test kit (nothing fires by itself:
// `wait(ms)` moves the time on).
// -----------------------------------------------------------------------------

import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { NetroApp } from '../../src/app.js';
import { registerHandlers } from '../../src/handlers.js';
import { NetroClient } from '../../src/netro/client.js';
import { MemoryStore, emptyData } from '../../src/store.js';
import { settle, testClock } from '../kit/clock.mjs';
import { CONTROLLER_KEY, SENSOR_KEY, fakeNetro } from './fakeNetro.js';

export const SELECTOR = 'netro';
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const START = Date.UTC(2026, 5, 15, 12, 0, 0);

export const C = (key) => `ext:${SELECTOR}:netro:controller${key ? `:${key}` : ''}`;
export const Z = (ith, key) => `ext:${SELECTOR}:netro-zone:${ith}${key ? `:${key}` : ''}`;
export const S = (key) => `ext:${SELECTOR}:netro-sensor:sensor${key ? `:${key}` : ''}`;

export const BASE_CONFIG = { controller_serial: CONTROLLER_KEY };

export function memoryLogger() {
  const lines = [];
  const log =
    (level) =>
    (...args) =>
      lines.push(`${level} ${args.map((a) => a?.message ?? String(a)).join(' ')}`);
  return { lines, debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
}

export async function setup(
  t,
  { config = BASE_CONFIG, store, devices = [], clock, net, connect = true } = {},
) {
  clock ??= testClock({ start: START });
  net ??= fakeNetro(clock);
  store ??= new MemoryStore(emptyData(), clock.now);
  const gladys = createFakeGladys({ selector: SELECTOR, config, devices });
  const logger = memoryLogger();
  const app = new NetroApp({
    gladys,
    logger,
    client: new NetroClient({ request: net.request }),
    store,
    timers: clock.timers,
    now: clock.now,
    monotonic: clock.monotonic,
  });
  registerHandlers(gladys, app, logger);
  t.after(() => app.stop());
  // The app runs its pending work before the time moves; short waits move in
  // steps of 50 ms, so a command never sees the time jump past its deadline.
  const wait = async (ms = 0) => {
    await settle(5);
    if (ms > 60_000) {
      await clock.advance(ms);
      return;
    }
    for (let left = ms; left > 0; left -= 50) {
      await clock.advance(Math.min(50, left));
      await settle(3);
    }
    await clock.advance(0);
  };
  if (connect) {
    await gladys.connect();
    await wait(0);
  }
  return { gladys, app, net, clock, store, logger, wait, config };
}

/** The user creates every discovered device. */
export async function createAll(gladys) {
  for (const device of gladys.fake.discoveredDevices) {
    await gladys.fake.deviceCreated(device);
  }
}

/** Presses a button while the clock moves; resolves the ack. */
export async function press(env, featureId, { advance = 6 * SECOND, value = 1 } = {}) {
  const { gladys, wait } = env;
  const device = [...gladys.fake.discoveredDevices, ...gladys.fake.devices].find((d) =>
    d.features.some((f) => f.external_id === featureId),
  );
  const feature = device?.features.find((f) => f.external_id === featureId) ?? {
    external_id: featureId,
  };
  const pending = gladys.fake.setValue(
    device ?? { external_id: 'x', features: [] },
    feature,
    value,
  );
  await wait(advance);
  return pending;
}

/** Everything the integration wrote out: logs, statuses, /data. */
export function exposed({ logger, gladys, store }) {
  return [
    ...logger.lines,
    JSON.stringify(gladys.fake.connectionStatuses),
    JSON.stringify(store.data),
    JSON.stringify(gladys.fake.discoveredDevices),
  ].join('\n');
}

export { CONTROLLER_KEY, SENSOR_KEY };
