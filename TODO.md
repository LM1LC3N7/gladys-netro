# TODO

## To confirm on a real controller

- [ ] `info.json` with a Whisperer serial: is it `data.sensor` (name, serial,
      status)? Unknown shapes are tolerated: the name falls back to "Netro
      Whisperer", the sensor data are still read.
- [ ] `sunlight` of `sensor_data.json`: klux as the manual says (published ×
      1000 in lux)?
- [ ] Does every call cost one token (`token_remaining` down by one)? The
      count assumes it; Netro's own figure wins when lower.
- [ ] `water.json` while the controller is WATERING another zone: queued or
      parallel? The start is allowed in ONLINE and WATERING.
- [ ] Does a schedule started by `water.json` show as EXECUTING within 15 s
      (the first follow-up read)?
- [ ] `stop_water.json` while the quota is spent (code 3): refused like the
      reads? Then the stop is kept and sent again 3 times, without effect.
- [ ] The HTTP status of the errors other than code 1 (only 400 seen, for
      code 1, on 2026-12-04).

## Later

- [ ] Several controllers and sensors (one serial number each).
- [ ] The next watering of each zone (schedules VALID), the rain delay
      (`no_water.json`, protective) and the standby (`set_status.json`).
- [ ] Scene actions (water a zone for N minutes, stop), a dashboard widget.
- [ ] "Already watering: nothing sent" (needs one more call before a start).
- [ ] An HTTPS test on a local TLS server (the kit certificates were left out
      of the repository on purpose).

## Next patch

