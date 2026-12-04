// -----------------------------------------------------------------------------
// What the integration keeps across restarts, in /data (the one writable
// volume). Never a serial number (the API key):
//   - the controller and the sensor last read (name, zones), so their devices
//     are offered and keep their features after a restart;
//   - per key (controller, sensor): the time of the last read (a restart never
//     reads sooner than the interval), the pause asked by Netro (429/5xx), the
//     calls counted today (UTC) and the quota Netro announced, and a refused
//     key as two 8-bit salted fingerprints (removed at the first success);
//   - the guards of the last start and the last stop, and a stop that could not
//     leave (sent again as soon as the configuration is read);
//   - the time of the last sensor sample published (never published twice).
//
// A file that cannot be read (EACCES, EIO, a directory, cut JSON, > 1 MB) is
// NOT an empty file: `load()` says so, and the app never writes over it.
// -----------------------------------------------------------------------------

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { cleanText } from './config.js';
import { LIMITS, ROLES, TIMINGS } from './constants.js';

export const newSalt = () => randomBytes(16).toString('hex');

/** The biggest /data file read. */
export const MAX_FILE_BYTES = 1024 * 1024;

export const emptyRole = () => ({
  lastTry: undefined,
  pause: undefined,
  refused: undefined,
  quota: undefined,
});

