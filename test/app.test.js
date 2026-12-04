// -----------------------------------------------------------------------------
// The reads: devices, states, interval, quota, pauses, refused keys, sensor,
// /data, getConfig. The virtual clock moves only when a test says so.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyData, MemoryStore } from '../src/store.js';
import { testClock } from './kit/clock.mjs';
import {
  BASE_CONFIG,
  C,
  CONTROLLER_KEY,
  MINUTE,
  S,
  SECOND,
  SENSOR_KEY,
  START,
  Z,
  createAll,
  exposed,
  setup,
} from './helpers/app.js';
import { fakeNetro } from './helpers/fakeNetro.js';

const HOUR = 60 * MINUTE;

test('the first read offers the controller and its enabled zones, then publishes the states', async (t) => {
  const env = await setup(t);
  const { gladys, net, wait } = env;
  assert.deepEqual(
    gladys.fake.discoveredDevices.map((d) => d.external_id),
    [C(), Z(1), Z(2)],
  );
  for (const device of gladys.fake.discoveredDevices) {
    assert.ok(device.name.length <= 30);
    for (const feature of device.features) {
      assert.ok(feature.name.length <= 30, feature.name);
      assert.equal(feature.supported_options, undefined);
      if (feature.category === 'button') {
        assert.equal(feature.type, 'push');
      } else {
        assert.equal(feature.read_only, true, 'never a commandable switch or binary');
      }
    }
  }
  await createAll(gladys);
  assert.equal(net.count('info.json'), 1);
  assert.equal(net.count('moistures.json'), 1);
  assert.equal(net.count('schedules.json'), 0, 'not watering: no schedules read');
  // Created after the read: the values read just now are published.
  await wait(2 * SECOND);
  assert.equal(gladys.fake.lastState(C('watering')), 0);
  assert.equal(gladys.fake.lastState(C('standby')), 0);
  assert.equal(gladys.fake.lastState(C('status')), 'en ligne');
  assert.equal(gladys.fake.lastState(Z(1, 'moisture')), 41);
  assert.equal(gladys.fake.lastState(Z(2, 'watering')), 0);
  assert.equal(gladys.fake.lastState(Z(3, 'watering')), undefined, 'disabled zone not offered');
  assert.equal(gladys.fake.connectionStatus.connected, true);
});

test('never read sooner than the interval: scan, same config, reconnection, check, restart', async (t) => {
  const clock = testClock({ start: START });
  const store = new MemoryStore(emptyData(), clock.now);
  const env = await setup(t, { clock, store });
  const { gladys, net, wait, app } = env;
  assert.equal(net.count('info.json'), 1);
  await gladys.fake.scanRequest();
  await gladys.fake.configUpdated({ ...BASE_CONFIG });
  await app.connected(() => gladys.getConfig());
  const answer = await gladys.fake.action('check_account');
  assert.match(JSON.stringify(answer.data), /prochaine lecture d'ici \d+ s/);
  await wait(4 * MINUTE);
  assert.equal(net.count('info.json'), 1);
  await wait(1 * MINUTE + SECOND);
  assert.equal(net.count('info.json'), 2, 'one read per interval (5 min)');
  // Moistures once an hour only.
  assert.equal(net.count('moistures.json'), 1);
  await app.stop();

  // A restart one minute later reads 4 minutes later, not at once.
  await wait(MINUTE);
  const again = await setup(t, { clock, store, net });
  assert.equal(net.count('info.json'), 2);
  await again.wait(3 * MINUTE);
  assert.equal(net.count('info.json'), 2);
  await again.wait(MINUTE + SECOND);
  assert.equal(net.count('info.json'), 3);
});

test('the period of the reads is the interval (not half, not one late)', async (t) => {
  const env = await setup(t, { config: { ...BASE_CONFIG, poll_interval: 120 } });
  const { net, wait } = env;
  await wait(10 * MINUTE + SECOND);
  const at = net.calls.filter((c) => c.path === 'info.json').map((c) => c.at);
  const gaps = at.slice(1).map((v, i) => Math.round(v - at[i]));
  assert.equal(at.length, 6);
  for (const gap of gaps) {
    assert.ok(gap >= 120_000 && gap < 121_000, `gap ${gap}`);
  }
});

test('while WATERING, the zones are read from the schedules; unreadable schedules leave them unknown', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  net.water(2, clock.now() - MINUTE, 'SMART');
  const env = await setup(t, { clock, net });
  const { gladys, wait } = env;
  await createAll(gladys);
  await wait(2 * SECOND);
  assert.equal(net.count('schedules.json'), 1);
  assert.equal(gladys.fake.lastState(C('watering')), 1);
  assert.equal(gladys.fake.lastState(Z(2, 'watering')), 1);
  assert.equal(gladys.fake.lastState(Z(1, 'watering')), 0);
  // A 401 on the schedules: not a refused key, the reads go on.
  net.hooks['schedules.json'] = () => net.error(CONTROLLER_KEY, 1, 401);
  net.controller.schedules = [];
  net.water(1, clock.now(), 'SMART');
  const before = gladys.fake.states.length;
  await wait(5 * MINUTE + 2 * SECOND);
  const after = gladys.fake.states.slice(before).map((s) => s.device_feature_external_id);
  assert.ok(!after.includes(Z(1, 'watering')), 'unknown zones are not published');
  assert.equal(env.app.roles.controller.blocked, false);
  await wait(5 * MINUTE + 2 * SECOND);
  assert.equal(net.count('info.json'), 3);
});

