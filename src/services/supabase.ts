import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { Preferences } from '@capacitor/preferences';
import { Capacitor } from '@capacitor/core';
import { CloudSong, Song } from '../types/music';
import { downloadAndConvertCover } from './imageUtils';
import { generateProceduralArtwork } from './id3Parser';
import { extractPaletteFromImage } from './colorExtractor';
import { AppLogger, LogProjectScope } from './appLogger';
import { isMissingCreatedAtError, normalizeCloudSongRow } from './musicAdminCore';

// Storage Bucket Names
export const BUCKET_MUSIC = 'music';
export const BUCKET_ARTWORK = 'artwork';

// Three Category Keys
export type CloudCategoryKey = 'nasheed' | 'love_chill' | 'afrobeat' | 'jtec_main';

export interface CategoryMetadata {
  key: CloudCategoryKey;
  title: string;
  subtitle: string;
  description: string;
  badge: string;
  themeColor: string;
  accentBg: string;
  borderColor: string;
  glowColor: string;
  imagePath: string;
}

export const CLOUD_CATEGORIES: CategoryMetadata[] = [
  {
    key: 'nasheed',
    title: 'NASHEED',
    subtitle: 'Nasheed & Spiritual Audio',
    description: 'Acoustic vocals, spiritual anthems, calming recitations and peaceful melodies.',
    badge: 'Spiritual & Vocals',
    themeColor: '#10b981', // emerald
    accentBg: 'from-emerald-950/80 via-slate-900/90 to-slate-950',
    borderColor: 'border-emerald-500/30 hover:border-emerald-400/60',
    glowColor: 'shadow-emerald-500/10 hover:shadow-emerald-500/30',
    imagePath: './images/cloud/nasheed.jpg',
  },
  {
    key: 'love_chill',
    title: 'LOVE & CHILL',
    subtitle: 'Love Songs, Melodic & Chill Beats',
    description: 'Romantic acoustics, lofi vibes, warm melodic ballads and late-night relaxation.',
    badge: 'Melodic & Chill',
    themeColor: '#ec4899', // pink/rose
    accentBg: 'from-pink-950/80 via-slate-900/90 to-slate-950',
    borderColor: 'border-pink-500/30 hover:border-pink-400/60',
    glowColor: 'shadow-pink-500/10 hover:shadow-pink-500/30',
    imagePath: './images/cloud/love_chill.jpg',
  },
  {
    key: 'afrobeat',
    title: 'AFROBEAT',
    subtitle: 'Nigerian Music, Afrobeats & African Hits',
    description: 'Authentic Nigerian Afrobeats, Naija hits, Amapiano rhythms, Afro-fusion, and vibrant African sounds.',
    badge: 'Afrobeats & Naija',
    accentBg: 'from-amber-950/80 via-slate-900/90 to-slate-950',
    borderColor: 'border-amber-500/30 hover:border-amber-400/60',
    glowColor: 'shadow-amber-500/10 hover:shadow-amber-500/30',
    themeColor: '#f59e0b', // amber
    imagePath: './images/cloud/afrobeat.jpg',
  },
];

export interface CategoryProjectConfig {
  url: string;
  anonKey: string;
  bucket: string;
  tableName: string;
  isConfigured: boolean;
}

// Storage keys per category
const LS_PREFIX = 'jtec_supabase_';

// Client singleton cache keyed by url+anonKey to avoid multiple GoTrueClient warnings
const clientCache = new Map<string, SupabaseClient>();

// Storage adapter for admin Supabase client
// Backed by @capacitor/preferences on Android so session survives app restarts & updates
// Backed by localStorage on Web
const createAdminAuthStorageAdapter = () => {
  const isNative = typeof Capacitor !== 'undefined' && typeof Capacitor.isNativePlatform === 'function' && Capacitor.isNativePlatform();

  if (isNative) {
    return {
      getItem: async (key: string): Promise<string | null> => {
        try {
          const { value } = await Preferences.get({ key });
          return value ?? null;
        } catch (err) {
          console.warn('[AdminAuthStorage] Preferences.get error:', err);
          return null;
        }
      },
      setItem: async (key: string, value: string): Promise<void> => {
        try {
          await Preferences.set({ key, value });
        } catch (err) {
          console.warn('[AdminAuthStorage] Preferences.set error:', err);
        }
      },
      removeItem: async (key: string): Promise<void> => {
        try {
          await Preferences.remove({ key });
        } catch (err) {
          console.warn('[AdminAuthStorage] Preferences.remove error:', err);
        }
      },
    };
  }

  // Web fallback: route to sessionStorage when staySignedIn === false so tokens expire when tab closes
  const getWebStorage = (): Storage => {
    try {
      const stay = window.localStorage.getItem('jtec-admin-stay-signed-in');
      if (stay === 'false' && typeof window.sessionStorage !== 'undefined') {
        return window.sessionStorage;
      }
    } catch {
      // fall through to localStorage
    }
    return window.localStorage;
  };

  return {
    getItem: (key: string): string | null => {
      try {
        const primary = getWebStorage().getItem(key);
        if (primary !== null) return primary;
        // Clean fallback only when staySignedIn !== 'false'
        if (window.localStorage.getItem('jtec-admin-stay-signed-in') !== 'false') {
          return window.sessionStorage.getItem(key);
        }
        return null;
      } catch {
        return null;
      }
    },
    setItem: (key: string, value: string): void => {
      try {
        const target = getWebStorage();
        target.setItem(key, value);
        // If using sessionStorage, ensure no duplicate copy stays in localStorage
        if (target === window.sessionStorage) {
          window.localStorage.removeItem(key);
        } else {
          window.sessionStorage.removeItem(key);
        }
      } catch (err) {
        console.warn('[AdminAuthStorage] storage.setItem error:', err);
      }
    },
    removeItem: (key: string): void => {
      try {
        window.localStorage.removeItem(key);
        window.sessionStorage.removeItem(key);
      } catch (err) {
        console.warn('[AdminAuthStorage] storage.removeItem error:', err);
      }
    },
  };
};

// Admin client singleton with auth persistence for JTEC Main admin session
let jtecAdminClient: SupabaseClient | null = null;

export function getJtecAdminClient(): SupabaseClient | null {
  const config = SupabaseService.getCategoryConfig('jtec_main');
  if (!config.isConfigured || !config.url || !config.anonKey) return null;
  if (!jtecAdminClient) {
    try {
      jtecAdminClient = createClient(config.url, config.anonKey, {
        auth: {
          storageKey: 'jtec-admin-auth',
          storage: createAdminAuthStorageAdapter(),
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: false,
        },
      });
    } catch (err) {
      console.warn('Failed to initialize JTEC admin Supabase client:', err);
      return null;
    }
  }
  return jtecAdminClient;
}

export async function getAdminLastOpened(): Promise<number | null> {
  const isNative = typeof Capacitor !== 'undefined' && typeof Capacitor.isNativePlatform === 'function' && Capacitor.isNativePlatform();
  try {
    if (isNative) {
      const { value } = await Preferences.get({ key: 'jtec-admin-last-opened' });
      return value ? parseInt(value, 10) : null;
    }
    const val = localStorage.getItem('jtec-admin-last-opened');
    return val ? parseInt(val, 10) : null;
  } catch {
    return null;
  }
}

