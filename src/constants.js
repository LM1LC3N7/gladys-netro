// -----------------------------------------------------------------------------
// Fixed values: manifest keys (frozen: users store them in their scenes and
// configuration), the Netro Public API facts, limits and timings.
// -----------------------------------------------------------------------------

import { readFileSync } from 'node:fs';

/** External id types: `gladys.externalIds(type, platformId)`. Frozen. */
export const EXTERNAL_ID_TYPES = {
  CONTROLLER: 'netro',
  ZONE: 'netro-zone',
  SENSOR: 'netro-sensor',
};

/**
 * The platform ids (frozen). One controller and one sensor per configuration:
 * their serial number is the API key, a secret, so it never enters an id.
 */
export const PLATFORM_IDS = { CONTROLLER: 'controller', SENSOR: 'sensor' };

/** Manifest `actions` keys. */
export const ACTIONS = { CHECK: 'check_account' };

/** The two keys of a configuration, each with its own daily quota. */
export const ROLES = { CONTROLLER: 'controller', SENSOR: 'sensor' };

/** The version of the package, read at run time (never written in the code). */
export const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
})();

export const USER_AGENT = `gladys-netro/${VERSION} (+https://github.com/LM1LC3N7/gladys-netro)`;

export const API = {
  base: 'https://api.netrohome.com/npa/v1/',
  /** Calls a key may make per UTC day (meta.token_limit), reset at midnight UTC. */
  dailyLimit: 2000,
  /**
   * The reads stop this many calls before the limit: kept for the commands
   * (starting, stopping) and the "Check" button.
   */
  readReserve: 100,
  /**
   * Calls only a stop may spend (the stop and its 3 resends, plus a margin):
   * a start is refused unsent unless its two calls (the fresh read and the
   * start) leave at least this many; the reads stop well before (readReserve).
   */
  stopReserve: 10,
  /** Error codes of the Netro Public API (manual of 2021-03-03). */
  codes: { INVALID_KEY: 1, LIMIT: 3, INVALID_DEVICE: 4, INTERNAL: 5, PARAMETER: 6 },
};

/** Device status values of info.json. */
export const STATUSES = [
  'STANDBY',
  'SETUP',
  'ONLINE',
  'WATERING',
  'OFFLINE',
  'SLEEPING',
  'POWEROFF',
];

/** Watering length of a zone started from Gladys, in minutes. */
export const WATERING_MINUTES = { default: 10, min: 1, max: 60 };

/** Configuration bounds of the refresh interval, in seconds (mirrored by the manifest). */
export const POLL_INTERVAL = { default: 300, min: 120, max: 3600 };

export const LIMITS = {
  /** Gladys accepts 300 states per minute: keep a margin. */
  statesPerMinute: 250,
  /** Zones of a controller (the largest Netro has 16). */
  zones: 32,
  /** Body of an answer (a month of sensor data is ~100 kB). */
  responseBytes: 512 * 1024,
  /** Entries read from one list of an answer. */
  entries: 2000,
  /** Display names. */
  name: 30,
};

const MINUTE = 60_000;

export const TIMINGS = {
  /** One HTTP request of the polling. */
  requestTimeout: 10_000,
  /** The pending states are sent at this pace. */
  flushInterval: 1000,
  /** An unchanged value is re-sent this often, so it stays recently dated in Gladys. */
  stateHeartbeat: 30 * MINUTE,
  /** The zone moistures (estimated once a day by Netro) are read this often. */
  moistureInterval: 60 * MINUTE,
  /** The Whisperer sensor reports about once an hour: read this often. */
  sensorInterval: 30 * MINUTE,
  /** A sensor sample older than this (server time) is not published. */
  sensorFresh: 2 * 60 * MINUTE,
  /** A zone moisture dated before this many days (server date) is not published. */
  moistureDays: 2,
  /** A command leaves within this many ms of its arrival, or is refused unsent. */
  commandSendBy: 2800,
  /** A command is answered within this many ms of its arrival (Gladys waits 5 s). */
  commandAnswerBy: 3500,
  /** The read deciding a start must be over by then (it leaves room for the start). */
  startReadBy: 1800,
  /** Follow-up reads after a command. */
  followUps: [15_000, 45_000],
  /** After a start that may have left, no other start until a read shows it, or this long. */
  startGuard: 2 * MINUTE,
  /** After a stop, the reads that still see a watering started before it send it again. */
  stopGuard: 2 * MINUTE,
  /** A stop is sent again at most this many times. */
  stopResends: 3,
  /** A stop that could not leave is kept (in /data) and sent by the next reads for this long. */
  stopPending: 10 * MINUTE,
  /** Transient failures: the next reads, never sooner than the interval. */
  backoff: [MINUTE, 2 * MINUTE, 5 * MINUTE, 15 * MINUTE],
  /** HTTP 429 or 5xx, Netro code 5: a pause within these bounds. */
  pauseMin: MINUTE,
  pauseMax: 6 * 60 * MINUTE,
  /** A quota exhausted: paused until the announced reset, never longer than this. */
  quotaPauseMax: 25 * 60 * MINUTE,
  /** getConfig() failures: the next tries. */
  configRetries: [5000, 15_000, 60_000, 5 * MINUTE],
  /** The "Check" button answers within this long (the action is given 30 s). */
  checkWithin: 25_000,
  /** /data unreadable: read again on this timer. */
  storeRetry: 10_000,
  /** Saving /data, bounded (a slow volume never holds a command or the shutdown). */
  saveTimeout: 2000,
  /** The time of the last read is written to /data at most this often. */
  lastTrySave: MINUTE,
};
