# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

### Added

- Netro controllers through the Netro Public API: status, watering now,
  standby, the zones watering, the soil moisture of each zone.
- The Whisperer sensor: soil moisture, temperature, light.
- Start watering a zone (off by default, 1 to 60 minutes) and stop all
  watering (never held; kept and sent again when it could not leave).
- The daily quota of Netro counted, with calls kept for the commands.
