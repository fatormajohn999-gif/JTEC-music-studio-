import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory, ProgressStatus } from '@capacitor/filesystem';
import { Preferences } from '@capacitor/preferences';
import { FileOpener } from '@capawesome-team/capacitor-file-opener';

export const UPDATE_APK_PREF_KEY = 'jtec_persistent_update_apk_v1';
export const PROMO_APKS_PREF_KEY = 'jtec_persistent_promo_apks_v1';
export const UPDATE_APK_STORAGE_DIR = 'updates/jtec-music';
export const PROMO_APK_STORAGE_ROOT = 'promos';

// Minimum non-trivial APK threshold when GitHub/promo expectedSizeBytes is 0 (prevents HTML 404 stubs from passing)
export const DEFAULT_MIN_APK_BYTES = 100 * 1024;

export type ApkKind = 'app_update' | 'promo_app';
export type ApkDownloadStatus = 'completed' | 'downloading' | 'interrupted' | 'corrupted';

export interface PersistentApkRecord {
  appId: string;
  kind: ApkKind;
  versionName: string;
  versionCode: number;
  downloadUrl: string;
  relativePath: string;
  directory: Directory;
  fileUri: string;
  expectedSizeBytes: number;
  actualSizeBytes: number;
  status: ApkDownloadStatus;
  downloadedBytes: number;
  updatedAt: number;
  completedAt?: number;
  lastError?: string;
}

export interface StoredApkEnvelope {
  completed: PersistentApkRecord | null;
  interrupted: PersistentApkRecord | null;
}

export interface ApkVerificationResult {
  valid: boolean;
  reason?: 'missing' | 'empty' | 'size_mismatch' | 'too_small' | 'uri_missing';
  sizeBytes: number;
  uri: string;
}

export interface RestoreApkResult {
  status: 'none' | 'ready' | 'interrupted' | 'corrupted';
  completed: PersistentApkRecord | null;
  interrupted: PersistentApkRecord | null;
  verificationError?: string;
}

export interface ApkStorageRuntime {
  isNativeAndroid: () => boolean;
  preferences: {
    get: (opts: { key: string }) => Promise<{ value: string | null }>;
    set: (opts: { key: string; value: string }) => Promise<void>;
    remove: (opts: { key: string }) => Promise<void>;
  };
  filesystem: {
    mkdir: (opts: { path: string; directory: Directory; recursive?: boolean }) => Promise<void>;
    downloadFile: (opts: {
      url: string;
      path: string;
      directory: Directory;
      progress?: boolean;
      recursive?: boolean;
    }) => Promise<{ path?: string }>;
    stat: (opts: { path: string; directory: Directory }) => Promise<{ size: number; uri?: string }>;
    getUri: (opts: { path: string; directory: Directory }) => Promise<{ uri: string }>;
    rename: (opts: { from: string; to: string; directory: Directory; toDirectory?: Directory }) => Promise<void>;
    deleteFile: (opts: { path: string; directory: Directory }) => Promise<void>;
    readdir?: (opts: { path: string; directory: Directory }) => Promise<{ files: Array<{ name: string; type?: string }> }>;
    addListener?: (
      eventName: 'progress',
      listener: (status: ProgressStatus) => void
    ) => Promise<{ remove: () => Promise<void> }>;
  };
  fileOpener: {
    openFile: (opts: { path: string; mimeType?: string }) => Promise<void>;
  };
}

export function createDefaultApkStorageRuntime(): ApkStorageRuntime {
  return {
    isNativeAndroid: () => Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android',
    preferences: Preferences,
    filesystem: Filesystem as unknown as ApkStorageRuntime['filesystem'],
    fileOpener: FileOpener,
  };
}

export function sanitizeApkSlug(input: string): string {
  const cleaned = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'app';
}