test('a zone moisture older than two days, or a text, is never published as a value', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  net.controller.moistures = [
    { id: 1, zone: 1, date: '2026-06-10', moisture: 30 },
    { id: 2, zone: 2, date: null, moisture: '55' },
  ];
  const env = await setup(t, { clock, net });
  await createAll(env.gladys);
  await env.wait(2 * SECOND);
  assert.equal(env.gladys.fake.lastState(Z(1, 'moisture')), undefined);
  assert.equal(env.gladys.fake.lastState(Z(2, 'moisture')), undefined);
});

test('HTTP 429 pauses the reads (Retry-After kept, persisted); a restart keeps the pause', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  const store = new MemoryStore(emptyData(), clock.now);
  net.hooks['info.json'] = () => ({ status: 429, headers: { 'retry-after': '1800' }, json: {} });
  const env = await setup(t, { clock, net, store });
  assert.equal(net.count('info.json'), 1);
  assert.ok(store.data.roles.controller.pause.until > clock.now() + 29 * MINUTE);
  assert.equal(env.gladys.fake.connectionStatus.connected, false);
  assert.match(env.gladys.fake.connectionStatus.message.fr, /demandé d'attendre/);
  await env.wait(20 * MINUTE);
  assert.equal(net.count('info.json'), 1);
  await env.app.stop();
  delete net.hooks['info.json'];
  const again = await setup(t, { clock, net, store });
  await again.wait(5 * MINUTE);
  assert.equal(net.count('info.json'), 1, 'the pause holds after a restart');
  await again.wait(6 * MINUTE);
  assert.equal(net.count('info.json'), 2);
  assert.equal(store.data.roles.controller.pause, undefined);
});

test('5xx without Retry-After: a growing pause, never shorter than a minute', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  net.hooks['info.json'] = () => ({ status: 503, json: {} });
  const env = await setup(t, { clock, net, config: { ...BASE_CONFIG, poll_interval: 120 } });
  await env.wait(1.5 * MINUTE);
  assert.equal(net.count('info.json'), 1);
  await env.wait(MINUTE);
  assert.equal(net.count('info.json'), 2);
  assert.ok(env.app.roles.controller.pauseDue - clock.monotonic() >= MINUTE);
});

test('a refused key: no more reads, persisted as two 8-bit fingerprints; a new key is tried', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  const store = new MemoryStore(emptyData(), clock.now);
  const wrong = ['nt', 'C0', 'ff', 'EE', '99'].join('');
  const env = await setup(t, { clock, net, store, config: { controller_serial: wrong } });
  assert.equal(net.count('info.json'), 1);
  const refused = store.data.roles.controller.refused;
  assert.ok(Number.isInteger(refused.a) && refused.a < 256 && Number.isInteger(refused.b));
  assert.equal(env.gladys.fake.connectionStatus.connected, false);
  assert.match(env.gladys.fake.connectionStatus.message.fr, /refusé le numéro de série/);
  await env.wait(HOUR);
  assert.equal(net.count('info.json'), 1, 'never sent again alone');
  assert.ok(!exposed(env).includes(wrong), 'the key is in no log, status nor /data');
  await env.app.stop();

  // Restart with the same key: still held. Another key: tried at once.
  const again = await setup(t, { clock, net, store, config: { controller_serial: wrong } });
  await again.wait(HOUR);
  assert.equal(net.count('info.json'), 1);
  await again.gladys.fake.configUpdated({ controller_serial: CONTROLLER_KEY });
  await again.wait(SECOND);
  assert.equal(net.count('info.json'), 2);
  assert.equal(store.data.roles.controller.refused, undefined, 'removed at the first success');
});

