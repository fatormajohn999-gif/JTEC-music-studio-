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

  test('1. All platform SVG files exist as pure 1024x1024 vector artwork with zero embedded raster data', () => {
    for (const rel of svgPaths) {
      const content = read(rel);
      assert.equal(content.includes('<svg'), true, `${rel} must contain <svg`);
      assert.equal(content.includes('viewBox="0 0 1024 1024"'), true, `${rel} must use 1024x1024 viewBox`);
      assert.equal(content.includes('preserveAspectRatio="xMidYMid meet"'), true, `${rel} must scale cleanly`);
      assert.equal(content.includes('<linearGradient'), true, `${rel} must define vector <linearGradient`);
      assert.equal(content.includes('<radialGradient'), true, `${rel} must define vector <radialGradient`);
      assert.equal(content.includes('<filter'), true, `${rel} must define SVG lighting/shadow filters`);
      assert.equal(content.includes('<feGaussianBlur'), true, `${rel} must define soft glow blur`);
      assert.equal(/<image/i.test(content), false, `${rel} must not embed <image elements`);
      assert.equal(/data:image/i.test(content), false, `${rel} must not embed base64 raster data`);
      assert.equal(/\.(png|jpg|jpeg|webp)\b/i.test(content), false, `${rel} must not reference raster image files`);
      assert.equal(/#C48554|#E6B994|#D7A782/i.test(content), true, `${rel} must include metallic bronze stop`);
      assert.equal(/#C06BFF|#A97CF2|#B86BFF/i.test(content), true, `${rel} must include purple/violet lighting stop`);
      assert.equal(/#5BA4FF|#66A6FF|#67AEFF/i.test(content), true, `${rel} must include blue lighting stop`);
      assert.equal(/#FFBA66|#FFE1B0|#FFE3B3/i.test(content), true, `${rel} must include warm amber lighting stop`);
    }
  });

  test('2. Standalone SVG logo variants stay valid with unique IDs and correct framing', () => {
    const webSvg = read('public/logos/jtec-website-logo.svg');
    const maskableSvg = read('public/logos/jtec-pwa-maskable.svg');
    const apkLogo = read('public/logos/jtec-android-apk-logo.svg');
    const pwaLogo = read('public/logos/jtec-pwa-logo.svg');

    // Outer obsidian canvas framing for hero/maskable variants
    assert.equal(webSvg.includes('translate(142 142)'), true, 'Website logo should frame the squircle on outer canvas');
    assert.equal(maskableSvg.includes('translate(142 142)'), true, 'Maskable PWA icon should include safe-zone padding');

    // Full logo variants include wordmark
    assert.equal(apkLogo.includes('JTEC '), true);
    assert.equal(apkLogo.includes('MUSIC'), true);
    assert.equal(pwaLogo.includes('JTEC '), true);
    assert.equal(pwaLogo.includes('MUSIC'), true);

    // Every url(#...) reference must resolve to an existing id="..."
    for (const rel of svgPaths) {
      const content = read(rel);
      const ids = [...content.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
      const uniqueIds = new Set(ids);
      assert.equal(ids.length, uniqueIds.size, `${rel} must not have duplicate SVG IDs`);
      const refs = [...content.matchAll(/url\(#([^)]+)\)/g)].map((m) => m[1]);
      for (const ref of refs) {
        assert.equal(uniqueIds.has(ref), true, `${rel} references missing SVG ID: ${ref}`);
      }
    }
  });

  test('3. Reusable pure-SVG React logo component uses scoped IDs and clean platform wrappers', () => {
    const coreComp = read('src/components/logos/JtecMusicLogo.tsx');
    const apkComp = read('src/components/logos/AndroidApkLogo.tsx');
    const webComp = read('src/components/logos/WebsiteLogo.tsx');
    const pwaComp = read('src/components/logos/PwaLogo.tsx');
    const switcher = read('src/components/logos/PlatformLogo.tsx');

    assert.equal(coreComp.includes('viewBox="0 0 1024 1024"'), true);
    assert.equal(coreComp.includes('preserveAspectRatio="xMidYMid meet"'), true);
    assert.equal(coreComp.includes('useId()'), true);
    assert.equal(/<image|data:image|\.(png|jpg|jpeg|webp)\b/i.test(coreComp), false);

    for (const comp of [coreComp, apkComp, webComp, pwaComp]) {
      assert.equal(comp.includes('useId()'), true, 'Logo component should scope SVG defs IDs with useId()');
      assert.equal(comp.includes('data:image'), false);
    }

    assert.equal(apkComp.includes('JtecMusicLogo'), true);
    assert.equal(webComp.includes('JtecMusicLogo'), true);
    assert.equal(pwaComp.includes('JtecMusicLogo'), true);

    assert.equal(switcher.includes("isNativeAndroid()"), true);
    assert.equal(switcher.includes("display-mode: standalone"), true);
    assert.equal(switcher.includes('JtecMusicLogo'), true);
    assert.equal(switcher.includes('AndroidApkLogo'), true);
    assert.equal(switcher.includes('PwaLogo'), true);
    assert.equal(switcher.includes('WebsiteLogo'), true);
  });

  test('4. Website HTML, PWA manifest, and UI screens use updated pure-SVG logo with no legacy logo.png', () => {
    const html = read('index.html');
    const manifest = JSON.parse(read('public/manifest.json'));
    const startup = read('src/components/StartupScreen.tsx');
    const pwaBtn = read('src/components/PWAInstallButton.tsx');
    const installGuide = read('src/components/InstallGuideView.tsx');
    const aboutView = read('src/components/AboutDeveloperView.tsx');
    const mediaSession = read('src/services/mediaSession.ts');

    assert.equal(html.includes('href="./favicon.svg"'), true, 'index.html should use pure-SVG favicon');
    assert.equal(html.includes('type="image/svg+xml"'), true);
    assert.equal(html.includes('logo.png'), false, 'index.html must not reference legacy logo.png');

    const manifestSrcs = (manifest.icons as Array<{ src: string; type: string; purpose?: string }>).map((i) => i.src);
    assert.equal(manifestSrcs.includes('./logos/jtec-pwa-icon.svg'), true, 'manifest.json must include pure-SVG PWA icon');
    assert.equal(manifestSrcs.includes('./logos/jtec-pwa-maskable.svg'), true, 'manifest.json must include maskable pure-SVG PWA icon');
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
