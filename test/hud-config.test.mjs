// The HUD layout editor's text and requests (hud-config.js), against the
// simulated unit playing an fpvOS goggle's updater and kestrel-gnd.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SIDES, SPOTS, FIELDS, DEFAULTS, spotKey, kindOf, defaultOf, parseConfig, formatChanges, choicesFor,
  readHudConfig, writeHudConfig,
} from '../hud-config.js';
import { openSimulatedDevice } from './sim.mjs';
import { getProfile } from '../devices/index.js';

// kestrel-gnd's current, with its default layout (ui/remote_config.cpp snapshot()).
const CURRENT = ['format: 1',
  ...SIDES.flatMap((side) => SPOTS.map((s) => `${spotKey(side, s.id)}: ${DEFAULTS[side][s.id]}`)),
  'fields.figure: voltage,current,speed,distance,snr,altitude,link_quality,rssi,battery_percent,satellites,flight_timer',
  'fields.track: cell,sag,rc,video,battery',
  'fields.row: flight,receiver,air_unit,video_link', ''].join('\n');
const DEFAULT_VALUES = Object.fromEntries(SIDES.flatMap((side) => SPOTS.map((s) => [spotKey(side, s.id), DEFAULTS[side][s.id]])));

test('every default is a field of its spot\'s kind', () => {
  for (const side of SIDES) for (const s of SPOTS) {
    const id = DEFAULTS[side][s.id];
    assert.ok(id === 'none' || FIELDS[id]?.kind === s.kind, `${side} ${s.id}`);
    assert.equal(kindOf(spotKey(side, s.id)), s.kind);
    assert.equal(defaultOf(spotKey(side, s.id)), id);
  }
});

test('the goggle\'s settings read, unknown lines left out, a newer format refused', () => {
  const c = parseConfig(`${CURRENT}hud_theme: 2\nfields.gauge: x\n`);
  assert.deepEqual(c.values, DEFAULT_VALUES);
  assert.deepEqual(c.fields.track, ['cell', 'sag', 'rc', 'video', 'battery']);
  assert.throws(() => parseConfig('format: 2\n'), /newer format/);
  assert.throws(() => parseConfig('OK'), /Not a settings reply/);
});

test('only the changed spots are sent, a spot back at its default as "default"', () => {
  const current = { ...DEFAULT_VALUES, canopy_left_small2: 'altitude' };
  const draft = { ...current, canopy_right_big: 'none', canopy_left_small2: 'none', canopy_left_row1: 'flight' };
  assert.equal(formatChanges(current, draft), 'format: 1\ncanopy_left_small2: default\ncanopy_right_big: none\n');
  assert.equal(formatChanges(current, current), '');
  assert.throws(() => formatChanges(current, { canopy_left_big: 'speed\ncanopy_x: y' }), /Not a field/);
});

test('a spot\'s choices: the goggle\'s fields of its kind, then Hidden', () => {
  const c = choicesFor('row', { row: ['flight', 'warp'] });
  assert.deepEqual(c.map((x) => x.id), ['flight', 'warp', 'none']);
  assert.equal(c[1].name, 'warp');
  assert.ok(choicesFor('figure', {}).some((x) => x.id === 'voltage'));
});

test('read, change and read back through the updater', async () => {
  const { session, unit } = await openSimulatedDevice(getProfile('fpvos-vrx-pro'),
    { name: 'fpvOS updater', hardware: 'ASCENT_VRX_PRO', config: CURRENT, configDefaults: DEFAULT_VALUES });
  const read = await readHudConfig(session);
  assert.deepEqual(read.values, DEFAULT_VALUES);
  const after = await writeHudConfig(session, read.values, { ...read.values, canopy_right_big: 'altitude', canopy_left_bar2: 'none' });
  assert.equal(unit.configSet, 'format: 1\ncanopy_left_bar2: none\ncanopy_right_big: altitude\n');
  assert.equal(after.values.canopy_right_big, 'altitude');
  assert.equal(after.values.canopy_left_bar2, 'none');
  unit.opts.configRefuse = () => 'canopy_left_big does not take cell';
  await assert.rejects(writeHudConfig(session, after.values, { ...after.values, canopy_left_big: 'cell' }), /does not take cell/);
  await session.link?.close?.();
});

test('an older fpvOS that does not know GET_CONFIG says so', async () => {
  const { session } = await openSimulatedDevice(getProfile('fpvos-vrx-pro'), { name: 'fpvOS updater', hardware: 'ASCENT_VRX_PRO' });
  await assert.rejects(readHudConfig(session), /does not know GET_CONFIG/);
});