export function buildUpdateApkPath(versionCode: number): string {
  const safeCode = Number.isFinite(versionCode) && versionCode > 0 ? Math.floor(versionCode) : 0;
  return `${UPDATE_APK_STORAGE_DIR}/JTEC-MUSIC-b${safeCode}.apk`;
}

export function buildPromoApkPath(promoId: string, versionCode = 1): string {
  const slug = sanitizeApkSlug(promoId);
  const safeCode = Number.isFinite(versionCode) && versionCode > 0 ? Math.floor(versionCode) : 1;
  return `${PROMO_APK_STORAGE_ROOT}/${slug}/${slug}-v${safeCode}.apk`;
}

async function readEnvelope(prefKey: string, runtime: ApkStorageRuntime): Promise<StoredApkEnvelope> {
  try {
    const { value } = await runtime.preferences.get({ key: prefKey });
    if (!value) return { completed: null, interrupted: null };
    const parsed = JSON.parse(value);
    if (parsed && ('completed' in parsed || 'interrupted' in parsed)) {
      return {
        completed: parsed.completed || null,
        interrupted: parsed.interrupted || null,
      };
    }
  } catch {
    // Ignore malformed preference JSON
  }
  return { completed: null, interrupted: null };
}

async function writeEnvelope(
  prefKey: string,
  envelope: StoredApkEnvelope,
  runtime: ApkStorageRuntime
): Promise<void> {
  if (!envelope.completed && !envelope.interrupted) {
    await runtime.preferences.remove({ key: prefKey }).catch(() => {});
    return;
  }
  await runtime.preferences.set({
    key: prefKey,
    value: JSON.stringify(envelope),
  });
}

async function readPromoMap(runtime: ApkStorageRuntime): Promise<Record<string, StoredApkEnvelope>> {
  try {
    const { value } = await runtime.preferences.get({ key: PROMO_APKS_PREF_KEY });
    if (!value) return {};
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === 'object') {
      return parsed as Record<string, StoredApkEnvelope>;
    }
  } catch {
    // ignore malformed JSON
  }
  return {};
}

async function writePromoMap(
  map: Record<string, StoredApkEnvelope>,
  runtime: ApkStorageRuntime
): Promise<void> {
  const keys = Object.keys(map).filter((k) => map[k]?.completed || map[k]?.interrupted);
  if (keys.length === 0) {
    await runtime.preferences.remove({ key: PROMO_APKS_PREF_KEY }).catch(() => {});
    return;
  }
  const clean: Record<string, StoredApkEnvelope> = {};
  for (const k of keys) {
    clean[k] = map[k];
  }
  await runtime.preferences.set({
    key: PROMO_APKS_PREF_KEY,
    value: JSON.stringify(clean),
  });
}

export async function verifyApkRecordOnDisk(
  record: PersistentApkRecord,
  options: { minApkBytes?: number; expectedSizeBytes?: number } = {},
  runtime: ApkStorageRuntime = createDefaultApkStorageRuntime()
): Promise<ApkVerificationResult> {
  const minBytes = options.minApkBytes ?? DEFAULT_MIN_APK_BYTES;
  const expectedSize = options.expectedSizeBytes ?? record.expectedSizeBytes ?? 0;

  try {
    const stat = await runtime.filesystem.stat({
      path: record.relativePath,
      directory: record.directory || Directory.Data,
    });

    const sizeBytes = Number(stat?.size) || 0;
    if (sizeBytes <= 0) {
      return { valid: false, reason: 'empty', sizeBytes: 0, uri: '' };
    }
    if (expectedSize > 0 && sizeBytes !== expectedSize) {
      return { valid: false, reason: 'size_mismatch', sizeBytes, uri: '' };
    }
    if (expectedSize <= 0 && record.actualSizeBytes > 0 && sizeBytes !== record.actualSizeBytes) {
      return { valid: false, reason: 'size_mismatch', sizeBytes, uri: '' };
    }
    if (expectedSize <= 0 && sizeBytes < minBytes) {
      return { valid: false, reason: 'too_small', sizeBytes, uri: '' };
    }

    const uriRes = await runtime.filesystem.getUri({
      path: record.relativePath,
      directory: record.directory || Directory.Data,
    });
    const uri = uriRes?.uri || record.fileUri;
    if (!uri || !uri.trim()) {
      return { valid: false, reason: 'uri_missing', sizeBytes, uri: '' };
    }

    return { valid: true, sizeBytes, uri };
  } catch {
    return { valid: false, reason: 'missing', sizeBytes: 0, uri: '' };
  }
}

