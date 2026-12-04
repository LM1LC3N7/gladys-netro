// -----------------------------------------------------------------------------
// A fake Netro Public API behind the `request` of NetroClient (src/netro/http.js
// replaced), shaped after the manual of 2021-03-03: the envelope, the meta and
// its quota (2,000 a day per key), the error codes, a controller and a
// Whisperer sensor. Every call is logged; hooks make a call slow, fail or
// answer something else. Timers come from the test clock: nothing runs alone.
// The serial numbers are built at run time (no real-looking key in the code).
// -----------------------------------------------------------------------------

import { NetroError } from '../../src/netro/errors.js';

export const CONTROLLER_KEY = ['nt', 'C0', 'ff', 'EE', '01'].join('');
export const SENSOR_KEY = ['nt', 'S0', 'aa', 'BB', '02'].join('');

const iso = (ms) => new Date(ms).toISOString().slice(0, 19);
const date = (ms) => new Date(ms).toISOString().slice(0, 10);

export function fakeNetro(clock) {
  const net = {
    clock,
    calls: [],
    /** path -> (call) => answer | undefined; an answer overrides the default one. */
    hooks: {},
    /** ms before the connection is up (nothing sent before). */
    connectMs: 0,
    /** ms between the request sent and the answer. */
    latencyMs: 0,
    remaining: new Map(),
    controller: {
      name: 'Backyard',
      serial: CONTROLLER_KEY,
      status: 'ONLINE',
      zones: [
        { name: 'Lawn', ith: 1, enabled: true, smart: 'SMART' },
        { name: 'Roses', ith: 2, enabled: true, smart: 'ASSISTANT' },
        { name: 'Unused', ith: 3, enabled: false, smart: 'TIMER' },
      ],
      schedules: [],
      moistures: [
        { id: 1, zone: 1, date: null, moisture: 41 },
        { id: 2, zone: 2, date: null, moisture: 58 },
      ],
    },
    sensor: {
      name: 'Front bed',
      serial: SENSOR_KEY,
      status: 'ONLINE',
      samples: [],
    },
  };

  net.meta = (key) => {
    const now = clock.now();
    const valid = key === CONTROLLER_KEY || key === SENSOR_KEY;
    return {
      time: iso(now),
      tid: 'tid',
      version: '1.0',
      token_limit: valid ? 2000 : 0,
      token_remaining: valid ? (net.remaining.get(key) ?? 2000) : 0,
      last_active: iso(now),
      token_reset: `${date(now + 86_400_000)}T00:00:00`,
    };
  };
  net.ok = (key, data) => ({ status: 200, json: { status: 'OK', meta: net.meta(key), data } });
  net.error = (key, code, status = 400) => ({
    status,
    json: { status: 'ERROR', meta: net.meta(key), errors: [{ code, message: 'x', params: {} }] },
  });

  /** Starts zone `ith` watering now (a schedule EXECUTING since `startMs`). */
  net.water = (ith, startMs = clock.now(), source = 'MANUAL') => {
    net.controller.schedules.push({
      id: net.controller.schedules.length + 1,
      zone: ith,
      start_time: iso(startMs),
      end_time: iso(startMs + 600_000),
      local_date: date(startMs),
      local_start_time: '08:00:00',
      local_end_time: '08:10:00',
      source,
      status: 'EXECUTING',
    });
    net.controller.status = 'WATERING';
  };

  net.handle = (call) => {
    const { path, key, body } = call;
    const hook = net.hooks[path]?.(call);
    if (hook !== undefined) {
      return hook;
    }
    if (key !== CONTROLLER_KEY && key !== SENSOR_KEY) {
      return net.error(key, 1);
    }
    const left = net.remaining.get(key) ?? 2000;
    if (left <= 0) {
      return net.error(key, 3);
    }
    net.remaining.set(key, left - 1);
    const isController = key === CONTROLLER_KEY;
    const c = net.controller;
    switch (path) {
      case 'info.json':
        return net.ok(
          key,
          isController
            ? {
                device: {
                  name: c.name,
                  serial: c.serial,
                  status: c.status,
                  version: '1.0',
                  sw_version: '1.1.1',
                  zone_num: c.zones.length,
                  zones: c.zones,
                },
              }
            : { sensor: { name: net.sensor.name, serial: net.sensor.serial, status: 'ONLINE' } },
        );
      case 'schedules.json':
        return isController ? net.ok(key, { schedules: c.schedules }) : net.error(key, 4);
      case 'moistures.json':
        return isController
          ? net.ok(key, {
              moistures: c.moistures.map((m) => ({ ...m, date: m.date ?? date(clock.now()) })),
            })
          : net.error(key, 4);
      case 'sensor_data.json':
        return isController ? net.error(key, 4) : net.ok(key, { sensor_data: net.sensor.samples });
      case 'water.json': {
        if (!isController) return net.error(key, 4);
        const duration = body.duration;
        if (!Number.isInteger(duration) || duration < 1) return net.error(key, 6);
        for (const ith of body.zones ?? []) net.water(ith);
        return net.ok(key, { schedules: [] });
      }
      case 'stop_water.json':
        if (!isController) return net.error(key, 4);
        c.schedules = c.schedules.filter((s) => s.status !== 'EXECUTING');
        c.status = 'ONLINE';
        return net.ok(key, {});
      default:
        return { status: 404, json: { status: 'ERROR', errors: [] } };
    }
  };

  const wait = (ms, signal) =>
    new Promise((resolve, reject) => {
      if (ms <= 0) return resolve();
      const h = clock.timers.setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => {
        clock.timers.clearTimeout(h);
        reject(new NetroError('cancelled'));
      });
    });

  /** The `request` of NetroClient. */
  net.request = async ({ method, url, body, timeout, sendWithin, beforeSend, signal }) => {
    const path = url.pathname.split('/').pop();
    const json = body ? JSON.parse(body.toString('utf8')) : undefined;
    const key = method === 'GET' ? url.searchParams.get('key') : json?.key;
    const call = {
      method,
      path,
      key,
      query: Object.fromEntries(url.searchParams),
      body: json,
      at: clock.monotonic(),
      sent: false,
    };
    net.calls.push(call);
    const connectMs = typeof net.connectMs === 'function' ? net.connectMs(call) : net.connectMs;
    if (sendWithin !== undefined && connectMs > sendWithin) {
      await wait(sendWithin);
      throw new NetroError('late');
    }
    if (connectMs > timeout) {
      await wait(timeout);
      throw new NetroError('timeout');
    }
    if (signal?.aborted) throw new NetroError('cancelled');
    await wait(connectMs, signal);
    if (beforeSend) {
      try {
        beforeSend();
      } catch (err) {
        err.beforeSend = true;
        err.sent = false;
        throw err;
      }
    }
    call.sent = true;
    const latency = typeof net.latencyMs === 'function' ? net.latencyMs(call) : net.latencyMs;
    const answer = net.handle(call);
    if (answer === 'unreachable') throw new NetroError('unreachable', { sent: true });
    if (latency + connectMs > timeout || answer === 'timeout') {
      await wait(Math.max(0, timeout - connectMs));
      throw new NetroError('timeout', { sent: true });
    }
    await wait(latency);
    return {
      status: answer.status,
      headers: answer.headers ?? {},
      body: Buffer.from(answer.raw ?? JSON.stringify(answer.json)),
    };
  };

  net.count = (path) => net.calls.filter((c) => c.path === path && c.sent).length;
  net.sample = (msAgo, values = {}) => {
    const time = clock.now() - msAgo;
    net.sensor.samples.push({
      id: net.sensor.samples.length + 1,
      time: iso(time),
      local_date: date(time),
      local_time: '08:00:00',
      moisture: 37,
      sunlight: 12.5,
      celsius: 18.4,
      fahrenheit: 65.1,
      ...values,
    });
  };
  return net;
}
