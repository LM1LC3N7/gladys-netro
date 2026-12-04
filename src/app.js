// -----------------------------------------------------------------------------
// The integration: a Netro controller and, optionally, a Whisperer sensor, read
// through the Netro Public API (cloud, the serial number is the key), the
// Gladys devices built from them, and the start / stop commands. index.js only
// wires the SDK handlers to it (src/handlers.js).
//
// Two clocks: `now` (wall clock) is used for /data and the UTC day of the
// quota only; `monotonic` paces the reads, the pauses, the guards and the
// command deadlines, so a wall clock set back or forward never stops nor
// hurries them. A pause or a guard read from /data is brought onto the
// monotonic clock once, at the load (`restoreRoles`, `guardTimes`).
//
// Reads (each key has its own 2,000 calls a day, reset at midnight UTC):
//   - controller, every interval (2 to 60 min, 5 by default): info.json (name,
//     status, zones), plus schedules.json only while it is WATERING (which
//     zones), plus moistures.json once an hour (Netro estimates them daily);
//   - sensor, every 30 min (or the interval when longer): sensor_data.json,
//     the latest sample published once (by its time), only when it is less
//     than 2 h old by the server clock; info.json once per process (its name;
//     secondary: its failure, a code 1 or 4 included, never refuses the key,
//     sensor_data.json alone decides);
//   - never sooner than the interval (the time of the last try is in /data
//     before the read); the reads stop 100 calls before the daily limit (kept
//     for the commands), a start 10 calls before it (kept for a stop and its
//     resends); 429/5xx/code 5: a pause of 1 min to 6 h (Retry-After
//     kept), persisted; code 3 (calls spent): paused until the announced reset;
//     other failures: 1, 2, 5, 15 min, never sooner than the interval;
//   - a key refused (code 1 or 4 in an HTTP 400): no more reads with it
//     (persisted as two 8-bit salted fingerprints, the value kept in memory
//     only) until another key is saved or the "Check" button succeeds.
//
// Commands (buttons, never a switch):
//   - Start (a zone): opens a valve, so it is off by default ("Allow starting
//     a zone", checked on arrival, after the fresh read and right before the
//     first byte). Decided on info.json read just now (the zone enabled, the
//     controller ONLINE or WATERING). The length is the configured one, 60 min
//     at most. One start at a time; a guard (saved to /data, awaited, before
//     the first byte) refuses another start until a read shows the zone
//     watering, or 2 min.
//   - Stop (the controller, or any zone: the API only stops everything):
//     never held by the option, a pause, the read reserve, a refused key, a
//     start or a read in progress, nor /data. It cancels on arrival a start not
//     sent yet. Sent within 2.8 s and answered within 3.5 s, retried once at
//     once if it could not leave; a stop not confirmed is kept (in /data) and
//     sent again 20 s, 1 min and 3 min later (3 resends in all, restarts
//     included). For 2 min after it, a read still seeing a watering started
//     before it (or any watering, when a start left before the stop) sends it
//     again (3 times at most), unless a newer start left after it; after a
//     restart within these 2 min, the follow-up reads are made all the same.
//   - a command that may have reached Netro is never answered "not sent":
//     "sent, without confirmation", then follow-up reads (15 s, 45 s).
// -----------------------------------------------------------------------------

import { createHmac } from 'node:crypto';
import { logger as sdkLogger } from '@gladysassistant/integration-sdk';
import { normalizeConfig } from './config.js';
import { API, ROLES, TIMINGS, EXTERNAL_ID_TYPES, WATERING_MINUTES } from './constants.js';
import { ERRORS, STATUS_WORDS, T, join, word } from './i18n.js';
import {
  buildControllerDevice,
  buildSensorDevice,
  buildZoneDevice,
  controllerIds,
  controllerValues,
  offeredZones,
  sensorName,
  controllerName,
  sensorValues,
} from './model.js';
import { NetroClient } from './netro/client.js';
import { NetroError, mayHaveLeft, reasonOf } from './netro/errors.js';
import { utcDate } from './netro/parse.js';
import { StatePublisher } from './publisher.js';
import { FileStore, emptyData, emptyRole } from './store.js';

const DAY = 24 * 3600_000;
const STOP_RETRIES = [20_000, 60_000, 180_000];

/** A refusal of a command: our own words, in the configured language. */
class Refusal extends Error {
  constructor(message) {
    super(message);
    this.refusal = true;
  }
}

const freshRole = () => ({
  nextDue: undefined,
  failures: 0,
  pauseDue: undefined,
  quotaPause: false,
  blocked: false,
  refusedValue: undefined,
  wrongKind: false,
  lastError: undefined,
  okAt: undefined,
});

export class NetroApp {
  constructor({
    gladys,
    logger = sdkLogger,
    client = new NetroClient(),
    store = new FileStore(),
    timers = globalThis,
    now = Date.now,
    monotonic = () => performance.now(),
  }) {
    this.gladys = gladys;
    this.logger = logger;
    this.client = client;
    this.store = store;
    this.timers = timers;
    this.now = now;
    this.monotonic = monotonic;
    this.publisher = new StatePublisher({ gladys, logger, now: monotonic, timers });
    this.config = undefined;
    this.data = undefined;
    this.storeOk = false;
    this.gen = 0;
    this.keysKey = undefined;
    this.roles = { controller: freshRole(), sensor: freshRole() };
    this.reading = { controller: undefined, sensor: undefined };
    this.moistureDue = undefined;
    this.sensorInfoRead = false;
    this.lastValues = new Map();
    this.created = new Set();
    this.forced = new Set();
    this.polling = undefined;
    this.pollTimer = undefined;
    this.storeTimer = undefined;
    this.configTimer = undefined;
    this.stopTimer = undefined;
    this.followTimers = new Set();
    this.saving = Promise.resolve(true);
    /** The monotonic `{ at, until }` of each start or stop guard of `this.data`. */
    this.guardMono = new WeakMap();
    this.stopFollowed = undefined;
    this.stopEpoch = 0;
    this.startInFlight = false;
    this.startAbort = undefined;
    this.lastStatus = undefined;
    this.configFailed = false;
    this.closed = false;
  }

  // --- Timers and bounded waits ----------------------------------------------

