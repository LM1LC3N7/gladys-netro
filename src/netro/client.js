// -----------------------------------------------------------------------------
// The Netro Public API (NPA v1): the envelope `{ status, meta, data, errors }`
// read, the error codes of the manual mapped to kinds (src/netro/errors.js),
// and the calls the integration makes. The key (the serial number) goes in the
// query of a GET and the JSON body of a POST, never anywhere else.
// -----------------------------------------------------------------------------

import { API, LIMITS, TIMINGS } from '../constants.js';
import { NetroError } from './errors.js';
import { httpRequest } from './http.js';
import { metaOf, parseInfo, parseMoistures, parseSchedules, parseSensorData } from './parse.js';

/** Retry-After in ms (seconds or an HTTP date against the `Date` header), or undefined. */
export function retryAfterOf(headers) {
  const raw = headers?.['retry-after'];
  if (typeof raw !== 'string' || raw.length > 64) {
    return undefined;
  }
  if (/^\d{1,7}$/.test(raw.trim())) {
    return Number(raw.trim()) * 1000;
  }
  const at = Date.parse(raw);
  const date = Date.parse(headers?.date ?? '');
  // Without a readable Date header, an HTTP date cannot be compared.
  return Number.isFinite(at) && Number.isFinite(date) ? Math.max(0, at - date) : undefined;
}

/** The answer of a request -> `{ data, meta }`, or throws a NetroError. */
export function readEnvelope({ status, headers, body }) {
  if (status === 429 || status >= 500) {
    throw new NetroError('busy', { status, sent: true, retryAfter: retryAfterOf(headers) });
  }
  let json;
  try {
    json = JSON.parse(body.toString('utf8'));
  } catch {
    throw new NetroError(status >= 200 && status < 300 ? 'invalid' : 'http', {
      status: status >= 200 && status < 300 ? undefined : status,
      sent: true,
    });
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    throw new NetroError('invalid', { sent: true });
  }
  const meta = metaOf(json.meta);
  if (json.status === 'OK' && status >= 200 && status < 300) {
    return { data: json.data ?? {}, meta };
  }
  if (json.status !== 'ERROR') {
    throw new NetroError(status >= 200 && status < 300 ? 'invalid' : 'http', {
      status: status >= 200 && status < 300 ? undefined : status,
      sent: true,
    });
  }
  const first = Array.isArray(json.errors) ? json.errors[0] : undefined;
  const code = Number.isInteger(first?.code) ? first.code : undefined;
  const c = API.codes;
  let kind = 'http';
  if ((code === c.INVALID_KEY || code === c.INVALID_DEVICE) && status === 400) {
    kind = 'key';
  } else if (code === c.LIMIT) {
    kind = 'quota';
  } else if (code === c.INTERNAL) {
    kind = 'busy';
  } else if (code === c.PARAMETER) {
    kind = 'refused';
  }
  throw new NetroError(kind, {
    code: code ?? 'none',
    sent: true,
    meta,
    retryAfter: retryAfterOf(headers),
  });
}

export class NetroClient {
  /**
   * @param {object} [options]
   * @param {Function} [options.request] the transport (tests replace it)
   * @param {string} [options.base] the API root (tests use a local server)
   */
  constructor({ request = httpRequest, base = API.base } = {}) {
    this.request = request;
    this.base = base;
  }

  /**
   * One call. `onLeave()` runs right before the first byte (after
   * `beforeSend`): the call is then counted against the daily quota.
   */
  async call({
    method = 'GET',
    path,
    key,
    query = {},
    body = {},
    timeout = TIMINGS.requestTimeout,
    sendWithin,
    beforeSend,
    onLeave,
    signal,
  }) {
    const url = new URL(path, this.base);
    let payload;
    if (method === 'GET') {
      url.searchParams.set('key', key);
      for (const [name, value] of Object.entries(query)) {
        if (value !== undefined) {
          url.searchParams.set(name, value);
        }
      }
    } else {
      payload = Buffer.from(JSON.stringify({ key, ...body }));
    }
    const answer = await this.request({
      method,
      url,
      body: payload,
      timeout,
      sendWithin,
      maxBytes: LIMITS.responseBytes,
      beforeSend: () => {
        beforeSend?.();
        onLeave?.();
      },
      signal,
    });
    return readEnvelope(answer);
  }

  async info(key, options = {}) {
    const { data, meta } = await this.call({ ...options, path: 'info.json', key });
    const info = parseInfo(data);
    if (!info) {
      throw new NetroError('invalid', { sent: true, meta });
    }
    return { info, meta };
  }

  async schedules(key, { startDate, endDate, ...options } = {}) {
    const { data, meta } = await this.call({
      ...options,
      path: 'schedules.json',
      key,
      query: { start_date: startDate, end_date: endDate },
    });
    if (!Array.isArray(data?.schedules)) {
      throw new NetroError('invalid', { sent: true, meta });
    }
    return { schedules: parseSchedules(data), meta };
  }

  async moistures(key, { startDate, endDate, ...options } = {}) {
    const { data, meta } = await this.call({
      ...options,
      path: 'moistures.json',
      key,
      query: { start_date: startDate, end_date: endDate },
    });
    if (!Array.isArray(data?.moistures)) {
      throw new NetroError('invalid', { sent: true, meta });
    }
    return { moistures: parseMoistures(data), meta };
  }

  async sensorData(key, { startDate, ...options } = {}) {
    const { data, meta } = await this.call({
      ...options,
      path: 'sensor_data.json',
      key,
      query: { start_date: startDate },
    });
    if (!Array.isArray(data?.sensor_data)) {
      throw new NetroError('invalid', { sent: true, meta });
    }
    return { sample: parseSensorData(data), meta };
  }

  /** Waters one zone for `duration` minutes (bounded by the caller). */
  async water(key, { zone, duration }, options = {}) {
    return this.call({
      ...options,
      method: 'POST',
      path: 'water.json',
      key,
      body: { zones: [zone], duration },
    });
  }

  /** Stops the watering running and the manual schedules left. */
  async stopWater(key, options = {}) {
    return this.call({ ...options, method: 'POST', path: 'stop_water.json', key });
  }
}
