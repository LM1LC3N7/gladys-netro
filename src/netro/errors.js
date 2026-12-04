// -----------------------------------------------------------------------------
// The failures of a request to the Netro Public API, by kind. Messages are our
// own words only: never a URL (a GET carries the key in its query), a body nor
// a header.
// -----------------------------------------------------------------------------

/**
 * - timeout:     no complete answer in time
 * - unreachable: no connection, or a connection lost
 * - late:        a command could not leave before its deadline (nothing sent)
 * - cancelled:   cancelled before its connection was up (nothing sent)
 * - busy:        HTTP 429 or 5xx, or Netro code 5 (internal error): a pause
 * - quota:       Netro code 3, the daily calls of the key are spent
 * - key:         Netro code 1 (invalid key) or 4 (not a device or a sensor),
 *                in an HTTP 400 answer: the serial number is refused
 * - refused:     Netro code 6 (parameter error): the request was not taken
 * - http:        another HTTP status, or an error code the manual does not list
 * - invalid:     not the JSON envelope the Netro API answers
 * - tooLarge:    the answer exceeds the size cap
 */
export class NetroError extends Error {
  constructor(kind, { status, sent = false, retryAfter, code, meta } = {}) {
    super(status ? `${kind} (HTTP ${status})` : code !== undefined ? `${kind} (${code})` : kind);
    this.name = 'NetroError';
    this.kind = kind;
    this.status = status;
    this.sent = sent;
    this.retryAfter = retryAfter;
    this.code = code;
    this.meta = meta;
  }
}

/** A short reason for the logs and the user: the kind, and the status if any. */
export const reasonOf = (err) => (err instanceof NetroError ? err.message : 'unexpected error');

/**
 * Whether a failed command may have been carried out: Netro documents codes
 * 1, 3, 4 and 6 as refusals (nothing done); anything else that left (429,
 * 5xx, code 5, an unknown code, no answer) may have been.
 */
export const mayHaveLeft = (err) =>
  !(err instanceof NetroError) ||
  (err.sent && !['key', 'quota', 'refused', 'late', 'cancelled'].includes(err.kind));