  later(fn, ms) {
    const handle = this.timers.setTimeout(
      () => {
        this.followTimers.delete(handle);
        if (!this.closed) {
          fn();
        }
      },
      Math.max(0, ms),
    );
    this.followTimers.add(handle);
    return handle;
  }

  /** `promise` within `ms`: `{ ok, value }`, never waiting longer. */
  within(promise, ms) {
    return new Promise((resolve) => {
      const timer = this.timers.setTimeout(() => resolve({ ok: false }), Math.max(0, ms));
      Promise.resolve(promise).then(
        (value) => {
          this.timers.clearTimeout(timer);
          resolve({ ok: true, value });
        },
        () => {
          this.timers.clearTimeout(timer);
          resolve({ ok: false });
        },
      );
    });
  }

  // --- /data ------------------------------------------------------------------

  /** Loads /data once; unreadable: an empty state in memory, never saved, read again every 10 s. */
  async ensureStore() {
    if (!this.loading) {
      this.data = emptyData();
      this.loading = this.loadStore();
    }
    await this.loading;
  }

  async loadStore() {
    const result = await this.within(this.store.load(), TIMINGS.saveTimeout);
    if (this.closed) {
      return;
    }
    const loaded = result.ok && !result.value?.problem ? result.value.data : undefined;
    if (!loaded) {
      if (!this.storeWarned) {
        this.storeWarned = true;
        this.logger.warn('The saved state (/data) cannot be read: read again every 10 s.');
      }
      this.storeOk = false;
      this.storeTimer = this.timers.setTimeout(() => {
        this.storeTimer = undefined;
        this.loadStore().then(() => this.setStatus());
      }, TIMINGS.storeRetry);
      return;
    }
    this.storeTimer = undefined;
    const memory = this.data;
    this.data = loaded;
    this.mergeMemory(memory);
    this.storeOk = true;
    this.restoreRoles();
    if (this.storeWarned) {
      // What happened meanwhile (calls counted, guards) is written now.
      this.storeWarned = false;
      this.logger.info('The saved state (/data) is readable again.');
      this.save();
    }
  }

  /**
   * What happened in memory while /data could not be read is kept over the
   * file: the calls counted, the pauses, the stop guards (the newer wins).
   */
  mergeMemory(memory) {
    if (!memory) {
      return;
    }
    for (const role of Object.values(ROLES)) {
      const mine = memory.roles[role];
      const kept = this.data.roles[role];
      if (mine.quota && (!kept.quota || mine.quota.day > kept.quota.day)) {
        kept.quota = mine.quota;
      } else if (mine.quota && kept.quota && mine.quota.day === kept.quota.day) {
        kept.quota.used = Math.max(kept.quota.used, mine.quota.used);
        if (mine.quota.remaining !== undefined) {
          kept.quota.remaining = Math.min(kept.quota.remaining ?? Infinity, mine.quota.remaining);
        }
      }
      if (mine.pause && (!kept.pause || mine.pause.until > kept.pause.until)) {
        kept.pause = mine.pause;
      }
      kept.refused = mine.refused ?? kept.refused;
      kept.lastTry = Math.max(kept.lastTry ?? 0, mine.lastTry ?? 0) || undefined;
    }
    if (memory.stop && (!this.data.stop || memory.stop.at >= this.data.stop.at)) {
      this.data.stop = memory.stop;
    }
    if (memory.start && (!this.data.start || memory.start.at >= this.data.start.at)) {
      this.data.start = memory.start;
    }
    this.data.controller = memory.controller ?? this.data.controller;
    this.data.sensor = memory.sensor ?? this.data.sensor;
  }

  /** The pauses and the last tries of /data brought onto the monotonic clock. */
  restoreRoles() {
    const wall = this.now();
    const mono = this.monotonic();
    for (const role of Object.values(ROLES)) {
      const kept = this.data.roles[role];
      const state = this.roles[role];
      if (kept.pause) {
        const max = kept.pause.quota ? TIMINGS.quotaPauseMax : TIMINGS.pauseMax;
        state.pauseDue = mono + Math.min(Math.max(0, kept.pause.until - wall), max);
        state.quotaPause = kept.pause.quota === true;
      }
      if (kept.lastTry !== undefined && state.nextDue === undefined) {
        state.lastTryMono = mono - Math.max(0, wall - kept.lastTry);
      }
    }
    if (this.data.start) {
      this.guardTimes(this.data.start, TIMINGS.startGuard);
    }
    if (this.data.stop) {
      this.guardTimes(this.data.stop, TIMINGS.stopPending);
    }
  }

  /**
   * The monotonic times `{ at, until }` of a start or stop guard. Set when the
   * guard is made; a guard read from /data is converted once (at the load),
   * each bounded by `longest`: a wall clock set forward or back afterwards
   * never ends nor stretches it.
   */
  guardTimes(guard, longest) {
    let times = this.guardMono.get(guard);
    if (!times) {
      const wall = this.now();
      const mono = this.monotonic();
      times = {
        at: mono - Math.min(Math.max(0, wall - guard.at), longest),
        until: mono + Math.min(Math.max(0, guard.until - wall), longest),
      };
      this.guardMono.set(guard, times);
    }
    return times;
  }

  /** Whether the stop guard (pending or confirmed) is over, on the monotonic clock. */
  stopOver(stop) {
    return this.monotonic() > this.guardTimes(stop, TIMINGS.stopPending).until;
  }

  /** Saves /data (one write at a time, each bounded): resolves true when written. */
  save() {
    if (!this.storeOk || !this.data) {
      return Promise.resolve(false);
    }
    this.saving = this.saving.then(async () => {
      const result = await this.within(this.store.save(this.data), TIMINGS.saveTimeout);
      if (!result.ok) {
        this.logger.warn('Saving the state to /data failed.');
      }
      return result.ok;
    });
    return this.saving;
  }

  // --- Lifecycle ----------------------------------------------------------------