export async function setAdminLastOpened(ts: number = Date.now()): Promise<void> {
  const isNative = typeof Capacitor !== 'undefined' && typeof Capacitor.isNativePlatform === 'function' && Capacitor.isNativePlatform();
  try {
    if (isNative) {
      await Preferences.set({ key: 'jtec-admin-last-opened', value: String(ts) });
    } else {
      localStorage.setItem('jtec-admin-last-opened', String(ts));
    }
  } catch {}
}

export async function getAdminStaySignedIn(): Promise<boolean> {
  const isNative = typeof Capacitor !== 'undefined' && typeof Capacitor.isNativePlatform === 'function' && Capacitor.isNativePlatform();
  try {
    if (isNative) {
      const { value } = await Preferences.get({ key: 'jtec-admin-stay-signed-in' });
      return value === null ? true : value === 'true';
    }
    const val = localStorage.getItem('jtec-admin-stay-signed-in');
    return val === null ? true : val === 'true';
  } catch {
    return true;
  }
}

export async function setAdminStaySignedIn(enabled: boolean): Promise<void> {
  const isNative = typeof Capacitor !== 'undefined' && typeof Capacitor.isNativePlatform === 'function' && Capacitor.isNativePlatform();
  try {
    if (isNative) {
      await Preferences.set({ key: 'jtec-admin-stay-signed-in', value: String(enabled) });
    } else {
      localStorage.setItem('jtec-admin-stay-signed-in', String(enabled));
    }
  } catch {}
}

export async function clearAdminAuthTokens(
  scope: 'global' | 'local' = 'local',
  client?: SupabaseClient | null
): Promise<void> {
  const targetClient = client ?? jtecAdminClient;
  try {
    if (targetClient) {
      await targetClient.auth.signOut({ scope });
    }
  } catch {}
  // Only purge JTEC Main persisted admin keys when clearing the JTEC Main admin client
  // (prevents unrelated project/category clients from erasing the owner's persisted session).
  if (client && jtecAdminClient && client !== jtecAdminClient) {
    return;
  }
  const isNative = typeof Capacitor !== 'undefined' && typeof Capacitor.isNativePlatform === 'function' && Capacitor.isNativePlatform();
  try {
    if (isNative) {
      await Preferences.remove({ key: 'jtec-admin-auth' });
      await Preferences.remove({ key: 'jtec-admin-last-opened' });
    } else {
      localStorage.removeItem('jtec-admin-auth');
      localStorage.removeItem('jtec-admin-last-opened');
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem('jtec-admin-auth');
      }
    }
  } catch {}
}

export type ConnectionErrorType =
  | 'configuration'
  | 'authentication'
  | 'permissions'
  | 'bucket'
  | 'database'
  | 'network'
  | 'unknown';

export interface CategoryConnectionDiagnostic {
  categoryKey: CloudCategoryKey;
  status: 'connected' | 'partial' | 'error' | 'not_configured';
  success: boolean;
  errorType?: ConnectionErrorType;
  message: string;
  tableExists: boolean;
  bucketsExist: boolean;
  maskedHost: string;
  tableName: string;
  bucketName: string;
  databaseStatus: 'ready' | 'missing_table' | 'permission_denied' | 'paused' | 'failed' | 'not_checked';
  storageStatus: 'ready' | 'missing_bucket' | 'permission_denied' | 'failed' | 'not_checked';
  suggestion?: string;
  timestamp: number;
}

/**
 * Strips secret keys, JWT tokens, and sensitive headers from error messages and text.
 */
export function sanitizeSecretText(input: unknown, knownSecrets: (string | undefined)[] = []): string {
  if (!input) return '';
  let str =
    typeof input === 'string'
      ? input
      : input instanceof Error
      ? input.message
      : typeof input === 'object'
      ? (input as any).message || JSON.stringify(input)
      : String(input);

  // Strip known keys/secrets
  for (const secret of knownSecrets) {
    if (secret && secret.trim().length > 5) {
      str = str.split(secret.trim()).join('[PROTECTED_KEY]');
    }
  }

  // Strip standard JWT tokens (three dot-separated base64 chunks)
  str = str.replace(/eyJ[a-zA-Z0-9_\-]{8,}\.[a-zA-Z0-9_\-]{8,}\.[a-zA-Z0-9_\-]*/g, '[PROTECTED_JWT]');

  // Strip Authorization / Bearer / apikey query strings
  str = str.replace(/apikey=([^&\s]+)/gi, 'apikey=[PROTECTED_KEY]');
  str = str.replace(/Bearer\s+([a-zA-Z0-9_\-.]+)/gi, 'Bearer [PROTECTED_TOKEN]');

  return str;
}

export function logSupabaseError(context: string, details: Record<string, unknown>) {
  console.warn(`[SupabaseService] ${context}:`, details);
}

function resolveProjectScopeFromUrl(audioUrl: string): LogProjectScope {
  if (!audioUrl) return 'app';
  const host = getMaskedHost(audioUrl);
  const categories: CloudCategoryKey[] = ['love_chill', 'afrobeat', 'nasheed', 'jtec_main'];
  for (const cat of categories) {
    const cfg = SupabaseService.getCategoryConfig(cat);
    if (cfg.isConfigured && getMaskedHost(cfg.url) === host) {
      return cat;
    }
  }
  return 'app';
}

/**
 * Extracts a safe display hostname from a Supabase URL without credentials or query params.
 */
export function getMaskedHost(url: string): string {
  if (!url) return 'Not Configured';
  try {
    const parsed = new URL(url.startsWith('http') ? url : `https://${url}`);
    return parsed.hostname;
  } catch {
    return 'Invalid URL';
  }
}

/**
 * Ensures absolute HTTPS URL without trailing slashes.
 * Rejects localhost, 127.0.0.1, relative paths, or window.location.origin.
 */
export function normalizeSupabaseUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  let clean = rawUrl.trim();
  if (!clean) return '';

  // Reject local/relative addresses
  if (
    clean.includes('localhost') ||
    clean.includes('127.0.0.1') ||
    clean.startsWith('/') ||
    clean.startsWith('./')
  ) {
    console.warn(`[SupabaseService] Disallowed relative or local URL: ${clean}. Only absolute https URLs are allowed.`);
    return '';
  }

  // Ensure absolute HTTPS protocol
  if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
    clean = `https://${clean}`;
  } else if (clean.startsWith('http://')) {
    clean = clean.replace(/^http:\/\//, 'https://');
  }

  // Strip trailing slashes
  return clean.replace(/\/+$/, '');
}

/**
 * Retries an asynchronous operation up to maxRetries times with exponential backoff delay.
 */
export async function withRetry<T>(
  operation: () => Promise<T>,
  maxRetries = 3,
  delayMs = 600,
  context = 'Supabase operation'
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries) {
        console.warn(`[SupabaseService] ${context} attempt ${attempt} failed, retrying in ${delayMs * attempt}ms...`);
        await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
      }
    }
  }
  throw lastError;
}

