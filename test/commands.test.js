// -----------------------------------------------------------------------------
// The commands: starting a zone (sensitive, off by default, bounded) and
// stopping (never held), with the guards, the deadlines and the resends.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, emptyData } from '../src/store.js';
import { testClock } from './kit/clock.mjs';
import {
  BASE_CONFIG,
  C,
  CONTROLLER_KEY,
  MINUTE,
  SECOND,
  START,
  Z,
  createAll,
  press,
  setup,
} from './helpers/app.js';
import { fakeNetro } from './helpers/fakeNetro.js';

const ALLOW = { ...BASE_CONFIG, allow_start: true };
const sent = (net, path) => net.calls.filter((c) => c.path === path && c.sent);

async function ready(t, options = {}) {
  const env = await setup(t, options);
  await createAll(env.gladys);
  await env.wait(2 * SECOND);
  return env;
}

test('starting is refused by default: nothing read, nothing sent', async (t) => {
  const env = await ready(t);
  const reads = env.net.calls.length;
  const ack = await press(env, Z(1, 'start'));
  assert.equal(ack.success, false);
  assert.match(ack.error, /pas autorisé/);
  assert.equal(env.net.calls.length, reads);
});

test('a start: decided on a fresh read, the guard on disk before the first byte, bounded length', async (t) => {
  const env = await ready(t, { config: ALLOW });
  const { net, store, gladys } = env;
  let guardSeen;
  net.hooks['water.json'] = () => {
    guardSeen = store.data.start;
  };
  const infos = net.count('info.json');
  const ack = await press(env, Z(1, 'start'));
  assert.equal(ack.success, true, ack.error);
  assert.equal(net.count('info.json'), infos + 1, 'a read just before');
  const [water] = sent(net, 'water.json');
  assert.deepEqual(water.body.zones, [1]);
  assert.equal(water.body.duration, 10);
  assert.equal(guardSeen.zone, 1);
  // The follow-up read sees the zone watering: the guard is lifted.
  await env.wait(15 * SECOND);
  assert.equal(gladys.fake.lastState(Z(1, 'watering')), 1);
  assert.equal(store.data.start, undefined);
});

test('the watering length is bounded to 1..60 minutes, whatever the configuration holds', async (t) => {
  for (const [typed, expected] of [
    [500, 60],
    [0, 1],
    ['abc', 10],
    [7.6, 8],
  ]) {
    const env = await ready(t, { config: { ...ALLOW, watering_minutes: typed } });
    await press(env, Z(2, 'start'));
    assert.equal(sent(env.net, 'water.json')[0].body.duration, expected, String(typed));
    await env.app.stop();
  }
});

test('a start is refused unsent: standby, offline, disabled or unknown zone, wrong value', async (t) => {
  const env = await ready(t, { config: ALLOW });
  const { net } = env;
  net.controller.status = 'STANDBY';
  let ack = await press(env, Z(1, 'start'));
  assert.match(ack.error, /est en veille/);
  net.controller.status = 'OFFLINE';
  ack = await press(env, Z(1, 'start'));
  assert.match(ack.error, /hors ligne/);
  net.controller.status = 'ONLINE';
  ack = await press(env, Z(3, 'start'));
  assert.match(ack.error, /pas une zone active/);
  net.controller.zones[1].enabled = false;
  ack = await press(env, Z(2, 'start'));
  assert.match(ack.error, /pas une zone active/);
  ack = await press(env, Z(1, 'start'), { value: 0 });
  assert.match(ack.error, /Valeur inattendue/);
  assert.equal(sent(net, 'water.json').length, 0);
});

test('a start whose guard cannot be saved, or saved too late, sends nothing', async (t) => {
  const env = await ready(t, { config: ALLOW });
  env.store.failSave = true;
  let ack = await press(env, Z(1, 'start'));
  assert.match(ack.error, /\(\/data\) ne peut pas/);
  env.store.failSave = false;
  let release;
  env.store.saveGate = new Promise((resolve) => (release = resolve));
  ack = await press(env, Z(1, 'start'));
  assert.equal(ack.success, false);
  release();
  await env.wait(SECOND);
  assert.equal(sent(env.net, 'water.json').length, 0);
  assert.equal(env.store.data.start, undefined, 'the guard is lifted: nothing left');
});

