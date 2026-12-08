# Netro

This integration connects a **Netro** sprinkler controller (Sprite, Spark,
Pixie) and, if you have one, a **Whisperer** sensor to Gladys, through the
**official Netro Public API** (`api.netrohome.com`). An internet connection is
needed: Netro offers no local API.

Unofficial integration, not affiliated with Netro, Inc.

Never tested with a real device: it was written from the manual of the Netro Public API and checked
against a fake server giving its answers.

## What you get

- **The controller**: its status (online, watering, standby, offline…),
  "Watering now", "Standby", and the "Stop all watering" button.
- **Each enabled zone**: "Watering" (yes/no), "Soil moisture" (%, estimated by
  Netro once a day), and the "Start watering" and "Stop all watering" buttons.
- **The Whisperer sensor**: soil moisture (%), temperature (°C), light (lux).

## Setup

1. In the Netro app, open **Settings**, your controller, and note its **serial
   number**. For a sensor: **Settings**, **Sensors**, serial number.
2. In Gladys, type these numbers in the configuration of the integration. The
   serial number is the key of the Netro API and gives full access to the
   device: Gladys keeps it in its database and never shows it again, and the
   integration sends it only to Netro. It is in no log, no status and no file of
   the integration.
3. Add the controller, its zones and the sensor from the **Discovery** tab.

The **Check the devices** button shows what Netro answered and the calls left
today. It does not read sooner than the refresh interval; after a refused serial
number, it tries it once again.

## Reads and the Netro quota

Netro gives each serial number **2,000 calls a day**, reset at midnight UTC.
The integration reads:

- the controller every 5 minutes by default (2 to 60 minutes), plus the list of
  waterings only while it waters;
- the moisture of the zones once an hour;
- the sensor every 30 minutes (it measures about once an hour); a sample older
  than two hours is not published, and a sample is published once.

The calls of the day are counted and kept in `/data`, commands included. The
reads stop 100 calls before the limit, to keep room for starting and stopping.
The last 10 calls are kept for stopping (the stop and its 3 resends, plus a
margin): a start that would not leave them is refused unsent. When Netro asks to
wait (HTTP 429 or 5xx), the reads stop for 1 minute to 6 hours; when the calls
of the day are spent, until the reset.

A serial number Netro refused is not sent again: only two 8-bit fingerprints are
kept in `/data`. It is tried again when you type another one or click **Check
the devices**.

## Starting and stopping

These are buttons, not switches: a "turn everything off" or a voice assistant
cannot open a valve by mistake.

**Start** opens a valve: it is **off by default**. Turn on "Allow starting a
zone" to permit it. The zone waters for the configured length (1 to 60 minutes,
10 by default) and the controller closes the valve by itself. Before sending,
the integration reads the controller again: the zone must be enabled and the
controller online or watering. A start is refused unsent when the option is
off, the controller is in standby or offline, Netro asked to wait, the calls of
the day are spent, a start would not leave the 10 calls kept for stopping, Netro refused the serial number, `/data` cannot be written, another start is on its way, a stop still waits to be sent (10 minutes at most), or
a zone was just started and is not seen watering yet (2 minutes at most).

**Stop** needs no permission. The Netro API stops the whole controller (the
watering running and the manual waterings to come): every Stop button stops all
the zones. A stop is not held by the option, a pause asked by Netro, the calls
kept aside, a refused serial number, a read or a start in progress, nor
`/data`; it cancels a start not sent yet.

A stop is refused unsent in one case only: **no serial number of the
controller** is known (empty configuration, not read from Gladys yet, or a
serial number with a forbidden character). It never waits for `/data` to be
read. Netro
may then refuse it (serial number refused, calls of the day spent). When it
could not leave or was not confirmed, it is kept in `/data` and sent again
20 seconds, 1 minute and 3 minutes later (3 resends in all, within 10 minutes,
restarts included), also after a restart of the integration, before the first
read. For 2 minutes after a stop, a read still showing a watering started before
it sends it again (3 times at most); a watering started later by Netro or the
app is left alone. After a restart within these 2 minutes, the controller is
read again without waiting for the interval.

A command leaves within 2.8 seconds and is answered within 3.5 seconds. The
delays (pauses, guards, resends) follow a clock that never jumps: setting the
system time never shortens nor stretches them.

When a command may have left without a clear answer, Gladys says "sent, without
confirmation" and reads the controller 15 and 45 seconds later.

## Known limits

- One controller and one sensor per installation.
- The ids of the devices in Gladys do not hold the serial number (a secret):
  replacing the controller keeps the same Gladys devices.
- The answer of `info.json` for a sensor is not described by the Netro manual:
  its name may stay "Netro Whisperer". An error of `info.json` for the sensor
  never keeps it from being read: only `sensor_data.json` can get its serial
  number refused.

Netro and its logo are trademarks of Netro, Inc. This integration is unofficial and is not affiliated with, endorsed or sponsored by Netro, Inc.
