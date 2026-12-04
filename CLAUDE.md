# CLAUDE.md

Project rules for coding assistants (Claude Code reads this file) and for
human contributors.

## What this is

A Gladys Assistant **external integration** of type `device`: a Node.js
service (Node 22+, ESM, no build step) in its own sandboxed Docker container,
talking to Gladys through `@gladysassistant/integration-sdk`. It reads a
**Netro** sprinkler controller and a **Whisperer** sensor through the Netro
Public API (cloud, `api.netrohome.com`, the serial number is the key) and
exposes the controller, its enabled zones and the sensor as Gladys devices,
with start and stop buttons. Unofficial: not affiliated with Netro Inc.

## Commands

```bash
npm install
npm test                                  # node --test, the built-in runner
node --test test/commands.test.js         # one file
npm run lint                              # ESLint
npm run format:check                      # Prettier, as the CI runs it
npm run audit                             # npm audit --omit=dev
npm run cover                             # regenerates cover.png (800×534)
node scripts/mutants.mjs                  # mutants of scripts/mutants.json
npx github:GladysAssistant/integration-store .   # store admission checks
```

## Architecture

```
index.js               SDK wiring only (handlers registered before connect())
src/handlers.js        the SDK handlers -> NetroApp (shared with the tests)
src/app.js             polling, quota, pauses, refused keys, start/stop, status
src/netro/http.js      the only network access: one HTTPS request, bounded
src/netro/client.js    the NPA envelope and error codes, the calls
src/netro/parse.js     strict parsing of the answers
src/netro/errors.js    the failure kinds; mayHaveLeft()
src/model.js           Gladys devices and values (pure)
src/store.js           /data (never a serial number), sanitize, FileStore
src/publisher.js       states within 300 per minute
src/config.js          the configuration, normalized
src/i18n.js            the texts, English and French
test/                  node --test on the SDK's fake Gladys, a fake Netro API
                       (test/helpers/fakeNetro.js) and the virtual clock
                       (test/kit/clock.mjs, from gladys-testkit)
```

## Rules

- **External ids are frozen**: `netro:controller`, `netro-zone:<ith>`,
  `netro-sensor:sensor`, and the feature keys in src/model.js. The serial
  number never enters an id, a log, a status, an error or /data.
- **Starting opens a valve**: off by default, checked on arrival, after the
  fresh read and in `beforeSend`; the guard is saved to /data before the first
  byte. Never a `switch` nor a commandable `binary`.
- **Stopping is never held** except without a controller serial number; see the
  header of src/app.js for the full rules, and keep docs/*.md in sync.
- **Two clocks**: `monotonic` for every pace, pause, guard and deadline;
  `now` (wall) only for /data and the UTC day of the quota.
- **Quota**: 2,000 calls a day per key, commands counted; reads stop 100
  calls before it; a start is refused unless its 2 calls leave
  `API.stopReserve` (10) for a stop and its 3 resends.
- **Guards** (start, stop pending or confirmed) live on `monotonic` in memory
  (`guardTimes`, a WeakMap), their wall times only in /data, converted once at
  the load. A secondary route (schedules, moistures, the sensor info.json)
  never refuses a key.
- New guards get a mutant in scripts/mutants.json and a test that kills it.
- Versions belong to the Release workflow; the version is read from
  package.json at run time, never written in the code nor the tests.
- Every user-visible change adds a line under `## [Unreleased]` in
  CHANGELOG.md. User texts are in English and French.
