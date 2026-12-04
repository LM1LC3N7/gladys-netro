// -----------------------------------------------------------------------------
// The guards of the first review (r1): the calls kept for a stop, the
// guards on the monotonic clock (a wall clock that jumps), the stop guard
// across a restart, the secondary routes, the quota and the pauses, the
// answers of the commands. Each test fails without its fix (scripts/mutants.json).
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore, emptyData } from '../src/store.js';
import { NetroError } from '../src/netro/errors.js';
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
  press,
  setup,
} from './helpers/app.js';
import { fakeNetro } from './helpers/fakeNetro.js';

const HOUR = 60 * MINUTE;
const ALLOW = { ...BASE_CONFIG, allow_start: true };
const sent = (net, path) => net.calls.filter((c) => c.path === path && c.sent);

async function ready(t, options = {}) {
  const env = await setup(t, options);
  await createAll(env.gladys);
  await env.wait(2 * SECOND);
  return env;
}

/** A virtual clock whose wall time can jump (an NTP correction); the monotonic one never does. */
function jumpingClock() {
  const clock = testClock({ start: START });
  const wall = clock.now;
  let jump = 0;
  clock.now = () => wall() + jump;
  clock.jumpWall = (ms) => {
    jump += ms;
  };
  return clock;
}

/** Netro's own figure of the calls left for the controller key, as a read would bring it. */
function callsLeft(env, left) {
  env.net.remaining.set(CONTROLLER_KEY, left);
  env.app.observe('controller', { limit: 2000, remaining: left });
}

// --- I1: the calls kept for a stop ------------------------------------------

test('a start never spends the calls kept for a stop: refused unsent, the stop then leaves', async (t) => {
  const env = await ready(t, { config: ALLOW });
  const { net } = env;
  // The reviewer's scenario: 2 calls left (another tool on the same serial).
  for (const left of [2, 11]) {
    callsLeft(env, left);
    const infos = net.calls.filter((c) => c.path === 'info.json').length;
    const ack = await press(env, Z(1, 'start'));
    assert.match(ack.error, /épuisés/, `${left} left`);
    assert.equal(net.calls.filter((c) => c.path === 'info.json').length, infos, 'no fresh read');
  }
  assert.equal(net.calls.filter((c) => c.path === 'water.json').length, 0);
  // The stop still has its calls (Netro would answer code 3 without them).
  let ack = await press(env, C('stop'));
  assert.equal(ack.success, true, ack.error);
  // 12 left: the read and the start leave 10 for the stop and its resends.
  callsLeft(env, 12);
  ack = await press(env, Z(1, 'start'));
  assert.equal(ack.success, true, ack.error);
  ack = await press(env, C('stop'));
  assert.equal(ack.success, true, ack.error);
  assert.equal(sent(net, 'stop_water.json').length, 2);
});

test('the commands count against the quota: a start 2 calls, a stop 1', async (t) => {
  const env = await ready(t, { config: ALLOW });
  const used = () => env.app.data.roles.controller.quota.used;
  let before = used();
  await press(env, C('stop'));
  assert.equal(used(), before + 1);
  before = used();
  await press(env, Z(1, 'start'));
  assert.equal(used(), before + 2);
});

// --- I2: the guards on the monotonic clock ----------------------------------

for (const jump of [15 * MINUTE, -15 * MINUTE]) {
  test(`a pending stop is sent again after the wall clock moved ${jump / MINUTE} min`, async (t) => {
    const clock = jumpingClock();
    const net = fakeNetro(clock);
    const env = await ready(t, { clock, net });
    let busy = true;
    net.hooks['stop_water.json'] = () => (busy ? { status: 503, json: {} } : undefined);
    const ack = await press(env, C('stop'));
    assert.match(ack.error, /renvoie dans les minutes/);
    busy = false;
    clock.jumpWall(jump);
    await env.wait(25 * SECOND);
    assert.equal(sent(net, 'stop_water.json').length, 2, 'sent again at 20 s');
    assert.equal(env.app.data.stop.pending, false);
  });
}

test('a confirmed stop guard holds after the wall clock moved 15 min forward', async (t) => {
  const clock = jumpingClock();
  const net = fakeNetro(clock);
  const env = await ready(t, { clock, net });
  net.water(1, clock.now() - MINUTE, 'SMART');
  // Netro answers OK but the zone keeps watering.
  net.hooks['stop_water.json'] = (call) => net.ok(call.key, {});
  await press(env, C('stop'));
  clock.jumpWall(15 * MINUTE);
  await env.wait(15 * SECOND);
  assert.equal(net.count('stop_water.json'), 2, 'contradicted: sent again');
});