test('the option turned off while the start waits for its connection: nothing sent', async (t) => {
  const env = await ready(t, { config: ALLOW });
  env.net.connectMs = (call) => (call.path === 'water.json' ? 1500 : 0);
  const pending = env.gladys.fake.setValue(
    env.gladys.fake.devices.find((d) => d.external_id === Z(1)),
    { external_id: Z(1, 'start') },
    1,
  );
  await env.wait(500);
  await env.gladys.fake.configUpdated({ ...BASE_CONFIG, allow_start: false });
  await env.wait(3 * SECOND);
  const ack = await pending;
  assert.equal(ack.success, false);
  assert.equal(sent(env.net, 'water.json').length, 0);
});

test('a second start before the first is seen watering is refused; a 500 is "sent, without confirmation"', async (t) => {
  const env = await ready(t, { config: ALLOW });
  env.net.hooks['water.json'] = () => ({ status: 500, json: {} });
  let ack = await press(env, Z(1, 'start'));
  assert.match(ack.error, /envoyée, sans confirmation/);
  assert.ok(env.store.data.start, 'may have left: the guard stays');
  delete env.net.hooks['water.json'];
  ack = await press(env, Z(2, 'start'));
  assert.match(ack.error, /vient d'être démarrée|demandé d'attendre/);
  assert.equal(sent(env.net, 'water.json').length, 1);
});

test('a start refused by Netro (code 6) sends nothing more and lifts its guard', async (t) => {
  const env = await ready(t, { config: ALLOW });
  env.net.hooks['water.json'] = (call) => env.net.error(call.key, 6);
  const ack = await press(env, Z(1, 'start'));
  assert.match(ack.error, /Netro a refusé la commande/);
  assert.equal(env.store.data.start, undefined);
});

test('the stop leaves with the option off, a 429 pause, a refused key, the read reserve', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  net.hooks['info.json'] = () => ({ status: 429, headers: { 'retry-after': '3600' }, json: {} });
  const env = await ready(t, { clock, net });
  assert.ok(env.app.roles.controller.pauseDue > clock.monotonic());
  let ack = await press(env, C('stop'));
  assert.equal(ack.success, true, ack.error);
  // A refused key (in memory) and the reserve reached: the stop still leaves.
  env.app.roles.controller.blocked = true;
  net.remaining.set(CONTROLLER_KEY, 50);
  env.app.observe('controller', { limit: 2000, remaining: 50 });
  ack = await press(env, Z(1, 'stop'));
  assert.equal(ack.success, true, ack.error);
  assert.equal(sent(net, 'stop_water.json').length, 2);
});

test('the stop never waits for a read that hangs, nor for /data', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  const env = await ready(t, { clock, net });
  net.latencyMs = (call) => (call.path === 'info.json' ? 9000 : 0);
  let release;
  env.store.saveGate = new Promise((resolve) => (release = resolve));
  await env.wait(5 * MINUTE);
  const before = clock.monotonic();
  const pending = env.gladys.fake.setValue(
    env.gladys.fake.devices.find((d) => d.external_id === C()),
    { external_id: C('stop') },
    1,
  );
  await env.wait(100);
  assert.equal(sent(net, 'stop_water.json').length, 1);
  assert.ok(sent(net, 'stop_water.json')[0].at - before < 50);
  const ack = await pending;
  assert.equal(ack.success, true, ack.error);
  release();
});