test('a new key whose fingerprints coincide with the refused one is still tried (in-process)', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  const data = emptyData();
  data.salt = '0123456789abcdef0123456789abcdef';
  const store = new MemoryStore(data, clock.now);
  const wrong = ['nt', 'C0', 'ff', 'EE', '99'].join('');
  const env = await setup(t, { clock, net, store, config: { controller_serial: wrong } });
  const target = store.data.roles.controller.refused;
  // A key with the same two 8-bit fingerprints (bounded search).
  let twin;
  for (let i = 0; i < 400_000 && !twin; i += 1) {
    const candidate = `ntC0ffEE${i.toString(36).padStart(4, '0')}`;
    const fp = env.app.fingerprints(candidate);
    if (candidate !== wrong && fp.a === target.a && fp.b === target.b) {
      twin = candidate;
    }
  }
  assert.ok(twin, 'a coinciding key found within the bound');
  await env.gladys.fake.configUpdated({ controller_serial: twin });
  await env.wait(SECOND);
  assert.equal(net.count('info.json'), 2, 'compared with the value kept in memory');
});

test('the "Check" button tries a refused key once again; a success lifts the refusal', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  let refuse = true;
  net.hooks['info.json'] = (call) => (refuse ? net.error(call.key, 1) : undefined);
  const env = await setup(t, { clock, net });
  assert.equal(env.app.roles.controller.blocked, true);
  await env.gladys.fake.action('check_account');
  assert.equal(net.count('info.json'), 2);
  assert.equal(env.app.roles.controller.blocked, true, 'refused again: held');
  refuse = false;
  await env.gladys.fake.action('check_account');
  assert.equal(net.count('info.json'), 3);
  assert.equal(env.app.roles.controller.blocked, false);
  assert.equal(env.gladys.fake.connectionStatus.connected, true);
});

test('an unreadable answer, a 401/403 or an unknown code is never a refused key', async (t) => {
  for (const answer of [
    { status: 200, raw: '{"status":"OK"' },
    { status: 401, json: { status: 'ERROR', errors: [{ code: 1 }] } },
    { status: 403, raw: 'forbidden' },
    { status: 200, json: { status: 'ERROR', errors: [{ code: 1 }] } },
    { status: 400, json: { status: 'ERROR', errors: [{ code: 2 }] } },
  ]) {
    const clock = testClock({ start: START });
    const net = fakeNetro(clock);
    net.hooks['info.json'] = () => answer;
    const env = await setup(t, { clock, net });
    assert.equal(env.app.roles.controller.blocked, false, JSON.stringify(answer));
    assert.equal(env.store.data.roles.controller.refused, undefined);
    await env.app.stop();
  }
});

test('the daily quota: the reads stop 100 calls before the limit, code 3 pauses until the reset', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  net.remaining.set(CONTROLLER_KEY, 103);
  const env = await setup(t, { clock, net, config: { ...BASE_CONFIG, poll_interval: 120 } });
  // info + moistures: 101 left, then one more read: 100 left, then nothing.
  await env.wait(10 * MINUTE);
  assert.equal(net.count('info.json'), 2);
  assert.equal(env.app.quotaLeft('controller'), 100);
  assert.match(env.gladys.fake.connectionStatus.message.fr, /gardés pour les commandes/);

  const other = testClock({ start: START });
  const net2 = fakeNetro(other);
  net2.remaining.set(CONTROLLER_KEY, 0);
  const env2 = await setup(t, { clock: other, net: net2 });
  assert.equal(env2.app.roles.controller.quotaPause, true);
  assert.match(env2.gladys.fake.connectionStatus.message.fr, /épuisés/);
  // Reset at midnight UTC (12 h later): no read before.
  await env2.wait(11 * HOUR);
  assert.equal(net2.count('info.json'), 1);
  net2.remaining.set(CONTROLLER_KEY, 2000);
  await env2.wait(2 * HOUR);
  const after = net2.calls.filter((c) => c.path === 'info.json' && c.sent).map((c) => c.at);
  assert.ok(after.length > 2, 'read again after the reset');
  assert.ok(after[1] >= 12 * HOUR && after[1] <= 12 * HOUR + 2 * MINUTE + 1, `${after[1]}`);
});

