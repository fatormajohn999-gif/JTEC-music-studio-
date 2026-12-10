import { Capacitor } from '@capacitor/core';
import { AppLauncher } from '@capacitor/app-launcher';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  AppPromotion,
  DEFAULT_APP_PROMOTIONS,
  getVisiblePromotions,
  normalizeAppPromotion,
} from '../config/appPromotions';
import { SupabaseService } from './supabase';
import { AppLogger } from './appLogger';
import {
  ApkStorageRuntime,
  PersistentApkRecord,
  RestoreApkResult,
  clearPromoApkRecord,
  createDefaultApkStorageRuntime,
  downloadPersistentPromoApk,
  installVerifiedPersistentApk,
  restorePromoApk,
} from './persistentApkStore';

export type PromoDownloadPhase =
  | 'idle'
  | 'downloading'
  | 'downloaded'
  | 'interrupted'
  | 'corrupted'
  | 'installing'
  | 'installer_opened'
  | 'error';

export interface PromoDownloadState {
  phase: PromoDownloadPhase;
  progressPct: number;
  downloadedBytes: number;
  totalBytes: number;
  record: PersistentApkRecord | null;
  errorMessage: string | null;
}

export const INITIAL_PROMO_DOWNLOAD_STATE: PromoDownloadState = {
  phase: 'idle',
  progressPct: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  record: null,
  errorMessage: null,
};

const PROMO_CATALOG_CACHE_KEY = 'jtec_app_promotions_cache_v1';

interface SupabasePromotionRow {
  id: string;
  app_name: string;
  tagline?: string | null;
  description: string;
  image_url: string;
  download_url: string;
  button_text?: string | null;
  enabled: boolean;
  display_order: number;
  version_name?: string | null;
  version_code?: number | null;
  expected_size_bytes?: number | null;
  category_label?: string | null;
  package_id?: string | null;
}

function rowToPromotion(row: SupabasePromotionRow): AppPromotion {
  return normalizeAppPromotion({
    id: row.id,
    appName: row.app_name,
    tagline: row.tagline ?? undefined,
    description: row.description,
    imageUrl: row.image_url,
    downloadUrl: row.download_url,
    buttonText: row.button_text ?? undefined,
    enabled: Boolean(row.enabled),
    displayOrder: Number(row.display_order ?? 1),
    versionName: row.version_name ?? undefined,
    versionCode: row.version_code ?? 1,
    expectedSizeBytes: row.expected_size_bytes ?? 0,
    categoryLabel: row.category_label ?? undefined,
    packageId: row.package_id ?? undefined,
  });
}

function promotionToRow(promo: AppPromotion): SupabasePromotionRow {
  return {
    id: promo.id,
    app_name: promo.appName,
    tagline: promo.tagline || null,
    description: promo.description,
    image_url: promo.imageUrl,
    download_url: promo.downloadUrl,
    button_text: promo.buttonText || null,
    enabled: promo.enabled,
    display_order: promo.displayOrder,
    version_name: promo.versionName || null,
    version_code: promo.versionCode ?? 1,
    expected_size_bytes: promo.expectedSizeBytes ?? 0,
    category_label: promo.categoryLabel || null,
    package_id: promo.packageId || null,
  };
}

function restoreResultToPromoState(res: RestoreApkResult): PromoDownloadState {
  if (res.status === 'ready' && res.completed) {
    return {
      phase: 'downloaded',
      progressPct: 100,
      downloadedBytes: res.completed.actualSizeBytes,
      totalBytes: res.completed.actualSizeBytes,
      record: res.completed,
      errorMessage: null,
    };
  }
  if (res.status === 'corrupted') {
    return {
      phase: 'corrupted',
      progressPct: 0,
      downloadedBytes: 0,
      totalBytes: res.interrupted?.expectedSizeBytes || 0,
      record: res.interrupted,
      errorMessage: res.verificationError || 'Downloaded APK file is missing or incomplete. Tap Retry to download again.',
    };
  }
  if (res.status === 'interrupted' && res.interrupted) {
    const total = res.interrupted.expectedSizeBytes || 0;
    const dl = res.interrupted.downloadedBytes || 0;
    const pct = total > 0 ? Math.min(99, Math.round((dl / total) * 100)) : 0;
    return {
      phase: 'interrupted',
      progressPct: pct,
      downloadedBytes: dl,
      totalBytes: total,
      record: res.interrupted,
      errorMessage: res.verificationError || 'Download was interrupted before completing.',
    };
  }
  return { ...INITIAL_PROMO_DOWNLOAD_STATE };
}