test('a stop cancels a start waiting for its connection: nothing is sent after the stop', async (t) => {
  const env = await ready(t, { config: ALLOW });
  env.net.connectMs = (call) => (call.path === 'water.json' ? 2000 : 0);
  const device = env.gladys.fake.devices.find((d) => d.external_id === Z(1));
  const start = env.gladys.fake.setValue(device, { external_id: Z(1, 'start') }, 1);
  await env.wait(300);
  const stop = env.gladys.fake.setValue(device, { external_id: Z(1, 'stop') }, 1);
  await env.wait(5 * SECOND);
  assert.match((await start).error, /Annulée par une commande d'arrêt/);
  assert.equal((await stop).success, true);
  assert.equal(sent(env.net, 'water.json').length, 0);
});

test('a stop that cannot leave is kept in /data and sent again (3 times at most)', async (t) => {
  const env = await ready(t);
  env.net.connectMs = (call) => (call.path === 'stop_water.json' ? 5000 : 0);
  const ack = await press(env, C('stop'));
  assert.match(ack.error, /renvoie dans les minutes/);
  assert.equal(env.store.data.stop.pending, true);
  assert.equal(sent(env.net, 'stop_water.json').length, 0);
  await env.wait(10 * MINUTE);
  assert.equal(env.net.calls.filter((c) => c.path === 'stop_water.json').length, 1 + 3);
  env.net.connectMs = 0;
  await env.wait(10 * MINUTE);
  assert.equal(env.net.calls.filter((c) => c.path === 'stop_water.json').length, 4, 'no more');
});

test('a stop kept in /data leaves after a restart, before the first read', async (t) => {
  const clock = testClock({ start: START });
  const data = emptyData();
  data.stop = {
    at: clock.now() - 30 * SECOND,
    until: clock.now() + 9 * MINUTE,
    pending: true,
    resends: 0,
  };
  data.roles.controller.lastTry = clock.now() - 10 * SECOND;
  const store = new MemoryStore(data, clock.now);
  const net = fakeNetro(clock);
  const env = await setup(t, { clock, store, net });
  await env.wait(SECOND);
  assert.equal(net.calls[0].path, 'stop_water.json');
  assert.equal(net.count('info.json'), 0, 'no read sooner than the interval');
  assert.equal(store.data.stop.pending, false);
});

test('after a stop, a watering started before it is stopped again; one started after it is left', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  const env = await ready(t, { clock, net });
  net.water(1, clock.now() - MINUTE, 'SMART');
  // Netro answers OK but the zone keeps watering.
  net.hooks['stop_water.json'] = (call) => net.ok(call.key, {});
  await press(env, C('stop'));
  await env.wait(15 * SECOND);
  assert.equal(net.count('stop_water.json'), 2, 'contradicted: sent again');
  // Another watering, started by Netro after the stop: never stopped by the guard.
  delete net.hooks['stop_water.json'];
  await env.wait(SECOND);
  net.controller.schedules = [];
  net.controller.status = 'ONLINE';
  await press(env, C('stop'));
  const stops = net.count('stop_water.json');
  net.water(2, clock.now() + 2 * SECOND, 'SMART');
  await env.wait(50 * SECOND);
  assert.equal(net.count('stop_water.json'), stops);
});

test('a start that left before a stop keeps the guard on any watering (applied late by Netro)', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  const env = await ready(t, { clock, net, config: ALLOW });
  net.latencyMs = (call) => (call.path === 'water.json' ? 1500 : 0);
  const device = env.gladys.fake.devices.find((d) => d.external_id === Z(1));
  // The start is applied by Netro after the stop (its schedule starts after it).
  net.hooks['water.json'] = () => {
    clock.timers.setTimeout(() => net.water(1, clock.now()), 3000);
  };
  const start = env.gladys.fake.setValue(device, { external_id: Z(1, 'start') }, 1);
  await env.wait(500);
  const stop = env.gladys.fake.setValue(device, { external_id: Z(1, 'stop') }, 1);
  await env.wait(5 * SECOND);
  await start;
  assert.equal((await stop).success, true);
  assert.equal(env.store.data.stop.sticky, true);
  await env.wait(15 * SECOND);
  assert.equal(net.count('stop_water.json'), 2, 'sent again');
  assert.equal(net.controller.status, 'ONLINE');
});

test('a start after a confirmed stop is allowed and is not stopped by its guard', async (t) => {
  const env = await ready(t, { config: ALLOW });
  await press(env, C('stop'));
  const ack = await press(env, Z(2, 'start'));
  assert.equal(ack.success, true, ack.error);
  assert.equal(env.store.data.stop, undefined);
  await env.wait(MINUTE);
  assert.equal(env.net.count('stop_water.json'), 1);
});