async function restoreFromEnvelope(
  envelope: StoredApkEnvelope,
  saveEnvelope: (next: StoredApkEnvelope) => Promise<void>,
  options: { minApkBytes?: number } = {},
  runtime: ApkStorageRuntime
): Promise<RestoreApkResult> {
  let completed = envelope.completed;
  let interrupted = envelope.interrupted;

  // Normalize lingering 'downloading' state after app kill into 'interrupted'
  if (interrupted && interrupted.status === 'downloading') {
    interrupted = {
      ...interrupted,
      status: 'interrupted',
      lastError: interrupted.lastError || 'Download was interrupted before completing.',
      updatedAt: Date.now(),
    };
    await saveEnvelope({ completed, interrupted });
  }

  if (completed && completed.status === 'completed') {
    const check = await verifyApkRecordOnDisk(completed, options, runtime);
    if (check.valid) {
      if (check.uri !== completed.fileUri || check.sizeBytes !== completed.actualSizeBytes) {
        completed = {
          ...completed,
          fileUri: check.uri,
          actualSizeBytes: check.sizeBytes,
        };
        await saveEnvelope({ completed, interrupted });
      }
      return {
        status: 'ready',
        completed,
        interrupted,
      };
    }

    // Missing or corrupted file: remove broken file safely and clear ready state
    await runtime.filesystem
      .deleteFile({
        path: completed.relativePath,
        directory: completed.directory || Directory.Data,
      })
      .catch(() => {});

    const brokenRecord: PersistentApkRecord = {
      ...completed,
      status: 'corrupted',
      lastError:
        check.reason === 'size_mismatch' || check.reason === 'too_small'
          ? 'Downloaded APK file is incomplete or corrupted.'
          : 'Previously downloaded APK file could not be found.',
      updatedAt: Date.now(),
    };

    await saveEnvelope({ completed: null, interrupted: interrupted || brokenRecord });

    return {
      status: 'corrupted',
      completed: null,
      interrupted: interrupted || brokenRecord,
      verificationError: brokenRecord.lastError,
    };
  }

  if (interrupted) {
    return {
      status: interrupted.status === 'corrupted' ? 'corrupted' : 'interrupted',
      completed: null,
      interrupted,
      verificationError: interrupted.lastError,
    };
  }

  return {
    status: 'none',
    completed: null,
    interrupted: null,
  };
}

export async function restoreUpdateApk(
  options: { minApkBytes?: number } = {},
  runtime: ApkStorageRuntime = createDefaultApkStorageRuntime()
): Promise<RestoreApkResult> {
  if (!runtime.isNativeAndroid()) {
    return { status: 'none', completed: null, interrupted: null };
  }
  const envelope = await readEnvelope(UPDATE_APK_PREF_KEY, runtime);
  return restoreFromEnvelope(
    envelope,
    (next) => writeEnvelope(UPDATE_APK_PREF_KEY, next, runtime),
    options,
    runtime
  );
}

export async function restorePromoApk(
  promoId: string,
  options: { minApkBytes?: number } = {},
  runtime: ApkStorageRuntime = createDefaultApkStorageRuntime()
): Promise<RestoreApkResult> {
  if (!runtime.isNativeAndroid()) {
    return { status: 'none', completed: null, interrupted: null };
  }
  const map = await readPromoMap(runtime);
  const envelope = map[promoId] || { completed: null, interrupted: null };
  return restoreFromEnvelope(
    envelope,
    async (next) => {
      const latestMap = await readPromoMap(runtime);
      latestMap[promoId] = next;
      await writePromoMap(latestMap, runtime);
    },
    options,
    runtime
  );
}

