// The stock unit's install flow: which release it takes, whose file, and
// whether what answered after the recovery was loaded is that recovery. Kept
// apart from the page so each decision is tested on its own.
import { deviceModeOf } from './transports/ascent.js';

// The catalog entry for the unit Connect was told this is, from a profile's
// entries (newest release first). A release with a bundle per unit is taken
// only for the unit it names: when the newest such release has none for this
// unit, nothing older is dug up in its place (the user's own file is asked for).
export function releaseForUnit(entries, unit) {
  let listed = null;   // the release whose per-unit entries are being looked through
  for (const e of entries) {
    if (listed != null && e.release !== listed) return null;
    if (!e.unit || e.unit === unit) return e;
    listed = e.release;
  }
  return null;
}

// The user's own file counts only where its row shows: no release listed for
// the unit. One chosen earlier never takes a listed release's place.
export const ownFileFor = (entry, file) => (entry ? null : file ?? null);

// Why what answered is not the recovery this flow loaded (null: it is). The
// recovery never says normal or bridge mode; after a failed try it may say
// that failure, so only a running system and another profile are refused.
export function notTheRecovery({ want, got, info, name }) {
  if (got === want && !['normal', 'bridge'].includes(deviceModeOf(info))) return null;
  const what = `${got?.meta.name ?? info?.name ?? 'an unknown device'}${info?.detail ? ` (${info.detail})` : ''}`;
  return `Another device answered in place of the ${name}'s recovery: ${what}. Nothing was installed. `
    + 'Unplug every other unit, then unplug this one and its power, plug it back in and start again.';
}

// A bundle that says which unit it is for (its device tree), against the unit
// it is about to go on and the catalog's own label: errors for evaluateSelection.
export function unitIssues({ parsed, catalog = null, unit = null }) {
  const holds = parsed?.unit;
  if (!holds) return [];
  const issues = [];
  if (unit && unit !== holds.id) {
    issues.push({ level: 'error', text: `This file is fpvOS for the ${holds.name}, not for this unit: installed here it would show no picture. It is not installed.` });
  }
  if (catalog?.unit && catalog.unit !== holds.id) {
    issues.push({ level: 'error', text: `The catalog lists this file for the ${catalog.unitName ?? catalog.unit}, but it is fpvOS for the ${holds.name}. It is not installed.` });
  }
  return issues;
}