export const emptyData = () => ({
  salt: newSalt(),
  controller: undefined,
  sensor: undefined,
  roles: { controller: emptyRole(), sensor: emptyRole() },
  sensorLast: undefined,
  start: undefined,
  stop: undefined,
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const byte = (v) => Number.isInteger(v) && v >= 0 && v <= 255;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function zonesOf(list) {
  if (!Array.isArray(list)) {
    return [];
  }
  const zones = [];
  for (const zone of list.slice(0, LIMITS.zones)) {
    if (
      !isObject(zone) ||
      !Number.isInteger(zone.ith) ||
      zone.ith < 1 ||
      zone.ith > LIMITS.zones ||
      zones.some((z) => z.ith === zone.ith)
    ) {
      continue;
    }
    zones.push({
      ith: zone.ith,
      name: cleanText(zone.name, LIMITS.name) || `Zone ${zone.ith}`,
      enabled: zone.enabled === true,
    });
  }
  return zones;
}

/** A time kept in /data: a future one (a clock set back, a hand edit) is invalid. */
const pastTime = (value, now) => (finite(value) && value <= now ? value : undefined);

function roleOf(role, now) {
  const out = emptyRole();
  if (!isObject(role)) {
    return out;
  }
  out.lastTry = pastTime(role.lastTry, now);
  if (isObject(role.pause) && finite(role.pause.until)) {
    out.pause = {
      until: Math.min(role.pause.until, now + TIMINGS.pauseMax),
      failures: Number.isInteger(role.pause.failures)
        ? Math.min(Math.max(role.pause.failures, 1), 100)
        : 1,
      ...(role.pause.quota === true ? { quota: true } : {}),
    };
    if (role.pause.quota === true) {
      out.pause.until = Math.min(role.pause.until, now + TIMINGS.quotaPauseMax);
    }
  }
  if (isObject(role.refused) && byte(role.refused.a) && byte(role.refused.b)) {
    out.refused = { a: role.refused.a, b: role.refused.b };
  }
  if (isObject(role.quota) && DAY.test(String(role.quota.day ?? ''))) {
    const count = (v) => (Number.isInteger(v) && v >= 0 && v <= 1_000_000 ? v : undefined);
    out.quota = { day: role.quota.day, used: count(role.quota.used) ?? 0 };
    if (count(role.quota.remaining) !== undefined) {
      out.quota.remaining = count(role.quota.remaining);
    }
  }
  return out;
}

/** A guard as kept: `{ at, until, ... }`, `at` never in the future, `until` bounded. */
function guardOf(guard, now, longest) {
  if (!isObject(guard) || !finite(guard.until) || !finite(guard.at) || guard.at > now) {
    return undefined;
  }
  return { at: guard.at, until: Math.min(guard.until, guard.at + longest) };
}

/**
 * What a file holds, checked: unknown keys dropped, names cleaned, every end
 * of a pause or a guard never later than its longest bound, a time in the
 * future invalid.
 */
export function sanitize(data, now = Date.now()) {
  const base = emptyData();
  if (!isObject(data)) {
    return base;
  }
  if (typeof data.salt === 'string' && /^[0-9a-f]{32}$/.test(data.salt)) {
    base.salt = data.salt;
  }
  if (isObject(data.controller)) {
    base.controller = {
      name: cleanText(data.controller.name, LIMITS.name),
      zones: zonesOf(data.controller.zones),
    };
  }
  if (isObject(data.sensor)) {
    base.sensor = { name: cleanText(data.sensor.name, LIMITS.name) };
  }
  if (isObject(data.roles)) {
    for (const role of Object.values(ROLES)) {
      base.roles[role] = roleOf(data.roles[role], now);
    }
  }
  base.sensorLast = pastTime(data.sensorLast, now + 24 * 3600_000);
  const start = guardOf(data.start, now, TIMINGS.startGuard);
  if (start && Number.isInteger(data.start.zone) && data.start.zone >= 1) {
    base.start = { ...start, zone: Math.min(data.start.zone, LIMITS.zones) };
  }
  const stop = guardOf(
    data.stop,
    now,
    data.stop?.pending === true ? TIMINGS.stopPending : TIMINGS.stopGuard,
  );
  if (stop) {
    base.stop = {
      ...stop,
      pending: data.stop.pending === true,
      resends: Number.isInteger(data.stop.resends)
        ? Math.min(Math.max(data.stop.resends, 0), TIMINGS.stopResends)
        : 0,
      ...(data.stop.sticky === true ? { sticky: true } : {}),
      ...(finite(data.stop.server) ? { server: data.stop.server } : {}),
    };
  }
  return base;
}

/**
 * The file in /data. `load()` -> `{ data, problem }`: `problem` is undefined
 * for a file read (or none yet), 'unreadable' otherwise (data is then empty
 * and must not be saved over the file).
 */
export class FileStore {
  constructor({
    dir = process.env.DATA_DIR || '/data',
    name = 'netro.json',
    now = Date.now,
    files = fs,
  } = {}) {
    this.dir = dir;
    this.path = join(dir, name);
    this.now = now;
    this.files = files;
  }

  async load() {
    try {
      const info = await this.files.stat(this.path);
      if (!info.isFile() || info.size > MAX_FILE_BYTES) {
        return { data: emptyData(), problem: 'unreadable' };
      }
      const text = await this.files.readFile(this.path, 'utf8');
      if (text.length > MAX_FILE_BYTES) {
        return { data: emptyData(), problem: 'unreadable' };
      }
      return { data: sanitize(JSON.parse(text), this.now()) };
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { data: emptyData() };
      }
      return { data: emptyData(), problem: 'unreadable' };
    }
  }

  async save(data) {
    await this.files.mkdir(this.dir, { recursive: true });
    const temporary = `${this.path}.tmp`;
    await this.files.writeFile(temporary, JSON.stringify(data), { mode: 0o600 });
    await this.files.rename(temporary, this.path);
  }
}

/** For the tests: `failLoad`, `failSave`, `slowSave` (ms) inject the failures. */
export class MemoryStore {
  constructor(data = emptyData(), now = Date.now) {
    this.data = JSON.parse(JSON.stringify(data));
    this.saves = 0;
    this.loads = 0;
    this.now = now;
    this.failLoad = false;
    this.failSave = false;
    this.saveGate = undefined;
  }

  async load() {
    this.loads += 1;
    if (this.failLoad) {
      return { data: emptyData(), problem: 'unreadable' };
    }
    return { data: sanitize(JSON.parse(JSON.stringify(this.data)), this.now()) };
  }

  async save(data) {
    if (this.saveGate) {
      await this.saveGate;
    }
    if (this.failSave) {
      throw new Error('EIO');
    }
    this.data = JSON.parse(JSON.stringify(data));
    this.saves += 1;
  }
}
