// -----------------------------------------------------------------------------
// The pure parts: configuration, answers of the API, /data.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeConfig, parseSerial, cleanText } from '../src/config.js';
import { USER_AGENT, VERSION } from '../src/constants.js';
import { readEnvelope, retryAfterOf } from '../src/netro/client.js';
import { mayHaveLeft, NetroError } from '../src/netro/errors.js';
import {
  dateOf,
  metaOf,
  parseInfo,
  parseMoistures,
  parseSchedules,
  parseSensorData,
  utcOf,
} from '../src/netro/parse.js';
import { FileStore, MAX_FILE_BYTES, emptyData, sanitize } from '../src/store.js';

const answer = (status, body, headers = {}) => ({
  status,
  headers,
  body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
});

test('the configuration: serials checked, starting off unless strictly true, bounds', () => {
  const key = ['ab', 'CD', '12', '34'].join('');
  assert.deepEqual(parseSerial(` ${key.slice(0, 4)}-${key.slice(4)} `), { serial: key });
  assert.deepEqual(parseSerial(''), { problem: 'missing' });
  assert.deepEqual(parseSerial('abc'), { problem: 'invalid' });
  assert.deepEqual(parseSerial('abcd\r\n1234'), { problem: 'invalid' });
  assert.deepEqual(parseSerial(42), { problem: 'invalid' });
  const config = normalizeConfig({ controller_serial: key, allow_start: 'yes', poll_interval: '' });
  assert.equal(config.allowStart, false);
  assert.equal(config.pollInterval, 300);
  assert.equal(normalizeConfig({ allow_start: 'true' }).allowStart, true);
  assert.equal(normalizeConfig({ poll_interval: 5 }).pollInterval, 120);
  assert.equal(normalizeConfig({ watering_minutes: 999 }).wateringMinutes, 60);
  assert.equal(normalizeConfig({ watering_minutes: null }).wateringMinutes, 10);
  assert.equal(normalizeConfig({ language: 'de' }).language, 'fr');
  assert.equal(normalizeConfig({ __proto__: { allow_start: true } }).allowStart, false);
  assert.equal(cleanText('a\u0000b\u009fc  ', 30), 'abc');
  assert.equal(cleanText('x'.repeat(50), 30).length, 30);
});

test('the User-Agent is the module one, its version read from package.json', () => {
  assert.match(
    USER_AGENT,
    /^gladys-netro\/\d+\.\d+\.\d+ \(\+https:\/\/github\.com\/LM1LC3N7\/gladys-netro\)$/,
  );
  assert.equal(USER_AGENT.includes(VERSION), true);
});

test('the envelope: the error codes of the manual, never a refusal outside HTTP 400', () => {
  const meta = {
    time: '2026-06-15T12:00:00',
    token_limit: 2000,
    token_remaining: 5,
    token_reset: '2026-06-16T00:00:00',
  };
  const error = (code, status = 400) =>
    readEnvelope(answer(status, { status: 'ERROR', meta, errors: [{ code, message: 'x' }] }));
  const kind = (fn) => {
    try {
      fn();
    } catch (err) {
      return err.kind;
    }
    return 'ok';
  };
  assert.equal(
    kind(() => error(1)),
    'key',
  );
  assert.equal(
    kind(() => error(4)),
    'key',
  );
  assert.equal(
    kind(() => error(1, 401)),
    'http',
  );
  assert.equal(
    kind(() => error(1, 403)),
    'http',
  );
  assert.equal(
    kind(() => error(1, 200)),
    'http',
  );
  assert.equal(
    kind(() => error(3)),
    'quota',
  );
  assert.equal(
    kind(() => error(5)),
    'busy',
  );
  assert.equal(
    kind(() => error(6)),
    'refused',
  );
  assert.equal(
    kind(() => error(2)),
    'http',
  );
  assert.equal(
    kind(() => readEnvelope(answer(429, ''))),
    'busy',
  );
  assert.equal(
    kind(() => readEnvelope(answer(503, 'x'))),
    'busy',
  );
  assert.equal(
    kind(() => readEnvelope(answer(200, '{"status":"OK"'))),
    'invalid',
  );
  assert.equal(
    kind(() => readEnvelope(answer(200, '[]'))),
    'invalid',
  );
  assert.equal(
    kind(() => readEnvelope(answer(302, ''))),
    'http',
  );
  assert.equal(
    kind(() => readEnvelope(answer(200, { status: 'OK', meta, data: {} }))),
    'ok',
  );
  try {
    error(3);
  } catch (err) {
    assert.equal(err.meta.reset, Date.UTC(2026, 5, 16));
    assert.equal(err.meta.remaining, 5);
  }
});