test('every command is answered within 3.5 s of its arrival, even when Netro is slow', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  const env = await ready(t, { clock, net, config: ALLOW });
  net.latencyMs = 20_000;
  for (const id of [Z(1, 'start'), C('stop')]) {
    const device = env.gladys.fake.devices.find((d) => id.startsWith(d.external_id));
    const at = clock.monotonic();
    let answered;
    env.gladys.fake.setValue(device, { external_id: id }, 1).then(() => {
      answered = clock.monotonic();
    });
    await env.wait(5 * SECOND);
    assert.ok(answered !== undefined && answered - at <= 3550, `${id}: ${answered - at}`);
  }
});

test('a stop refused before it left (connection refused) is tried once more at once', async (t) => {
  const env = await ready(t);
  let first = true;
  const request = env.net.request;
  env.app.client.request = async (options) => {
    if (options.url.pathname.endsWith('stop_water.json') && first) {
      first = false;
      const { NetroError } = await import('../src/netro/errors.js');
      throw new NetroError('unreachable', { sent: false });
    }
    return request(options);
  };
  const ack = await press(env, C('stop'));
  assert.equal(ack.success, true, ack.error);
  assert.equal(sent(env.net, 'stop_water.json').length, 1);
});

test('a stop during the fresh read of a start (connection up): the start sends nothing', async (t) => {
  const env = await ready(t, { config: ALLOW });
  env.net.latencyMs = (call) => (call.path === 'info.json' ? 1000 : 0);
  const device = env.gladys.fake.devices.find((d) => d.external_id === Z(1));
  const start = env.gladys.fake.setValue(device, { external_id: Z(1, 'start') }, 1);
  await env.wait(300);
  const stop = env.gladys.fake.setValue(device, { external_id: Z(1, 'stop') }, 1);
  await env.wait(5 * SECOND);
  assert.match((await start).error, /Annulée par une commande d'arrêt/);
  assert.equal((await stop).success, true);
  assert.equal(sent(env.net, 'water.json').length, 0);
});

test('a second start while the first is not seen watering yet is refused unsent', async (t) => {
  const env = await ready(t, { config: ALLOW });
  // Netro takes it but the zone is not watering yet.
  env.net.hooks['water.json'] = (call) => env.net.ok(call.key, { schedules: [] });
  assert.equal((await press(env, Z(1, 'start'))).success, true);
  const ack = await press(env, Z(2, 'start'));
  assert.match(ack.error, /vient d'être démarrée/);
  assert.equal(sent(env.net, 'water.json').length, 1);
});

test('a start whose guard was saved past the deadline sends nothing', async (t) => {
  const env = await ready(t, { config: ALLOW });
  let offset = 0;
  const monotonic = env.app.monotonic;
  env.app.monotonic = () => monotonic() + offset;
  const save = env.store.save.bind(env.store);
  env.store.save = async (data) => {
    if (data.start) offset += 4000;
    return save(data);
  };
  const ack = await press(env, Z(1, 'start'));
  assert.match(ack.error, /à temps/);
  assert.equal(sent(env.net, 'water.json').length, 0);
});

test('the watering length is capped on the value written, whatever the configuration object holds', async (t) => {
  const env = await ready(t, { config: ALLOW });
  env.app.config.wateringMinutes = 500;
  await press(env, Z(1, 'start'));
  assert.equal(sent(env.net, 'water.json')[0].body.duration, 60);
});

test('without the abort of its connection, the stop epoch alone keeps a start from leaving', async (t) => {
  const env = await ready(t, { config: ALLOW });
  env.net.latencyMs = (call) => (call.path === 'info.json' ? 1000 : 0);
  const device = env.gladys.fake.devices.find((d) => d.external_id === Z(1));
  const start = env.gladys.fake.setValue(device, { external_id: Z(1, 'start') }, 1);
  await env.wait(300);
  // The second line of defence only: the abort of the start is taken away.
  env.app.startAbort = undefined;
  const stop = env.gladys.fake.setValue(device, { external_id: Z(1, 'stop') }, 1);
  await env.wait(5 * SECOND);
  assert.match((await start).error, /Annulée par une commande d'arrêt/);
  assert.equal((await stop).success, true);
  assert.equal(env.net.calls.filter((c) => c.path === 'water.json').length, 0);
});