test('the start guard lasts 2 min of the monotonic clock, whatever the wall clock does', async (t) => {
  const clock = jumpingClock();
  const net = fakeNetro(clock);
  const env = await ready(t, { clock, net, config: ALLOW });
  // Netro takes the start but the zone is not read watering.
  net.hooks['water.json'] = (call) => net.ok(call.key, { schedules: [] });
  assert.equal((await press(env, Z(1, 'start'))).success, true);
  clock.jumpWall(15 * MINUTE);
  let ack = await press(env, Z(2, 'start'));
  assert.match(ack.error, /vient d'être démarrée/, 'not lifted by a wall clock set forward');
  assert.equal(sent(net, 'water.json').length, 1);
  clock.jumpWall(-30 * MINUTE);
  await env.wait(2 * MINUTE);
  ack = await press(env, Z(2, 'start'));
  assert.equal(ack.success, true, 'over after 2 min, even with a wall clock set back');
  assert.equal(sent(net, 'water.json').length, 2);
});

// --- I3: the stop guard across a restart ------------------------------------

test('a sticky stop guard survives a restart: a watering started after the stop is stopped', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  const data = emptyData();
  const at = clock.now() - 10 * SECOND;
  data.stop = {
    at,
    until: at + 2 * MINUTE,
    pending: false,
    resends: 0,
    sticky: true,
    server: at,
  };
  data.roles.controller.lastTry = clock.now() - 10 * SECOND;
  const store = new MemoryStore(data, clock.now);
  assert.equal((await store.load()).data.stop.sticky, true, 'kept by sanitize');
  // The start that left before the stop, applied by Netro after it.
  net.water(1, clock.now());
  const env = await setup(t, { clock, net, store });
  await env.wait(20 * SECOND);
  assert.equal(net.count('stop_water.json'), 1, 'sent again by the follow-up read');
  assert.equal(net.controller.status, 'ONLINE');
});

test('a stop guard alive at a restart is read again within its life, not after the interval', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  const data = emptyData();
  const at = clock.now() - 10 * SECOND;
  data.stop = { at, until: at + 2 * MINUTE, pending: false, resends: 0, server: at };
  data.roles.controller.lastTry = clock.now() - 10 * SECOND;
  // A watering that began before the stop and goes on.
  net.water(1, at - MINUTE, 'SMART');
  net.hooks['stop_water.json'] = (call) => net.ok(call.key, {});
  const env = await setup(t, { clock, net, store: new MemoryStore(data, clock.now) });
  await env.wait(10 * SECOND);
  assert.ok(net.count('info.json') >= 1, 'a follow-up read');
  assert.equal(net.count('stop_water.json'), 1, 'contradicted: sent again');
});

test('a pending stop resent across restarts: 3 resends in all', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  const data = emptyData();
  data.stop = {
    at: clock.now() - 30 * SECOND,
    until: clock.now() + 9 * MINUTE,
    pending: true,
    resends: 2,
  };
  const store = new MemoryStore(data, clock.now);
  // Netro cannot be reached: nothing leaves.
  net.connectMs = (call) => (call.path === 'stop_water.json' ? 5000 : 0);
  const env = await setup(t, { clock, net, store });
  await env.wait(5 * MINUTE);
  const tries = () => net.calls.filter((c) => c.path === 'stop_water.json').length;
  assert.equal(tries(), 1, 'the third resend');
  assert.equal(store.data.stop.resends, 3);
  await env.app.stop();
  const again = await setup(t, { clock, net, store });
  await again.wait(5 * MINUTE);
  assert.equal(tries(), 1, 'no fourth one after another restart');
});

test('a stop that could never leave holds the starts for its 10 minutes only', async (t) => {
  const env = await ready(t, { config: ALLOW });
  env.net.connectMs = (call) => (call.path === 'stop_water.json' ? 5000 : 0);
  await press(env, C('stop'));
  let ack = await press(env, Z(1, 'start'));
  assert.match(ack.error, /Un arrêt vient d'être envoyé/);
  await env.wait(10 * MINUTE);
  ack = await press(env, Z(1, 'start'));
  assert.equal(ack.success, true, ack.error);
});

// --- I4: secondary routes never refuse a key ---------------------------------

for (const code of [1, 4]) {
  test(`a code ${code} on the sensor info.json is not a refused key: sensor_data.json decides`, async (t) => {
    const clock = testClock({ start: START });
    const net = fakeNetro(clock);
    net.sample(30 * MINUTE);
    net.hooks['info.json'] = (call) =>
      call.key === SENSOR_KEY ? net.error(call.key, code) : undefined;
    const env = await setup(t, {
      clock,
      net,
      config: { ...BASE_CONFIG, sensor_serial: SENSOR_KEY },
    });
    await createAll(env.gladys);
    await env.wait(2 * SECOND);
    assert.equal(net.count('sensor_data.json'), 1);
    assert.equal(env.gladys.fake.lastState(S('moisture')), 37);
    assert.equal(env.app.roles.sensor.blocked, false);
    assert.equal(env.store.data.roles.sensor.refused, undefined);
    await env.gladys.fake.action('check_account');
    assert.equal(env.app.roles.sensor.blocked, false, 'the "Check" button does not block it');
    assert.doesNotMatch(env.gladys.fake.connectionStatus.message.fr, /refusé/);
  });
}

test('a code 1 on schedules.json, a code 4 on moistures.json: the controller key is not refused', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  net.water(1, clock.now() - MINUTE, 'SMART');
  net.hooks['schedules.json'] = (call) => net.error(call.key, 1);
  net.hooks['moistures.json'] = (call) => net.error(call.key, 4);
  const env = await setup(t, { clock, net });
  assert.equal(net.count('schedules.json'), 1);
  assert.equal(net.count('moistures.json'), 1);
  assert.equal(env.app.roles.controller.blocked, false);
  assert.equal(env.store.data.roles.controller.refused, undefined);
  await env.wait(5 * MINUTE + SECOND);
  assert.equal(net.count('info.json'), 2, 'still read');
});

