// -----------------------------------------------------------------------------
// The manifest is the contract with Gladys and the store: these tests tie it
// to the code, so a key renamed on one side only fails here.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_CONFIG } from '../src/config.js';
import { ACTIONS, POLL_INTERVAL, WATERING_MINUTES } from '../src/constants.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const manifest = JSON.parse(read('gladys-assistant-integration.json'));
const handlers = read('src/handlers.js');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));

function* texts(node, path = '') {
  if (Array.isArray(node)) {
    for (const [i, entry] of node.entries()) {
      yield* texts(entry, `${path}[${i}]`);
    }
  } else if (node && typeof node === 'object') {
    if ('en' in node || 'fr' in node) {
      yield [path, node];
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      yield* texts(value, `${path}.${key}`);
    }
  }
}

test('the store basics, one version everywhere (never pinned: the release bumps it)', () => {
  assert.equal(manifest.manifest_version, 1);
  assert.equal(manifest.type, 'device');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.version, pkg.version);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  assert.equal(lock.name, pkg.name);
  assert.equal(manifest.docker_image, `ghcr.io/lm1lc3n7/gladys-netro:${manifest.version}`);
  assert.deepEqual(manifest.transports, ['cloud']);
  assert.deepEqual(manifest.countries, ['US']);
  assert.equal(manifest.gladys_version, '>=5.3.0');
  assert.deepEqual(manifest.categories, ['appliances', 'environment']);
  assert.equal(manifest.keywords, undefined);
  assert.ok(manifest.categories.length >= 1 && manifest.categories.length <= 3);
  for (const lang of ['en', 'fr']) {
    const length = manifest.description[lang].length;
    assert.ok(length >= 10 && length <= 100, `description.${lang}: ${length} characters`);
    const docs = read(`docs/${lang}.md`);
    assert.ok(docs.length >= 300, `docs/${lang}.md is too short for the store`);
    assert.match(docs, /not\s+affiliated\s+with\s+Netro|sans\s+lien\s+avec\s+Netro/i);
    assert.match(docs, /never tested with a real device|jamais testé avec un vrai appareil/i);
  }
});

test('every text is in English and French', () => {
  for (const [path, text] of texts(manifest)) {
    for (const lang of ['en', 'fr']) {
      assert.ok(text[lang]?.trim(), `${path} needs ${lang}`);
    }
  }
  for (const field of manifest.config_schema.filter((f) => f.placeholder !== undefined)) {
    assert.equal(typeof field.placeholder, 'object', `${field.key}: placeholder`);
  }
});

test('no network capture, no extra container', () => {
  assert.equal(manifest.network_discovery, undefined);
  assert.equal(manifest.containers, undefined);
});

test('the configuration matches the code; starting is off', () => {
  const fields = Object.fromEntries(manifest.config_schema.map((f) => [f.key, f]));
  for (const [key, value] of Object.entries(DEFAULT_CONFIG)) {
    assert.ok(fields[key], `${key} is not in the config_schema`);
    assert.deepEqual(fields[key].default, value, key);
  }
  for (const field of manifest.config_schema.filter((f) => f.default !== undefined)) {
    assert.ok(field.key in DEFAULT_CONFIG, `${field.key} has no default in the code`);
  }
  for (const key of ['controller_serial', 'sensor_serial']) {
    assert.equal(fields[key].type, 'secret', 'never sent back to the browser');
    assert.equal(fields[key].default, undefined);
  }
  for (const field of manifest.config_schema) {
    assert.ok(!field.key.startsWith('gladys_'), field.key);
  }
  assert.equal(fields.allow_start.default, false);
  assert.deepEqual(
    [fields.poll_interval.min, fields.poll_interval.max],
    [POLL_INTERVAL.min, POLL_INTERVAL.max],
  );
  assert.deepEqual(
    [fields.watering_minutes.min, fields.watering_minutes.max],
    [WATERING_MINUTES.min, WATERING_MINUTES.max],
  );
  for (const section of manifest.config_schema.filter((f) => f.type === 'section')) {
    assert.equal(
      section.required ?? section.default ?? section.placeholder,
      undefined,
      section.key,
    );
    for (const lang of ['en', 'fr']) {
      assert.ok(section.description[lang].length <= 1000, `${section.key}.${lang}`);
    }
    assert.ok((section.links ?? []).every((l) => l.url.startsWith('https://')));
  }
});

test('the actions are the ones the code handles', () => {
  assert.deepEqual(manifest.actions.map((a) => a.key).sort(), Object.values(ACTIONS).sort());
  for (const name of Object.keys(ACTIONS)) {
    assert.ok(handlers.includes(`onAction(ACTIONS.${name}`), `ACTIONS.${name} has no handler`);
  }
  assert.equal(manifest.scene_triggers, undefined);
  assert.equal(manifest.scene_actions, undefined);
  assert.equal(manifest.widgets, undefined);
});

test('supported_options: none published, and the core rules hold for any', async () => {
  const { createFakeGladys } = await import('@gladysassistant/integration-sdk/testing');
  const model = await import('../src/model.js');
  const gladys = createFakeGladys({ selector: 'netro' });
  const devices = [
    model.buildControllerDevice(gladys, { name: 'A', zones: [] }, { language: 'fr' }),
    model.buildZoneDevice(gladys, { ith: 1, name: 'Z', enabled: true }, { language: 'en' }),
    model.buildSensorDevice(gladys, { name: 'S' }, { language: 'fr' }),
  ];
  for (const feature of devices.flatMap((d) => d.features)) {
    for (const option of feature.supported_options ?? []) {
      assert.equal(typeof option.label, 'string');
      assert.equal(option.label, option.label.trim());
      assert.ok(option.label.length > 0);
    }
    assert.equal(feature.supported_options, undefined);
    assert.ok(feature.name.length <= 30);
  }
  for (const device of devices) {
    assert.ok(device.name.length <= 30);
  }
});

test('the version is never written in the sources', () => {
  for (const file of ['src/constants.js', 'src/app.js', 'src/netro/http.js']) {
    assert.ok(!read(file).includes(`'${pkg.version}'`), file);
    assert.doesNotMatch(read(file), /gladys-netro\/\d+\.\d+\.\d+/, file);
  }
});
