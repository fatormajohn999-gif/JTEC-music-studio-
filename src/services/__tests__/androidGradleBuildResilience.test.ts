import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = process.cwd();
const ANDROID_BUILD_GRADLE = path.join(ROOT_DIR, 'android', 'build.gradle');
const ANDROID_APP_GRADLE = path.join(ROOT_DIR, 'android', 'app', 'build.gradle');
const ANDROID_SETTINGS_GRADLE = path.join(ROOT_DIR, 'android', 'settings.gradle');
const ANDROID_GRADLE_PROPERTIES = path.join(ROOT_DIR, 'android', 'gradle.properties');
const GRADLE_WRAPPER_PROPERTIES = path.join(ROOT_DIR, 'android', 'gradle', 'wrapper', 'gradle-wrapper.properties');
const ANDROID_WORKFLOW_YML = path.join(ROOT_DIR, '.github', 'workflows', 'android-build.yml');

const MIRROR_URL = 'https://maven-central.storage-download.googleapis.com/maven2/';

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

test('Android Gradle repositories, caching, and bounded HTTP 429 retry configuration', async (t) => {
  await t.test('1. android/settings.gradle orders pluginManagement repositories safely without conflicting project repo mode', () => {
    const src = fs.readFileSync(ANDROID_SETTINGS_GRADLE, 'utf8');
    const pmIdx = src.indexOf('pluginManagement');
    assert.notEqual(pmIdx, -1, 'pluginManagement block must exist in settings.gradle');

    const includeIdx = src.indexOf("include ':app'");
    assert.ok(pmIdx < includeIdx, 'pluginManagement must appear before include statements');

    const googleIdx = src.indexOf('google()', pmIdx);
    const mirrorIdx = src.indexOf(MIRROR_URL, pmIdx);
    const centralIdx = src.indexOf('mavenCentral()', pmIdx);
    const portalIdx = src.indexOf('gradlePluginPortal()', pmIdx);
    assert.ok(googleIdx !== -1 && mirrorIdx !== -1 && centralIdx !== -1 && portalIdx !== -1);
    assert.ok(googleIdx < mirrorIdx && mirrorIdx < centralIdx, 'Repository order must be Google Maven -> Google Maven Central mirror -> Maven Central');

    // Capacitor modules declare project-level repositories and flatDir libs, so FAIL_ON_PROJECT_REPOS must not be enabled.
    assert.equal(src.includes('FAIL_ON_PROJECT_REPOS'), false);
    assert.equal(src.includes('dependencyResolutionManagement'), false, 'Do not duplicate repository blocks between settings.gradle and allprojects');
  });

  await t.test('2. android/build.gradle keeps exact repository order, deduplicates Maven URLs, and preserves flatDir & dependency versions', () => {
    const buildSrc = fs.readFileSync(ANDROID_BUILD_GRADLE, 'utf8');
    const bsGoogle = buildSrc.indexOf('google()');
    const bsMirror = buildSrc.indexOf(MIRROR_URL);
    const bsCentral = buildSrc.indexOf('mavenCentral()');
    assert.ok(bsGoogle !== -1 && bsMirror !== -1 && bsCentral !== -1);
    assert.ok(bsGoogle < bsMirror && bsMirror < bsCentral);

    assert.equal(buildSrc.includes('com.android.tools.build:gradle:8.7.2'), true);
    assert.equal(buildSrc.includes('def configureSharedRepositories'), true);
    assert.equal(buildSrc.includes('def deduplicateMavenRepositories'), true);
    assert.equal(buildSrc.includes('allprojects {'), true);
    assert.equal(buildSrc.includes('subprojects {'), true);

    const appGradleSrc = fs.readFileSync(ANDROID_APP_GRADLE, 'utf8');
    assert.equal(appGradleSrc.includes('androidx.media3:media3-exoplayer:1.3.1'), true);
    assert.equal(appGradleSrc.includes('androidx.media3:media3-session:1.3.1'), true);
    assert.equal(appGradleSrc.includes('flatDir'), true);
  });

  await t.test('3. android/gradle.properties and gradle-wrapper.properties configure bounded HTTP retries and timeouts', () => {
    const propsSrc = fs.readFileSync(ANDROID_GRADLE_PROPERTIES, 'utf8');
    assert.equal(propsSrc.includes('org.gradle.jvmargs=-Xmx1536m'), true);
    assert.equal(propsSrc.includes('android.useAndroidX=true'), true);
    assert.equal(propsSrc.includes('systemProp.org.gradle.internal.http.connectionTimeout=60000'), true);
    assert.equal(propsSrc.includes('systemProp.org.gradle.internal.http.socketTimeout=60000'), true);
    assert.equal(propsSrc.includes('systemProp.org.gradle.internal.repository.max.retries=5'), true);
    assert.equal(propsSrc.includes('systemProp.org.gradle.internal.repository.max.tentatives=5'), true);
    assert.equal(propsSrc.includes('systemProp.org.gradle.internal.repository.initial.backoff=1000'), true);

    const wrapperSrc = fs.readFileSync(GRADLE_WRAPPER_PROPERTIES, 'utf8');
    assert.equal(wrapperSrc.includes('gradle-8.11.1-all.zip'), true);
    assert.equal(wrapperSrc.includes('networkTimeout=60000'), true);
  });

  await t.test('4. .github/workflows/android-build.yml caches Gradle dependencies and performs bounded retry on transient download failures', () => {
    const workflowSrc = fs.readFileSync(ANDROID_WORKFLOW_YML, 'utf8');
    assert.equal(countOccurrences(workflowSrc, 'gradle/actions/setup-gradle@v4'), 1);
    assert.equal(workflowSrc.includes('gradle-home-cache-cleanup: true'), true);
    assert.equal(workflowSrc.includes("cache-read-only: ${{ github.ref != 'refs/heads/main' }}"), true);

    assert.equal(workflowSrc.includes('./gradlew assembleRelease --no-daemon'), true);
    assert.equal(workflowSrc.includes('MAX_ATTEMPTS=3'), true);
    assert.equal(workflowSrc.includes('BACKOFF_SECS=15'), true);
    assert.equal(workflowSrc.includes('status code 429|Too Many Requests'), true);
    assert.equal(workflowSrc.includes('--refresh-dependencies'), false, 'CI must use cached Gradle artifacts without forcing --refresh-dependencies');
  });
});
