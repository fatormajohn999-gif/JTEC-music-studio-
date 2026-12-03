import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseTagBuildNumber,
  formatBytes,
  parseReleaseNotes,
  getFriendlyUpdateError,
} from '../nativeUpdate';

test('NativeUpdateService utilities & parsing test suite', async (t) => {
  await t.test('1. parseTagBuildNumber extracts tag and computes build number correctly', () => {
    const res1 = parseTagBuildNumber('v1.0.128');
    assert.deepEqual(res1, { versionName: 'v1.0.128', latestBuild: 228 });

    const res2 = parseTagBuildNumber('1.0.50');
    assert.deepEqual(res2, { versionName: '1.0.50', latestBuild: 150 });

    const res3 = parseTagBuildNumber('invalid-tag');
    assert.equal(res3, null);
  });

  await t.test('2. formatBytes formats file sizes correctly', () => {
    assert.equal(formatBytes(0), '');
    assert.equal(formatBytes(10 * 1024 * 1024), '10.0 MB');
    assert.equal(formatBytes(5 * 1024 * 1024 + 512 * 1024), '5.5 MB');
  });

  await t.test('3. parseReleaseNotes parses markdown bullet points and required flag', () => {
    const body = 'Some introduction\n- New feature A\n* Improved performance [required]\n- Fixed a bug';
    const parsed = parseReleaseNotes(body);
    assert.equal(parsed.isRequired, true);
    assert.deepEqual(parsed.bullets, [
      'New feature A',
      'Improved performance',
      'Fixed a bug',
    ]);

    const emptyParsed = parseReleaseNotes('');
    assert.equal(emptyParsed.isRequired, false);
    assert.deepEqual(emptyParsed.bullets, []);
  });

  await t.test('4. getFriendlyUpdateError returns proper user message and reason code', () => {
    const errOffline = new Error('network connection lost');
    const resOffline = getFriendlyUpdateError(errOffline);
    assert.equal(resOffline.reasonCode, 'ERR_NETWORK');

    const err404 = new Error('HTTP 404 Not Found');
    const res404 = getFriendlyUpdateError(err404);
    assert.equal(res404.reasonCode, 'ERR_404');

    const errDefault = new Error('unknown error');
    const resDefault = getFriendlyUpdateError(errDefault);
    assert.equal(resDefault.reasonCode, 'ERR_UPDATE');
  });
});
