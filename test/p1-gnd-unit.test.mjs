// Which P1 ground unit a connected fpvOS one is: from the updater's answer
// (its device tree), else from its USB product name (the desktop app).
import test from 'node:test';
import assert from 'node:assert/strict';
import { p1GndUnitOf, FPVOS_P1_GND } from '../devices/fpvos-p1-gnd.js';
import { parseDeviceInfo } from '../transports/ascent.js';

function answer({ name = 'fpvOS updater', tree = '' } = {}) {
  const p = new Uint8Array(300);
  const put = (off, s) => p.set(new TextEncoder().encode(s), off);
  put(36, name); if (tree) put(68, tree);
  put(168, 'fpvos-p1-gnd'); put(200, 'P1_GND'); put(236, 'normal mode');
  return parseDeviceInfo(p);
}

test('the updater\'s device tree names the unit; its name reads as before', () => {
  const info = answer({ tree: 'betafpv,p1-nano-vrx' });
  assert.equal(info.name, 'fpvOS updater');
  assert.equal(info.unitTree, 'betafpv,p1-nano-vrx');
  assert.equal(p1GndUnitOf(info), 'vrx');
  assert.equal(p1GndUnitOf(answer({ tree: 'betafpv,p1-goggle' })), 'goggles');
  assert.equal(p1GndUnitOf(answer({ tree: 'betafpv,p1-goggle-pro' })), 'goggles-pro');
  // an updater from before, the recovery's tree, a tree fpvOS does not know
  for (const tree of ['', 'betafpv,p1-gnd', 'betafpv,p1-air', 'betafpv,p1-goggle-pro-x']) assert.equal(p1GndUnitOf(answer({ tree })), null, tree);
  // a short answer (stock's, an old updater's) reads as before
  assert.equal(parseDeviceInfo(new Uint8Array(60)).unitTree, '');
});

test('the USB product name, where the tree says nothing (the desktop app)', () => {
  const old = answer();
  assert.equal(p1GndUnitOf(old, 'P1 VRX - fpvOS'), 'vrx');
  assert.equal(p1GndUnitOf(old, 'P1 VRX _ fpvOS'), 'vrx');   // as macOS lists it
  assert.equal(p1GndUnitOf(old, 'P1 goggles - fpvOS'), 'goggles');
  assert.equal(p1GndUnitOf(old, 'P1 goggles Pro - fpvOS'), 'goggles-pro');
  for (const product of ['', undefined, 'P1 ground unit - fpvOS', 'P1 VRX', 'P1 Air - fpvOS', 'P1 goggles Pro - fpvOS [bootstrap]'.replace('fpvOS', 'stock')])
    assert.equal(p1GndUnitOf(old, product), null, String(product));
  // the tree wins over the name; the recovery's tree is never read past
  assert.equal(p1GndUnitOf(answer({ tree: 'betafpv,p1-goggle' }), 'P1 VRX - fpvOS'), 'goggles');
  assert.equal(p1GndUnitOf(answer({ tree: 'betafpv,p1-gnd' }), 'P1 VRX - fpvOS'), null);
});

test('the profile says it, and names the unit', () => {
  assert.equal(FPVOS_P1_GND.meta.unitOf, p1GndUnitOf);
  assert.equal(FPVOS_P1_GND.meta.describe(answer({ tree: 'betafpv,p1-nano-vrx' })).model, 'BETAFPV P1 HD VRX (Standard or Nano)');
  assert.equal(FPVOS_P1_GND.meta.describe(answer()).model, 'BETAFPV P1 ground unit');
});