test('the calls counted today survive a restart, and a new UTC day starts again', async (t) => {
  const clock = testClock({ start: Date.UTC(2026, 5, 15, 23, 50) });
  const net = fakeNetro(clock);
  const store = new MemoryStore(emptyData(), clock.now);
  const env = await setup(t, { clock, net, store });
  assert.deepEqual(
    { day: store.data.roles.controller.quota.day, used: store.data.roles.controller.quota.used },
    { day: '2026-06-15', used: 2 },
  );
  await env.wait(15 * MINUTE);
  assert.equal(store.data.roles.controller.quota.day, '2026-06-16');
});

test('the Whisperer sensor: a fresh sample published once, a stale one never', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  net.sample(30 * MINUTE);
  const env = await setup(t, {
    clock,
    net,
    config: { ...BASE_CONFIG, sensor_serial: SENSOR_KEY },
  });
  const { gladys, wait } = env;
  assert.ok(gladys.fake.discoveredDevices.some((d) => d.external_id === S()));
  await createAll(gladys);
  // Created after the read: the fresh values are published.
  await wait(2 * SECOND);
  assert.equal(gladys.fake.lastState(S('moisture')), 37);
  assert.equal(gladys.fake.lastState(S('temperature')), 18.4);
  assert.equal(gladys.fake.lastState(S('light')), 12_500);
  const count = gladys.fake.states.filter(
    (s) => s.device_feature_external_id === S('moisture'),
  ).length;
  await wait(31 * MINUTE);
  assert.equal(net.count('sensor_data.json'), 2, 'every 30 min');
  assert.equal(
    gladys.fake.states.filter((s) => s.device_feature_external_id === S('moisture')).length,
    count,
    'the same sample is never published twice',
  );
  // A sample three hours old: not published.
  net.sensor.samples = [];
  net.sample(3 * HOUR, { moisture: 12 });
  await env.app.stop();
  const fresh = await setup(t, {
    clock,
    net,
    config: { ...BASE_CONFIG, sensor_serial: SENSOR_KEY },
    devices: gladys.fake.discoveredDevices,
  });
  await fresh.wait(31 * MINUTE);
  assert.equal(fresh.gladys.fake.lastState(S('moisture')), undefined);
  assert.match(fresh.gladys.fake.connectionStatus.message.fr, /aucune mesure des deux dernières/);
});

