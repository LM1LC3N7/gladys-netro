// -----------------------------------------------------------------------------
// The only network access of the integration: one HTTPS request to the Netro
// Public API (plain HTTP only for the tests' local servers). A deadline for
// the whole exchange, a size cap on the body (cut before it is complete), no
// redirect followed, no keep-alive, one connection per request (never two
// requests on one connection). Resolves { status, headers, body } for any
// status; rejects a NetroError for the transport failures, with `sent` true as
// soon as the request may have left. `sendWithin`: the connection (TLS
// included) must be up within this many ms, else nothing is written (a
// command never leaves late). `beforeSend`: the last check of a command, once
// connected, right before the first byte is written. The URL of a GET carries
// the key: it is never put in an error nor a log line. Adapted from
// LM1LC3N7/gladys-yardian (same author, Apache-2.0).
// -----------------------------------------------------------------------------

import http from 'node:http';
import https from 'node:https';
import { USER_AGENT } from '../constants.js';
import { NetroError } from './errors.js';

function transportError(err, sent) {
  const code = String(err?.code ?? '');
  if (code.startsWith('HPE_')) {
    return new NetroError('invalid', { sent });
  }
  // Only our own words: a system message may carry the URL.
  return new NetroError('unreachable', { sent });
}

/**
 * @param {object} options
 * @param {string} options.method GET or POST
 * @param {URL} options.url
 * @param {Buffer} [options.body] JSON
 * @param {number} options.timeout ms for the whole exchange
 * @param {number} [options.sendWithin] ms to have the connection up, else not sent
 * @param {number} options.maxBytes body size cap
 * @param {() => void} [options.beforeSend] if it throws, nothing is sent and
 *   its error is passed on with `beforeSend` set
 * @param {AbortSignal} [options.signal] aborted before the connection is up:
 *   'cancelled', nothing sent; ignored once the request may have left
 */
export function httpRequest({
  method = 'GET',
  url,
  body,
  timeout,
  sendWithin,
  maxBytes,
  beforeSend,
  signal,
}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req = null;
    let connected = false;

    const finish = (error, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(sendTimer);
      signal?.removeEventListener('abort', onAbort);
      if (error) {
        req?.destroy();
        reject(error);
      } else {
        resolve(value);
      }
    };
    const timer = setTimeout(
      () => finish(new NetroError('timeout', { sent: connected })),
      Math.max(0, timeout),
    );
    const sendTimer =
      sendWithin === undefined
        ? null
        : setTimeout(
            () => {
              if (!connected) {
                finish(new NetroError('late'));
              }
            },
            Math.max(0, sendWithin),
          );
    const onAbort = () => {
      if (!connected) {
        finish(new NetroError('cancelled'));
      }
    };
    if (signal?.aborted) {
      finish(new NetroError('cancelled'));
      return;
    }
    signal?.addEventListener('abort', onAbort);
    const markConnected = () => {
      if (connected || settled) {
        return;
      }
      clearTimeout(sendTimer);
      if (beforeSend) {
        try {
          beforeSend();
        } catch (err) {
          err.beforeSend = true;
          err.sent = false;
          finish(err);
          return;
        }
      }
      connected = true;
      req.end(body);
    };

    try {
      const secure = url.protocol === 'https:';
      if (!secure && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
        // Plain HTTP is for the tests' local servers only.
        throw new Error('plain http');
      }
      const transport = secure ? https : http;
      req = transport.request(url, {
        method,
        agent: false,
        headers: {
          accept: 'application/json',
          'user-agent': USER_AGENT,
          connection: 'close',
          ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}),
        },
      });
      req.on('response', (res) => {
        const chunks = [];
        let size = 0;
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) {
          finish(new NetroError('tooLarge', { sent: true }));
          return;
        }
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            finish(new NetroError('tooLarge', { sent: true }));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          finish(null, {
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on('error', (err) => finish(transportError(err, true)));
      });
      // The TLS handshake is part of "connected": nothing leaves before it.
      req.on('socket', (socket) => {
        const event = secure ? 'secureConnect' : 'connect';
        if (!socket.connecting && (!secure || socket.authorized !== undefined)) {
          markConnected();
        } else {
          socket.once(event, markConnected);
        }
      });
      req.on('error', (err) => finish(transportError(err, connected)));
    } catch (err) {
      finish(transportError(err, false));
    }
  });
}