export const APP_VERSION = 'v1.0.1 (Build 101)';

export interface SourceDiagnosticResult {
  categoryKey: CloudCategoryKey;
  sourceName: string;
  projectHost: string;
  success: boolean;
  httpStatus: number | string;
  errorMessage?: string;
  isConfigured: boolean;
  appVersion: string;
  testedAt: number;
}

export const SupabaseService = {
  /**
   * Retrieves configuration for a specific cloud category.
   * Only build-time environment variables (injected at build time via Vite) are used.
   * All localStorage overrides have been completely removed.
   */
  getCategoryConfig(categoryKey: CloudCategoryKey): CategoryProjectConfig {
    // Check category-specific env vars with direct static property access so Vite replaces them at build time
    let envUrl = '';
    let envKey = '';
    let envBucket = '';
    let envTable = '';

    if (categoryKey === 'nasheed') {
      envUrl = (import.meta.env.VITE_SUPABASE_NASHEED_URL ||
                import.meta.env.VITE_NASHEED_SUPABASE_URL ||
                import.meta.env.VITE_NASHEED_URL || '').trim();

      envKey = (import.meta.env.VITE_SUPABASE_NASHEED_ANON_KEY ||
                import.meta.env.VITE_NASHEED_SUPABASE_ANON_KEY ||
                import.meta.env.VITE_NASHEED_ANON_KEY ||
                import.meta.env.VITE_NASHEED_KEY || '').trim();

      envBucket = (import.meta.env.VITE_SUPABASE_NASHEED_BUCKET || '').trim();

      envTable = (import.meta.env.VITE_SUPABASE_NASHEED_TABLE || '').trim();
    } else if (categoryKey === 'love_chill' || categoryKey === 'jtec_main') {
      // Love & Chill owns the canonical JTEC Main Supabase backend.
      // Always prioritize VITE_SUPABASE_JTEC_MAIN_* with JTEC Main aliases only as fallbacks.
      // Legacy VITE_SUPABASE_LOVE_CHILL_* / VITE_LOVE_* URL and key vars must never override JTEC Main.
      envUrl = (import.meta.env.VITE_SUPABASE_JTEC_MAIN_URL ||
                import.meta.env.VITE_SUPABASE_JTEC_URL ||
                import.meta.env.VITE_JTEC_SUPABASE_URL ||
                import.meta.env.VITE_JTEC_MAIN_URL ||
                import.meta.env.VITE_JTEC_URL ||
                import.meta.env.VITE_SUPABASE_URL || '').trim();

      envKey = (import.meta.env.VITE_SUPABASE_JTEC_MAIN_ANON_KEY ||
                import.meta.env.VITE_SUPABASE_JTEC_ANON_KEY ||
                import.meta.env.VITE_JTEC_SUPABASE_ANON_KEY ||
                import.meta.env.VITE_JTEC_MAIN_ANON_KEY ||
                import.meta.env.VITE_JTEC_ANON_KEY ||
                import.meta.env.VITE_JTEC_KEY ||
                import.meta.env.VITE_SUPABASE_ANON_KEY || '').trim();

      envBucket = (import.meta.env.VITE_SUPABASE_JTEC_BUCKET ||
                   import.meta.env.VITE_SUPABASE_BUCKET ||
                   import.meta.env.VITE_SUPABASE_LOVE_CHILL_BUCKET || '').trim();

      envTable = (import.meta.env.VITE_SUPABASE_JTEC_TABLE ||
                  import.meta.env.VITE_SUPABASE_TABLE ||
                  import.meta.env.VITE_SUPABASE_LOVE_CHILL_TABLE || '').trim();
    } else if (categoryKey === 'afrobeat') {
      // Dedicated independent backend configuration for Afrobeat (Nigerian music, Afrobeats & African hits)
      // Completely isolated: NEVER falls back to JTEC Main or Love & Chill credentials
      envUrl = (import.meta.env.VITE_AFROBEAT_SUPABASE_URL ||
                import.meta.env.VITE_SUPABASE_AFROBEAT_URL ||
                import.meta.env.VITE_AFROBEAT_URL || '').trim();

      envKey = (import.meta.env.VITE_AFROBEAT_SUPABASE_ANON_KEY ||
                import.meta.env.VITE_SUPABASE_AFROBEAT_ANON_KEY ||
                import.meta.env.VITE_AFROBEAT_ANON_KEY ||
                import.meta.env.VITE_AFROBEAT_KEY || '').trim();

      envBucket = (import.meta.env.VITE_AFROBEAT_SUPABASE_BUCKET ||
                   import.meta.env.VITE_SUPABASE_AFROBEAT_BUCKET ||
                   import.meta.env.VITE_AFROBEAT_BUCKET || '').trim();

      envTable = (import.meta.env.VITE_AFROBEAT_SUPABASE_TABLE ||
                  import.meta.env.VITE_SUPABASE_AFROBEAT_TABLE ||
                  import.meta.env.VITE_AFROBEAT_TABLE || '').trim();
    }

    const finalUrl = normalizeSupabaseUrl(envUrl);
    const finalKey = envKey;
    const finalBucket = envBucket || BUCKET_MUSIC;
    const finalTable = envTable || 'songs';

    return {
      url: finalUrl,
      anonKey: finalKey,
      bucket: finalBucket,
      tableName: finalTable,
      isConfigured: Boolean(finalUrl && finalKey && finalUrl.startsWith('https://')),
    };
  },

  /**
   * Deletes all legacy 'jtec_supabase_*' keys from localStorage and clears cached Supabase clients.
   * Guarantees every phone uses solely build-time environment variables.
   */
  purgeLegacyStorageOverrides(): void {
    if (typeof localStorage === 'undefined') return;

    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && (key.startsWith(LS_PREFIX) || key === 'jtec_supabase_url' || key === 'jtec_supabase_anon_key')) {
          keysToRemove.push(key);
        }
      }
      for (const k of keysToRemove) {
        localStorage.removeItem(k);
      }
      if (keysToRemove.length > 0) {
        console.info(`[SupabaseService] Purged ${keysToRemove.length} legacy cloud overrides from localStorage.`);
      }
    } catch (e) {
      console.warn('[SupabaseService] Error purging legacy cloud overrides:', e);
    }

    clientCache.clear();
  },

  /**
   * Returns a singleton SupabaseClient for the given category.
   */
  getClientForCategory(categoryKey: CloudCategoryKey): SupabaseClient | null {
    const config = this.getCategoryConfig(categoryKey);
    if (!config.isConfigured) return null;

    const cacheKey = `${config.url}_${config.anonKey}`;
    const existing = clientCache.get(cacheKey);
    if (existing) return existing;

    try {
      const client = createClient(config.url, config.anonKey, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      });
      clientCache.set(cacheKey, client);
      return client;
    } catch (err) {
      console.warn(`Failed to initialize Supabase client for ${categoryKey}:`, err);
      return null;
    }
  },

  /**
   * Returns an admin SupabaseClient for JTEC Main with session persistence enabled.
   * Uses only the public anon key with the signed-in admin session, never a service_role key.
   */
  getAdminClient(): SupabaseClient | null {
    return getJtecAdminClient();
  },


  /**
   * Tests a simple public read (SELECT limit 1) on a Supabase source using only the anon key.
   * Returns host-only project address (never keys), HTTP status, error message, and app version.
   */
  async testSourceRead(categoryKey: CloudCategoryKey): Promise<SourceDiagnosticResult> {
    const meta = CLOUD_CATEGORIES.find((c) => c.key === categoryKey);
    const sourceName = meta ? `${meta.title} (${meta.badge})` : categoryKey.toUpperCase();
    const config = this.getCategoryConfig(categoryKey);
    const projectHost = getMaskedHost(config.url);

    if (!config.isConfigured || !config.url || !config.anonKey) {
      return {
        categoryKey,
        sourceName,
        projectHost: 'Not Configured',
        success: false,
        httpStatus: 'N/A',
        errorMessage: `Source "${sourceName}" is not configured. Missing build-time environment variables (VITE_SUPABASE_${categoryKey.toUpperCase()}_URL & VITE_SUPABASE_${categoryKey.toUpperCase()}_ANON_KEY).`,
        isConfigured: false,
        appVersion: APP_VERSION,
        testedAt: Date.now(),
      };
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return {
        categoryKey,
        sourceName,
        projectHost,
        success: false,
        httpStatus: 'N/A',
        errorMessage: 'Device is offline. Check your internet or Wi-Fi connection.',
        isConfigured: true,
        appVersion: APP_VERSION,
        testedAt: Date.now(),
      };
    }

    try {
      const client = this.getClientForCategory(categoryKey) || createClient(config.url, config.anonKey, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      });

      // Execute simple public read (SELECT limit 1) with automatic retries
      const res = await withRetry(
        () => client.from(config.tableName || 'songs').select('*').limit(1),
        3,
        400,
        `Read test ${categoryKey}`
      );
      const { error, status } = res as { error: any; status: number };

      if (!error && status >= 200 && status < 300) {
        return {
          categoryKey,
          sourceName,
          projectHost,
          success: true,
          httpStatus: status || 200,
          errorMessage: undefined,
          isConfigured: true,
          appVersion: APP_VERSION,
          testedAt: Date.now(),
        };
      }

      const statusNum = status || (error?.code ? 400 : 'N/A');
      const rawMsg = (error?.message || '').toLowerCase();
      let cleanError = error?.message || 'Read failed';

      if (status === 401 || rawMsg.includes('invalid api key') || rawMsg.includes('jwt') || rawMsg.includes('unauthorized')) {
        cleanError = 'Authentication failed (HTTP 401): The public anon key is invalid or unauthorized.';
      } else if (status === 403 || error?.code === '42501' || rawMsg.includes('permission denied') || rawMsg.includes('row-level security')) {
        cleanError = `Permissions denied (HTTP 403): Row Level Security policy blocks public read on "${config.tableName || 'songs'}". Run public read SQL policy.`;
      } else if (error?.code === '42P01' || rawMsg.includes('does not exist') || rawMsg.includes('relation')) {
        cleanError = `Table not found (HTTP 404 / 42P01): Table "${config.tableName || 'songs'}" does not exist in this project.`;
      } else if (status === 503 || status === 500 || rawMsg.includes('paused')) {
        cleanError = `Service unavailable (HTTP ${status}): Cloud service project may be paused or starting up.`;
      } else if (rawMsg.includes('fetch') || rawMsg.includes('network')) {
        cleanError = `Network unreachable: Failed to contact host "${projectHost}".`;
      } else {
        cleanError = `Read error (HTTP ${statusNum}): ${sanitizeSecretText(error?.message, [config.anonKey])}`;
      }

      return {
        categoryKey,
        sourceName,
        projectHost,
        success: false,
        httpStatus: statusNum,
        errorMessage: cleanError,
        isConfigured: true,
        appVersion: APP_VERSION,
        testedAt: Date.now(),
      };
    } catch (err) {
      const sanitized = sanitizeSecretText(err, [config.anonKey]);
      return {
        categoryKey,
        sourceName,
        projectHost,
        success: false,
        httpStatus: 'N/A',
        errorMessage: `Connection failed: ${sanitized}`,
        isConfigured: true,
        appVersion: APP_VERSION,
        testedAt: Date.now(),
      };
    }
  },

  /**
   * Tests all Supabase sources in parallel for connection diagnostics.
   */
  async testAllSources(): Promise<SourceDiagnosticResult[]> {
    return Promise.all(CLOUD_CATEGORIES.map((cat) => this.testSourceRead(cat.key)));
  },

  async runAllSourcesDiagnostics(): Promise<SourceDiagnosticResult[]> {
    return this.testAllSources();
  },

  /**
   * Performs an in-depth connection diagnostic on a specific Supabase project & bucket.
   * Accurately identifies configuration, authentication, permissions, bucket, database,
   * and network failures without exposing secret values.
   */
  async testCategoryConnection(
    categoryKey: CloudCategoryKey,
    customConfig?: Partial<CategoryProjectConfig>
  ): Promise<CategoryConnectionDiagnostic> {
    const stored = this.getCategoryConfig(categoryKey);
    const testUrl = (customConfig?.url ?? stored.url).trim();
    const testKey = (customConfig?.anonKey ?? stored.anonKey).trim();
    const testBucket = (customConfig?.bucket ?? stored.bucket) || BUCKET_MUSIC;
    const testTable = (customConfig?.tableName ?? stored.tableName) || 'songs';
    const maskedHost = getMaskedHost(testUrl);

    // 1. Configuration checks
    if (!testUrl || !testKey) {
      return {
        categoryKey,
        status: 'not_configured',
        success: false,
        errorType: 'configuration',
        message: 'Project URL or Public Anon Key is missing.',
        tableExists: false,
        bucketsExist: false,
        maskedHost,
        tableName: testTable,
        bucketName: testBucket,
        databaseStatus: 'not_checked',
        storageStatus: 'not_checked',
        suggestion: 'Configure GitHub Actions repository secrets (VITE_SUPABASE_<CATEGORY>_URL & VITE_SUPABASE_<CATEGORY>_ANON_KEY) for automatic build configuration.',
        timestamp: Date.now(),
      };
    }

    try {
      const parsedUrl = new URL(testUrl.startsWith('http') ? testUrl : `https://${testUrl}`);
      if (!parsedUrl.hostname || !parsedUrl.protocol.startsWith('http')) {
        throw new Error('Invalid URL format');
      }
    } catch {
      return {
        categoryKey,
        status: 'error',
        success: false,
        errorType: 'configuration',
        message: `Invalid Project URL format: "${sanitizeSecretText(testUrl, [testKey])}". Must be a valid HTTPS URL (e.g. https://your-project.supabase.co).`,
        tableExists: false,
        bucketsExist: false,
        maskedHost: 'Invalid URL',
        tableName: testTable,
        bucketName: testBucket,
        databaseStatus: 'not_checked',
        storageStatus: 'not_checked',
        suggestion: 'Double-check your Supabase project URL format in project settings.',
        timestamp: Date.now(),
      };
    }

    // 2. Client-side network status check
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return {
        categoryKey,
        status: 'error',
        success: false,
        errorType: 'network',
        message: 'Device is offline. Please check your internet or Wi-Fi connection.',
        tableExists: false,
        bucketsExist: false,
        maskedHost,
        tableName: testTable,
        bucketName: testBucket,
        databaseStatus: 'not_checked',
        storageStatus: 'not_checked',
        suggestion: 'Reconnect to the internet and re-test connection.',
        timestamp: Date.now(),
      };
    }

    try {
      const client = createClient(testUrl, testKey, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      });

      // 3. Test Database Query
      let tableExists = false;
      let databaseStatus: CategoryConnectionDiagnostic['databaseStatus'] = 'not_checked';
      let dbErrorType: ConnectionErrorType | undefined;
      let dbErrorMessage = '';

      const { error: tableError, status: tableHttpStatus } = await client
        .from(testTable)
        .select('id')
        .limit(1);

      if (!tableError) {
        tableExists = true;
        databaseStatus = 'ready';
      } else {
        const rawMsg = (tableError.message || '').toLowerCase();
        const rawCode = tableError.code || '';

        if (tableHttpStatus === 401 || rawMsg.includes('invalid api key') || rawMsg.includes('jwt') || rawMsg.includes('unauthorized') || rawCode === 'PGRST301') {
          dbErrorType = 'authentication';
          databaseStatus = 'failed';
          dbErrorMessage = 'Authentication failed (HTTP 401): The provided Anon Key is invalid, expired, or belongs to another project.';
        } else if (tableHttpStatus === 403 || rawCode === '42501' || rawMsg.includes('permission denied') || rawMsg.includes('row-level security')) {
          dbErrorType = 'permissions';
          databaseStatus = 'permission_denied';
          dbErrorMessage = `Permissions denied (HTTP 403 / RLS): Public read access is blocked on table "${testTable}".`;
        } else if (rawCode === '42P01' || rawMsg.includes('does not exist') || rawMsg.includes('relation')) {
          dbErrorType = 'database';
          databaseStatus = 'missing_table';
          dbErrorMessage = `Database connected, but table "${testTable}" does not exist yet (PostgreSQL 42P01).`;
        } else if (tableHttpStatus === 503 || tableHttpStatus === 500 || rawMsg.includes('paused') || rawMsg.includes('unavailable')) {
          dbErrorType = 'database';
          databaseStatus = 'paused';
          dbErrorMessage = `Database service unavailable (HTTP ${tableHttpStatus}): Project may be paused or starting up.`;
        } else if (rawMsg.includes('fetch') || rawMsg.includes('network') || rawMsg.includes('econnrefused')) {
          dbErrorType = 'network';
          databaseStatus = 'failed';
          dbErrorMessage = `Network unreachable: Failed to contact host "${maskedHost}".`;
        } else {
          dbErrorType = 'database';
          databaseStatus = 'failed';
          dbErrorMessage = `Database query error: ${sanitizeSecretText(tableError.message, [testKey])}`;
        }
      }

      // If authentication failed on DB query, fail early with clear auth error
      if (dbErrorType === 'authentication') {
        return {
          categoryKey,
          status: 'error',
          success: false,
          errorType: 'authentication',
          message: dbErrorMessage,
          tableExists: false,
          bucketsExist: false,
          maskedHost,
          tableName: testTable,
          bucketName: testBucket,
          databaseStatus,
          storageStatus: 'not_checked',
          suggestion: 'Ensure you copied the public "anon" key from Supabase Dashboard > Project Settings > API. Never use the service_role key.',
          timestamp: Date.now(),
        };
      }

      // If network unreachable on DB query, fail with clear network error
      if (dbErrorType === 'network') {
        return {
          categoryKey,
          status: 'error',
          success: false,
          errorType: 'network',
          message: dbErrorMessage,
          tableExists: false,
          bucketsExist: false,
          maskedHost,
          tableName: testTable,
          bucketName: testBucket,
          databaseStatus,
          storageStatus: 'not_checked',
          suggestion: 'Check your internet connection and verify that your Supabase URL is correct.',
          timestamp: Date.now(),
        };
      }

      // 4. Test Storage Bucket (first list from bucket, then listBuckets as fallback)
      let bucketExists = false;
      let storageStatus: CategoryConnectionDiagnostic['storageStatus'] = 'not_checked';
      let storageErrorType: ConnectionErrorType | undefined;
      let storageErrorMessage = '';

      const { data: bucketObjects, error: bucketError } = await client.storage
        .from(testBucket)
        .list('', { limit: 1 });

      if (!bucketError && bucketObjects !== null) {
        bucketExists = true;
        storageStatus = 'ready';
      } else {
        // Fallback: test listBuckets
        const { data: buckets, error: listBucketsError } = await client.storage.listBuckets();
        if (!listBucketsError && buckets?.some((b) => b.name === testBucket)) {
          bucketExists = true;
          storageStatus = 'ready';
        } else {
          const errObj = bucketError || listBucketsError;
          const msg = (errObj?.message || '').toLowerCase();
          const errStatus = (errObj as any)?.status || (errObj as any)?.statusCode;

          if (errStatus === 401 || msg.includes('jwt') || msg.includes('unauthorized') || msg.includes('invalid api key')) {
            storageErrorType = 'authentication';
            storageStatus = 'failed';
            storageErrorMessage = 'Storage authentication failed: Anon key is unauthorized for storage.';
          } else if (errStatus === 403 || msg.includes('access denied') || msg.includes('forbidden') || msg.includes('policy')) {
            storageErrorType = 'permissions';
            storageStatus = 'permission_denied';
            storageErrorMessage = `Storage bucket "${testBucket}" access denied (HTTP 403 / RLS policy).`;
          } else if (msg.includes('not found') || msg.includes('nosuchbucket') || errStatus === 404) {
            storageErrorType = 'bucket';
            storageStatus = 'missing_bucket';
            storageErrorMessage = `Storage bucket "${testBucket}" was not found in this project.`;
          } else {
            storageErrorType = 'bucket';
            storageStatus = 'failed';
            storageErrorMessage = `Storage error: ${sanitizeSecretText(errObj?.message || 'Cannot access bucket', [testKey])}`;
          }
        }
      }

      // 5. Synthesize Overall Diagnostic Status
      if (tableExists && bucketExists) {
        return {
          categoryKey,
          status: 'connected',
          success: true,
          message: `Connected! Database table "${testTable}" and storage bucket "${testBucket}" are both active and ready.`,
          tableExists: true,
          bucketsExist: true,
          maskedHost,
          tableName: testTable,
          bucketName: testBucket,
          databaseStatus: 'ready',
          storageStatus: 'ready',
          suggestion: 'Catalog is fully functional for streaming and downloads.',
          timestamp: Date.now(),
        };
      }

      // Partial status: Connected to Supabase, but schema or bucket needs setup
      if (databaseStatus === 'missing_table' && bucketExists) {
        return {
          categoryKey,
          status: 'partial',
          success: true,
          errorType: 'database',
          message: `Connected to Supabase! The "${testTable}" table does not exist yet.`,
          tableExists: false,
          bucketsExist: true,
          maskedHost,
          tableName: testTable,
          bucketName: testBucket,
          databaseStatus: 'missing_table',
          storageStatus: 'ready',
          suggestion: 'Open SQL Editor in Supabase and run the provided SQL setup schema to create the "songs" table.',
          timestamp: Date.now(),
        };
      }

      if (tableExists && storageStatus === 'missing_bucket') {
        return {
          categoryKey,
          status: 'partial',
          success: true,
          errorType: 'bucket',
          message: `Database table "${testTable}" is ready, but storage bucket "${testBucket}" does not exist.`,
          tableExists: true,
          bucketsExist: false,
          maskedHost,
          tableName: testTable,
          bucketName: testBucket,
          databaseStatus: 'ready',
          storageStatus: 'missing_bucket',
          suggestion: `Go to Supabase Dashboard > Storage and create a public bucket named "${testBucket}".`,
          timestamp: Date.now(),
        };
      }

      if (databaseStatus === 'missing_table' && storageStatus === 'missing_bucket') {
        return {
          categoryKey,
          status: 'partial',
          success: true,
          errorType: 'database',
          message: `Connected to Supabase! Both "${testTable}" table and "${testBucket}" storage bucket need initialization.`,
          tableExists: false,
          bucketsExist: false,
          maskedHost,
          tableName: testTable,
          bucketName: testBucket,
          databaseStatus: 'missing_table',
          storageStatus: 'missing_bucket',
          suggestion: 'Run the full SQL initialization script in Supabase SQL editor to create both the table and storage bucket.',
          timestamp: Date.now(),
        };
      }

      // Permissions failure
      if (databaseStatus === 'permission_denied' || storageStatus === 'permission_denied') {
        return {
          categoryKey,
          status: 'error',
          success: false,
          errorType: 'permissions',
          message: dbErrorMessage || storageErrorMessage || 'Row Level Security policy blocked public read access.',
          tableExists,
          bucketsExist: bucketExists,
          maskedHost,
          tableName: testTable,
          bucketName: testBucket,
          databaseStatus,
          storageStatus,
          suggestion: 'Add public read policies for the "songs" table and storage bucket in Supabase Dashboard.',
          timestamp: Date.now(),
        };
      }

      // General error
      const primaryErrorType = dbErrorType || storageErrorType || 'unknown';
      const primaryMessage = dbErrorMessage || storageErrorMessage || 'Unable to establish connection to Supabase.';

      return {
        categoryKey,
        status: 'error',
        success: false,
        errorType: primaryErrorType,
        message: primaryMessage,
        tableExists,
        bucketsExist: bucketExists,
        maskedHost,
        tableName: testTable,
        bucketName: testBucket,
        databaseStatus,
        storageStatus,
        suggestion: 'Verify your Supabase project configuration in Project Settings.',
        timestamp: Date.now(),
      };
    } catch (err: unknown) {
      const sanitized = sanitizeSecretText(err, [testKey]);
      const lower = sanitized.toLowerCase();
      let detectedType: ConnectionErrorType = 'unknown';
      let suggestion = 'Check your Supabase URL and settings in Project Settings.';

      if (lower.includes('fetch') || lower.includes('network') || lower.includes('failed to fetch') || lower.includes('econnrefused')) {
        detectedType = 'network';
        suggestion = 'Check your internet connection and verify that the Supabase URL host is reachable.';
      } else if (lower.includes('jwt') || lower.includes('unauthorized') || lower.includes('invalid api key')) {
        detectedType = 'authentication';
        suggestion = 'Verify that you copied the correct public "anon" key from Supabase.';
      }

      return {
        categoryKey,
        status: 'error',
        success: false,
        errorType: detectedType,
        message: `Connection failed: ${sanitized}`,
        tableExists: false,
        bucketsExist: false,
        maskedHost,
        tableName: testTable,
        bucketName: testBucket,
        databaseStatus: 'failed',
        storageStatus: 'failed',
        suggestion,
        timestamp: Date.now(),
      };
    }
  },

  /**
   * Fetches real songs from the specified category's Supabase project.
   */
  async fetchSongsForCategory(categoryKey: CloudCategoryKey): Promise<CloudSong[]> {
    const config = this.getCategoryConfig(categoryKey);
    const meta = CLOUD_CATEGORIES.find((c) => c.key === categoryKey);
    const categoryTitle = meta?.title || categoryKey.toUpperCase();

    if (!config.isConfigured || !config.url || !config.anonKey) {
      if (categoryKey === 'afrobeat') {
        return [];
      }
      if (categoryKey === 'nasheed') {
        const missing: string[] = [];
        if (!config.url) missing.push('VITE_SUPABASE_NASHEED_URL');
        if (!config.anonKey) missing.push('VITE_SUPABASE_NASHEED_ANON_KEY');
        throw new Error(
          `NASHEED catalog is not configured. Missing frontend env variable(s): ${missing.join(', ')}. NASHEED never falls back to JTEC Main.`
        );
      }
      throw new Error(`Source "${categoryTitle}" is not configured. Missing build-time configuration.`);
    }

    const client = this.getClientForCategory(categoryKey);
    if (!client) {
      if (categoryKey === 'afrobeat') {
        return [];
      }
      throw new Error(`Failed to initialize Supabase client for ${categoryTitle}.`);
    }

    try {
      const tableName = config.tableName || 'songs';
      const pageSize = 1000;
      const allRows: any[] = [];
      let offset = 0;
      let orderByCreatedAt = true;

      while (true) {
        const res = await withRetry(
          async () => {
            const baseQuery = client.from(tableName).select('*');
            const orderedQuery = orderByCreatedAt
              ? baseQuery.order('created_at', { ascending: false })
              : baseQuery;
            return await orderedQuery.range(offset, offset + pageSize - 1);
          },
          3,
          500,
          `fetchSongsForCategory.${categoryKey}`
        );
        const { data, error, status } = res as { data: any[]; error: any; status: number };

        if (error) {
          // Preserve compatibility with legacy `songs` tables that lack a `created_at` column
          if (orderByCreatedAt && offset === 0 && isMissingCreatedAtError(error)) {
            orderByCreatedAt = false;
            continue;
          }

          logSupabaseError(`fetchSongsForCategory.${categoryKey}`, {
            errorMessage: error.message,
            errorCode: error.code,
            httpStatus: status,
          });
          AppLogger.error(
            'SupabaseService',
            'catalog_fetch_error',
            `Failed to load ${categoryTitle} tracks: ${sanitizeSecretText(error.message, [config.anonKey])}`,
            { code: error.code, httpStatus: status },
            categoryKey
          );

          const sanitizedErr = sanitizeSecretText(error.message, [config.anonKey]);
          const lowerMsg = sanitizedErr.toLowerCase();
          if (status === 401 || lowerMsg.includes('invalid api key') || lowerMsg.includes('jwt')) {
            throw new Error(
              `${categoryTitle} authentication failed (HTTP 401): verify ${
                categoryKey === 'nasheed'
                  ? 'VITE_SUPABASE_NASHEED_URL and VITE_SUPABASE_NASHEED_ANON_KEY'
                  : 'the project URL and anon key'
              } belong to the same Supabase project.`
            );
          }
          if (status === 403 || error.code === '42501' || lowerMsg.includes('permission denied') || lowerMsg.includes('row-level security')) {
            throw new Error(
              `${categoryTitle} read denied (HTTP 403 / RLS): check public SELECT policy on "${tableName}".`
            );
          }
          if (error.code === '42P01' || lowerMsg.includes('does not exist')) {
            throw new Error(
              `${categoryTitle} table "${tableName}" was not found (PostgreSQL 42P01).`
            );
          }
          throw new Error(`Can't reach ${categoryTitle} catalog right now: ${sanitizedErr}`);
        }

        const batch = data || [];
        allRows.push(...batch);
        if (batch.length < pageSize) {
          break;
        }
        offset += pageSize;
      }

      if (!orderByCreatedAt) {
        allRows.sort((a, b) => {
          const ta = Date.parse(a?.created_at || a?.updated_at || '') || 0;
          const tb = Date.parse(b?.created_at || b?.updated_at || '') || 0;
          return tb - ta;
        });
      }

      const songs: CloudSong[] = allRows.map((row) =>
        normalizeCloudSongRow(row, (filePath) => {
          const { data: publicUrlData } = client.storage
            .from(config.bucket || BUCKET_MUSIC)
            .getPublicUrl(filePath);
          return publicUrlData?.publicUrl || '';
        })
      );

      AppLogger.success(
        'SupabaseService',
        'catalog_fetch_success',
        `Loaded ${songs.length} tracks from ${categoryTitle}`,
        { count: songs.length },
        categoryKey
      );
      return songs;
    } catch (err) {
      logSupabaseError(`fetchSongsForCategory.exception.${categoryKey}`, {
        errorMessage: err instanceof Error ? err.message : 'Unknown exception',
        raw: err,
      });
      AppLogger.error(
        'SupabaseService',
        'catalog_fetch_exception',
        `Catalog fetch failed for ${categoryTitle}: ${sanitizeSecretText(err, [config.anonKey])}`,
        undefined,
        categoryKey
      );
      throw err;
    }
  },

  /**
   * Downloads an audio file from a Supabase cloud track to local persistent storage.
   * Tracks real download progress chunks (0% to 100%).
   * Never marks as downloaded until the binary file is fully downloaded and ready to be saved.
   */
  async downloadForOffline(
    cloudSong: CloudSong,
    onProgress?: (percent: number) => void
  ): Promise<{ song: Song; blob: Blob }> {
    if (!cloudSong.audio_url) {
      throw new Error('Audio file URL is missing for this cloud track.');
    }

    if (onProgress) onProgress(5);

    const projectScope = resolveProjectScopeFromUrl(cloudSong.audio_url);

    let response: Response;
    try {
      response = await fetch(cloudSong.audio_url);
    } catch (fetchErr) {
      AppLogger.error(
        'CloudDownload',
        'download_fetch_error',
        `Download request failed for "${cloudSong.title}": ${sanitizeSecretText(fetchErr)}`,
        { songId: cloudSong.id },
        projectScope
      );
      throw fetchErr;
    }

    if (!response.ok) {
      console.warn(`Download failed from cloud (HTTP ${response.status})`);
      AppLogger.error(
        'CloudDownload',
        'download_http_error',
        `Download failed for "${cloudSong.title}" (HTTP ${response.status})`,
        { songId: cloudSong.id, status: response.status },
        projectScope
      );
      throw new Error("Can't reach JTEC Cloud right now. Check your internet and try again.");
    }

    const contentLength = response.headers.get('content-length');
    const totalBytes = contentLength ? parseInt(contentLength, 10) : (cloudSong.file_size || 0);

    let audioBlob: Blob;

    if (response.body && totalBytes > 0) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let receivedBytes = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          receivedBytes += value.length;
          if (onProgress) {
            const pct = Math.min(95, Math.round((receivedBytes / totalBytes) * 90) + 5);
            onProgress(pct);
          }
        }
      }

      audioBlob = new Blob(chunks as any, { type: getAudioMimeType(cloudSong.file_name) });
    } else {
      if (onProgress) onProgress(40);
      audioBlob = await response.blob();
      if (onProgress) onProgress(90);
    }

    if (!audioBlob || audioBlob.size === 0) {
      console.warn('Downloaded audio file was empty (0 bytes).');
      AppLogger.error(
        'CloudDownload',
        'download_empty_blob',
        `Downloaded empty audio file for "${cloudSong.title}"`,
        { songId: cloudSong.id },
        projectScope
      );
      throw new Error("Can't reach JTEC Cloud right now. Check your internet and try again.");
    }

    const localSong: Song = {
      id: `cloud_${cloudSong.id}`,
      title: cloudSong.title,
      artist: cloudSong.artist,
      album: cloudSong.album,
      duration: cloudSong.duration,
      genre: cloudSong.genre,
      artworkUrl: undefined,
      coverUrl: cloudSong.cover_url, // Keep original web address in separate field
      format: (cloudSong.file_name.split('.').pop() || 'mp3').toLowerCase(),
      size: cloudSong.file_size || audioBlob.size,
      dateAdded: Date.now(),
      hasStoredBlob: true,
      cloudId: cloudSong.id,
      isCloud: true,
      audioUrl: cloudSong.audio_url,
      fileHash: cloudSong.file_hash,
    };

    // Download cover image for offline use, shrink to max 512x512, and convert to JPEG data URL
    if (cloudSong.cover_url) {
      try {
        const coverDataUrl = await downloadAndConvertCover(cloudSong.cover_url, 512, 0.85);
        localSong.artworkUrl = coverDataUrl;
        try {
          localSong.palette = await extractPaletteFromImage(coverDataUrl);
        } catch {
          // palette extraction fallback
        }
      } catch (err) {
        console.warn(`Cover download failed for "${cloudSong.title}". Song audio download continues.`, err);
        // If cover download fails, song download still succeeds! App will try cover again later when online.
        localSong.artworkUrl = generateProceduralArtwork(cloudSong.title, cloudSong.artist);
        try {
          localSong.palette = await extractPaletteFromImage(localSong.artworkUrl);
        } catch {
          // fallback
        }
      }
    } else {
      localSong.artworkUrl = generateProceduralArtwork(cloudSong.title, cloudSong.artist);
      try {
        localSong.palette = await extractPaletteFromImage(localSong.artworkUrl);
      } catch {
        // fallback
      }
    }

    if (onProgress) onProgress(100);
    AppLogger.success(
      'CloudDownload',
      'download_completed',
      `Downloaded "${cloudSong.title}" (${formatBytes(audioBlob.size)})`,
      { songId: cloudSong.id, bytes: audioBlob.size },
      projectScope
    );
    return { song: localSong, blob: audioBlob };
  },

  // Backward compatibility alias for single project checks if needed
  getConfig(): { url: string; anonKey: string; isConfigured: boolean } {
    return this.getCategoryConfig('jtec_main');
  },
  getClient(): SupabaseClient | null {
    return this.getClientForCategory('jtec_main');
  },
  async testConnection(url?: string, anonKey?: string) {
    return this.testCategoryConnection('jtec_main', { url, anonKey });
  },
  async fetchCloudSongs(): Promise<CloudSong[]> {
    return this.fetchSongsForCategory('love_chill');
  },
  getCloudSettings(): CloudSettings {
    if (typeof localStorage === 'undefined') return DEFAULT_CLOUD_SETTINGS;
    try {
      const stored = localStorage.getItem('jtec_cloud_settings');
      if (stored) return { ...DEFAULT_CLOUD_SETTINGS, ...JSON.parse(stored) };
    } catch {
      // fallback
    }
    return DEFAULT_CLOUD_SETTINGS;
  },
  saveCloudSettings(settings: Partial<CloudSettings>): CloudSettings {
    const current = this.getCloudSettings();
    const updated = { ...current, ...settings };
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem('jtec_cloud_settings', JSON.stringify(updated));
      } catch {
        // ignore
      }
    }
    return updated;
  },
  async deleteSongFromCloud(song: CloudSong): Promise<void> {
    const adminClient = getJtecAdminClient();
    if (!adminClient) throw new Error('Supabase admin client is not configured.');

    // Enforce authenticated, non-anonymous, server-verified admin session before cloud mutations
    const { assertActiveAdminSession, recordAdminAuditEvent } = await import('./adminAuth');
    const authCheck = await assertActiveAdminSession(adminClient);
    if (!authCheck.ok) {
      throw new Error(authCheck.reason || 'Admin authentication is required to delete cloud songs.');
    }

    if (song.file_path) {
      const { error: storageErr } = await adminClient.storage.from(BUCKET_MUSIC).remove([song.file_path]);
      if (storageErr) {
        console.warn('[SupabaseService] Storage delete warning:', sanitizeSecretText(storageErr.message));
      }
    }

    const { error: dbErr } = await adminClient.from('songs').delete().eq('id', song.id);
    if (dbErr) {
      throw new Error(sanitizeSecretText(dbErr.message) || 'Permission denied deleting song from cloud.');
    }

    await recordAdminAuditEvent(adminClient, 'song_deleted', {
      song_id: song.id,
      file_path: song.file_path || null,
    });
  },
  async checkDuplicate(..._args: any[]): Promise<CloudSong | null> {
    return null;
  },
  async uploadMusicFile(_file: File, _metadata: Record<string, unknown>, _onProgress?: (p: number) => void): Promise<CloudSong> {
    throw new Error('Cloud uploading is disabled. JTEC MUSIC supports local device imports only.');
  },
};

