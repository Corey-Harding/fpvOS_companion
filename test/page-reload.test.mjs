// The page's own reload onto a newer release (index.html's first script): only
// when the page is idle. The script is inline (a stale page's own modules may
// be gone from the server), so it is run here as it is written there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const script = /<script>((?:(?!<\/script>)[\s\S])*%SITE_REVISION%(?:(?!<\/script>)[\s\S])*)<\/script>/.exec(html)?.[1];
const MINE = 'a'.repeat(40), LIVE = 'b'.repeat(40);

async function run({ live = LIVE, atWork, stored = {} }) {
  const timers = [];
  const env = { reloads: 0, stored, timers,
    fetch: async () => ({ text: async () => `<script type="module" src="releases/${live}/app.js"></script>` }),
    location: { href: 'https://example.test/', reload: () => { env.reloads++; } },
    sessionStorage: { getItem: (k) => stored[k] ?? null, setItem: (k, v) => { stored[k] = v; } },
    window: { fpvosAtWork: atWork },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); } };
  new Function('fetch', 'location', 'sessionStorage', 'window', 'setTimeout', script.replace('%SITE_REVISION%', MINE))(
    env.fetch, env.location, env.sessionStorage, env.window, env.setTimeout);
  await new Promise((r) => setImmediate(r));
  return env;
}

test('the stale-page script is found in index.html', () => assert.ok(script, 'no inline script with %SITE_REVISION%'));

test('a newer release: reloaded at once when idle, once per release', async () => {
  const idle = await run({ atWork: () => false });
  assert.equal(idle.reloads, 1);
  assert.equal(idle.stored['fpvos-page-reloaded-for'], LIVE);
  assert.equal((await run({ atWork: () => false, stored: { 'fpvos-page-reloaded-for': LIVE } })).reloads, 0);
  assert.equal((await run({ atWork: () => false, live: MINE })).reloads, 0);   // the same release
  assert.equal((await run({ atWork: undefined })).reloads, 1);                  // app.js not there yet: nothing at work
});

test('a newer release found while an install runs: no reload until the page is idle', async () => {
  let busy = true;
  const env = await run({ atWork: () => busy });
  assert.equal(env.reloads, 0, 'reloaded under an install');
  assert.equal(env.stored['fpvos-page-reloaded-for'], undefined);
  assert.equal(env.timers.length, 1);
  env.timers.shift().fn();          // still at work: asked again later
  assert.equal(env.reloads, 0);
  assert.equal(env.timers.length, 1);
  busy = false;
  env.timers.shift().fn();
  assert.equal(env.reloads, 1);
  assert.equal(env.stored['fpvos-page-reloaded-for'], LIVE);
});
