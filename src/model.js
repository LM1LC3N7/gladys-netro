// -----------------------------------------------------------------------------
// The Netro devices -> Gladys devices and values (pure).
//
// External ids (frozen; the serial number is the API key, a secret, so it is
// never part of an id: one controller and one sensor per configuration):
//   gladys.externalIds('netro', 'controller')        the controller
//   gladys.externalIds('netro-zone', '<ith>')        zone <ith> (1-based, Netro's `ith`)
//   gladys.externalIds('netro-sensor', 'sensor')     the Whisperer sensor
// Feature keys (frozen):
//   controller: status (text), watering, standby (read only), stop (BUTTON)
//   zone:       watering, moisture (read only), start, stop (BUTTONS)
//   sensor:     moisture, temperature, light (read only)
//
// Watering is never a switch nor a commandable binary: a "turn everything
// on/off" (voice assistants, HomeKit, scenes on switches) must never open a
// valve.
// -----------------------------------------------------------------------------

import {
  DEVICE_FEATURE_CATEGORIES as C,
  DEVICE_FEATURE_TYPES as TY,
  DEVICE_FEATURE_UNITS as U,
} from '@gladysassistant/integration-sdk';
import { EXTERNAL_ID_TYPES, PLATFORM_IDS } from './constants.js';
import { FEATURE_NAMES, STATUS_WORDS, word } from './i18n.js';

const binary = () => ({
  category: C.UNKNOWN,
  type: TY.SENSOR.BINARY,
  min: 0,
  max: 1,
  read_only: true,
  has_feedback: false,
  keep_history: true,
});
const button = () => ({
  category: C.BUTTON,
  type: TY.BUTTON.PUSH,
  min: 0,
  max: 1,
  read_only: false,
  has_feedback: false,
  keep_history: false,
});
const measure = (category, unit, min, max, type = TY.SENSOR.DECIMAL) => ({
  category,
  type,
  unit,
  min,
  max,
  read_only: true,
  has_feedback: false,
  keep_history: true,
});

export function controllerFeatures() {
  return [
    {
      key: 'status',
      spec: {
        category: C.TEXT,
        type: TY.TEXT.TEXT,
        min: 0,
        max: 0,
        read_only: true,
        has_feedback: false,
        keep_history: false,
      },
      name: FEATURE_NAMES.status,
    },
    { key: 'watering', spec: binary(), name: FEATURE_NAMES.watering },
    { key: 'standby', spec: binary(), name: FEATURE_NAMES.standby },
    { key: 'stop', spec: button(), name: FEATURE_NAMES.stopAll },
  ];
}

export function zoneFeatures() {
  return [
    { key: 'watering', spec: binary(), name: FEATURE_NAMES.zoneWatering },
    {
      key: 'moisture',
      spec: measure(C.SOIL_MOISTURE_SENSOR, U.PERCENT, 0, 100, TY.SENSOR.INTEGER),
      name: FEATURE_NAMES.moisture,
    },
    { key: 'start', spec: button(), name: FEATURE_NAMES.start },
    { key: 'stop', spec: button(), name: FEATURE_NAMES.zoneStop },
  ];
}

export function sensorFeatures() {
  return [
    {
      key: 'moisture',
      spec: measure(C.SOIL_MOISTURE_SENSOR, U.PERCENT, 0, 100, TY.SENSOR.INTEGER),
      name: FEATURE_NAMES.moisture,
    },
    {
      key: 'temperature',
      spec: measure(C.TEMPERATURE_SENSOR, U.CELSIUS, -50, 80),
      name: FEATURE_NAMES.temperature,
    },
    { key: 'light', spec: measure(C.LIGHT_SENSOR, U.LUX, 0, 200_000), name: FEATURE_NAMES.light },
  ];
}

export const controllerIds = (gladys) =>
  gladys.externalIds(EXTERNAL_ID_TYPES.CONTROLLER, PLATFORM_IDS.CONTROLLER);