- [ ] A guard of /data dated in the future (the wall clock set back across a
      restart) is dropped by `sanitize` (mutant "a guard dated in the future
      kept"): a pending stop is then lost at that restart. Bring it back with
      `at` clamped to now instead, with a test.

- Review r2 minors (`_lots/lot28/reviews/netro-r2.md`): m1, a click on "Check" during the ≤ 2 s /data load reads Netro despite a 429 pause kept in /data and shows "/data unreadable" (one call): await `this.loading` in `check()` and `doPoll()`, with a test; m2, a pending stop is dropped if the wall clock goes back during a restart (`sanitize` drops a future date): bring `at` back to the load time for a pending stop instead of dropping it.

## Mutants

- Equivalent, not killed: "the stop resends without limit" (the bound of
  `armStopRetry` removed): `resendStop` checks the same bound before sending.

## Decisions

- **Logo (2026-12-05)**: none. netrohome.com: no press kit, media page or brand rules; logo not used, notice kept.
- Version 0.1.0 set by hand in package.json, package-lock.json, the manifest
  and the `docker_image` tag; the version is read from package.json at run
  time (User-Agent), never written in the code nor the tests.
- Reference: the Netro Public API manual (netrohome.com/en/shop/articles/10,
  2021-03-03), checked on 2026-12-04: the API answers
  (`info.json?key=x` -> HTTP 400, code 1, `token_limit` 0). No code ported;
  no third-party library. Neighbour followed: LM1LC3N7/gladys-yardian
  (sprinklers, command safety), clock model gladys-iskra, virtual clock copied
  from gladys-testkit (tests only).
- No real key: tested on a fake Netro API shaped after the manual
  (test/helpers/fakeNetro.js); the test serials are built at run time.
- Manifest: `transports` cloud, `countries` ["US"], `gladys_version` >=5.3.0,
  categories appliances + environment, no `keywords`.
- External ids (frozen): `netro:controller`, `netro-zone:<ith>`,
  `netro-sensor:sensor`; the serial number is the API key, a secret, so it is
  never in an id: one controller and one sensor per configuration; a new
  serial keeps the same Gladys devices (zones by their Netro `ith`).
- Feature keys: controller `status` (text), `watering`, `standby`, `stop`;
  zone `watering`, `moisture`, `start`, `stop`; sensor `moisture`,
  `temperature`, `light`. Buttons `button`/`push`, states read-only: no
  switch, no commandable binary. Names ≤ 30 characters.
- Every Stop button calls `stop_water.json`, which stops the whole controller
  (the API has no per-zone stop): said in the docs and the button name.
- Quota: 2,000 calls a day per key, reset at midnight UTC. Counted when the
  connection is up (`onLeave`), kept in /data by UTC day (wall clock: the only
  decision on it, with /data); Netro's `token_remaining` wins when lower. Reads
  stop at 100 calls left (kept for the commands); code 3 pauses until
  `token_reset` (+1 min, at most 25 h). Reads: info.json per interval (2 min at
  least: 720 a day), schedules.json only while WATERING, moistures.json hourly,
  sensor_data.json every 30 min, sensor info.json once per process.
- Errors: code 1 or 4 in an HTTP 400 = the key refused (persisted as two 8-bit
  salted fingerprints of different labels, the value kept in memory only;
  a new key is always tried in-process even when its fingerprints coincide;
  lifted by a success, the "Check" button tries once). 401/403, an unknown
  code, an unreadable body are never a refusal. 429, 5xx, code 5: pause
  1 min to 6 h (Retry-After kept, growing), persisted. Other failures: 1, 2,
  5, 15 min, never sooner than the interval.
- A command failure "may have left" unless Netro documents it as a refusal
  (codes 1, 3, 4, 6) or nothing left (late, cancelled, beforeSend): then
  "sent, without confirmation", guard kept, follow-up reads at 15 s and 45 s.
- Start: sensitive, off by default; checked on arrival, after a fresh
  info.json read (timeout 2.2 s from arrival) and in `beforeSend`; zone
  enabled and status ONLINE or WATERING; length bounded 1..60 min on the value
  written; start guard saved (awaited, bounded by the 3.5 s deadline) before
  the first byte, lifted when a read shows the zone watering or after 2 min;
  one start at a time; refused while a stop is pending.
- Stop: protective, never held by the option, a pause, the read reserve, a
  refused key, a read or start in progress, nor /data (its guard is saved
  without waiting). Cancels a start not sent yet (epoch checked in
  `beforeSend`, abort of its connection). Sent within 3.5 s, once more at once
  when it could not leave; kept pending in /data and resent after 20 s, 1 min,
  3 min (3 at most, 10 min); a pending stop leaves at start() before the first
  read. Not before `getConfig()`: the key is a secret, only in the config.
  Guard of 2 min after a confirmed stop: a read seeing WATERING with an
  EXECUTING schedule started before the stop (server time of the stop answer),
  or no readable schedule, sends it again (3 at most); `sticky` (a start in
  flight or within its guard at the stop) sends it again for any watering. A
  newer start lifts the stop guard right before its first byte.
- Sensor: the latest sample with a readable time, published once (its time
  kept in /data), only when ≤ 2 h old against the server time (`meta.time`,
  the wall clock when missing). `connected` does not clear this source-time
  deduplication; it clears the SDK's published-state memory, and values come
  back with the next read only (nothing stale republished).
- /data: unreadable (EACCES, EIO, directory, cut JSON, > 1 MB, or slower than
  2 s) is not empty: nothing is written over it, it is read again every 10 s,
  starts are refused meanwhile; what happened in memory is merged at the
  reload. Every save is bounded (2 s), `stop()` too.
- getConfig() failing in `connected`: retried after 5 s, 15 s, 1 min, then
  every 5 min, with a status.
- The publisher has no idle timer (a flush is armed when a value is pending).
- One start at a time per controller, and none within the 2-min guard of the
  previous one until a read shows it watering: a scene starting several zones
  in a row gets the later ones refused ("a zone was started just now"). Stops
  are never limited (a scene stopping 5 zones sends 5 stops).
- Review r1 (2026-12-04): a start is refused unless its two calls leave
  `API.stopReserve` (10) for a stop and its 3 resends; the commands are counted
  like the reads. Commands leave within 2.8 s and are answered within 3.5 s
  (the fresh read of a start within 1.8 s); an answer under 1 s is not
  possible while the answer says whether Netro took the command (cloud round
  trip). The start and stop guards live on the monotonic clock (`guardTimes`),
  their wall times only in /data, converted once at the load. `sticky` is kept
  in /data; a stop guard alive at a restart gets its follow-up reads. A pending
  stop holds the starts for its 10 minutes only. A code 1 or 4 on the sensor
  info.json is logged, never a refusal. A 429/5xx/code 3 on a stop pauses the
  reads; "Check" answers within 25 s; `stop()` writes /data after the queue.
- 2026-12-08 — Trademark holder: Netro, Inc., read in the privacy policy https://www.netrohome.com/privacy.
