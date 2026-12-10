import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CLOUD_CATALOGS } from '../../config/cloudCatalogs';
import { getDefaultGenreForCategory } from '../bulkUploadManager';

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

if (typeof (globalThis as any).localStorage === 'undefined') {
  const ls = new MemoryStorage();
  const ss = new MemoryStorage();
  (globalThis as any).localStorage = ls;
  (globalThis as any).sessionStorage = ss;
  (globalThis as any).window = {
    localStorage: ls,
    sessionStorage: ss,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}
if (typeof (globalThis as any).navigator === 'undefined') {
  (globalThis as any).navigator = { userAgent: 'Mozilla/5.0 Chrome/130.0 Linux', onLine: true };
}

const { SupabaseService, CLOUD_CATEGORIES } = await import('../supabase');

const ROOT = process.cwd();
const readRepoFile = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const TRACKED_ENV_KEYS = [
  'VITE_SUPABASE_URL',
  'VITE_SUPABASE_ANON_KEY',
  'VITE_SUPABASE_JTEC_URL',
  'VITE_SUPABASE_JTEC_ANON_KEY',
  'VITE_SUPABASE_LOVE_CHILL_URL',
  'VITE_SUPABASE_LOVE_CHILL_ANON_KEY',
  'VITE_AFROBEAT_SUPABASE_URL',
  'VITE_AFROBEAT_SUPABASE_ANON_KEY',
  'VITE_AFROBEAT_SUPABASE_BUCKET',
  'VITE_AFROBEAT_SUPABASE_TABLE',
];

const originalEnvValues: Record<string, string | undefined> = {};
for (const k of TRACKED_ENV_KEYS) {
  originalEnvValues[k] = (import.meta.env as Record<string, string | undefined>)[k];
}

function setMockEnv(overrides: Record<string, string | undefined>) {
  const envObj = import.meta.env as Record<string, string | undefined>;
  for (const k of TRACKED_ENV_KEYS) {
    if (Object.prototype.hasOwnProperty.call(overrides, k)) {
      if (overrides[k] === undefined) {
        delete envObj[k];
      } else {
        envObj[k] = overrides[k];
      }
    } else {
      delete envObj[k];
    }
  }
}

describe('JTEC Music → Afrobeat & Love & Chill Catalog Separation', () => {
  afterEach(() => {
    setMockEnv(originalEnvValues);
  });

  test('1. User-facing catalogs present Love & Chill and rebranded Afrobeat without JTEC Music catalog card', () => {
    const catalogKeys = CLOUD_CATALOGS.map((c) => c.key);
    assert.equal(catalogKeys.includes('afrobeat'), true, 'CLOUD_CATALOGS should include afrobeat');
    assert.equal(catalogKeys.includes('love_chill'), true, 'CLOUD_CATALOGS should include love_chill');
    assert.equal(catalogKeys.includes('jtec_main'), false, 'User-facing CLOUD_CATALOGS should not expose jtec_main');

    const afrobeatCard = CLOUD_CATALOGS.find((c) => c.key === 'afrobeat')!;
    assert.equal(afrobeatCard.title, 'AFROBEAT');
    assert.equal(afrobeatCard.themeColor, '#f59e0b');
    assert.equal(afrobeatCard.image, './images/cards/afrobeat.webp');

    const cloudCatKeys = CLOUD_CATEGORIES.map((c) => c.key);
    assert.deepEqual(cloudCatKeys, ['nasheed', 'love_chill', 'afrobeat']);
    const afrobeatMeta = CLOUD_CATEGORIES.find((c) => c.key === 'afrobeat')!;
    assert.equal(afrobeatMeta.title, 'AFROBEAT');
    assert.equal(afrobeatMeta.imagePath, './images/cloud/afrobeat.jpg');
  });

  test('2. Love & Chill owns the existing JTEC Main Supabase backend when dedicated Love & Chill vars are unset', () => {
    setMockEnv({
      VITE_SUPABASE_URL: 'https://existing-main-backend.supabase.co',
      VITE_SUPABASE_ANON_KEY: 'existing-main-anon-key-123456',
    });

    const loveCfg = SupabaseService.getCategoryConfig('love_chill');
    const legacyCfg = SupabaseService.getCategoryConfig('jtec_main');

    assert.equal(loveCfg.isConfigured, true);
    assert.equal(loveCfg.url, 'https://existing-main-backend.supabase.co');
    assert.equal(loveCfg.anonKey, 'existing-main-anon-key-123456');
    assert.equal(legacyCfg.url, loveCfg.url);
    assert.equal(legacyCfg.anonKey, loveCfg.anonKey);
  });

  test('3. Afrobeat is completely isolated and NEVER falls back to Love & Chill or JTEC Main Supabase', async () => {
    setMockEnv({
      VITE_SUPABASE_URL: 'https://existing-main-backend.supabase.co',
      VITE_SUPABASE_ANON_KEY: 'existing-main-anon-key-123456',
      VITE_SUPABASE_LOVE_CHILL_URL: 'https://love-chill-backend.supabase.co',
      VITE_SUPABASE_LOVE_CHILL_ANON_KEY: 'love-chill-anon-key-123456',
      VITE_AFROBEAT_SUPABASE_URL: undefined,
      VITE_AFROBEAT_SUPABASE_ANON_KEY: undefined,
    });

    const afrobeatCfg = SupabaseService.getCategoryConfig('afrobeat');
    assert.equal(afrobeatCfg.isConfigured, false);
    assert.equal(afrobeatCfg.url, '');
    assert.equal(afrobeatCfg.anonKey, '');
    assert.equal(SupabaseService.getClientForCategory('afrobeat'), null);

    // Fetching unconfigured Afrobeat catalog returns empty array cleanly without throwing or hitting Love & Chill
    const songs = await SupabaseService.fetchSongsForCategory('afrobeat');
    assert.deepEqual(songs, []);
  });

  test('4. Afrobeat uses only its dedicated backend variables when configured', () => {
    setMockEnv({
      VITE_SUPABASE_LOVE_CHILL_URL: 'https://love-chill-backend.supabase.co',
      VITE_SUPABASE_LOVE_CHILL_ANON_KEY: 'love-chill-anon-key-123456',
      VITE_AFROBEAT_SUPABASE_URL: 'https://afrobeat-independent.supabase.co',
      VITE_AFROBEAT_SUPABASE_ANON_KEY: 'afrobeat-anon-key-987654',
      VITE_AFROBEAT_SUPABASE_BUCKET: 'afrobeat_music',
      VITE_AFROBEAT_SUPABASE_TABLE: 'afrobeat_songs',
    });

    const loveCfg = SupabaseService.getCategoryConfig('love_chill');
    const afrobeatCfg = SupabaseService.getCategoryConfig('afrobeat');

    assert.equal(loveCfg.url, 'https://love-chill-backend.supabase.co');
    assert.equal(afrobeatCfg.isConfigured, true);
    assert.equal(afrobeatCfg.url, 'https://afrobeat-independent.supabase.co');
    assert.equal(afrobeatCfg.anonKey, 'afrobeat-anon-key-987654');
    assert.equal(afrobeatCfg.bucket, 'afrobeat_music');
    assert.equal(afrobeatCfg.tableName, 'afrobeat_songs');
  });

  test('5. Default upload genre, assets, curated Love & Chill filters, and CI workflows are wired cleanly', () => {
    assert.equal(getDefaultGenreForCategory('afrobeat'), 'Afrobeat');
    assert.equal(getDefaultGenreForCategory('love_chill'), 'Chill');
    assert.equal(getDefaultGenreForCategory('nasheed'), 'Nasheed');

    // Card and cloud assets for Afrobeat exist on disk
    assert.equal(fs.existsSync(path.join(ROOT, 'public/images/cards/afrobeat.webp')), true);
    assert.equal(fs.existsSync(path.join(ROOT, 'public/images/cloud/afrobeat.jpg')), true);

    // Love & Chill filters & Afrobeat coming-soon state in CloudScreen
    const cloudScreen = readRepoFile('src/screens/CloudScreen.tsx');
    assert.equal(cloudScreen.includes('LOVE_CHILL_FILTERS'), true);
    assert.equal(cloudScreen.includes('Romantic & Ballads'), true);
    assert.equal(cloudScreen.includes('Afrobeat Catalog Coming Soon'), true);
    assert.equal(cloudScreen.includes('VITE_AFROBEAT_SUPABASE_URL'), true);

    // Env example & GitHub Actions expose dedicated Afrobeat configuration
    for (const file of ['.env.example', '.github/workflows/deploy.yml', '.github/workflows/android-build.yml']) {
      const content = readRepoFile(file);
      assert.equal(content.includes('VITE_AFROBEAT_SUPABASE_URL'), true, `${file} must configure VITE_AFROBEAT_SUPABASE_URL`);
      assert.equal(content.includes('VITE_AFROBEAT_SUPABASE_ANON_KEY'), true, `${file} must configure VITE_AFROBEAT_SUPABASE_ANON_KEY`);
    }
  });
});