test('a failed command may have left unless Netro said it refused it, or nothing left', () => {
  assert.equal(mayHaveLeft(new NetroError('busy', { sent: true })), true);
  assert.equal(mayHaveLeft(new NetroError('timeout', { sent: true })), true);
  assert.equal(mayHaveLeft(new NetroError('http', { sent: true, status: 404 })), true);
  assert.equal(mayHaveLeft(new NetroError('refused', { sent: true })), false);
  assert.equal(mayHaveLeft(new NetroError('key', { sent: true })), false);
  assert.equal(mayHaveLeft(new NetroError('timeout', { sent: false })), false);
  assert.equal(mayHaveLeft(new Error('x')), true);
});

test('Retry-After: seconds, or an HTTP date against the Date header only', () => {
  assert.equal(retryAfterOf({ 'retry-after': '120' }), 120_000);
  assert.equal(
    retryAfterOf({
      'retry-after': 'Mon, 15 Jun 2026 12:10:00 GMT',
      date: 'Mon, 15 Jun 2026 12:00:00 GMT',
    }),
    600_000,
  );
  assert.equal(retryAfterOf({ 'retry-after': 'Mon, 15 Jun 2026 12:10:00 GMT' }), undefined);
  assert.equal(retryAfterOf({ 'retry-after': 'soon' }), undefined);
});

test('times, dates and meta are strict', () => {
  assert.equal(utcOf('2026-06-15T12:00:00'), Date.UTC(2026, 5, 15, 12));
  assert.equal(utcOf('2026-06-15 08:00'), Date.UTC(2026, 5, 15, 8));
  assert.equal(utcOf('2026-02-30T12:00:00'), undefined);
  assert.equal(utcOf('2026-06-15T25:00:00'), undefined);
  assert.equal(utcOf(1781524800000), undefined);
  assert.equal(dateOf('2026-06-31'), undefined);
  assert.deepEqual(metaOf({ token_limit: '2000', token_remaining: 1.5 }), {
    time: undefined,
    limit: undefined,
    remaining: undefined,
    reset: undefined,
  });
});

test('info.json: a controller and its zones, a sensor, nothing else; texts cleaned', () => {
  const info = parseInfo({
    device: {
      name: 'Back\u0007yard',
      serial: 'x',
      status: 'WATERING',
      zones: [
        { ith: 2, name: 'B', enabled: true },
        { ith: 1, name: '', enabled: 'true' },
        { ith: 2, name: 'dup', enabled: true },
        { ith: 0, name: 'zero', enabled: true },
        { ith: 1.5, name: 'half', enabled: true },
        null,
      ],
    },
  });
  assert.equal(info.kind, 'controller');
  assert.equal(info.name, 'Backyard');
  assert.deepEqual(
    info.zones.map((z) => [z.ith, z.name, z.enabled]),
    [
      [1, 'Zone 1', false],
      [2, 'B', true],
    ],
  );
  assert.equal(parseInfo({ device: { status: 'BOOM', zones: [] } }).status, undefined);
  assert.equal(parseInfo({ sensor: { name: 'S' } }).kind, 'sensor');
  assert.equal(parseInfo({}), undefined);
  assert.equal(parseInfo(null), undefined);
});

