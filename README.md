# gladys-netro

Unofficial [Gladys Assistant](https://gladysassistant.com) external
integration for the **Netro** sprinkler controllers (Sprite, Spark, Pixie) and
the **Whisperer** sensors, through the official Netro Public API (cloud, the
serial number of each device is its key). Not affiliated with Netro, Inc.

- The controller: status, watering now, standby, a "Stop all watering" button.
- Each enabled zone: watering now, soil moisture (estimated daily by Netro),
  "Start watering" and "Stop all watering" buttons (never a switch).
- The Whisperer sensor: soil moisture, temperature, light.
- **Starting a zone is off by default** (it opens a valve); the watering length
  is capped at 60 minutes; stopping is never held by the option, a pause, the
  calls kept aside, a refused serial number or a command in progress (it is
  refused unsent only without the serial number of the controller: see the
  guides).
- The daily quota of Netro (2,000 calls per serial number) is counted: the reads
  stop 100 calls before it, for the commands.

Never tested with a real device: built from the manual of the Netro Public API
and checked against a fake server shaped after it. Reports welcome.

Guides: [français](docs/fr.md) · [English](docs/en.md)

## Development

```bash
npm install
npm run format:check && npm run lint && npm test && npm run audit
npx --yes github:GladysAssistant/integration-store .   # store admission checks
npm run cover                                          # regenerates cover.png
node scripts/mutants.mjs                               # the mutants of scripts/mutants.json
```

See [CLAUDE.md](CLAUDE.md) for the architecture and the rules, and
[TODO.md](TODO.md) for what remains to confirm on a real controller.

## License

Apache-2.0. Third-party notices: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Netro and its logo are trademarks of Netro, Inc. This integration is unofficial and is not affiliated with, endorsed or sponsored by Netro, Inc.
