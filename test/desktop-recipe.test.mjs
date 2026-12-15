// The page's recipe panel on the desktop app (desktop-recipe.js): a profile's
// preparation.recipe, offered only in the app, each step with what the app
// lacks for it; a step goes to the recipe with the panel's file and password.
// The P1 AIO recipe itself: p1-aio-recipe.test.mjs, p1-aio-loader.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { desktopApp, recipeFor, stepsOf, runRecipe } from '../desktop-recipe.js';
import { FPVOS_P1_AIO } from '../devices/fpvos-p1-aio.js';
import { PROFILES } from '../devices/index.js';
import { P1_AIO_RECIPE } from '../recipes/p1-aio-recipe.js';

const app = (modules, secrets = []) => ({
  modules, secrets, os: 'macos',
  needs: (w) => Object.entries(w).filter(([m, v]) => !((modules[m] ?? 0) >= v)).map(([m, v]) => `${m} ${v}`),
});
const ALL = { serial: 1, usb: 1, driver: 1, net: 1, ssh: 2 };

test('the P1 AIO\'s preparation is its recipe, in the app only', () => {
  assert.equal(FPVOS_P1_AIO.meta.preparation.recipe, P1_AIO_RECIPE);
  assert.equal(FPVOS_P1_AIO.meta.stockRecipe, 'fpvos-loader-stock');
  assert.ok(P1_AIO_RECIPE.steps.some((s) => s.id === FPVOS_P1_AIO.meta.stockRecipe));
  assert.equal(desktopApp(undefined), null);
  assert.equal(desktopApp({ aio: {} }), null);   // an app from before the modules
  assert.equal(recipeFor(FPVOS_P1_AIO, null), null);
  assert.equal(recipeFor(FPVOS_P1_AIO, app(ALL)), P1_AIO_RECIPE);
  // only the AIO has one so far
  assert.deepEqual(PROFILES.filter((p) => recipeFor(p, app(ALL))).map((p) => p.meta.id), [FPVOS_P1_AIO.meta.id]);
});

test('each step says what an older app lacks', () => {
  const old = stepsOf(P1_AIO_RECIPE, app({ serial: 1, usb: 1, driver: 1, net: 1, ssh: 1 }));
  assert.deepEqual(old.find((s) => s.id === 'install').missing, []);
  assert.deepEqual(old.find((s) => s.id === 'fpvos-loader-stock').missing, ['ssh 2']);
  assert.ok(stepsOf(P1_AIO_RECIPE, app(ALL)).every((s) => s.missing.length === 0));
  assert.deepEqual(stepsOf(P1_AIO_RECIPE, app({})).find((s) => s.id === 'loader-stock').missing, ['usb 1', 'driver 1']);
});

test('the panel\'s .fwu and password go to the recipe', async () => {
  const a = app(ALL);
  const calls = [];
  a.ssh = { exec: async (x) => { calls.push(x); throw new Error('the RNDIS device 1d6b:0101 could not be opened'); } };
  const assets = Object.fromEntries(['installSh', 'procMtd', 'readme', 'record0', 'tail', 'record0u', 'tailu', 'tail1', 'head1'].map((k) => [k, new Uint8Array(1)]));
  const { makeFwu } = await import('./fixtures/p1-aio/make-fwu.mjs');
  await assert.rejects(runRecipe(P1_AIO_RECIPE, 'check', { fwu: new Blob([makeFwu()]), password: 'pw', app: a, assets }), /could not be opened/);
  assert.equal(calls[0].password, 'pw');
  await assert.rejects(runRecipe(P1_AIO_RECIPE, 'check', { fwu: new Blob([new Uint8Array(4)]), password: 'pw', app: a, assets }), /FPVOSUP1/);
  assert.equal(calls.length, 1);
  await assert.rejects(runRecipe(P1_AIO_RECIPE, 'fpvos-loader-stock', { app: app({ ...ALL, ssh: 1 }), assets }), /newer fpvOS Companion app \(it lacks ssh 2\)/);
});

test('a browser gets no run', async () => {
  await assert.rejects(runRecipe(P1_AIO_RECIPE, 'check', { fwu: new Blob([]), app: null }), /desktop app/);
});