// --- I5: the quota and the pauses ----------------------------------------------

test('a 429 pause: no start, not even its fresh read, no forced read; a stop still leaves', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  net.hooks['info.json'] = () => ({ status: 429, headers: { 'retry-after': '3600' }, json: {} });
  const env = await ready(t, { clock, net, config: ALLOW });
  const ack = await press(env, Z(1, 'start'));
  assert.match(ack.error, /demandé d'attendre/);
  assert.equal(net.calls.filter((c) => c.path === 'info.json').length, 1, 'no fresh read');
  const stop = await press(env, C('stop'));
  assert.equal(stop.success, true, stop.error);
  // The follow-up reads of the stop wait for the end of the pause.
  await env.wait(MINUTE);
  assert.equal(net.calls.filter((c) => c.path === 'info.json').length, 1);
});

test('the code 3 pause is kept in /data: no read after a restart before the reset', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  const store = new MemoryStore(emptyData(), clock.now);
  net.remaining.set(CONTROLLER_KEY, 0);
  const env = await setup(t, { clock, net, store });
  assert.equal(store.data.roles.controller.pause?.quota, true);
  const reads = net.calls.filter((c) => c.path === 'info.json').length;
  await env.app.stop();
  net.remaining.set(CONTROLLER_KEY, 2000);
  const again = await setup(t, { clock, net, store });
  await again.wait(HOUR);
  assert.equal(net.calls.filter((c) => c.path === 'info.json').length, reads, 'paused');
  assert.equal(again.app.roles.controller.quotaPause, true);
});

test('a Retry-After of 9,999,999 s: the pause is capped at 6 h', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  net.hooks['info.json'] = () => ({ status: 503, headers: { 'retry-after': '9999999' }, json: {} });
  const env = await setup(t, { clock, net });
  assert.ok(env.app.roles.controller.pauseDue - clock.monotonic() <= 6 * HOUR);
  delete net.hooks['info.json'];
  await env.wait(6 * HOUR + MINUTE);
  assert.equal(net.calls.filter((c) => c.path === 'info.json').length, 2, 'read again');
});

test('a stop answered 503 pauses the reads, and is sent again all the same', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  const env = await ready(t, { clock, net });
  let busy = true;
  net.hooks['stop_water.json'] = () => (busy ? { status: 503, json: {} } : undefined);
  await press(env, C('stop'));
  assert.ok(env.app.roles.controller.pauseDue > clock.monotonic(), 'the reads pause');
  busy = false;
  await env.wait(20 * SECOND);
  assert.equal(sent(net, 'stop_water.json').length, 2);
});

test('the fresh read of a start checks the identity: another serial, nothing sent', async (t) => {
  const env = await ready(t, { config: ALLOW });
  env.net.controller.serial = ['nt', 'C0', 'ff', 'EE', '99'].join('');
  const ack = await press(env, Z(1, 'start'));
  assert.equal(ack.success, false);
  assert.equal(sent(env.net, 'water.json').length, 0);
});

// --- Minor points ---------------------------------------------------------------

test('a start that never left is "nothing sent", never "Netro refused"', async (t) => {
  const env = await ready(t, { config: ALLOW });
  const request = env.net.request;
  env.app.client.request = async (options) => {
    if (options.url.pathname.endsWith('water.json')) {
      throw new NetroError('unreachable', { sent: false });
    }
    return request(options);
  };
  const ack = await press(env, Z(1, 'start'));
  assert.match(ack.error, /rien n'a été envoyé/);
  assert.doesNotMatch(ack.error, /refusé/);
  assert.equal(env.store.data.start, undefined);
});

test('a stop is sent while /data is still loading (slow volume)', async (t) => {
  const clock = testClock({ start: START });
  const net = fakeNetro(clock);
  const store = new MemoryStore(emptyData(), clock.now);
  const load = store.load.bind(store);
  store.load = () => new Promise((resolve) => clock.timers.setTimeout(() => resolve(load()), 1500));
  const env = await setup(t, { clock, net, store, connect: false });
  const connected = env.gladys.connect();
  await env.wait(200);
  const ack = await press(env, C('stop'), { advance: 3 * SECOND });
  assert.equal(ack.success, true, ack.error);
  assert.equal(sent(net, 'stop_water.json').length, 1);
  assert.ok(sent(net, 'stop_water.json')[0].at < 1500, 'before /data was read');
  await connected;
});

test('the "Check" button answers within 25 s, even behind a read that hangs', async (t) => {
  const env = await ready(t);
  env.app.polling = new Promise(() => {});
  let answer;
  env.gladys.fake.action('check_account').then((a) => (answer = a));
  await env.wait(26 * SECOND);
  assert.ok(answer, 'answered');
});
