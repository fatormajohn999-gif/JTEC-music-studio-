import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('JTEC MUSIC Platform-Specific Vector Logos', () => {
  const svgPaths = [
    'public/logos/jtec-android-apk-icon.svg',
    'public/logos/jtec-android-apk-logo.svg',
    'public/logos/jtec-website-logo.svg',
    'public/favicon.svg',
    'public/logos/jtec-pwa-icon.svg',
    'public/logos/jtec-pwa-logo.svg',
    'public/logos/jtec-pwa-maskable.svg',
  ];

  test('1. All platform SVG files exist as pure vector artwork with zero embedded raster data', () => {
    for (const rel of svgPaths) {
      const content = read(rel);
      assert.equal(content.includes('<svg'), true, `${rel} must contain <svg`);
      assert.equal(content.includes('<linearGradient'), true, `${rel} must define vector <linearGradient`);
      assert.equal(content.includes('<image'), false, `${rel} must not embed <image elements`);
      assert.equal(content.includes('data:image'), false, `${rel} must not embed base64 raster data`);
      assert.equal(/#00F0FF|#00E8FF/i.test(content), true, `${rel} must include cyan neon stop`);
      assert.equal(/#FF1E7A/i.test(content), true, `${rel} must include pink/magenta neon stop`);
    }
  });

  test('2. The three platform designs remain structurally distinct', () => {
    const apkSvg = read('public/logos/jtec-android-apk-logo.svg');
    const webSvg = read('public/logos/jtec-website-logo.svg');
    const pwaSvg = read('public/logos/jtec-pwa-logo.svg');

    // Design 1 (Android APK): enclosed cloud bottom gap + upper-right inner highlight arc + wordmark
    assert.equal(apkSvg.includes('A 26 26 0 0 1 165 89'), true, 'APK logo should include upper-right dome highlight arc');
    assert.equal(apkSvg.includes('JTEC '), true);
    assert.equal(apkSvg.includes('MUSIC'), true);

    // Design 2 (Website): rounded-square dark glass icon + lightning arrow + U download tray
    assert.equal(webSvg.includes('rx="44"') || webSvg.includes('rx="52"'), true, 'Website logo should include rounded-square glass container');
    assert.equal(webSvg.includes('M 92 178 L 92 190'), true, 'Website logo should include rounded U download tray');
    assert.equal(webSvg.includes('A 26 26 0 0 1 165 89'), false, 'Website logo must stay distinct from Android APK cloud arc');

    // Design 3 (PWA): open-bottom cloud + three outer angular rounded brackets
    assert.equal(pwaSvg.includes('M 171 58 L 182 58'), true, 'PWA logo should include outer top-right bracket');
    assert.equal(pwaSvg.includes('M 63 158 L 63 172'), true, 'PWA logo should include outer bottom-left bracket');
    assert.equal(pwaSvg.includes('M 153 184 L 181 184'), true, 'PWA logo should include outer bottom-right bracket');
    assert.equal(pwaSvg.includes('A 26 26 0 0 1 165 89'), false, 'PWA logo must stay distinct from Android APK logo');
  });

  test('3. React logo components use unique SVG IDs and platform routing', () => {
    const apkComp = read('src/components/logos/AndroidApkLogo.tsx');
    const webComp = read('src/components/logos/WebsiteLogo.tsx');
    const pwaComp = read('src/components/logos/PwaLogo.tsx');
    const switcher = read('src/components/logos/PlatformLogo.tsx');

    for (const comp of [apkComp, webComp, pwaComp]) {
      assert.equal(comp.includes('useId()'), true, 'Logo component should scope SVG defs IDs with useId()');
      assert.equal(comp.includes('data:image'), false);
    }

    assert.equal(switcher.includes("isNativeAndroid()"), true);
    assert.equal(switcher.includes("display-mode: standalone"), true);
    assert.equal(switcher.includes('AndroidApkLogo'), true);
    assert.equal(switcher.includes('PwaLogo'), true);
    assert.equal(switcher.includes('WebsiteLogo'), true);
  });

  test('4. Website HTML, PWA manifest, and UI screens use updated platform logos with no legacy logo.png', () => {
    const html = read('index.html');
    const manifest = JSON.parse(read('public/manifest.json'));
    const startup = read('src/components/StartupScreen.tsx');
    const pwaBtn = read('src/components/PWAInstallButton.tsx');
    const installGuide = read('src/components/InstallGuideView.tsx');
    const aboutView = read('src/components/AboutDeveloperView.tsx');
    const mediaSession = read('src/services/mediaSession.ts');

    assert.equal(html.includes('href="./favicon.svg"'), true, 'index.html should use Website Design 2 SVG favicon');
    assert.equal(html.includes('type="image/svg+xml"'), true);
    assert.equal(html.includes('logo.png'), false, 'index.html must not reference legacy logo.png');

    const manifestSrcs = (manifest.icons as Array<{ src: string; type: string; purpose?: string }>).map((i) => i.src);
    assert.equal(manifestSrcs.includes('./logos/jtec-pwa-icon.svg'), true, 'manifest.json must include PWA Design 3 SVG icon');
    assert.equal(manifestSrcs.includes('./logos/jtec-pwa-maskable.svg'), true, 'manifest.json must include maskable PWA Design 3 SVG');
    for (const icon of manifest.icons as Array<{ purpose?: string }>) {
      assert.notEqual(icon.purpose, 'any maskable', 'manifest.json should keep any and maskable purposes separate');
    }

    assert.equal(startup.includes('PlatformLogo'), true);
    assert.equal(startup.includes('logo.png'), false);
    assert.equal(pwaBtn.includes('PwaLogo'), true);
    assert.equal(installGuide.includes('AndroidApkLogo'), true);
    assert.equal(installGuide.includes('PwaLogo'), true);
    assert.equal(aboutView.includes('PlatformLogo'), true);
    assert.equal(aboutView.includes('AndroidApkLogo'), true);
    assert.equal(mediaSession.includes('logo.png'), false);
    assert.equal(mediaSession.includes('jtec-android-apk-icon.svg'), true);
  });

  test('5. Android adaptive icon & widget drawables implement Design 1 vector artwork', () => {
    const icLauncher = read('android/app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml');
    const icLauncherRound = read('android/app/src/main/res/mipmap-anydpi-v26/ic_launcher_round.xml');
    const fgV24 = read('android/app/src/main/res/drawable-v24/ic_launcher_foreground.xml');
    const fgBase = read('android/app/src/main/res/drawable/ic_launcher_foreground.xml');
    const bgXml = read('android/app/src/main/res/drawable/ic_launcher_background.xml');
    const bgColor = read('android/app/src/main/res/values/ic_launcher_background.xml');
    const workflow = read('.github/workflows/android-build.yml');

    assert.equal(icLauncher.includes('@drawable/ic_launcher_foreground'), true);
    assert.equal(icLauncher.includes('@drawable/ic_launcher_background'), true);
    assert.equal(icLauncherRound.includes('@drawable/ic_launcher_foreground'), true);
    assert.equal(fgV24.includes('M66.94,46.02'), false, 'Legacy Android robot foreground must be replaced');
    assert.equal(fgV24.includes('#00F0FF'), true);
    assert.equal(fgV24.includes('#FF1E7A'), true);
    assert.equal(fgBase.includes('M 103,158'), true);
    assert.equal(bgXml.includes('#26A69A'), false, 'Legacy Android teal grid background must be replaced');
    assert.equal(bgColor.includes('#090D18'), true);
    assert.equal(workflow.includes('public/logos/jtec-android-apk-icon.svg'), true);
    assert.equal(workflow.includes('values/ic_launcher_background.xml'), false, 'CI must not overwrite adaptive background XML');
  });
});