export interface PersistentDownloadParams {
  appId: string;
  kind: ApkKind;
  storageDir: string;
  fileName: string;
  versionName: string;
  versionCode: number;
  downloadUrl: string;
  expectedSizeBytes?: number;
  minApkBytes?: number;
  forceRedownload?: boolean;
  onProgress?: (progressPct: number, downloadedBytes: number, totalBytes: number) => void;
}

async function runPersistentDownload(
  params: PersistentDownloadParams,
  readCurrentEnvelope: () => Promise<StoredApkEnvelope>,
  writeNextEnvelope: (next: StoredApkEnvelope) => Promise<void>,
  runtime: ApkStorageRuntime
): Promise<{ record: PersistentApkRecord; reusedExisting: boolean }> {
  if (!runtime.isNativeAndroid()) {
    throw new Error('Persistent APK download is only supported on Android devices.');
  }

  const {
    appId,
    kind,
    storageDir,
    fileName,
    versionName,
    versionCode,
    downloadUrl,
    expectedSizeBytes = 0,
    minApkBytes = DEFAULT_MIN_APK_BYTES,
    forceRedownload = false,
    onProgress,
  } = params;

  const finalPath = `${storageDir}/${fileName}`;
  const stagingPath = `${finalPath}.part`;
  const currentEnvelope = await readCurrentEnvelope();
  const previousCompleted = currentEnvelope.completed;

  // 1. Reuse existing verified APK if same version & URL and already valid on disk
  if (
    !forceRedownload &&
    previousCompleted &&
    previousCompleted.status === 'completed' &&
    previousCompleted.versionCode === versionCode &&
    previousCompleted.downloadUrl === downloadUrl
  ) {
    const check = await verifyApkRecordOnDisk(
      previousCompleted,
      { minApkBytes, expectedSizeBytes },
      runtime
    );
    if (check.valid) {
      const refreshed: PersistentApkRecord = {
        ...previousCompleted,
        fileUri: check.uri,
        actualSizeBytes: check.sizeBytes,
      };
      if (refreshed.fileUri !== previousCompleted.fileUri) {
        await writeNextEnvelope({ completed: refreshed, interrupted: null });
      }
      if (onProgress) {
        onProgress(100, check.sizeBytes, check.sizeBytes);
      }
      return { record: refreshed, reusedExisting: true };
    }
  }

  // 2. Ensure target app-private folder exists before Filesystem.downloadFile
  await runtime.filesystem
    .mkdir({
      path: storageDir,
      directory: Directory.Data,
      recursive: true,
    })
    .catch(() => {});

  // Remove stale staging file only (NEVER delete previousCompleted.relativePath yet!)
  await runtime.filesystem
    .deleteFile({ path: stagingPath, directory: Directory.Data })
    .catch(() => {});

  let lastKnownBytes = 0;
  let lastTotalBytes = expectedSizeBytes;

  // Persist 'downloading' slot while keeping previousCompleted intact
  const downloadingRecord: PersistentApkRecord = {
    appId,
    kind,
    versionName,
    versionCode,
    downloadUrl,
    relativePath: finalPath,
    directory: Directory.Data,
    fileUri: '',
    expectedSizeBytes,
    actualSizeBytes: 0,
    status: 'downloading',
    downloadedBytes: 0,
    updatedAt: Date.now(),
  };
  await writeNextEnvelope({ completed: previousCompleted, interrupted: downloadingRecord });

  let progressHandle: { remove: () => Promise<void> } | null = null;
  if (runtime.filesystem.addListener) {
    try {
      progressHandle = await runtime.filesystem.addListener('progress', (status) => {
        if (status.url && status.url !== downloadUrl) return;
        const total = status.contentLength > 0 ? status.contentLength : expectedSizeBytes;
        const current = status.bytes || 0;
        lastKnownBytes = current;
        lastTotalBytes = total;
        const pct = total > 0 ? Math.min(100, Math.max(0, Math.round((current / total) * 100))) : 0;
        if (onProgress) {
          onProgress(pct, current, total);
        }
      });
    } catch {
      // ignore listener setup error
    }
  }

  try {
    await runtime.filesystem.downloadFile({
      url: downloadUrl,
      path: stagingPath,
      directory: Directory.Data,
      progress: true,
      recursive: true,
    });

    const stagingStat = await runtime.filesystem.stat({
      path: stagingPath,
      directory: Directory.Data,
    });

    const sizeBytes = Number(stagingStat?.size) || 0;
    if (sizeBytes <= 0) {
      throw new Error('Downloaded APK file does not exist or is empty.');
    }
    if (expectedSizeBytes > 0 && sizeBytes !== expectedSizeBytes) {
      throw new Error(
        `Downloaded APK size (${sizeBytes} bytes) does not match expected asset size (${expectedSizeBytes} bytes).`
      );
    }
    if (expectedSizeBytes <= 0 && sizeBytes < minApkBytes) {
      throw new Error('Downloaded APK file is too small and appears incomplete.');
    }

    // Commit staging -> finalPath atomically
    if (finalPath !== previousCompleted?.relativePath) {
      await runtime.filesystem
        .deleteFile({ path: finalPath, directory: Directory.Data })
        .catch(() => {});
    } else {
      await runtime.filesystem
        .deleteFile({ path: finalPath, directory: Directory.Data })
        .catch(() => {});
    }

    await runtime.filesystem.rename({
      from: stagingPath,
      to: finalPath,
      directory: Directory.Data,
      toDirectory: Directory.Data,
    });

    const uriRes = await runtime.filesystem.getUri({
      path: finalPath,
      directory: Directory.Data,
    });

    if (!uriRes?.uri) {
      throw new Error('Could not resolve persistent file URI after download.');
    }

    const now = Date.now();
    const completedRecord: PersistentApkRecord = {
      appId,
      kind,
      versionName,
      versionCode,
      downloadUrl,
      relativePath: finalPath,
      directory: Directory.Data,
      fileUri: uriRes.uri,
      expectedSizeBytes: expectedSizeBytes > 0 ? expectedSizeBytes : sizeBytes,
      actualSizeBytes: sizeBytes,
      status: 'completed',
      downloadedBytes: sizeBytes,
      updatedAt: now,
      completedAt: now,
    };

    // Persist new verified record BEFORE removing any obsolete older APK
    await writeNextEnvelope({ completed: completedRecord, interrupted: null });

    if (previousCompleted && previousCompleted.relativePath !== finalPath) {
      await runtime.filesystem
        .deleteFile({
          path: previousCompleted.relativePath,
          directory: previousCompleted.directory || Directory.Data,
        })
        .catch(() => {});
    }

    // Clean up any stray .part files in storageDir
    if (runtime.filesystem.readdir) {
      try {
        const listing = await runtime.filesystem.readdir({
          path: storageDir,
          directory: Directory.Data,
        });
        for (const entry of listing.files || []) {
          if (entry.name.endsWith('.part')) {
            await runtime.filesystem
              .deleteFile({
                path: `${storageDir}/${entry.name}`,
                directory: Directory.Data,
              })
              .catch(() => {});
          }
        }
      } catch {
        // ignore cleanup failure
      }
    }

    if (onProgress) {
      onProgress(100, sizeBytes, sizeBytes);
    }

    return { record: completedRecord, reusedExisting: false };
  } catch (err) {
    // Keep previousCompleted intact! Clean only broken staging file and record interruption.
    await runtime.filesystem
      .deleteFile({ path: stagingPath, directory: Directory.Data })
      .catch(() => {});

    const errMsg = err instanceof Error ? err.message : String(err || 'Download failed');
    await writeNextEnvelope({
      completed: previousCompleted,
      interrupted: {
        ...downloadingRecord,
        expectedSizeBytes: lastTotalBytes || expectedSizeBytes,
        downloadedBytes: lastKnownBytes,
        status: 'interrupted',
        lastError: errMsg,
        updatedAt: Date.now(),
      },
    }).catch(() => {});

    throw err;
  } finally {
    if (progressHandle) {
      await progressHandle.remove().catch(() => {});
    }
  }
}

