export interface AppPromotion {
  id: string;
  appName: string;
  tagline?: string;
  description: string;
  imageUrl: string;
  downloadUrl: string;
  buttonText?: string;
  enabled: boolean;
  displayOrder: number;
  versionName?: string;
  versionCode?: number;
  expectedSizeBytes?: number;
  categoryLabel?: string;
  packageId?: string;
}

export const OMNIDROP_DEFAULT_DOWNLOAD_URL =
  (import.meta.env.VITE_OMNIDROP_APK_URL || '').trim() ||
  'https://github.com/fatormajohn999-gif/OmniDrop/releases/latest/download/OmniDrop.apk';

/**
 * Built-in default app promotions.
 * Add more entries here anytime, or manage live entries via Developer Portal -> Promotions.
 */
export const DEFAULT_APP_PROMOTIONS: AppPromotion[] = [
  {
    id: 'omnidrop',
    appName: 'OmniDrop',
    tagline: 'Video & Media Downloader',
    description:
      'Download videos, reels, and media clips fast in clean quality so you can save and enjoy them offline anytime.',
    imageUrl: './images/promos/omnidrop.jpg',
    downloadUrl: OMNIDROP_DEFAULT_DOWNLOAD_URL,
    buttonText: 'Install OmniDrop',
    enabled: true,
    displayOrder: 1,
    versionName: 'Latest Release',
    versionCode: 1,
    categoryLabel: 'Media Downloader',
    packageId: 'com.omnidrop.app',
  },
];

export function normalizeAppPromotion(raw: Partial<AppPromotion> & { id: string }): AppPromotion {
  const appName = String(raw.appName || '').trim() || 'App';
  return {
    id: String(raw.id).trim(),
    appName,
    tagline: raw.tagline ? String(raw.tagline).trim() : undefined,
    description: String(raw.description || '').trim(),
    imageUrl: String(raw.imageUrl || '').trim() || './images/promos/omnidrop.jpg',
    downloadUrl: String(raw.downloadUrl || '').trim(),
    buttonText: raw.buttonText ? String(raw.buttonText).trim() : `Install ${appName}`,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    displayOrder: Number.isFinite(Number(raw.displayOrder)) ? Number(raw.displayOrder) : 99,
    versionName: raw.versionName ? String(raw.versionName).trim() : 'Latest Release',
    versionCode: Number.isFinite(Number(raw.versionCode)) && Number(raw.versionCode) > 0 ? Number(raw.versionCode) : 1,
    expectedSizeBytes:
      Number.isFinite(Number(raw.expectedSizeBytes)) && Number(raw.expectedSizeBytes) > 0
        ? Number(raw.expectedSizeBytes)
        : 0,
    categoryLabel: raw.categoryLabel ? String(raw.categoryLabel).trim() : 'Featured App',
    packageId: raw.packageId ? String(raw.packageId).trim() : undefined,
  };
}

/**
 * Filters out disabled or incomplete promotions and sorts them cleanly by displayOrder.
 */
export function getVisiblePromotions(promotions: AppPromotion[]): AppPromotion[] {
  return promotions
    .filter((p) => p && p.enabled === true && Boolean(p.appName?.trim()) && Boolean(p.downloadUrl?.trim()))
    .slice()
    .sort((a, b) => {
      const orderDiff = (a.displayOrder ?? 99) - (b.displayOrder ?? 99);
      if (orderDiff !== 0) return orderDiff;
      return a.appName.localeCompare(b.appName);
    });
}
