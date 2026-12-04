// -----------------------------------------------------------------------------
// The configuration: the manifest `config_schema` values, normalized so the
// rest of the code never deals with strings typed in a form. The serial
// numbers are the API keys: kept here only, never logged, never in /data,
// never in a status or an error (only two 8-bit salted fingerprints of a key
// Netro REFUSED are kept in /data, removed at the first success).
// -----------------------------------------------------------------------------

import { POLL_INTERVAL, WATERING_MINUTES } from './constants.js';

/** Defaults, mirrored by the manifest (checked by test/manifest.test.js). */
export const DEFAULT_CONFIG = {
  allow_start: false,
  watering_minutes: WATERING_MINUTES.default,
  poll_interval: POLL_INTERVAL.default,
  language: 'fr',
};

/** The optional fields without a default in the manifest (the serials are secrets). */
const OPTIONAL = { controller_serial: '', sensor_serial: '' };

/** A serial number as the Netro app shows it: letters and digits (separators dropped). */
const SERIAL = /^[A-Za-z0-9]{6,32}$/;

/** A text read from Netro, without control characters, trimmed and cut. */
export function cleanText(value, max) {
  if (typeof value !== 'string') {
    return '';
  }
  let out = '';
  for (const char of value.slice(0, max * 4)) {
    const code = char.codePointAt(0);
    if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)) {
      out += char;
    }
  }
  return [...out.trim()].slice(0, max).join('').trim();
}

/** Only `true` (or the text "true") allows: anything else, missing included, refuses. */
const strictTrue = (value) => value === true || value === 'true';

/** A number typed in the form: a finite number, or undefined ('' and null are not 0). */
export function numberOf(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string' && /^\s*-?\d{1,6}(\.\d{1,6})?\s*$/.test(value)) {
    return Number(value);
  }
  return undefined;
}

const bounded = (value, { default: fallback, min, max }) => {
  const number = numberOf(value);
  return number === undefined ? fallback : Math.min(max, Math.max(min, Math.round(number)));
};

/**
 * A serial typed in the form: spaces, dashes and colons dropped (the app
 * may show it grouped). `{ serial }` or `{ problem: 'missing' | 'invalid' }`.
 */
export function parseSerial(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { problem: 'missing' };
  }
  if (typeof raw !== 'string' || raw.length > 100) {
    return { problem: 'invalid' };
  }
  // Spaces, dashes and colons only: a control character is refused, never dropped.
  const text = raw.replace(/[ :-]/g, '');
  if (text === '') {
    return { problem: 'missing' };
  }
  return SERIAL.test(text) ? { serial: text } : { problem: 'invalid' };
}

export function normalizeConfig(raw = {}) {
  const c = { ...DEFAULT_CONFIG, ...OPTIONAL };
  for (const [key, value] of Object.entries(raw ?? {})) {
    if (Object.hasOwn(c, key) && value != null) {
      c[key] = value;
    }
  }
  const controller = parseSerial(c.controller_serial);
  const sensor = parseSerial(c.sensor_serial);
  return {
    /** The keys, or undefined (none, or unusable: said in the status). */
    keys: { controller: controller.serial, sensor: sensor.serial },
    problems: { controller: controller.problem, sensor: sensor.problem },
    allowStart: strictTrue(c.allow_start),
    wateringMinutes: bounded(c.watering_minutes, WATERING_MINUTES),
    pollInterval: bounded(c.poll_interval, POLL_INTERVAL),
    language: c.language === 'en' ? 'en' : 'fr',
  };
}
