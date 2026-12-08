# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

## [0.1.3] - 2026-12-08

### Changed

- Trademark notice: fixed the punctuation of the holder name (Netro, Inc.)

## [0.1.2] - 2026-12-05

### Changed

- Trademark notice for Netro and its logo (README, docs, third-party notices)

## [0.1.1] - 2026-12-04

### Added

- Netro controllers through the Netro Public API: status, watering now,
  standby, the zones watering, the soil moisture of each zone.
- The Whisperer sensor: soil moisture, temperature, light.
- Start watering a zone (off by default, 1 to 60 minutes) and stop all
  watering (never held; kept and sent again when it could not leave).
- The daily quota of Netro counted, with calls kept for the commands, and the
  last 10 calls kept for stopping (a start that would spend them is refused).
- Commands answered within 3.5 s; a start that never reached Netro says
  "nothing sent", not "Netro refused".
- The start and stop guards and the stop resends follow the monotonic clock: a
  system time set forward or back never ends a pending stop nor lifts the start
  guard early.
- A stop guard survives a restart (its "any watering" mark included), and the
  controller is read again within its remaining time.
- An error of the sensor `info.json` (code 1 or 4) never refuses the sensor
  serial number; `sensor_data.json` alone decides.
- A 429, 5xx or code 3 answered to a stop pauses the reads too (the stop is
  still sent again); the "Check" button answers within 25 s.
- A stop that could never leave holds the starts for its 10 minutes only.

[Unreleased]: https://github.com/LM1LC3N7/gladys-netro/compare/v0.1.3...HEAD
[0.1.3]: https://github.com/LM1LC3N7/gladys-netro/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/LM1LC3N7/gladys-netro/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/LM1LC3N7/gladys-netro/releases/tag/v0.1.1