export async function downloadPersistentUpdateApk(
  opts: {
    versionName: string;
    versionCode: number;
    downloadUrl: string;
    expectedSizeBytes?: number;
    minApkBytes?: number;
    forceRedownload?: boolean;
    onProgress?: (progressPct: number, downloadedBytes: number, totalBytes: number) => void;
  },
  runtime: ApkStorageRuntime = createDefaultApkStorageRuntime()
): Promise<{ record: PersistentApkRecord; reusedExisting: boolean }> {
  const safeCode = Number.isFinite(opts.versionCode) && opts.versionCode > 0 ? Math.floor(opts.versionCode) : 0;
  return runPersistentDownload(
    {
      appId: 'jtec-music',
      kind: 'app_update',
      storageDir: UPDATE_APK_STORAGE_DIR,
      fileName: `JTEC-MUSIC-b${safeCode}.apk`,
      versionName: opts.versionName,
      versionCode: safeCode,
      downloadUrl: opts.downloadUrl,
      expectedSizeBytes: opts.expectedSizeBytes,
      minApkBytes: opts.minApkBytes,
      forceRedownload: opts.forceRedownload,
      onProgress: opts.onProgress,
    },
    () => readEnvelope(UPDATE_APK_PREF_KEY, runtime),
    (next) => writeEnvelope(UPDATE_APK_PREF_KEY, next, runtime),
    runtime
  );
}