export const AppPromotionsService = {
  /**
   * Synchronous initial promotions list (cached remote list or built-in defaults) for zero-latency first render.
   */
  getInitialVisiblePromotions(): AppPromotion[] {
    try {
      const cached = localStorage.getItem(PROMO_CATALOG_CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached) as AppPromotion[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          return getVisiblePromotions(parsed.map(normalizeAppPromotion));
        }
      }
    } catch {
      // ignore invalid cache
    }
    return getVisiblePromotions(DEFAULT_APP_PROMOTIONS);
  },

  /**
   * Loads active promotions from optional Supabase table `app_promotions` with graceful fallback to built-in config.
   */
  async loadVisiblePromotions(): Promise<AppPromotion[]> {
    try {
      const client = SupabaseService.getClientForCategory('jtec_main');
      if (client && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
        const { data, error } = await client
          .from('app_promotions')
          .select('*')
          .order('display_order', { ascending: true });

        if (!error && Array.isArray(data) && data.length > 0) {
          const normalized = (data as SupabasePromotionRow[]).map(rowToPromotion);
          try {
            localStorage.setItem(PROMO_CATALOG_CACHE_KEY, JSON.stringify(normalized));
          } catch {}
          return getVisiblePromotions(normalized);
        }
      }
    } catch {
      // Graceful fallback when table is absent or device is offline
    }
    return this.getInitialVisiblePromotions();
  },

  /**
   * Restores persistent promo APK downloads independently from JTEC Music updates.
   */
  async restorePromoDownload(
    promo: AppPromotion,
    runtime: ApkStorageRuntime = createDefaultApkStorageRuntime()
  ): Promise<PromoDownloadState> {
    if (!runtime.isNativeAndroid()) {
      return { ...INITIAL_PROMO_DOWNLOAD_STATE };
    }
    const res = await restorePromoApk(promo.id, {}, runtime);
    return restoreResultToPromoState(res);
  },

  async restoreAllPromoDownloads(
    promotions: AppPromotion[],
    runtime: ApkStorageRuntime = createDefaultApkStorageRuntime()
  ): Promise<Record<string, PromoDownloadState>> {
    const map: Record<string, PromoDownloadState> = {};
    if (!runtime.isNativeAndroid()) return map;
    await Promise.all(
      promotions.map(async (promo) => {
        map[promo.id] = await this.restorePromoDownload(promo, runtime);
      })
    );
    return map;
  },

  /**
   * Downloads a promoted app APK into isolated app-private storage (Directory.Data/promos/{id}/).
   * Reuses any already-verified APK matching the promotion's version & URL without re-downloading.
   */
  async downloadPromoApk(
    promo: AppPromotion,
    options: {
      forceRedownload?: boolean;
      onProgress?: (progressPct: number, downloadedBytes: number, totalBytes: number) => void;
    } = {},
    runtime: ApkStorageRuntime = createDefaultApkStorageRuntime()
  ): Promise<{ record: PersistentApkRecord; reusedExisting: boolean }> {
    const result = await downloadPersistentPromoApk(
      {
        promoId: promo.id,
        versionName: promo.versionName || 'Latest Release',
        versionCode: promo.versionCode || 1,
        downloadUrl: promo.downloadUrl,
        expectedSizeBytes: promo.expectedSizeBytes || 0,
        forceRedownload: options.forceRedownload,
        onProgress: options.onProgress,
      },
      runtime
    );

    AppLogger.success(
      'Promotions',
      result.reusedExisting ? 'promo_apk_reused' : 'promo_apk_downloaded',
      `${promo.appName} APK ${result.reusedExisting ? 'verified in storage' : 'downloaded to persistent storage'}`,
      { promoId: promo.id, bytes: result.record.actualSizeBytes }
    );

    return result;
  },

  /**
   * Verifies and launches Android's package installer for a downloaded promoted app APK.
   * Never marks or claims that the app is installed — only opens the system package installer.
   */
  async installPromoApk(
    promo: AppPromotion,
    record?: PersistentApkRecord | null,
    runtime: ApkStorageRuntime = createDefaultApkStorageRuntime()
  ): Promise<PersistentApkRecord> {
    let targetRecord = record || null;
    if (!targetRecord) {
      const restored = await restorePromoApk(promo.id, {}, runtime);
      if (restored.status === 'ready' && restored.completed) {
        targetRecord = restored.completed;
      }
    }

    if (!targetRecord) {
      throw new Error(`${promo.appName} APK was not found on device storage. Please download it first.`);
    }

    const installedTarget = await installVerifiedPersistentApk(targetRecord, {}, runtime);
    AppLogger.info('Promotions', 'promo_installer_opened', `Opened Android package installer for ${promo.appName}`, {
      promoId: promo.id,
    });
    return installedTarget;
  },

  async clearPromoDownload(
    promoId: string,
    runtime: ApkStorageRuntime = createDefaultApkStorageRuntime()
  ): Promise<void> {
    await clearPromoApkRecord(promoId, runtime);
  },

  async openBrowserPromoDownload(promo: AppPromotion): Promise<void> {
    const url = promo.downloadUrl?.trim();
    if (!url) return;
    try {
      if (Capacitor.isNativePlatform()) {
        await AppLauncher.openUrl({ url });
      } else {
        window.open(url, '_blank');
      }
    } catch {
      window.open(url, '_blank');
    }
  },

  // ---------------------------------------------------------------------------
  // Admin Dashboard CRUD (requires authenticated AAL2 adminClient on jtec_main)
  // ---------------------------------------------------------------------------
  async listAdminPromotions(
    adminClient: SupabaseClient
  ): Promise<{ promotions: AppPromotion[]; tableMissing: boolean; error?: string }> {
    try {
      const { data, error } = await adminClient
        .from('app_promotions')
        .select('*')
        .order('display_order', { ascending: true });

      if (error) {
        const msg = String(error.message || '');
        const tableMissing =
          error.code === '42P01' ||
          error.code === 'PGRST205' ||
          msg.toLowerCase().includes('app_promotions');
        return {
          promotions: DEFAULT_APP_PROMOTIONS,
          tableMissing,
          error: tableMissing ? undefined : msg,
        };
      }

      if (!data || data.length === 0) {
        return { promotions: [], tableMissing: false };
      }
      return {
        promotions: (data as SupabasePromotionRow[]).map(rowToPromotion),
        tableMissing: false,
      };
    } catch (err: any) {
      return {
        promotions: DEFAULT_APP_PROMOTIONS,
        tableMissing: false,
        error: err?.message || 'Failed to fetch promotions',
      };
    }
  },

  async upsertAdminPromotion(
    adminClient: SupabaseClient,
    promo: AppPromotion
  ): Promise<{ ok: boolean; error?: string }> {
    const clean = normalizeAppPromotion(promo);
    const { error } = await adminClient
      .from('app_promotions')
      .upsert(promotionToRow(clean), { onConflict: 'id' });

    if (error) {
      return { ok: false, error: error.message || 'Could not save promotion.' };
    }
    try {
      localStorage.removeItem(PROMO_CATALOG_CACHE_KEY);
    } catch {}
    return { ok: true };
  },

  async deleteAdminPromotion(
    adminClient: SupabaseClient,
    promoId: string
  ): Promise<{ ok: boolean; error?: string }> {
    const { error } = await adminClient.from('app_promotions').delete().eq('id', promoId);
    if (error) {
      return { ok: false, error: error.message || 'Could not delete promotion.' };
    }
    try {
      localStorage.removeItem(PROMO_CATALOG_CACHE_KEY);
    } catch {}
    return { ok: true };
  },
};
