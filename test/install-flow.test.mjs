// The stock unit's install flow (install-flow.js): the release it takes for
// the unit Connect was told it is, whose file counts, what may answer as the
// recovery, and a bundle that names another unit than the one it goes on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { releaseForUnit, ownFileFor, notTheRecovery, unitIssues } from '../install-flow.js';
import { evaluateSelection } from '../flasher.js';
import { getProfile } from '../devices/index.js';

const e = (release, unit) => ({ release, unit, key: unit ? `${release}/${unit}` : release });

test('the unit\'s own bundle, never another unit\'s and nothing older dug up in its place', () => {
  const perUnit = [e('2026.12', 'goggles'), e('2026.12', 'vrx'), e('2026.11')];
  assert.equal(releaseForUnit(perUnit, 'vrx').key, '2026.12/vrx');
  assert.equal(releaseForUnit(perUnit, 'goggles').key, '2026.12/goggles');
  // the newest release names units, this one not among them: not 2026.11's generic bundle
  assert.equal(releaseForUnit(perUnit, 'goggles-pro'), null);
  // a release with one bundle for every unit is taken as it is
  assert.equal(releaseForUnit([e('2026.11'), e('2026.10', 'vrx')], 'goggles-pro').key, '2026.11');
  // a profile with no units (the P1 Air): the newest
  assert.equal(releaseForUnit([e('2026.12'), e('2026.11')], null).key, '2026.12');
  assert.equal(releaseForUnit([], 'vrx'), null);
});

test('the user\'s own file counts only where no release is listed', () => {
  const file = { name: 'old.fwu' };
  assert.equal(ownFileFor(null, file), file);
  assert.equal(ownFileFor(e('2026.12', 'vrx'), file), null);   // chosen earlier, its row since hidden
  assert.equal(ownFileFor(null, undefined), null);
});

test('only the unit\'s recovery is taken after the recovery is loaded', () => {
  const gnd = getProfile('fpvos-p1-gnd'), air = getProfile('fpvos-p1-air');
  const ask = (got, detail) => notTheRecovery({ want: gnd, got, info: { name: 'fpvOS updater', detail }, name: 'P1 HD VRX' });
  assert.equal(ask(gnd, 'clean RAM mode'), null);
  assert.equal(ask(gnd, 'clean-mode preparation failed'), null);   // the recovery, after a failed try
  // another unit of the same kind, running fpvOS, that connected first
  assert.match(ask(gnd, 'normal mode'), /Another device answered in place of the P1 HD VRX's recovery.*normal mode.*Nothing was installed/);
  assert.match(ask(gnd, 'bridge mode'), /Another device answered/);
  assert.match(ask(air, 'clean RAM mode'), /Another device answered/);
  assert.match(ask(null, ''), /an unknown device|fpvOS updater/);
});

test('a bundle for another unit than the one it goes on, or than the catalog says, is refused', () => {
  const parsed = { unit: { id: 'vrx', name: 'P1 HD VRX (Standard or Nano)' } };
  assert.deepEqual(unitIssues({ parsed, unit: 'vrx', catalog: { unit: 'vrx' } }), []);
  assert.deepEqual(unitIssues({ parsed, unit: null }), []);          // a unit on fpvOS: it does not say which it is
  assert.deepEqual(unitIssues({ parsed: {}, unit: 'goggles' }), []); // a bundle that does not say
  assert.match(unitIssues({ parsed, unit: 'goggles' })[0].text, /fpvOS for the P1 HD VRX \(Standard or Nano\), not for this unit/);
  assert.match(unitIssues({ parsed, catalog: { unit: 'goggles', unitName: 'VR04 HD FPV Goggles' } })[0].text, /catalog lists this file for the VR04 HD FPV Goggles/);
  // and through the page's own check: it cannot be flashed
  const profile = getProfile('fpvos-p1-gnd');
  const info = { name: 'fpvOS updater', hardware: 'P1_GND', serial: 'fpvos-p1-gnd', status: 0, detail: 'clean RAM mode', sdk: '2026.12.alpha4' };
  const image = { md5: 'x', parsed: { profileId: profile.meta.id, errors: [], warnings: [], unit: parsed.unit } };
  assert.equal(evaluateSelection({ info, profile, image, unit: 'vrx' }).canFlash, true);
  assert.equal(evaluateSelection({ info, profile, image, unit: 'goggles' }).canFlash, false);
  assert.equal(evaluateSelection({ info, profile, image: { ...image, catalog: { unit: 'goggles' } } }).canFlash, false);
});