test('schedules, moistures and sensor samples: strict values, unknown stays unknown', () => {
  const schedules = parseSchedules({
    schedules: [
      { zone: 1, status: 'EXECUTING', start_time: '2026-06-15T11:59:00', source: 'SMART' },
      { zone: 2, status: 'RUNNING' },
      { zone: '3', status: 'VALID' },
    ],
  });
  assert.deepEqual(
    schedules.map((s) => s.zone),
    [1],
  );
  const moistures = parseMoistures({
    moistures: [
      { zone: 1, date: '2026-06-14', moisture: 40 },
      { zone: 1, date: '2026-06-15', moisture: 42 },
      { zone: 2, date: '2026-06-15', moisture: '' },
      { zone: 3, date: '2026-06-15', moisture: 101 },
      { zone: 4, date: '2026-06-15', moisture: null },
    ],
  });
  assert.deepEqual([...moistures], [[1, { date: '2026-06-15', moisture: 42 }]]);
  const sample = parseSensorData({
    sensor_data: [
      { time: '2026-06-15T10:00:00', moisture: 30, celsius: 10, sunlight: 1 },
      { time: '2026-06-15T11:00:00', moisture: '', celsius: null, sunlight: 2.5 },
      { time: 'yesterday', moisture: 99 },
    ],
  });
  assert.deepEqual(sample, {
    time: Date.UTC(2026, 5, 15, 11),
    moisture: undefined,
    celsius: undefined,
    sunlight: 2.5,
  });
  assert.equal(parseSensorData({ sensor_data: [] }), undefined);
});

test('/data sanitized: future times invalid, pauses and guards bounded, unknown keys dropped', () => {
  const now = Date.UTC(2026, 5, 15, 12);
  const data = sanitize(
    {
      salt: 'nope',
      evil: 1,
      roles: {
        controller: {
          lastTry: now + 3600_000,
          pause: { until: now + 30 * 24 * 3600_000, failures: 9999 },
          refused: { a: 300, b: 1 },
          quota: { day: '2026-06-15', used: -1 },
        },
      },
      start: { zone: 1, at: now + 1000, until: now + 2000 },
      stop: { at: now - 1000, until: now + 24 * 3600_000, pending: true, resends: 99 },
      controller: {
        name: 'x'.repeat(99),
        zones: [{ ith: 1, name: 'A', enabled: true }, { ith: 99 }],
      },
    },
    now,
  );
  assert.notEqual(data.salt, 'nope');
  assert.equal(data.evil, undefined);
  assert.equal(data.roles.controller.lastTry, undefined);
  assert.equal(data.roles.controller.pause.until, now + 6 * 3600_000);
  assert.equal(data.roles.controller.pause.failures, 100);
  assert.equal(data.roles.controller.refused, undefined);
  assert.equal(data.roles.controller.quota.used, 0);
  assert.equal(data.start, undefined, 'a guard dated in the future is invalid');
  assert.equal(data.stop.until, now - 1000 + 10 * 60_000);
  assert.equal(data.stop.resends, 3);
  assert.equal(data.controller.name.length, 30);
  assert.deepEqual(
    data.controller.zones.map((z) => z.ith),
    [1],
  );
});

test('FileStore: a missing file is empty; EACCES, EIO, a directory, cut JSON, > 1 MB are unreadable', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'netro-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FileStore({ dir });
  assert.equal((await store.load()).problem, undefined);
  await store.save({ ...emptyData(), sensorLast: 5 });
  assert.equal((await store.load()).data.sensorLast, 5);

  await writeFile(join(dir, 'netro.json'), '{"salt":');
  assert.equal((await store.load()).problem, 'unreadable');
  await writeFile(join(dir, 'netro.json'), ' '.repeat(MAX_FILE_BYTES + 1));
  assert.equal((await store.load()).problem, 'unreadable');

  const asDir = await mkdtemp(join(tmpdir(), 'netro-dir-'));
  t.after(() => rm(asDir, { recursive: true, force: true }));
  await mkdir(join(asDir, 'netro.json'));
  assert.equal((await new FileStore({ dir: asDir }).load()).problem, 'unreadable');

  const big = {
    stat: async () => ({ isFile: () => true, size: MAX_FILE_BYTES + 1 }),
    readFile: async () => '{}',
  };
  assert.equal(
    (await new FileStore({ dir, files: big }).load()).problem,
    'unreadable',
    'by its size',
  );
  for (const code of ['EACCES', 'EIO']) {
    const files = {
      stat: async () => ({ isFile: () => true, size: 10 }),
      readFile: async () => {
        throw Object.assign(new Error(code), { code });
      },
    };
    assert.equal((await new FileStore({ dir, files }).load()).problem, 'unreadable', code);
  }
});

test('FileStore: a file without read permission is unreadable (skipped as root)', async (t) => {
  if (process.getuid?.() === 0) {
    t.skip('root reads everything');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'netro-perm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'netro.json'), '{}');
  await chmod(join(dir, 'netro.json'), 0o000);
  assert.equal((await new FileStore({ dir }).load()).problem, 'unreadable');
});