export async function downloadPersistentPromoApk(
  opts: {
    promoId: string;
    versionName?: string;
    versionCode?: number;
    downloadUrl: string;
    expectedSizeBytes?: number;
    minApkBytes?: number;
    forceRedownload?: boolean;
    onProgress?: (progressPct: number, downloadedBytes: number, totalBytes: number) => void;
  },
  runtime: ApkStorageRuntime = createDefaultApkStorageRuntime()
): Promise<{ record: PersistentApkRecord; reusedExisting: boolean }> {
  const slug = sanitizeApkSlug(opts.promoId);
  const versionCode = opts.versionCode && opts.versionCode > 0 ? Math.floor(opts.versionCode) : 1;
  return runPersistentDownload(
    {
      appId: `promo:${opts.promoId}`,
      kind: 'promo_app',
      storageDir: `${PROMO_APK_STORAGE_ROOT}/${slug}`,
      fileName: `${slug}-v${versionCode}.apk`,
      versionName: opts.versionName || 'Latest',
      versionCode,
      downloadUrl: opts.downloadUrl,
      expectedSizeBytes: opts.expectedSizeBytes,
      minApkBytes: opts.minApkBytes,
      forceRedownload: opts.forceRedownload,
      onProgress: opts.onProgress,
    },
    async () => {
      const map = await readPromoMap(runtime);
      return map[opts.promoId] || { completed: null, interrupted: null };
    },
    async (next) => {
      const map = await readPromoMap(runtime);
      map[opts.promoId] = next;
      await writePromoMap(map, runtime);
    },
    runtime
  );
}

