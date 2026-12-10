import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Directory } from '@capacitor/filesystem';
import {
  ApkStorageRuntime,
  PROMO_APKS_PREF_KEY,
  UPDATE_APK_PREF_KEY,
  cleanupObsoleteUpdateApks,
  downloadPersistentPromoApk,
  downloadPersistentUpdateApk,
  installVerifiedPersistentApk,
  restorePromoApk,
  restoreUpdateApk,
} from '../persistentApkStore';
import {
  AppPromotion,
  DEFAULT_APP_PROMOTIONS,
  getVisiblePromotions,
} from '../../config/appPromotions';
import { AppPromotionsService } from '../appPromotions';
import {
  getNextSlideIndex,
  getPrevSlideIndex,
  resolveSwipeSlideChange,
  shouldPauseAutoAdvance,
} from '../../components/AppPromotionsCarousel';

function createMockApkRuntime(options: { isAndroid?: boolean } = {}) {
  const isAndroid = options.isAndroid ?? true;
  const prefs = new Map<string, string>();
  const diskFiles = new Map<string, { size: number; uri: string; directory: Directory }>();
  const openedFiles: Array<{ path: string; mimeType?: string }> = [];
  const progressListeners = new Set<(status: { url: string; bytes: number; contentLength: number }) => void>();

  let downloadCallCount = 0;
  let nextDownloadBehavior:
    | ((opts: { url: string; path: string; directory: Directory }) => Promise<number>)
    | null = null;

  const makeKey = (dir: Directory, relPath: string) => `${dir}::${relPath}`;

  const runtime: ApkStorageRuntime = {
    isNativeAndroid: () => isAndroid,
    preferences: {
      get: async ({ key }) => ({ value: prefs.has(key) ? prefs.get(key)! : null }),
      set: async ({ key, value }) => {
        prefs.set(key, value);
      },
      remove: async ({ key }) => {
        prefs.delete(key);
      },
    },
    filesystem: {
      mkdir: async () => {},
      downloadFile: async ({ url, path: filePath, directory }) => {
        downloadCallCount += 1;
        const writtenSize = nextDownloadBehavior
          ? await nextDownloadBehavior({ url, path: filePath, directory })
          : 12_500_000;

        for (const listener of progressListeners) {
          listener({ url, bytes: Math.floor(writtenSize / 2), contentLength: writtenSize });
          listener({ url, bytes: writtenSize, contentLength: writtenSize });
        }

        const uri = `file:///data/user/0/com.jtecmusic.app/files/${filePath}`;
        diskFiles.set(makeKey(directory, filePath), {
          size: writtenSize,
          uri,
          directory,
        });
        return { path: filePath };
      },
      stat: async ({ path: filePath, directory }) => {
        const entry = diskFiles.get(makeKey(directory, filePath));
        if (!entry) {
          throw new Error(`File does not exist: ${filePath}`);
        }
        return { size: entry.size, uri: entry.uri };
      },
      getUri: async ({ path: filePath, directory }) => {
        const entry = diskFiles.get(makeKey(directory, filePath));
        if (!entry) {
          throw new Error(`File does not exist: ${filePath}`);
        }
        return { uri: entry.uri };
      },
      rename: async ({ from, to, directory, toDirectory }) => {
        const src = diskFiles.get(makeKey(directory, from));
        if (!src) {
          throw new Error(`Cannot rename missing file: ${from}`);
        }
        const destDir = toDirectory || directory;
        diskFiles.delete(makeKey(directory, from));
        diskFiles.set(makeKey(destDir, to), {
          ...src,
          directory: destDir,
          uri: `file:///data/user/0/com.jtecmusic.app/files/${to}`,
        });
      },
      deleteFile: async ({ path: filePath, directory }) => {
        diskFiles.delete(makeKey(directory, filePath));
      },
      readdir: async ({ path: dirPath, directory }) => {
        const prefix = `${directory}::${dirPath}/`;
        const files: Array<{ name: string; type: string }> = [];
        for (const k of diskFiles.keys()) {
          if (k.startsWith(prefix)) {
            const rest = k.slice(prefix.length);
            if (!rest.includes('/')) {
              files.push({ name: rest, type: 'file' });
            }
          }
        }
        return { files };
      },
      addListener: async (_eventName, listener) => {
        progressListeners.add(listener as any);
        return {
          remove: async () => {
            progressListeners.delete(listener as any);
          },
        };
      },
    },
    fileOpener: {
      openFile: async (opts) => {
        openedFiles.push(opts);
      },
    },
  };

  return {
    runtime,
    prefs,
    diskFiles,
    openedFiles,
    getDownloadCallCount: () => downloadCallCount,
    setNextDownloadBehavior: (
      fn: ((opts: { url: string; path: string; directory: Directory }) => Promise<number>) | null
    ) => {
      nextDownloadBehavior = fn;
    },
  };
}