export const zoneIds = (gladys, ith) => gladys.externalIds(EXTERNAL_ID_TYPES.ZONE, String(ith));
export const sensorIds = (gladys) =>
  gladys.externalIds(EXTERNAL_ID_TYPES.SENSOR, PLATFORM_IDS.SENSOR);

/** Display names: 30 characters at most. */
export const controllerName = (known) => (known?.name || 'Netro').slice(0, 30);
export const sensorName = (known) => (known?.name || 'Netro Whisperer').slice(0, 30);
export const zoneName = (zone) => zone.name.slice(0, 30);

const featureOf = (ids, { key, spec, name }, language) => {
  const feature = {
    name: word(name, language).slice(0, 30),
    external_id: ids.feature(key),
    category: spec.category,
    type: spec.type,
    min: spec.min,
    max: spec.max,
    read_only: spec.read_only,
    has_feedback: spec.has_feedback,
    keep_history: spec.keep_history,
  };
  if (spec.unit) {
    feature.unit = spec.unit;
  }
  return feature;
};

export function buildControllerDevice(gladys, known, { language }) {
  const ids = controllerIds(gladys);
  return {
    name: controllerName(known),
    external_id: ids.device,
    features: controllerFeatures().map((f) => featureOf(ids, f, language)),
    params: [],
    should_poll: false,
  };
}

export function buildZoneDevice(gladys, zone, { language }) {
  const ids = zoneIds(gladys, zone.ith);
  return {
    name: zoneName(zone),
    external_id: ids.device,
    features: zoneFeatures().map((f) => featureOf(ids, f, language)),
    params: [{ name: 'ZONE', value: String(zone.ith) }],
    should_poll: false,
  };
}

export function buildSensorDevice(gladys, known, { language }) {
  const ids = sensorIds(gladys);
  return {
    name: sensorName(known),
    external_id: ids.device,
    features: sensorFeatures().map((f) => featureOf(ids, f, language)),
    params: [],
    should_poll: false,
  };
}

/** The zones offered in the Discovery tab: the enabled ones. */
export const offeredZones = (known) => (known?.zones ?? []).filter((zone) => zone.enabled);

/**
 * featureId -> `{ state }` or `{ text }` from a controller reading, only the
 * values known: a missing value is skipped, never 0.
 *   reading: { status?, watering?: Set<ith> | undefined, moistures?: Map<ith, number> }
 */
export function controllerValues(gladys, known, reading, { language }) {
  const values = new Map();
  const ids = controllerIds(gladys);
  if (reading.status) {
    values.set(ids.feature('status'), { text: word(STATUS_WORDS[reading.status], language) });
    if (reading.status === 'WATERING' || reading.status === 'ONLINE') {
      values.set(ids.feature('watering'), { state: reading.status === 'WATERING' ? 1 : 0 });
    }
    if (['STANDBY', 'ONLINE', 'WATERING'].includes(reading.status)) {
      values.set(ids.feature('standby'), { state: reading.status === 'STANDBY' ? 1 : 0 });
    }
  }
  for (const zone of known?.zones ?? []) {
    const zids = zoneIds(gladys, zone.ith);
    if (reading.watering) {
      values.set(zids.feature('watering'), { state: reading.watering.has(zone.ith) ? 1 : 0 });
    }
    const moisture = reading.moistures?.get(zone.ith);
    if (Number.isInteger(moisture)) {
      values.set(zids.feature('moisture'), { state: moisture });
    }
  }
  return values;
}

/** featureId -> `{ state }` from a sensor sample, the known values only. */
export function sensorValues(gladys, sample) {
  const values = new Map();
  const ids = sensorIds(gladys);
  if (Number.isInteger(sample.moisture)) {
    values.set(ids.feature('moisture'), { state: sample.moisture });
  }
  if (typeof sample.celsius === 'number') {
    values.set(ids.feature('temperature'), { state: Math.round(sample.celsius * 10) / 10 });
  }
  if (typeof sample.sunlight === 'number') {
    values.set(ids.feature('light'), { state: Math.round(sample.sunlight * 1000) });
  }
  return values;
}