test('a controller serial typed as the sensor (or the reverse) is said, never read in a loop', async (t) => {
  const env = await setup(t, {
    config: { controller_serial: SENSOR_KEY, sensor_serial: CONTROLLER_KEY },
  });
  assert.match(env.gladys.fake.connectionStatus.message.fr, /celui d'une sonde/);
  await env.wait(30 * MINUTE);
  assert.equal(env.net.count('info.json'), 2, 'once each, then an hour later at most');
});

test('getConfig() failing in `connected`: tried again with spacing, the status said, then read', async (t) => {
  const env = await setup(t);
  const { gladys, app, wait } = env;
  let fail = 2;
  let calls = 0;
  const getConfig = async () => {
    calls += 1;
    if (fail > 0) {
      fail -= 1;
      throw new Error('HTTP 500');
    }
    return { ...BASE_CONFIG, poll_interval: 600 };
  };
  await app.connected(getConfig);
  assert.match(gladys.fake.connectionStatus.message.fr, /configuration n'a pas pu être lue/);
  await wait(4 * SECOND);
  assert.equal(calls, 1);
  await wait(2 * SECOND);
  assert.equal(calls, 2);
  await wait(15 * SECOND);
  assert.equal(calls, 3);
  assert.equal(app.config.pollInterval, 600);
  assert.equal(gladys.fake.connectionStatus.connected, true);
});

test('/data unreadable: never written over, read again every 10 s; starting refused meanwhile', async (t) => {
  const clock = testClock({ start: START });
  const store = new MemoryStore(emptyData(), clock.now);
  store.data.roles.controller.lastTry = clock.now() - MINUTE;
  store.failLoad = true;
  const env = await setup(t, {
    clock,
    store,
    config: { ...BASE_CONFIG, allow_start: true },
  });
  assert.equal(store.saves, 0);
  assert.match(env.gladys.fake.connectionStatus.message.fr, /\/data\) ne peut pas être lu/);
  await env.wait(10 * SECOND);
  assert.equal(store.loads, 2, 'one read every 10 s');
  store.failLoad = false;
  await env.wait(11 * SECOND);
  assert.equal(env.app.storeOk, true);
  assert.ok(store.saves > 0);
});

test('a slow /data load never holds the start; it counts as unreadable', async (t) => {
  const clock = testClock({ start: START });
  const store = new MemoryStore(emptyData(), clock.now);
  let release;
  store.load = () => new Promise((resolve) => (release = resolve));
  const net = fakeNetro(clock);
  const env = await setup(t, { clock, store, net, connect: false });
  const connecting = env.gladys.connect();
  await env.wait(3 * SECOND);
  await connecting;
  assert.equal(env.app.storeOk, false);
  assert.equal(net.count('info.json'), 1, 'read anyway');
  release({ data: emptyData() });
});

test('the serial number never reaches a log, a status, /data or the devices', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  net.sample(10 * MINUTE);
  net.hooks['moistures.json'] = () => ({ status: 500, raw: `boom ${CONTROLLER_KEY}` });
  const env = await setup(t, {
    clock,
    net,
    config: { ...BASE_CONFIG, sensor_serial: SENSOR_KEY },
  });
  await env.wait(HOUR);
  const text = exposed(env);
  assert.ok(!text.includes(CONTROLLER_KEY));
  assert.ok(!text.includes(SENSOR_KEY));
});

test('a reconnection publishes nothing stale: values come back with the next read only', async (t) => {
  const env = await setup(t);
  await createAll(env.gladys);
  await env.wait(2 * SECOND);
  const before = env.gladys.fake.states.length;
  await env.app.connected(() => env.gladys.getConfig());
  await env.wait(2 * SECOND);
  assert.equal(env.gladys.fake.states.length, before);
  await env.wait(5 * MINUTE);
  assert.ok(env.gladys.fake.states.length > before);
});

test('our own count stops the reads even when Netro gives no remaining calls', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  const data = emptyData();
  data.roles.controller.quota = { day: '2026-06-15', used: 1899 };
  const store = new MemoryStore(data, clock.now);
  const env = await setup(t, { clock, net, store, config: { ...BASE_CONFIG, poll_interval: 120 } });
  assert.equal(net.count('info.json'), 1);
  await env.wait(30 * MINUTE);
  assert.equal(net.count('info.json'), 1, 'reserve reached by our count');
});

test('calls spent without a readable meta: paused until the next UTC midnight', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  let spent = true;
  net.hooks['info.json'] = () =>
    spent ? { status: 400, json: { status: 'ERROR', errors: [{ code: 3 }] } } : undefined;
  const env = await setup(t, { clock, net });
  await env.wait(11 * HOUR);
  assert.equal(net.count('info.json'), 1);
  spent = false;
  await env.wait(HOUR + 5 * MINUTE);
  assert.ok(net.count('info.json') >= 2);
});

test('a sensor sample already published is never pushed again', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  net.sample(10 * MINUTE);
  const env = await setup(t, { clock, net, config: { ...BASE_CONFIG, sensor_serial: SENSOR_KEY } });
  const first = env.app.lastValues.get(S('moisture')).at;
  await env.wait(61 * MINUTE);
  assert.equal(net.count('sensor_data.json'), 3);
  assert.equal(env.app.lastValues.get(S('moisture')).at, first);
});

test('a device created after its values went stale gets nothing republished', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  const env = await setup(t, { clock, net });
  net.hooks['info.json'] = () => ({ status: 503, json: {} });
  await env.wait(6 * MINUTE);
  await createAll(env.gladys);
  await env.wait(2 * SECOND);
  assert.equal(env.gladys.fake.states.length, 0);
});