  /** `connected`: the configuration read (retried without end), then start. */
  async connected(getConfig) {
    this.timers.clearTimeout(this.configTimer);
    this.configTimer = undefined;
    this.lastStatus = undefined;
    // A reconnection: everything is published again (pauses, refusals, client kept).
    this.gladys.forgetPublishedStates?.();
    let tries = 0;
    const attempt = async () => {
      if (this.closed) {
        return;
      }
      let config;
      try {
        config = await getConfig();
      } catch (err) {
        this.configFailed = true;
        this.logger.warn(`Reading the configuration failed: ${err?.message ?? err}`);
        this.setStatus();
        const delay = TIMINGS.configRetries[Math.min(tries, TIMINGS.configRetries.length - 1)];
        tries += 1;
        this.configTimer = this.timers.setTimeout(() => {
          this.configTimer = undefined;
          attempt();
        }, delay);
        return;
      }
      this.configFailed = false;
      await this.start(config);
    };
    await attempt();
  }

  async start(raw = {}) {
    if (this.closed) {
      return;
    }
    // Known before /data is read: a stop never waits for a slow volume.
    const config = normalizeConfig(raw);
    this.config = config;
    await this.ensureStore();
    if (this.closed) {
      return;
    }
    const keysKey = JSON.stringify(config.keys);
    if (keysKey !== this.keysKey) {
      const previous = this.keysKey ? JSON.parse(this.keysKey) : {};
      this.keysKey = keysKey;
      this.gen += 1;
      for (const role of Object.values(ROLES)) {
        if (previous[role] !== undefined && previous[role] !== config.keys[role]) {
          this.forgetRole(role);
        }
        this.applyRefusal(role);
      }
    }
    this.configFailed = false;
    this.publisher.start();
    this.refreshCreated();
    await this.publishDevices();
    // A stop kept from before the restart leaves before the first read.
    if (this.data.stop?.pending && config.keys.controller) {
      this.armStopRetry(0);
    } else if (this.data.stop && config.keys.controller) {
      this.followStopGuard();
    }
    this.setStatus();
    this.schedule();
  }

  /**
   * A confirmed stop guard still alive at a restart: its follow-up reads (15 s
   * and 45 s after the stop) are made within its remaining life, sooner than
   * the interval, once per stop.
   */
  followStopGuard() {
    const stop = this.data.stop;
    if (this.stopFollowed === stop) {
      return;
    }
    this.stopFollowed = stop;
    const times = this.guardTimes(stop, TIMINGS.stopPending);
    const left = times.until - this.monotonic();
    if (left <= 0) {
      return;
    }
    const delays = TIMINGS.followUps
      .map((delay) => times.at + delay - this.monotonic())
      .filter((delay) => delay >= 0 && delay < left);
    for (const delay of delays.length > 0 ? delays : [0]) {
      this.later(() => this.force(ROLES.CONTROLLER), delay);
    }
  }

  /** Another key for a role: what Netro said of the previous one no longer holds. */
  forgetRole(role) {
    const refusedValue = this.roles[role].refusedValue;
    this.roles[role] = { ...freshRole(), refusedValue };
    this.data.roles[role] = { ...emptyRole(), refused: this.data.roles[role].refused };
    this.reading[role] = undefined;
    if (role === ROLES.CONTROLLER) {
      this.moistureDue = undefined;
    } else {
      this.sensorInfoRead = false;
      this.data.sensorLast = undefined;
    }
    this.save();
  }

  /** Whether the key of a role is the one Netro refused (never re-sent alone). */
  applyRefusal(role) {
    const key = this.config.keys[role];
    const state = this.roles[role];
    if (!key) {
      state.blocked = false;
      return;
    }
    if (state.refusedValue !== undefined) {
      // In this process the refused value is known: only that very value is held.
      state.blocked = state.refusedValue === key;
      return;
    }
    const kept = this.data.roles[role].refused;
    const fp = this.fingerprints(key);
    state.blocked = Boolean(kept && kept.a === fp.a && kept.b === fp.b);
  }

  /** Two 8-bit salted fingerprints of a refused key, of different labels. */
  fingerprints(key) {
    const one = (label) =>
      createHmac('sha256', this.data.salt).update(`${label}:${key}`).digest()[0];
    return { a: one('refused-a'), b: one('refused-b') };
  }

  async stop() {
    this.closed = true;
    this.timers.clearTimeout(this.pollTimer);
    this.timers.clearTimeout(this.storeTimer);
    this.timers.clearTimeout(this.configTimer);
    this.timers.clearTimeout(this.stopTimer);
    for (const handle of this.followTimers) {
      this.timers.clearTimeout(handle);
    }
    this.followTimers.clear();
    this.startAbort?.abort();
    this.publisher.stop();
    if (this.storeOk && this.data) {
      // After the writes in progress (one at a time), never waiting /data without bound.
      const data = this.data;
      await this.within(
        this.saving.then(() => this.store.save(data)),
        TIMINGS.saveTimeout,
      );
    }
  }

  // --- Quota ------------------------------------------------------------------

  today() {
    return utcDate(this.now());
  }

  /** The calls a key has left today: the lower of our count and Netro's word. */
  quotaLeft(role) {
    const quota = this.data?.roles[role].quota;
    if (!quota || quota.day !== this.today()) {
      return API.dailyLimit;
    }
    return Math.max(0, Math.min(API.dailyLimit - quota.used, quota.remaining ?? Infinity));
  }

  /** Counted when the request may leave (the connection is up). */
  countCall(role) {
    const roleData = this.data.roles[role];
    const day = this.today();
    if (roleData.quota?.day === day) {
      roleData.quota.used += 1;
      if (roleData.quota.remaining !== undefined) {
        roleData.quota.remaining = Math.max(0, roleData.quota.remaining - 1);
      }
    } else {
      roleData.quota = { day, used: 1 };
    }
  }

  observe(role, meta) {
    if (!meta || !(meta.limit > 0) || meta.remaining === undefined || !this.data) {
      return;
    }
    const roleData = this.data.roles[role];
    const day = this.today();
    if (roleData.quota?.day !== day) {
      roleData.quota = { day, used: 0 };
    }
    roleData.quota.remaining = meta.remaining;
  }

  /** The reads stop before the reserve kept for the commands. */
  canRead(role) {
    return this.quotaLeft(role) > API.readReserve;
  }