export interface CloudSettings {
  cloudSync: boolean;
  autoDownloadFavorites: boolean;
  wifiOnly: boolean;
  autoSyncPlaylists: boolean;
  storageWarnings: boolean;
  warningThreshold: 75 | 90;
  maxCloudQuotaBytes: number;
}

export const DEFAULT_CLOUD_SETTINGS: CloudSettings = {
  cloudSync: true,
  autoDownloadFavorites: false,
  wifiOnly: false,
  autoSyncPlaylists: true,
  storageWarnings: true,
  warningThreshold: 75,
  maxCloudQuotaBytes: 1073741824,
};

export async function computeFileHash(file: File | Blob): Promise<string> {
  return `${file.size}-${(file as File).name || 'audio'}`;
}

export const SUPABASE_STORAGE_FIX_SQL = `
insert into storage.buckets (id, name, public) values ('music', 'music', true) on conflict (id) do update set public = true;
drop policy if exists "Public Access music" on storage.objects;
create policy "Public Access music" on storage.objects for select to public using (bucket_id = 'music');
`;

export const SUPABASE_STORAGE_SIZE_FIX_SQL = `
update storage.buckets set file_size_limit = null where id = 'music';
`;

/**
 * Formats byte counts accurately into Bytes, KB, MB, and GB.
 */
