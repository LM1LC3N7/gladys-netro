// -----------------------------------------------------------------------------
// The answers of the Netro Public API (manual of 2021-03-03), checked: strict
// numbers (a missing value stays unknown, never 0), texts cleaned and cut,
// lists bounded, every field the manual does not describe ignored.
// -----------------------------------------------------------------------------

import { cleanText } from '../config.js';
import { LIMITS, STATUSES } from '../constants.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** An integer in [min, max], or undefined (a text, a decimal, a boolean are not). */
export function intIn(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

/** A finite number in [min, max], or undefined. */
export function numberIn(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : undefined;
}

const UTC = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A Netro UTC time ("2020-12-30T13:00:00", no zone) -> ms, or undefined. */
export function utcOf(value) {
  const match = typeof value === 'string' ? UTC.exec(value) : null;
  if (!match) {
    return undefined;
  }
  const [y, mo, d, h, mi, s] = match.slice(1).map((part) => Number(part ?? '0'));
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  const back = new Date(ms);
  // 2021-02-30 or 25:00 are not times.
  return back.getUTCMonth() === mo - 1 && back.getUTCDate() === d && h < 24 && mi < 60 && s < 60
    ? ms
    : undefined;
}

/** A date "YYYY-MM-DD" -> the same text, checked, or undefined. */
export function dateOf(value) {
  const match = typeof value === 'string' ? DATE.exec(value) : null;
  if (!match) {
    return undefined;
  }
  const [y, m, d] = match.slice(1).map(Number);
  const back = new Date(Date.UTC(y, m - 1, d));
  return back.getUTCMonth() === m - 1 && back.getUTCDate() === d ? value : undefined;
}

/** The UTC date of a time in ms, "YYYY-MM-DD". */
export const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);

/** The `meta` of an answer: `{ time, limit, remaining, reset }`, each possibly undefined. */
export function metaOf(meta) {
  if (!isObject(meta)) {
    return {};
  }
  return {
    time: utcOf(meta.time),
    limit: intIn(meta.token_limit, 0, 1_000_000),
    remaining: intIn(meta.token_remaining, 0, 1_000_000),
    reset: utcOf(meta.token_reset),
  };
}

const listOf = (value) => (Array.isArray(value) ? value.slice(0, LIMITS.entries) : []);

/**
 * info.json: the controller (`data.device`) or the sensor (`data.sensor`).
 * `undefined` when neither is readable.
 */
export function parseInfo(data) {
  if (!isObject(data)) {
    return undefined;
  }
  if (isObject(data.device)) {
    const device = data.device;
    const zones = [];
    for (const zone of listOf(device.zones)) {
      const ith = isObject(zone) ? intIn(zone.ith, 1, LIMITS.zones) : undefined;
      if (ith === undefined || zones.some((z) => z.ith === ith)) {
        continue;
      }
      zones.push({
        ith,
        name: cleanText(zone.name, LIMITS.name) || `Zone ${ith}`,
        // Only a true boolean: a missing flag is not "enabled".
        enabled: zone.enabled === true,
      });
    }
    zones.sort((a, b) => a.ith - b.ith);
    return {
      kind: 'controller',
      name: cleanText(device.name, LIMITS.name),
      serial: typeof device.serial === 'string' ? device.serial.slice(0, 64) : undefined,
      status: STATUSES.includes(device.status) ? device.status : undefined,
      zones,
    };
  }
  if (isObject(data.sensor)) {
    const sensor = data.sensor;
    return {
      kind: 'sensor',
      name: cleanText(sensor.name, LIMITS.name),
      serial: typeof sensor.serial === 'string' ? sensor.serial.slice(0, 64) : undefined,
      status: typeof sensor.status === 'string' ? cleanText(sensor.status, 16) : undefined,
    };
  }
  return undefined;
}

/** schedules.json: `[{ zone, start, end, source, status }]`, the readable ones. */
export function parseSchedules(data) {
  const out = [];
  for (const entry of listOf(data?.schedules)) {
    if (!isObject(entry)) {
      continue;
    }
    const zone = intIn(entry.zone, 1, LIMITS.zones);
    const status = ['VALID', 'EXECUTING', 'EXECUTED'].includes(entry.status)
      ? entry.status
      : undefined;
    if (zone === undefined || status === undefined) {
      continue;
    }
    out.push({
      zone,
      start: utcOf(entry.start_time),
      end: utcOf(entry.end_time),
      source: ['SMART', 'FIX', 'MANUAL'].includes(entry.source) ? entry.source : undefined,
      status,
    });
  }
  return out;
}

/** moistures.json: zone -> `{ date, moisture }`, the latest readable date of each zone. */
export function parseMoistures(data) {
  const latest = new Map();
  for (const entry of listOf(data?.moistures)) {
    if (!isObject(entry)) {
      continue;
    }
    const zone = intIn(entry.zone, 1, LIMITS.zones);
    const date = dateOf(entry.date);
    const moisture = intIn(entry.moisture, 0, 100);
    if (zone === undefined || date === undefined || moisture === undefined) {
      continue;
    }
    const known = latest.get(zone);
    if (!known || date > known.date) {
      latest.set(zone, { date, moisture });
    }
  }
  return latest;
}

/**
 * sensor_data.json: the latest sample with a readable time,
 * `{ time, moisture?, celsius?, sunlight? }`, or undefined.
 */
export function parseSensorData(data) {
  let latest;
  for (const entry of listOf(data?.sensor_data)) {
    if (!isObject(entry)) {
      continue;
    }
    const time = utcOf(entry.time);
    if (time === undefined || (latest && time <= latest.time)) {
      continue;
    }
    latest = {
      time,
      moisture: intIn(entry.moisture, 0, 100),
      celsius: numberIn(entry.celsius, -50, 80),
      // klux in the manual: published in lux.
      sunlight: numberIn(entry.sunlight, 0, 200),
    };
  }
  return latest;
}