  /** One call of a role: the quota checked (reads only), counted and observed. */
  async request(role, fn, { read = true } = {}) {
    if (read && !this.canRead(role)) {
      throw new NetroError('reserve');
    }
    try {
      const result = await fn({ onLeave: () => this.countCall(role) });
      this.observe(role, result.meta);
      return result;
    } catch (err) {
      this.observe(role, err?.meta);
      throw err;
    }
  }

  // --- Polling ----------------------------------------------------------------

  intervalOf(role) {
    const interval = this.config.pollInterval * 1000;
    return role === ROLES.SENSOR ? Math.max(interval, TIMINGS.sensorInterval) : interval;
  }

  /** When a role is next due (monotonic), or undefined when it is not read at all. */
  dueAt(role, mono) {
    const state = this.roles[role];
    if (!this.config?.keys[role] || state.blocked) {
      return undefined;
    }
    let due = state.nextDue ?? (state.lastTryMono ?? -Infinity) + this.intervalOf(role);
    if (state.pauseDue !== undefined) {
      due = Math.max(due, state.pauseDue);
    }
    if (this.forced.has(role)) {
      due = Math.min(due, Math.max(mono, state.pauseDue ?? mono));
    }
    return due;
  }

  schedule() {
    if (this.closed || !this.config) {
      return;
    }
    this.timers.clearTimeout(this.pollTimer);
    this.pollTimer = undefined;
    const mono = this.monotonic();
    const dues = Object.values(ROLES)
      .map((role) => this.dueAt(role, mono))
      .filter((due) => due !== undefined);
    if (dues.length === 0) {
      return;
    }
    const delay = Math.max(0, Math.min(...dues) - mono);
    this.pollTimer = this.timers.setTimeout(
      () => {
        this.pollTimer = undefined;
        this.poll();
      },
      Math.min(delay, DAY),
    );
  }

  /** One read of the roles due at a time; a call during a read shares it. */
  poll() {
    if (!this.polling) {
      this.polling = this.doPoll()
        .catch((err) => this.logger.error(`Polling failed: ${err?.message ?? err}`))
        .finally(() => {
          this.polling = undefined;
          this.schedule();
        });
    }
    return this.polling;
  }

  async doPoll() {
    const gen = this.gen;
    for (const role of Object.values(ROLES)) {
      const mono = this.monotonic();
      const due = this.dueAt(role, mono);
      if (this.closed || gen !== this.gen || due === undefined || due > mono) {
        continue;
      }
      if (!this.canRead(role)) {
        // The reserve: tried again in an interval (the day may have turned).
        this.roles[role].nextDue = mono + this.intervalOf(role);
        this.forced.delete(role);
        continue;
      }
      await this.markTry(role, mono);
      if (gen !== this.gen || this.closed) {
        return;
      }
      try {
        if (role === ROLES.CONTROLLER) {
          await this.readController(gen);
        } else {
          await this.readSensor(gen);
        }
      } catch (err) {
        if (gen === this.gen && !this.closed) {
          this.onFailure(role, err);
        }
      }
    }
    if (gen === this.gen) {
      // The calls counted during the read are kept.
      this.save();
      this.setStatus();
    }
  }

  /** The try is due again in an interval; its time is in /data before the read. */
  async markTry(role, mono) {
    const state = this.roles[role];
    const forced = this.forced.delete(role);
    if (!forced) {
      state.nextDue = mono + this.intervalOf(role);
      state.lastTryMono = mono;
    }
    this.data.roles[role].lastTry = this.now();
    await this.save();
  }

  /** A read soon, outside the interval (after a command, the "Check" button). */
  force(role) {
    this.forced.add(role);
    this.schedule();
  }

  onSuccess(role) {
    const state = this.roles[role];
    const kept = this.data.roles[role];
    state.failures = 0;
    state.lastError = undefined;
    state.wrongKind = false;
    state.okAt = this.monotonic();
    state.pauseDue = undefined;
    state.quotaPause = false;
    state.blocked = false;
    state.refusedValue = undefined;
    if (kept.pause || kept.refused) {
      kept.pause = undefined;
      kept.refused = undefined;
      this.save();
    }
  }

  onFailure(role, err) {
    const state = this.roles[role];
    const kept = this.data.roles[role];
    const mono = this.monotonic();
    const kind = err instanceof NetroError ? err.kind : 'unexpected';
    if (kind === 'reserve') {
      return;
    }
    state.lastError = err;
    this.logger.warn(`Reading the ${role} failed: ${reasonOf(err)}`);
    if (kind === 'key') {
      state.blocked = true;
      state.refusedValue = this.config.keys[role];
      kept.refused = this.fingerprints(this.config.keys[role]);
      this.reading[role] = undefined;
      this.save();
      return;
    }
    if (kind === 'wrongKind') {
      state.wrongKind = true;
      state.nextDue = mono + Math.max(this.intervalOf(role), 3600_000);
      return;
    }
    if (kind === 'quota') {
      const wall = this.now();
      const reset = err.meta?.reset;
      const nextMidnight = Date.parse(`${utcDate(wall + DAY)}T00:00:00Z`) + 60_000;
      const wait = Math.min(
        Math.max(TIMINGS.pauseMin, (reset ?? nextMidnight) - wall + 60_000),
        TIMINGS.quotaPauseMax,
      );
      state.pauseDue = mono + wait;
      state.quotaPause = true;
      kept.pause = { until: wall + wait, failures: 1, quota: true };
      this.save();
      return;
    }
    state.failures += 1;
    if (kind === 'busy') {
      const grown = TIMINGS.pauseMin * 2 ** Math.min(state.failures - 1, 12);
      const wait = Math.min(Math.max(err.retryAfter ?? grown, TIMINGS.pauseMin), TIMINGS.pauseMax);
      state.pauseDue = mono + wait;
      state.quotaPause = false;
      kept.pause = { until: this.now() + wait, failures: state.failures };
      this.save();
      return;
    }
    const backoff = TIMINGS.backoff[Math.min(state.failures - 1, TIMINGS.backoff.length - 1)];
    state.nextDue = Math.max(state.nextDue ?? mono, (state.lastTryMono ?? mono) + backoff);
  }

  // --- Reads ------------------------------------------------------------------