export async function installVerifiedPersistentApk(
  record: PersistentApkRecord,
  options: { minApkBytes?: number } = {},
  runtime: ApkStorageRuntime = createDefaultApkStorageRuntime()
): Promise<PersistentApkRecord> {
  if (!runtime.isNativeAndroid()) {
    throw new Error('Android package installer is only available on Android devices.');
  }

  const check = await verifyApkRecordOnDisk(record, options, runtime);
  if (!check.valid) {
    // Clear broken ready status
    if (record.kind === 'app_update') {
      const env = await readEnvelope(UPDATE_APK_PREF_KEY, runtime);
      if (env.completed?.relativePath === record.relativePath) {
        await writeEnvelope(
          UPDATE_APK_PREF_KEY,
          {
            completed: null,
            interrupted: {
              ...record,
              status: 'corrupted',
              lastError: 'Downloaded APK could not be verified on device storage.',
              updatedAt: Date.now(),
            },
          },
          runtime
        );
      }
    } else {
      const promoId = record.appId.startsWith('promo:') ? record.appId.slice(6) : record.appId;
      const map = await readPromoMap(runtime);
      if (map[promoId]?.completed?.relativePath === record.relativePath) {
        map[promoId] = {
          completed: null,
          interrupted: {
            ...record,
            status: 'corrupted',
            lastError: 'Downloaded APK could not be verified on device storage.',
            updatedAt: Date.now(),
          },
        };
        await writePromoMap(map, runtime);
      }
    }
    throw new Error('Downloaded APK is missing or incomplete. Please download it again.');
  }

  const targetUri = check.uri;
  await runtime.fileOpener.openFile({
    path: targetUri,
    mimeType: 'application/vnd.android.package-archive',
  });

  return {
    ...record,
    fileUri: targetUri,
    actualSizeBytes: check.sizeBytes,
  };
}

export async function cleanupObsoleteUpdateApks(
  installedBuild: number,
  runtime: ApkStorageRuntime = createDefaultApkStorageRuntime()
): Promise<void> {
  if (!runtime.isNativeAndroid()) return;

  // Clean legacy Cache APK if leftover from older builds
  await runtime.filesystem
    .deleteFile({ path: 'update/JTEC-MUSIC.apk', directory: Directory.Cache })
    .catch(() => {});

  const env = await readEnvelope(UPDATE_APK_PREF_KEY, runtime);
  let changed = false;

  if (env.completed && env.completed.versionCode > 0 && installedBuild >= env.completed.versionCode) {
    await runtime.filesystem
      .deleteFile({
        path: env.completed.relativePath,
        directory: env.completed.directory || Directory.Data,
      })
      .catch(() => {});
    env.completed = null;
    changed = true;
  }

  if (env.interrupted && env.interrupted.versionCode > 0 && installedBuild >= env.interrupted.versionCode) {
    env.interrupted = null;
    changed = true;
  }

  if (changed) {
    await writeEnvelope(UPDATE_APK_PREF_KEY, env, runtime);
  }

  // Sweep orphaned .apk files inside updates/jtec-music not matching active completed record
  if (runtime.filesystem.readdir) {
    try {
      const listing = await runtime.filesystem.readdir({
        path: UPDATE_APK_STORAGE_DIR,
        directory: Directory.Data,
      });
      const keepName = env.completed ? env.completed.relativePath.split('/').pop() : null;
      for (const entry of listing.files || []) {
        if (entry.name !== keepName && (entry.name.endsWith('.apk') || entry.name.endsWith('.part'))) {
          await runtime.filesystem
            .deleteFile({
              path: `${UPDATE_APK_STORAGE_DIR}/${entry.name}`,
              directory: Directory.Data,
            })
            .catch(() => {});
        }
      }
    } catch {
      // Directory may not exist yet
    }
  }
}

export async function clearPromoApkRecord(
  promoId: string,
  runtime: ApkStorageRuntime = createDefaultApkStorageRuntime()
): Promise<void> {
  const map = await readPromoMap(runtime);
  const env = map[promoId];
  if (env?.completed) {
    await runtime.filesystem
      .deleteFile({
        path: env.completed.relativePath,
        directory: env.completed.directory || Directory.Data,
      })
      .catch(() => {});
  }
  delete map[promoId];
  await writePromoMap(map, runtime);
}