export function formatBytes(bytes: number, decimals = 1): string {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  const idx = Math.min(sizes.length - 1, Math.max(0, i));
  return `${parseFloat((bytes / Math.pow(k, idx)).toFixed(dm))} ${sizes[idx]}`;
}

/**
 * Returns accurate audio MIME type based on file extension and browser detection.
 */
export function getAudioMimeType(fileName: string, detectedType?: string): string {
  if (detectedType && detectedType.startsWith('audio/')) return detectedType;
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  switch (ext) {
    case 'mp3': return 'audio/mpeg';
    case 'wav': return 'audio/wav';
    case 'm4a': return 'audio/mp4';
    case 'mp4': return 'audio/mp4';
    case 'aac': return 'audio/aac';
    case 'ogg': return 'audio/ogg';
    case 'oga': return 'audio/ogg';
    case 'flac': return 'audio/flac';
    case 'webm': return 'audio/webm';
    default: return detectedType || 'audio/mpeg';
  }
}

/**
 * Supabase SQL setup script for user's Supabase projects.
 */
export const SUPABASE_SQL_SETUP = `-- ==============================================================================
-- JTEC MUSIC — SUPABASE DATABASE & STORAGE INITIALIZATION SCRIPT
-- ==============================================================================
-- Run this script in your Supabase SQL Editor (Dashboard -> SQL Editor -> New Query).
-- It creates the 'songs' table with all required fields, performance indexes,
-- public Storage buckets ('music'), and Row Level Security policies.
-- ==============================================================================

create table if not exists public.songs (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  artist text default 'Unknown Artist',
  album text default 'Single',
  genre text default 'Music',
  duration numeric default 0,
  file_name text not null,
  storage_path text not null default '',
  file_path text not null default '',
  file_size bigint not null default 0,
  file_type text default 'audio/mpeg',
  public_url text not null default '',
  audio_url text not null default '',
  artwork_url text,
  cover_url text,
  file_hash text,
  created_at timestamp with time zone default timezone('utc'::text, now()) not null,
  updated_at timestamp with time zone default timezone('utc'::text, now()) not null
);

create index if not exists idx_songs_created_at on public.songs (created_at desc);
create index if not exists idx_songs_title on public.songs (title);
create index if not exists idx_songs_artist on public.songs (artist);

alter table public.songs enable row level security;

drop policy if exists "Allow public read on songs" on public.songs;
create policy "Allow public read on songs" on public.songs for select using (true);

insert into storage.buckets (id, name, public, file_size_limit)
values ('music', 'music', true, null)
on conflict (id) do update set public = true, file_size_limit = null;

drop policy if exists "Public Access music" on storage.objects;
create policy "Public Access music" on storage.objects for select to public using (bucket_id = 'music');
`;