  /** The controller answer is the configured one: same serial when Netro gives it. */
  checkIdentity(info, role) {
    if (info.kind !== role) {
      throw new NetroError('wrongKind', { sent: true });
    }
    const key = this.config.keys[role];
    if (info.serial !== undefined && info.serial.toLowerCase() !== key.toLowerCase()) {
      throw new NetroError('invalid', { sent: true });
    }
  }

  async readController(gen) {
    const key = this.config.keys.controller;
    const { info, meta } = await this.request(ROLES.CONTROLLER, (o) => this.client.info(key, o));
    if (gen !== this.gen || this.closed) {
      return;
    }
    this.checkIdentity(info, ROLES.CONTROLLER);
    this.onSuccess(ROLES.CONTROLLER);
    const known = { name: info.name, zones: info.zones };
    if (JSON.stringify(known) !== JSON.stringify(this.data.controller)) {
      this.data.controller = known;
      this.save();
      this.publishDevices();
    }
    const serverNow = meta.time ?? this.now();
    let watering;
    let executing;
    if (info.status === 'WATERING') {
      try {
        const { schedules } = await this.request(ROLES.CONTROLLER, (o) =>
          this.client.schedules(key, {
            ...o,
            startDate: utcDate(serverNow - DAY),
            endDate: utcDate(serverNow + DAY),
          }),
        );
        executing = schedules.filter((s) => s.status === 'EXECUTING');
        watering = new Set(executing.map((s) => s.zone));
      } catch (err) {
        // Secondary: the zones stay unknown, the rest is published.
        this.logger.warn(`Reading the schedules failed: ${reasonOf(err)}`);
      }
      if (gen !== this.gen || this.closed) {
        return;
      }
    } else if (info.status === 'ONLINE' || info.status === 'STANDBY') {
      watering = new Set();
      executing = [];
    }
    this.checkStopGuard(info.status, executing);
    if (this.data.start && watering?.has(this.data.start.zone)) {
      // The start is seen: its guard is lifted.
      this.data.start = undefined;
      this.save();
    }
    let moistures;
    const mono = this.monotonic();
    if (this.moistureDue === undefined || mono >= this.moistureDue) {
      this.moistureDue = mono + TIMINGS.moistureInterval;
      try {
        const answer = await this.request(ROLES.CONTROLLER, (o) =>
          this.client.moistures(key, {
            ...o,
            startDate: utcDate(serverNow - 3 * DAY),
            endDate: utcDate(serverNow),
          }),
        );
        const oldest = utcDate(serverNow - TIMINGS.moistureDays * DAY);
        moistures = new Map(
          [...answer.moistures]
            .filter(([, m]) => m.date >= oldest)
            .map(([zone, m]) => [zone, m.moisture]),
        );
      } catch (err) {
        this.logger.warn(`Reading the moistures failed: ${reasonOf(err)}`);
      }
      if (gen !== this.gen || this.closed) {
        return;
      }
    }
    this.reading.controller = { status: info.status, name: info.name, zones: info.zones.length };
    this.pushValues(
      controllerValues(
        this.gladys,
        this.data.controller,
        { status: info.status, watering, moistures },
        this.config,
      ),
    );
  }

  async readSensor(gen) {
    const key = this.config.keys.sensor;
    if (!this.sensorInfoRead) {
      try {
        const { info } = await this.request(ROLES.SENSOR, (o) => this.client.info(key, o));
        if (gen !== this.gen || this.closed) {
          return;
        }
        this.checkIdentity(info, ROLES.SENSOR);
        this.sensorInfoRead = true;
        if (info.name !== this.data.sensor?.name) {
          this.data.sensor = { name: info.name };
          this.save();
          this.publishDevices();
        }
      } catch (err) {
        // The sensor answer of info.json is not described by the manual: only
        // another kind of device, a pause or the quota stops here. A code 1 or
        // 4 is not a refused key: sensor_data.json alone decides it.
        if (
          err instanceof NetroError &&
          ['wrongKind', 'quota', 'busy', 'reserve'].includes(err.kind)
        ) {
          throw err;
        }
        // Not read again before the next start of the integration (quota).
        this.sensorInfoRead = true;
        this.logger.warn(`Reading the sensor information failed: ${reasonOf(err)}`);
      }
    }
    const wallNow = this.now();
    const { sample, meta } = await this.request(ROLES.SENSOR, (o) =>
      this.client.sensorData(key, { ...o, startDate: utcDate(wallNow - DAY) }),
    );
    if (gen !== this.gen || this.closed) {
      return;
    }
    this.onSuccess(ROLES.SENSOR);
    if (!this.data.sensor) {
      this.data.sensor = { name: '' };
      this.save();
      this.publishDevices();
    }
    const serverNow = meta.time ?? this.now();
    const fresh = sample !== undefined && serverNow - sample.time <= TIMINGS.sensorFresh;
    this.reading.sensor = { fresh };
    if (!fresh || (this.data.sensorLast !== undefined && sample.time <= this.data.sensorLast)) {
      return;
    }
    this.data.sensorLast = sample.time;
    this.save();
    this.pushValues(sensorValues(this.gladys, sample));
  }

  pushValues(values) {
    const at = this.monotonic();
    for (const [featureId, value] of values) {
      this.lastValues.set(featureId, { value, at });
      if (this.created.has(featureId)) {
        this.publisher.push(featureId, value);
      }
    }
  }

  // --- Commands ---------------------------------------------------------------

  refusal(text) {
    return new Refusal(word(text, this.config?.language ?? 'fr'));
  }

  /** The target of a command: `{ kind: 'stop' }` or `{ kind: 'start', ith }`. */
  targetOf(feature) {
    const id = String(feature?.external_id ?? '');
    if (id === controllerIds(this.gladys).feature('stop')) {
      return { kind: 'stop' };
    }
    const prefix = this.gladys.externalIds(EXTERNAL_ID_TYPES.ZONE, '0').device.slice(0, -1);
    const match = id.startsWith(prefix)
      ? /^(\d{1,2}):(start|stop)$/.exec(id.slice(prefix.length))
      : null;
    if (match) {
      return { kind: match[2], ith: Number(match[1]) };
    }
    return undefined;
  }

