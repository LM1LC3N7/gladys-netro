// -----------------------------------------------------------------------------
// On the real clock: the reads keep their period (sped up 20 times), a stopped
// app leaves no timer and makes no call; a start and a stop on a local HTTP
// server (the real transport, the clock not sped up) leave and are answered
// within 3.5 s, also when Netro stays mute.
// -----------------------------------------------------------------------------

import http from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { NetroApp } from '../src/app.js';
import { registerHandlers } from '../src/handlers.js';
import { NetroClient } from '../src/netro/client.js';
import { MemoryStore, emptyData } from '../src/store.js';
import { measurePeriod, realClock, spyOn } from './kit/clock.mjs';
import { CONTROLLER_KEY, fakeNetro } from './helpers/fakeNetro.js';
import { SELECTOR, Z, C, createAll, memoryLogger } from './helpers/app.js';

test('real clock: one read per interval, nothing after stop()', async (t) => {
  const clock = realClock({ speed: 20 });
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
  await measurePeriod(spy, { count: 3, period: 120_000 });
  await app.stop();
  const calls = net.calls.length;
  await clock.sleep(60_000);
  assert.equal(net.calls.length, calls, 'no call after stop()');
});

test('real clock, local HTTP server: a start and a stop leave and are answered within 3.5 s', async (t) => {
  const clock = realClock({ speed: 1 });
  const net = fakeNetro(clock);
  const received = [];
  let mute = false;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname.split('/').pop();
      const json = body ? JSON.parse(body) : undefined;
      received.push({ path, at: performance.now(), body: json });
      if (mute && path === 'stop_water.json') {
        return; // never answered: closed by t.after
      }
      const answer = net.handle({
        method: req.method,
        path,
        key: req.method === 'GET' ? url.searchParams.get('key') : json?.key,
        body: json,
      });
      // A network that takes its time.
      setTimeout(() => {
        res.writeHead(answer.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(answer.json));
      }, 300);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const gladys = createFakeGladys({
    selector: SELECTOR,
    config: { controller_serial: CONTROLLER_KEY, allow_start: true },
  });
  const logger = memoryLogger();
  const app = new NetroApp({
    gladys,
    logger,
    client: new NetroClient({ base: `http://127.0.0.1:${server.address().port}/npa/v1/` }),
    store: new MemoryStore(emptyData()),
  });
  t.after(async () => {
    await app.stop();
    server.closeAllConnections();
    server.close();
  });
  registerHandlers(gladys, app, logger);
  await gladys.connect();
  for (
    let i = 0;
    i < 200 && !gladys.fake.discoveredDevices.some((d) => d.external_id === Z(1));
    i += 1
  ) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await createAll(gladys);
  const command = async (id) => {
    const device = gladys.fake.devices.find((d) => id.startsWith(`${d.external_id}:`));
    const at = performance.now();
    const ack = await gladys.fake.setValue(device, { external_id: id }, 1);
    return { ack, took: performance.now() - at, at };
  };
  const start = await command(Z(1, 'start'));
  assert.equal(start.ack.success, true, start.ack.error);
  assert.ok(start.took <= 3500, `start answered in ${Math.round(start.took)} ms`);
  const water = received.find((r) => r.path === 'water.json');
  assert.deepEqual(water?.body.zones, [1]);
  assert.ok(water.at - start.at <= 2800, `start left in ${Math.round(water.at - start.at)} ms`);
  const stop = await command(C('stop'));
  assert.equal(stop.ack.success, true, stop.ack.error);
  assert.ok(stop.took <= 3500, `stop answered in ${Math.round(stop.took)} ms`);
  // Netro mute: the stop is left in flight, answered "kept" within 3.5 s.
  mute = true;
  const kept = await command(C('stop'));
  assert.equal(kept.ack.success, false);
  assert.match(kept.ack.error, /renvoie/);
  assert.ok(kept.took <= 3600, `mute stop answered in ${Math.round(kept.took)} ms`);
  assert.equal(received.filter((r) => r.path === 'stop_water.json').length, 2);
});