describe('Persistent Android Update Downloads & App Promotions Suite', () => {
  test('1. Persists downloaded JTEC Music APK in Directory.Data + Preferences and restores cleanly across app restart', async () => {
    const mock = createMockApkRuntime();

    const dlResult = await downloadPersistentUpdateApk(
      {
        versionName: 'v1.0.128',
        versionCode: 228,
        downloadUrl: 'https://example.com/JTEC-MUSIC-228.apk',
        expectedSizeBytes: 12_500_000,
      },
      mock.runtime
    );

    assert.equal(dlResult.reusedExisting, false);
    assert.equal(dlResult.record.directory, Directory.Data);
    assert.equal(dlResult.record.relativePath, 'updates/jtec-music/JTEC-MUSIC-b228.apk');
    assert.equal(dlResult.record.status, 'completed');
    assert.ok(mock.prefs.has(UPDATE_APK_PREF_KEY), 'Update metadata must be saved in Preferences');

    // Simulate fresh cold start restoration using the persisted Preferences & Filesystem state
    const restored = await restoreUpdateApk({}, mock.runtime);
    assert.equal(restored.status, 'ready');
    assert.ok(restored.completed);
    assert.equal(restored.completed?.versionCode, 228);
    assert.equal(restored.completed?.versionName, 'v1.0.128');
    assert.equal(restored.completed?.actualSizeBytes, 12_500_000);
    assert.equal(
      restored.completed?.fileUri,
      'file:///data/user/0/com.jtecmusic.app/files/updates/jtec-music/JTEC-MUSIC-b228.apk'
    );
  });

  test('2. Reuses verified APK on repeat download attempts instead of downloading again', async () => {
    const mock = createMockApkRuntime();

    const first = await downloadPersistentUpdateApk(
      {
        versionName: 'v1.0.128',
        versionCode: 228,
        downloadUrl: 'https://example.com/JTEC-MUSIC-228.apk',
        expectedSizeBytes: 12_500_000,
      },
      mock.runtime
    );
    assert.equal(first.reusedExisting, false);
    assert.equal(mock.getDownloadCallCount(), 1);

    const second = await downloadPersistentUpdateApk(
      {
        versionName: 'v1.0.128',
        versionCode: 228,
        downloadUrl: 'https://example.com/JTEC-MUSIC-228.apk',
        expectedSizeBytes: 12_500_000,
      },
      mock.runtime
    );
    assert.equal(second.reusedExisting, true);
    assert.equal(mock.getDownloadCallCount(), 1, 'Should NOT re-download verified APK');
  });

  test('3. Detects missing or corrupted APK files cleanly and clears ready state', async () => {
    const mock = createMockApkRuntime();

    const first = await downloadPersistentUpdateApk(
      {
        versionName: 'v1.0.128',
        versionCode: 228,
        downloadUrl: 'https://example.com/JTEC-MUSIC-228.apk',
        expectedSizeBytes: 12_500_000,
      },
      mock.runtime
    );

    // Corrupt size on disk (truncated APK)
    const key = `${Directory.Data}::${first.record.relativePath}`;
    const existing = mock.diskFiles.get(key)!;
    mock.diskFiles.set(key, { ...existing, size: 1024 });

    const corruptedRestore = await restoreUpdateApk({}, mock.runtime);
    assert.equal(corruptedRestore.status, 'corrupted');
    assert.equal(corruptedRestore.completed, null);
    assert.ok(corruptedRestore.verificationError);
    assert.equal(mock.diskFiles.has(key), false, 'Corrupted file should be deleted safely');

    // Also test missing file when trying to install directly
    const second = await downloadPersistentUpdateApk(
      {
        versionName: 'v1.0.129',
        versionCode: 229,
        downloadUrl: 'https://example.com/JTEC-MUSIC-229.apk',
        expectedSizeBytes: 12_500_000,
      },
      mock.runtime
    );
    mock.diskFiles.delete(`${Directory.Data}::${second.record.relativePath}`);

    await assert.rejects(
      () => installVerifiedPersistentApk(second.record, {}, mock.runtime),
      /missing or incomplete/i
    );
    assert.equal(mock.openedFiles.length, 0, 'FileOpener must not run on missing APK');
  });

  test('4. Keeps older verified APK intact if newer download fails, replaces it once newer verifies, and cleans up after upgrade', async () => {
    const mock = createMockApkRuntime();

    // Step 1: Download & verify build 228
    await downloadPersistentUpdateApk(
      {
        versionName: 'v1.0.128',
        versionCode: 228,
        downloadUrl: 'https://example.com/JTEC-MUSIC-228.apk',
        expectedSizeBytes: 12_500_000,
      },
      mock.runtime
    );

    // Step 2: Simulate interrupted download for build 229
    mock.setNextDownloadBehavior(async () => {
      throw new Error('Network connection interrupted');
    });

    await assert.rejects(
      () =>
        downloadPersistentUpdateApk(
          {
            versionName: 'v1.0.129',
            versionCode: 229,
            downloadUrl: 'https://example.com/JTEC-MUSIC-229.apk',
            expectedSizeBytes: 13_000_000,
          },
          mock.runtime
        ),
      /interrupted/i
    );

    // Build 228 must still be intact and installable!
    const restoredAfterFailure = await restoreUpdateApk({}, mock.runtime);
    assert.equal(restoredAfterFailure.status, 'ready');
    assert.equal(restoredAfterFailure.completed?.versionCode, 228);
    assert.ok(restoredAfterFailure.interrupted);
    assert.equal(restoredAfterFailure.interrupted?.versionCode, 229);
    assert.ok(
      mock.diskFiles.has(`${Directory.Data}::updates/jtec-music/JTEC-MUSIC-b228.apk`),
      'Old verified APK must remain on disk while newer download failed'
    );

    // Step 3: Retry build 229 and succeed
    mock.setNextDownloadBehavior(async () => 13_000_000);
    const upgradedDl = await downloadPersistentUpdateApk(
      {
        versionName: 'v1.0.129',
        versionCode: 229,
        downloadUrl: 'https://example.com/JTEC-MUSIC-229.apk',
        expectedSizeBytes: 13_000_000,
      },
      mock.runtime
    );
    assert.equal(upgradedDl.record.versionCode, 229);
    assert.equal(
      mock.diskFiles.has(`${Directory.Data}::updates/jtec-music/JTEC-MUSIC-b228.apk`),
      false,
      'Obsolete b228 APK should be cleaned up once b229 is verified'
    );
    assert.ok(
      mock.diskFiles.has(`${Directory.Data}::updates/jtec-music/JTEC-MUSIC-b229.apk`),
      'New verified b229 APK must remain'
    );

    // Step 4: Simulate device running build 229 after installation completes
    await cleanupObsoleteUpdateApks(229, mock.runtime);
    const restoredAfterUpgrade = await restoreUpdateApk({}, mock.runtime);
    assert.equal(restoredAfterUpgrade.status, 'none');
    assert.equal(
      mock.diskFiles.has(`${Directory.Data}::updates/jtec-music/JTEC-MUSIC-b229.apk`),
      false,
      'Installed b229 APK should be pruned after upgrade'
    );
  });

  test('5. Keeps JTEC Music updates and OmniDrop promo APKs completely isolated in storage and Preferences', async () => {
    const mock = createMockApkRuntime();

    const updateDl = await downloadPersistentUpdateApk(
      {
        versionName: 'v1.0.128',
        versionCode: 228,
        downloadUrl: 'https://example.com/JTEC-MUSIC-228.apk',
        expectedSizeBytes: 12_500_000,
      },
      mock.runtime
    );

    mock.setNextDownloadBehavior(async () => 8_400_000);
    const promoDl = await downloadPersistentPromoApk(
      {
        promoId: 'omnidrop',
        versionName: '1.0.0',
        versionCode: 1,
        downloadUrl: 'https://example.com/OmniDrop.apk',
        expectedSizeBytes: 8_400_000,
      },
      mock.runtime
    );

    assert.notEqual(updateDl.record.relativePath, promoDl.record.relativePath);
    assert.ok(updateDl.record.relativePath.startsWith('updates/jtec-music/'));
    assert.ok(promoDl.record.relativePath.startsWith('promos/omnidrop/'));
    assert.ok(mock.prefs.has(UPDATE_APK_PREF_KEY));
    assert.ok(mock.prefs.has(PROMO_APKS_PREF_KEY));

    // Clearing obsolete update APKs must NEVER touch OmniDrop promo APK
    await cleanupObsoleteUpdateApks(228, mock.runtime);
    const promoRestored = await restorePromoApk('omnidrop', {}, mock.runtime);
    assert.equal(promoRestored.status, 'ready');
    assert.equal(promoRestored.completed?.appId, 'promo:omnidrop');
  });

  test('6. Carousel navigation helpers handle auto-advance, manual wrap, touch swipe, and interaction pause', () => {
    assert.equal(getNextSlideIndex(0, 3), 1);
    assert.equal(getNextSlideIndex(2, 3), 0);
    assert.equal(getPrevSlideIndex(0, 3), 2);
    assert.equal(getPrevSlideIndex(1, 3), 0);
    assert.equal(getNextSlideIndex(0, 1), 0);

    // Touch swipe directions & threshold
    assert.equal(resolveSwipeSlideChange(-65), 1);
    assert.equal(resolveSwipeSlideChange(65), -1);
    assert.equal(resolveSwipeSlideChange(-15), 0);

    // Pause conditions for auto-advance
    assert.equal(
      shouldPauseAutoAdvance({
        totalSlides: 1,
        isUserInteracting: false,
        isModalOpen: false,
        isDownloadingAny: false,
      }),
      true
    );
    assert.equal(
      shouldPauseAutoAdvance({
        totalSlides: 3,
        isUserInteracting: true,
        isModalOpen: false,
        isDownloadingAny: false,
      }),
      true
    );
    assert.equal(
      shouldPauseAutoAdvance({
        totalSlides: 3,
        isUserInteracting: false,
        isModalOpen: true,
        isDownloadingAny: false,
      }),
      true
    );
    assert.equal(
      shouldPauseAutoAdvance({
        totalSlides: 3,
        isUserInteracting: false,
        isModalOpen: false,
        isDownloadingAny: true,
      }),
      true
    );
    assert.equal(
      shouldPauseAutoAdvance({
        totalSlides: 3,
        isUserInteracting: false,
        isModalOpen: false,
        isDownloadingAny: false,
      }),
      false
    );
  });

  test('7. Filters out disabled promotions and sorts active promotions by displayOrder', () => {
    assert.ok(
      DEFAULT_APP_PROMOTIONS.some((p) => p.id === 'omnidrop' && p.enabled),
      'OmniDrop must be present and enabled in built-in promotions'
    );

    const sample: AppPromotion[] = [
      {
        id: 'app-c',
        appName: 'BetaApp',
        description: 'Hidden beta app',
        imageUrl: './images/promos/omnidrop.jpg',
        downloadUrl: 'https://example.com/beta.apk',
        enabled: false,
        displayOrder: 1,
      },
      {
        id: 'app-b',
        appName: 'Second App',
        description: 'Visible later',
        imageUrl: './images/promos/omnidrop.jpg',
        downloadUrl: 'https://example.com/second.apk',
        enabled: true,
        displayOrder: 5,
      },
      {
        id: 'app-a',
        appName: 'First App',
        description: 'Visible first',
        imageUrl: './images/promos/omnidrop.jpg',
        downloadUrl: 'https://example.com/first.apk',
        enabled: true,
        displayOrder: 2,
      },
    ];

    const visible = getVisiblePromotions(sample);
    assert.deepEqual(
      visible.map((p) => p.id),
      ['app-a', 'app-b']
    );
  });

  test('8. Promo install action triggers FileOpener with OmniDrop URI cleanly and Android FileProvider supports Directory.Data', async () => {
    const mock = createMockApkRuntime();
    const omnidrop = DEFAULT_APP_PROMOTIONS.find((p) => p.id === 'omnidrop')!;

    mock.setNextDownloadBehavior(async () => 9_200_000);
    const promoResult = await AppPromotionsService.downloadPromoApk(omnidrop, {}, mock.runtime);
    await AppPromotionsService.installPromoApk(omnidrop, promoResult.record, mock.runtime);

    assert.equal(mock.openedFiles.length, 1);
    assert.equal(
      mock.openedFiles[0].path,
      'file:///data/user/0/com.jtecmusic.app/files/promos/omnidrop/omnidrop-v1.apk'
    );
    assert.equal(mock.openedFiles[0].mimeType, 'application/vnd.android.package-archive');

    const filePathsXml = fs.readFileSync(
      path.resolve(process.cwd(), 'android/app/src/main/res/xml/file_paths.xml'),
      'utf8'
    );
    assert.ok(
      filePathsXml.includes('<files-path'),
      'Android FileProvider file_paths.xml must include <files-path> for Directory.Data APK installation'
    );
  });
});
