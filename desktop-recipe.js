// The fpvOS Companion desktop app (desktop/): a profile's recipe
// (profile.meta.preparation.recipe, recipes/*.js), run by this page on the
// app's modules. In a browser there is none (fpvosDesktop is absent): the
// unit goes to the Flasher Companion as before.
export const desktopApp = (app = globalThis.fpvosDesktop) => (app?.needs ? app : null);

// The recipe a profile offers here, or null (a browser, or none).
export const recipeFor = (profile, app = desktopApp()) => (app && profile?.meta.preparation?.recipe) || null;

// Its steps, each with what this app lacks for it ([] when it can run).
export const stepsOf = (recipe, app = desktopApp()) => recipe.steps.map((s) => ({ ...s, missing: recipe.missing(app, s.id) }));

// One step. fwu: a Blob, when the step needs the firmware. Resolves with what
// to tell the user; rejects with why.
export async function runRecipe(recipe, step, { fwu = null, app = desktopApp(), ...rest } = {}) {
  if (!app) throw new Error('This needs the fpvOS Companion desktop app.');
  return recipe.run(step, { app, fwu: fwu ? new Uint8Array(await fwu.arrayBuffer()) : null, ...rest });
}