  async setValue(_device, feature, value) {
    // The deadlines count from the arrival of the command, before any wait.
    const received = this.monotonic();
    const target = this.targetOf(feature);
    if (!target) {
      throw this.refusal(ERRORS.unknownDevice);
    }
    if (target.kind === 'stop') {
      // A stop is never held by its value.
      return this.stopCommand(received);
    }
    if (value !== 1) {
      throw this.refusal(ERRORS.badValue);
    }
    return this.startCommand(target.ith, received);
  }

  // --- Stop (never held) ---------------------------------------------------

  async stopCommand(received) {
    // Cancels on arrival a start not sent yet.
    this.stopEpoch += 1;
    this.startAbort?.abort();
    const key = this.config?.keys.controller;
    if (!key) {
      throw this.refusal(ERRORS.noKey);
    }
    const data = this.data ?? emptyData();
    this.data = data;
    const at = this.now();
    // A start that may still be applied keeps the guard on any watering.
    const sticky =
      this.startInFlight ||
      Boolean(data.start && received < this.guardTimes(data.start, TIMINGS.startGuard).until);
    data.stop = {
      at,
      until: at + TIMINGS.stopPending,
      pending: true,
      resends: 0,
      ...(sticky ? { sticky } : {}),
    };
    this.guardMono.set(data.stop, { at: received, until: received + TIMINGS.stopPending });
    data.start = undefined;
    // Not awaited: a stop never waits for /data.
    this.save();
    this.timers.clearTimeout(this.stopTimer);
    this.stopTimer = undefined;
    const outcome = await this.sendStop(key, received);
    if (outcome.ok) {
      return undefined;
    }
    if (outcome.err?.kind === 'key') {
      throw this.refusal(ERRORS.keyRefused);
    }
    throw this.refusal(ERRORS.stopKept(reasonOf(outcome.err)));
  }

  /**
   * Sends stop_water.json within the command budget: once more at once if it
   * could not leave. Not sent or not confirmed: kept pending and sent again
   * by the stop timer.
   */
  async sendStop(key, received) {
    const deadline = received + TIMINGS.commandSendBy;
    const answerBy = received + TIMINGS.commandAnswerBy;
    let tries = 0;
    for (;;) {
      tries += 1;
      try {
        const { meta } = await this.request(
          ROLES.CONTROLLER,
          (o) =>
            this.client.stopWater(key, {
              ...o,
              sendWithin: Math.max(0, deadline - this.monotonic()),
              timeout: Math.max(500, answerBy - this.monotonic()),
            }),
          { read: false },
        );
        this.stopConfirmed(meta);
        return { ok: true };
      } catch (err) {
        if (err?.kind === 'key') {
          this.onFailure(ROLES.CONTROLLER, err);
          this.data.stop = undefined;
          this.save();
          return { ok: false, err };
        }
        if (tries === 1 && !err?.sent && deadline - this.monotonic() > 250) {
          continue;
        }
        if (err?.kind === 'busy' || err?.kind === 'quota') {
          // The reads (and the starts) pause too; the stop itself is never held by it.
          this.onFailure(ROLES.CONTROLLER, err);
        }
        this.logger.warn(`Stopping the watering failed: ${reasonOf(err)}; sent again soon.`);
        this.keepStopPending();
        return { ok: false, err };
      }
    }
  }

  stopConfirmed(meta) {
    const stop = this.data.stop;
    const at = stop?.at ?? this.now();
    const atMono = stop ? this.guardTimes(stop, TIMINGS.stopPending).at : this.monotonic();
    this.data.stop = {
      at,
      until: at + TIMINGS.stopGuard,
      pending: false,
      resends: stop?.resends ?? 0,
      ...(stop?.sticky ? { sticky: true } : {}),
      ...(meta?.time !== undefined ? { server: meta.time } : {}),
    };
    this.guardMono.set(this.data.stop, { at: atMono, until: atMono + TIMINGS.stopGuard });
    // Its follow-up reads are armed here: a configuration saved meanwhile adds none.
    this.stopFollowed = this.data.stop;
    this.save();
    this.followUps();
  }

  keepStopPending() {
    const stop = this.data.stop;
    if (!stop) {
      return;
    }
    stop.pending = true;
    stop.until = Math.max(stop.until, stop.at + TIMINGS.stopPending);
    const times = this.guardTimes(stop, TIMINGS.stopPending);
    times.until = Math.max(times.until, times.at + TIMINGS.stopPending);
    this.save();
    this.armStopRetry();
  }

  /** The next send of a stop kept pending: 20 s, 1 min, 3 min (3 times at most). */
  armStopRetry(delay) {
    const stop = this.data.stop;
    if (!stop?.pending || stop.resends >= TIMINGS.stopResends || this.closed) {
      return;
    }
    this.timers.clearTimeout(this.stopTimer);
    this.stopTimer = this.timers.setTimeout(
      () => {
        this.stopTimer = undefined;
        this.resendStop();
      },
      delay ?? STOP_RETRIES[Math.min(stop.resends, STOP_RETRIES.length - 1)],
    );
  }

  /** Sends a kept or contradicted stop again (counted, 3 times at most). */
  async resendStop() {
    const stop = this.data.stop;
    const key = this.config?.keys.controller;
    const over = Boolean(stop) && this.stopOver(stop);
    if (!stop || !key || stop.resends >= TIMINGS.stopResends || over) {
      if (over) {
        this.data.stop = undefined;
        this.save();
      }
      return;
    }
    stop.resends += 1;
    this.save();
    await this.sendStop(key, this.monotonic());
  }

  /**
   * After a stop, a read still seeing a watering started before it (any
   * watering when a start may have been applied after it, or zones that
   * cannot be read) sends it again.
   */
  checkStopGuard(status, executing) {
    const stop = this.data.stop;
    if (!stop || stop.pending) {
      return;
    }
    if (this.stopOver(stop) || stop.resends >= TIMINGS.stopResends) {
      this.data.stop = undefined;
      this.save();
      return;
    }
    if (status !== 'WATERING') {
      return;
    }
    const contradicted =
      stop.sticky ||
      executing === undefined ||
      executing.length === 0 ||
      stop.server === undefined ||
      executing.some((s) => s.start === undefined || s.start < stop.server);
    if (contradicted) {
      this.logger.warn('A watering is still read after a stop: the stop is sent again.');
      this.resendStop();
    }
  }

