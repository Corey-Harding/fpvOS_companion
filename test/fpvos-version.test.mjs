// The home page's "fpvOS X available": a release tag against the version a
// unit reports (devices/common.js fpvosNewer).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fpvosNewer } from '../devices/common.js';

test('a later month, beta, or the release after its betas is newer', () => {
  assert.equal(fpvosNewer('2026.12', '2026.11'), true);
  assert.equal(fpvosNewer('2027.1', '2026.12'), true);
  assert.equal(fpvosNewer('2026.11.beta2', '2026.11.beta1'), true);
  assert.equal(fpvosNewer('2026.11', '2026.11.beta3'), true);
  assert.equal(fpvosNewer('2026.12.beta1', '2026.11+gee0531f0'), true);
  // alphas before betas, then point releases; a release built on its tag reports the tag
  assert.equal(fpvosNewer('2026.12.alpha3', '2026.12.alpha2'), true);
  assert.equal(fpvosNewer('2026.12.beta1', '2026.12.alpha3'), true);
  assert.equal(fpvosNewer('2026.12', '2026.12.alpha3+gacccffd0'), true);
  assert.equal(fpvosNewer('2026.10.beta4.1', '2026.10.beta4'), true);
});

test('the same, an older one, a build past it or an unknown version is not', () => {
  assert.equal(fpvosNewer('2026.11.beta1', '2026.11.beta1'), false);
  assert.equal(fpvosNewer('2026.11.beta1', '2026.11.beta1+gee0531f0'), false);
  assert.equal(fpvosNewer('2026.11.beta1', '2026.11.beta1-4-gabc1234'), false);
  assert.equal(fpvosNewer('2026.11.beta1', '2026.11'), false);
  assert.equal(fpvosNewer('2026.10', '2026.11.beta1'), false);
  assert.equal(fpvosNewer('2026.12', 'development'), false);
  assert.equal(fpvosNewer('2026.12', undefined), false);
  assert.equal(fpvosNewer('test-new', '2026.11'), false);
  assert.equal(fpvosNewer('2026.12.alpha3', '2026.12.alpha3'), false);
  assert.equal(fpvosNewer('2026.12.alpha2', '2026.12.beta1'), false);
  assert.equal(fpvosNewer('2026.12.alpha3', '2026.12.alpha3-2-gabc1234'), false);
});