  followUps() {
    for (const delay of TIMINGS.followUps) {
      this.later(() => this.force(ROLES.CONTROLLER), delay);
    }
  }

  // --- Start (sensitive: off by default) -------------------------------------

  /**
   * A stop still waiting to be sent holds the starts, within its 10 min only:
   * a stop whose resends are all spent never holds them for good.
   */
  stopRunning() {
    const stop = this.data.stop;
    return Boolean(stop?.pending) && !this.stopOver(stop);
  }

  checkStartAllowed() {
    if (!this.config?.allowStart) {
      throw this.refusal(ERRORS.startDisabled);
    }
    if (!this.config.keys.controller) {
      throw this.refusal(ERRORS.noKey);
    }
  }

  async startCommand(ith, received) {
    this.checkStartAllowed();
    const state = this.roles.controller;
    if (state.blocked) {
      throw this.refusal(ERRORS.keyRefused);
    }
    if (!this.storeOk) {
      throw this.refusal(ERRORS.storeUnreadable);
    }
    if (state.pauseDue !== undefined && received < state.pauseDue) {
      throw this.refusal(state.quotaPause ? ERRORS.quota : ERRORS.paused);
    }
    // The fresh read and the start itself, and what a stop may need after them.
    if (this.quotaLeft(ROLES.CONTROLLER) < 2 + API.stopReserve) {
      throw this.refusal(ERRORS.quota);
    }
    if (this.startInFlight) {
      throw this.refusal(ERRORS.busy);
    }
    if (this.stopRunning()) {
      throw this.refusal(ERRORS.stopRunning);
    }
    if (this.data.start && received < this.guardTimes(this.data.start, TIMINGS.startGuard).until) {
      throw this.refusal(ERRORS.justStarted);
    }
    if (!offeredZones(this.data.controller).some((z) => z.ith === ith)) {
      throw this.refusal(ERRORS.unknownZone);
    }
    const key = this.config.keys.controller;
    const epoch = this.stopEpoch;
    const gen = this.gen;
    const deadline = received + TIMINGS.commandSendBy;
    const abort = new AbortController();
    this.startInFlight = true;
    this.startAbort = abort;
    let guarded = false;
    const stillValid = () => {
      if (this.stopEpoch !== epoch) {
        throw this.refusal(ERRORS.cancelled);
      }
      if (this.gen !== gen || this.closed) {
        throw this.refusal(ERRORS.configChanged);
      }
      this.checkStartAllowed();
      if (this.stopRunning()) {
        throw this.refusal(ERRORS.stopRunning);
      }
    };
    try {
      // The decision is taken on a read made now, never on the last poll.
      let info;
      try {
        ({ info } = await this.request(
          ROLES.CONTROLLER,
          (o) =>
            this.client.info(key, {
              ...o,
              timeout: Math.max(0, received + TIMINGS.startReadBy - this.monotonic()),
              signal: abort.signal,
            }),
          { read: false },
        ));
        this.checkIdentity(info, ROLES.CONTROLLER);
      } catch (err) {
        if (err?.kind === 'cancelled') {
          throw this.refusal(ERRORS.cancelled);
        }
        if (err?.kind === 'key' || err?.kind === 'busy' || err?.kind === 'quota') {
          this.onFailure(ROLES.CONTROLLER, err);
        }
        if (err?.kind === 'key') {
          throw this.refusal(ERRORS.keyRefused);
        }
        throw this.refusal(ERRORS.unknownState);
      }
      stillValid();
      const zone = info.zones.find((z) => z.ith === ith);
      if (!zone || !zone.enabled) {
        throw this.refusal(ERRORS.unknownZone);
      }
      if (info.status !== 'ONLINE' && info.status !== 'WATERING') {
        const status = STATUS_WORDS[info.status] ?? { en: 'unreadable', fr: 'illisible' };
        throw this.refusal(ERRORS.notReady(status));
      }
      // The guard is on disk before the first byte, or nothing leaves.
      const at = this.now();
      this.data.start = { zone: ith, at, until: at + TIMINGS.startGuard };
      const guardAt = this.monotonic();
      this.guardMono.set(this.data.start, { at: guardAt, until: guardAt + TIMINGS.startGuard });
      guarded = true;
      const saved = await this.within(this.save(), Math.max(0, deadline - this.monotonic()));
      if (!saved.ok || saved.value !== true) {
        throw this.refusal(ERRORS.storeUnreadable);
      }
      if (this.monotonic() >= deadline) {
        throw this.refusal(ERRORS.tooSlow);
      }
      stillValid();
      const duration = Math.min(
        WATERING_MINUTES.max,
        Math.max(WATERING_MINUTES.min, Math.round(this.config.wateringMinutes)),
      );
      await this.request(
        ROLES.CONTROLLER,
        (o) =>
          this.client.water(
            key,
            { zone: ith, duration },
            {
              ...o,
              sendWithin: Math.max(0, deadline - this.monotonic()),
              timeout: Math.max(500, received + TIMINGS.commandAnswerBy - this.monotonic()),
              signal: abort.signal,
              beforeSend: () => {
                stillValid();
                // A newer start lifts the guard of an earlier stop (not a contradiction).
                if (this.data.stop) {
                  this.data.stop = undefined;
                  this.save();
                }
              },
            },
          ),
        { read: false },
      );
      this.followUps();
      return undefined;
    } catch (err) {
      const left = !(err instanceof Refusal) && !err?.beforeSend && mayHaveLeft(err);
      if (guarded && !left) {
        // Nothing left: the guard is lifted.
        this.data.start = undefined;
        this.save();
      }
      if (err instanceof Refusal || err?.refusal) {
        throw err;
      }
      if (left) {
        this.followUps();
        if (err?.kind === 'busy') {
          this.onFailure(ROLES.CONTROLLER, err);
        }
        throw this.refusal(ERRORS.sentUnconfirmed(reasonOf(err)));
      }
      switch (err?.kind) {
        case 'late':
          throw this.refusal(ERRORS.tooSlow);
        case 'cancelled':
          throw this.refusal(ERRORS.cancelled);
        case 'key':
          this.onFailure(ROLES.CONTROLLER, err);
          throw this.refusal(ERRORS.keyRefused);
        case 'quota':
          this.onFailure(ROLES.CONTROLLER, err);
          throw this.refusal(ERRORS.quota);
        case 'refused':
          throw this.refusal(ERRORS.refused(reasonOf(err)));
        default:
          // Nothing reached Netro (no connection, no answer before it left).
          throw this.refusal(ERRORS.notSent(reasonOf(err)));
      }
    } finally {
      this.startInFlight = false;
      if (this.startAbort === abort) {
        this.startAbort = undefined;
      }
    }
  }

  // --- Discovery, devices, status ---------------------------------------------

  refreshCreated() {
    this.created = new Set(
      (this.gladys.devices ?? []).flatMap((d) => (d.features ?? []).map((f) => f.external_id)),
    );
  }

  async publishDevices() {
    if (!this.config || !this.data) {
      return;
    }
    const devices = [];
    if (this.config.keys.controller && this.data.controller) {
      devices.push(buildControllerDevice(this.gladys, this.data.controller, this.config));
      for (const zone of offeredZones(this.data.controller)) {
        devices.push(buildZoneDevice(this.gladys, zone, this.config));
      }
    }
    if (this.config.keys.sensor && this.data.sensor) {
      devices.push(buildSensorDevice(this.gladys, this.data.sensor, this.config));
    }
    await this.gladys
      .publishDiscoveredDevices(devices)
      .catch((err) =>
        this.logger.warn(`Publishing the discovered devices failed: ${err?.message ?? err}`),
      );
  }

  async scan() {
    await this.publishDevices();
  }

  async deviceCreated(device) {
    this.refreshCreated();
    const mono = this.monotonic();
    for (const feature of device?.features ?? []) {
      const last = this.lastValues.get(feature.external_id);
      // Only a value read within the interval: nothing stale is republished as new.
      if (last && this.config && mono - last.at <= this.config.pollInterval * 1000) {
        this.publisher.push(feature.external_id, last.value);
      }
    }
  }

  async deviceDeleted(device) {
    this.refreshCreated();
    if (device?.external_id) {
      this.publisher.forget(device.external_id);
    }
  }

  roleStatus(role) {
    const state = this.roles[role];
    if (this.config.problems[role] === 'invalid') {
      return { ok: false, text: T.invalidKey(role) };
    }
    if (!this.config.keys[role]) {
      return undefined;
    }
    if (state.blocked) {
      return { ok: false, text: T.refused(role) };
    }
    if (state.wrongKind) {
      return { ok: false, text: T.wrongKind(role) };
    }
    const mono = this.monotonic();
    if (state.pauseDue !== undefined && mono < state.pauseDue) {
      return state.quotaPause
        ? { ok: false, text: T.quota(role) }
        : { ok: false, text: T.paused(role, Math.ceil((state.pauseDue - mono) / 60_000)) };
    }
    if (!this.canRead(role)) {
      return { ok: false, text: T.reserve(role) };
    }
    if (state.lastError) {
      return { ok: false, text: T.failed(role, reasonOf(state.lastError)) };
    }
    const reading = this.reading[role];
    if (!reading) {
      return { ok: false, text: T.waiting };
    }
    if (role === ROLES.CONTROLLER) {
      const status = STATUS_WORDS[reading.status] ?? { en: 'status unknown', fr: 'état inconnu' };
      return { ok: true, text: T.ok(controllerName(this.data.controller), reading.zones, status) };
    }
    const name = sensorName(this.data.sensor);
    return reading.fresh
      ? { ok: true, text: T.sensorOk(name) }
      : { ok: true, text: T.sensorStale(name) };
  }

  statusOf() {
    if (this.configFailed || !this.config) {
      return { connected: false, message: T.configFailed };
    }
    const parts = Object.values(ROLES)
      .map((role) => this.roleStatus(role))
      .filter(Boolean);
    if (parts.length === 0) {
      return { connected: false, message: T.noKey };
    }
    const texts = parts.map((p) => p.text);
    if (!this.storeOk) {
      texts.push(T.storeUnreadable);
    }
    return { connected: parts.every((p) => p.ok), message: join(texts) };
  }

  setStatus() {
    if (this.closed) {
      return;
    }
    const { connected, message } = this.statusOf();
    const key = JSON.stringify([connected, message]);
    if (key === this.lastStatus) {
      return;
    }
    this.lastStatus = key;
    this.gladys
      .setConnectionStatus(connected, message)
      .catch((err) => this.logger.warn(`setConnectionStatus failed: ${err?.message ?? err}`));
  }

  /**
   * The "Check" button: a refused key is tried once again; otherwise a read
   * only when due (never sooner than the interval). Answers the status and the
   * calls left today.
   */
  async check() {
    if (!this.config) {
      return word(T.configFailed, 'fr');
    }
    let retried = false;
    for (const role of Object.values(ROLES)) {
      const state = this.roles[role];
      if (state.blocked && this.config.keys[role]) {
        state.blocked = false;
        this.forced.add(role);
        retried = true;
      }
    }
    // Answered within the time Gladys gives the action: the current state otherwise.
    const by = this.monotonic() + TIMINGS.checkWithin;
    if (this.polling) {
      await this.within(this.polling, by - this.monotonic());
    }
    const mono = this.monotonic();
    const due = Object.values(ROLES).some((role) => {
      const at = this.dueAt(role, mono);
      return at !== undefined && at <= mono;
    });
    if ((due || retried) && this.monotonic() < by) {
      await this.within(this.poll(), by - this.monotonic());
    }
    // A key still refused after its retry stays held.
    for (const role of Object.values(ROLES)) {
      this.applyRefusal(role);
    }
    this.setStatus();
    const { message } = this.statusOf();
    const language = this.config.language;
    const lines = [word(message, language)];
    if (this.config.keys.controller) {
      lines.push(word(T.quotaLeft(this.quotaLeft(ROLES.CONTROLLER)), language));
    }
    if (!due && !retried) {
      const next = Object.values(ROLES)
        .map((role) => this.dueAt(role, mono))
        .filter((at) => at !== undefined);
      if (next.length > 0) {
        lines.push(word(T.checkNotDue(Math.ceil((Math.min(...next) - mono) / 1000)), language));
      }
    }
    return lines.join(' ');
  }
}
