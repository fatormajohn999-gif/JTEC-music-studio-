import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import type { CloudSong } from '../../types/music';
import { resetAdminLoginThrottle, touchAdminActivity } from '../adminAuth';
import { scanCatalogDuplicates, auditCatalogQuality } from '../aiMusicDiagnostics';
import { buildMusicBrainzQuery, searchMusicBrainzRecordings } from '../musicBrainz';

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

const mockLocalStorage = new MemoryStorage();
const mockSessionStorage = new MemoryStorage();

if (typeof (globalThis as any).localStorage === 'undefined') {
  (globalThis as any).localStorage = mockLocalStorage;
  (globalThis as any).sessionStorage = mockSessionStorage;
  (globalThis as any).window = {
    localStorage: mockLocalStorage,
    sessionStorage: mockSessionStorage,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}
if (typeof (globalThis as any).navigator === 'undefined') {
  (globalThis as any).navigator = { userAgent: 'Mozilla/5.0 Chrome/130.0 Linux', onLine: true };
}

const { SupabaseService } = await import('../supabase');
const { MusicAdminError } = await import('../musicAdminApi');
const {
  getCloudflareConfigStatus,
  saveCloudflareConfig,
  removeCloudflareConfig,
  testCloudflareConnection,
  getGeminiKeyStatus,
  saveGeminiKey,
  removeGeminiKey,
  testGeminiConnection,
  suggestSongMetadataWithAi,
} = await import('../aiMusicManagerApi');

const ROOT = process.cwd();
const readRepoFile = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function makeSong(overrides: Partial<CloudSong> = {}): CloudSong {
  return {
    id: 'song-1',
    title: 'Sample Track',
    artist: 'Sample Artist',
    album: 'Sample Album',
    duration: 210,
    genre: 'Afrobeats',
    cover_url: 'https://cdn.example.com/covers/sample.jpg',
    audio_url: 'https://cdn.example.com/music/sample.mp3',
    file_name: 'sample.mp3',
    file_size: 4_500_000,
    file_type: 'audio/mpeg',
    file_hash: 'sha256_0123456789abcdef0123456789abcdef',
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeOwnerAal2Client(): SupabaseClient {
  const owner: User = {
    id: 'owner-user-1',
    aud: 'authenticated',
    created_at: '2026-01-01T00:00:00Z',
    email: 'fatormajohn999@gmail.com',
    email_confirmed_at: '2026-01-01T00:00:00Z',
    is_anonymous: false,
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: {},
  };

  return {
    auth: {
      getSession: async () => ({
        data: {
          session: {
            access_token: 'owner-aal2-jwt',
            refresh_token: 'owner-refresh',
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            user: owner,
          },
        },
        error: null,
      }),
      refreshSession: async () => ({ data: { session: null }, error: null }),
      getUser: async () => ({ data: { user: owner }, error: null }),
      signOut: async () => ({ error: null }),
      mfa: {
        getAuthenticatorAssuranceLevel: async () => ({
          data: {
            currentLevel: 'aal2',
            nextLevel: 'aal2',
            currentAuthenticationMethods: [{ method: 'totp' }],
          },
          error: null,
        }),
        listFactors: async () => ({
          data: {
            totp: [{ id: 'totp-1', status: 'verified', factor_type: 'totp' }],
            all: [{ id: 'totp-1', status: 'verified', factor_type: 'totp' }],
          },
          error: null,
        }),
      },
    },
    rpc: async (fn: string) => {
      if (fn === 'verify_admin_access') {
        return {
          data: {
            is_admin: true,
            is_anonymous: false,
            is_active: true,
            role: 'owner',
            mfa_required: true,
            has_verified_mfa: true,
            needs_mfa_enrollment: false,
            current_aal: 'aal2',
          },
          error: null,
        };
      }
      return { data: null, error: null };
    },
  } as unknown as SupabaseClient;
}

describe('AI Music Manager — Diagnostics, MusicBrainz & Server-Side Gemini Security', () => {
  const originalGetCategoryConfig = SupabaseService.getCategoryConfig;

  beforeEach(() => {
    mockLocalStorage.clear();
    mockSessionStorage.clear();
    mockLocalStorage.setItem('jtec-admin-stay-signed-in', 'true');
    mockLocalStorage.setItem('jtec-admin-last-opened', String(Date.now()));
    resetAdminLoginThrottle();
    touchAdminActivity();
  });

  afterEach(() => {
    SupabaseService.getCategoryConfig = originalGetCategoryConfig;
  });

  test('1. Duplicate Scanner matches SHA-256 hashes, normalized metadata, and filenames without auto-deleting', () => {
    const songs: CloudSong[] = [
      makeSong({
        id: 'dup-hash-1',
        title: 'Last Last',
        artist: 'Burna Boy',
        file_hash: 'sha256_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }),
      makeSong({
        id: 'dup-hash-2',
        title: 'Last Last (Copy)',
        artist: 'Burna Boy',
        file_hash: 'sha256_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }),
      // Synthetic timestamp fallback hashes must NOT trigger fake hash duplicates
      makeSong({
        id: 'synthetic-1',
        title: 'Unique Song One',
        artist: 'Artist A',
        file_hash: 'sha256_1733200000000',
        file_name: 'unique_one.mp3',
        file_size: 100001,
      }),
      makeSong({
        id: 'synthetic-2',
        title: 'Unique Song Two',
        artist: 'Artist B',
        file_hash: 'sha256_1733200000000',
        file_name: 'unique_two.mp3',
        file_size: 100002,
      }),
      // Metadata duplicate with different hash
      makeSong({
        id: 'meta-1',
        title: 'Essence (Official Audio)',
        artist: 'Wizkid',
        file_hash: 'sha256_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        file_name: 'essence_v1.mp3',
        file_size: 3_100_000,
      }),
      makeSong({
        id: 'meta-2',
        title: 'Essence',
        artist: 'Wizkid',
        file_hash: 'sha256_cccccccccccccccccccccccccccccccc',
        file_name: 'essence_v2.mp3',
        file_size: 3_200_000,
      }),
      // Filename + size duplicate with differing metadata
      makeSong({
        id: 'file-1',
        title: 'Track Alpha',
        artist: 'Artist One',
        file_hash: 'sha256_dddddddddddddddddddddddddddddddd',
        file_name: '1733200001111_abc123_calm_night.mp3',
        file_size: 5_123_456,
      }),
      makeSong({
        id: 'file-2',
        title: 'Track Beta',
        artist: 'Artist Two',
        file_hash: 'sha256_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        file_name: '1733200009999_xyz789_calm_night.mp3',
        file_size: 5_123_456,
      }),
    ];

    const report = scanCatalogDuplicates(songs);
    assert.equal(report.totalTracks, 8);
    assert.equal(report.exactHashGroupCount, 1);
    assert.equal(report.metadataGroupCount, 1);
    assert.equal(report.fileMatchGroupCount, 1);
    assert.equal(report.duplicateGroupCount, 3);
    assert.equal(songs.length, 8, 'Duplicate scanner must remain strictly read-only');
  });

  test('2. Music Quality Checker detects missing covers, messy/missing metadata, invalid formats, and unreachable audio URLs', async () => {
    const songs: CloudSong[] = [
      makeSong({
        id: 'healthy',
        cover_url: 'https://cdn.example.com/covers/ok.jpg',
        audio_url: 'https://cdn.example.com/music/ok.mp3',
      }),
      makeSong({
        id: 'broken-all',
        title: 'Untitled',
        artist: 'Unknown Artist',
        genre: 'Music',
        duration: 0,
        cover_url: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
        audio_url: 'https://cdn.example.com/music/missing.exe',
        file_name: 'missing.exe',
        file_type: 'application/x-msdownload',
        file_size: 512,
      }),
      makeSong({
        id: 'range-fallback-ok',
        title: 'my_track_320kbps.mp3',
        audio_url: 'https://cdn.example.com/music/head-blocked.mp3',
        file_name: 'head-blocked.mp3',
      }),
    ];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/ok.mp3')) {
        return new Response(null, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } });
      }
      if (url.endsWith('/missing.exe')) {
        return new Response(null, { status: 404 });
      }
      if (url.endsWith('/head-blocked.mp3')) {
        if (init?.method === 'HEAD') {
          return new Response(null, { status: 405 });
        }
        return new Response('a', { status: 206, headers: { 'Content-Type': 'audio/mpeg' } });
      }
      return new Response(null, { status: 500 });
    };

    const report = await auditCatalogQuality(songs, {
      checkAudioReachability: true,
      fetchImpl: mockFetch,
      concurrency: 2,
    });

    assert.equal(report.totalTracks, 3);
    assert.equal(report.healthyTracks, 1);
    assert.equal(report.tracksWithIssuesCount, 2);
    assert.equal(report.countsByCategory.missing_cover, 1);
    assert.equal(report.countsByCategory.missing_metadata, 2);
    assert.equal(report.countsByCategory.invalid_format, 1);
    assert.equal(report.countsByCategory.inaccessible_audio, 1);

    const rangeTrack = report.items.find((i) => i.song.id === 'range-fallback-ok')!;
    assert.equal(rangeTrack.audioReachable, true);
    assert.equal(rangeTrack.issues.some((iss) => iss.code === 'MESSY_TITLE'), true);
  });

  test('3. MusicBrainz client builds clean queries and parses candidate metadata', async () => {
    const query = buildMusicBrainzQuery({
      title: 'Untitled',
      artist: 'Unknown Artist',
      fileName: '1733200000000_ab12cd_Asake - Lonely At The Top (Official Audio).mp3',
      durationSeconds: 158,
    });
    assert.ok(query.includes('recording:"Lonely At The Top"'));
    assert.ok(query.includes('artist:"Asake"'));
    assert.ok(query.includes('dur:[148000 TO 168000]'));

    const mockMbFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          recordings: [
            {
              id: 'rec-mbid-123',
              score: 98,
              title: 'Lonely at the Top',
              length: 158000,
              'artist-credit': [{ name: 'Asake' }],
              releases: [
                {
                  id: 'rel-mbid-456',
                  title: 'Work of Art',
                  status: 'Official',
                  date: '2023-06-15',
                  country: 'NG',
                  'release-group': { 'primary-type': 'Album' },
                },
              ],
              tags: [{ name: 'afrobeats', count: 5 }],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );

    const results = await searchMusicBrainzRecordings(
      { title: 'Lonely at the Top', artist: 'Asake' },
      { fetchImpl: mockMbFetch, minIntervalMs: 0 }
    );
    assert.equal(results.length, 1);
    assert.equal(results[0].recordingId, 'rec-mbid-123');
    assert.equal(results[0].album, 'Work of Art');
    assert.equal(results[0].suggestedGenre, 'Afrobeats');
    assert.equal(results[0].coverArtUrl, 'https://coverartarchive.org/release/rel-mbid-456/front-500');
  });

  test('4. Gemini API settings and AI calls stay strictly server-side and fail honestly when unconfigured', async () => {
    SupabaseService.getCategoryConfig = (cat) => ({
      url: `https://${cat}-test.supabase.co`,
      anonKey: `${cat}-anon-key`,
      bucket: 'music',
      tableName: 'songs',
      isConfigured: true,
    });

    const aal2Owner = makeOwnerAal2Client();
    const song = makeSong();

    // Reject AI calls honestly with gemini_not_configured when server has no key (never invent fake AI output)
    const unconfiguredFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({ ok: false, code: 'GEMINI_NOT_CONFIGURED', error: 'Gemini API is not configured.' }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      );

    await assert.rejects(
      () =>
        suggestSongMetadataWithAi(
          aal2Owner,
          { catalog: 'love_chill', song },
          { fetchImpl: unconfiguredFetch }
        ),
      (err: any) => err instanceof MusicAdminError && err.code === 'gemini_not_configured'
    );

    // Cloudflare unconfigured test fails honestly with cloudflare_not_configured
    const unconfiguredCfFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          ok: false,
          code: 'CLOUDFLARE_NOT_CONFIGURED',
          error: 'Cloudflare Workers AI is not configured.',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      );

    await assert.rejects(
      () => testCloudflareConnection(aal2Owner, { fetchImpl: unconfiguredCfFetch }),
      (err: any) => err instanceof MusicAdminError && err.code === 'cloudflare_not_configured'
    );

    // Save/Status/Test/Remove transmit to server endpoint and NEVER store keys in browser storage
    const sentActions: string[] = [];
    let cfServerSaved = false;
    const serverKeyFetch: typeof fetch = async (_url, init) => {
      const payload = JSON.parse(String(init?.body || '{}'));
      sentActions.push(payload.action);
      if (payload.action === 'gemini-save-key') {
        return new Response(
          JSON.stringify({
            ok: true,
            configured: true,
            source: 'database',
            hasDatabaseKey: true,
            hasEnvKey: false,
            keyHint: '••••WXYZ',
            updatedAt: '2026-12-17T00:00:00Z',
            secretsTableReady: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (payload.action === 'gemini-test-connection') {
        return new Response(
          JSON.stringify({
            ok: true,
            model: 'gemini-4-hydrogen',
            source: 'database',
            keyHint: '••••WXYZ',
            reply: 'OK',
            latencyMs: 120,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (payload.action === 'cloudflare-save-config') {
        cfServerSaved = true;
        return new Response(
          JSON.stringify({
            ok: true,
            model: '@cf/black-forest-labs/flux-1-schnell',
            configured: true,
            accountIdConfigured: true,
            apiTokenConfigured: true,
            source: 'database',
            accountIdSource: 'database',
            apiTokenSource: 'database',
            hasDatabaseConfig: true,
            hasDatabaseAccountId: true,
            hasDatabaseApiToken: true,
            hasEnvConfig: false,
            accountIdHint: '••••9012',
            tokenHint: '••••OKEN',
            updatedAt: '2026-12-17T00:00:00Z',
            secretsTableReady: true,
            queueTablesReady: true,
            autoEnabled: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (payload.action === 'cloudflare-remove-config') {
        cfServerSaved = false;
      }
      if (payload.action === 'cloudflare-test-connection') {
        return new Response(
          JSON.stringify({
            ok: true,
            model: '@cf/black-forest-labs/flux-1-schnell',
            modelAvailable: true,
            source: 'database',
            accountIdHint: '••••9012',
            tokenHint: '••••OKEN',
            latencyMs: 95,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (payload.action.startsWith('cloudflare-')) {
        return new Response(
          JSON.stringify({
            ok: true,
            model: '@cf/black-forest-labs/flux-1-schnell',
            configured: cfServerSaved,
            accountIdConfigured: cfServerSaved,
            apiTokenConfigured: cfServerSaved,
            source: cfServerSaved ? 'database' : 'none',
            accountIdSource: cfServerSaved ? 'database' : 'none',
            apiTokenSource: cfServerSaved ? 'database' : 'none',
            hasDatabaseConfig: cfServerSaved,
            hasDatabaseAccountId: cfServerSaved,
            hasDatabaseApiToken: cfServerSaved,
            hasEnvConfig: false,
            accountIdHint: cfServerSaved ? '••••9012' : null,
            tokenHint: cfServerSaved ? '••••OKEN' : null,
            updatedAt: cfServerSaved ? '2026-12-17T00:00:00Z' : null,
            secretsTableReady: true,
            queueTablesReady: true,
            autoEnabled: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          configured: false,
          source: 'none',
          hasDatabaseKey: false,
          hasEnvKey: false,
          keyHint: null,
          updatedAt: null,
          secretsTableReady: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const fakeKey = 'AIzaSyTestFakeServerKeyValue123456';
    const saved = await saveGeminiKey(aal2Owner, fakeKey, { fetchImpl: serverKeyFetch });
    assert.equal(saved.configured, true);
    assert.equal(saved.keyHint, '••••WXYZ');

    const tested = await testGeminiConnection(aal2Owner, { fetchImpl: serverKeyFetch });
    assert.equal(tested.ok, true);
    assert.equal(tested.model, 'gemini-4-hydrogen');

    const removed = await removeGeminiKey(aal2Owner, { fetchImpl: serverKeyFetch });
    assert.equal(removed.configured, false);

    const status = await getGeminiKeyStatus(aal2Owner, { fetchImpl: serverKeyFetch });
    assert.equal(status.secretsTableReady, true);

    const fakeCfAccount = 'cf_account_0123456789abcdef';
    const fakeCfToken = 'cf_api_token_secret_0123456789_TOKEN';
    const cfSaved = await saveCloudflareConfig(aal2Owner, fakeCfAccount, fakeCfToken, { fetchImpl: serverKeyFetch });
    assert.equal(cfSaved.configured, true);
    assert.equal(cfSaved.accountIdConfigured, true);
    assert.equal(cfSaved.apiTokenConfigured, true);
    assert.equal(cfSaved.autoEnabled, true);
    assert.equal(cfSaved.model, '@cf/black-forest-labs/flux-1-schnell');

    const cfTested = await testCloudflareConnection(aal2Owner, { fetchImpl: serverKeyFetch });
    assert.equal(cfTested.ok, true);
    assert.equal(cfTested.modelAvailable, true);

    const cfRemoved = await removeCloudflareConfig(aal2Owner, { fetchImpl: serverKeyFetch });
    assert.equal(cfRemoved.configured, false);
    assert.equal(cfRemoved.accountIdConfigured, false);
    assert.equal(cfRemoved.apiTokenConfigured, false);

    const cfStatus = await getCloudflareConfigStatus(aal2Owner, { fetchImpl: serverKeyFetch });
    assert.equal(cfStatus.queueTablesReady, true);

    assert.deepEqual(sentActions, [
      'gemini-save-key',
      'gemini-test-connection',
      'gemini-remove-key',
      'gemini-status',
      'cloudflare-save-config',
      'cloudflare-status',
      'cloudflare-test-connection',
      'cloudflare-remove-config',
      'cloudflare-status',
      'cloudflare-status',
    ]);

    // Verify raw API keys and Cloudflare tokens were NEVER written to localStorage or sessionStorage
    for (let i = 0; i < mockLocalStorage.length; i++) {
      const k = mockLocalStorage.key(i)!;
      const val = mockLocalStorage.getItem(k) || '';
      assert.equal(val.includes(fakeKey), false);
      assert.equal(val.includes(fakeCfAccount), false);
      assert.equal(val.includes(fakeCfToken), false);
    }
    for (let i = 0; i < mockSessionStorage.length; i++) {
      const k = mockSessionStorage.key(i)!;
      const val = mockSessionStorage.getItem(k) || '';
      assert.equal(val.includes(fakeKey), false);
      assert.equal(val.includes(fakeCfAccount), false);
      assert.equal(val.includes(fakeCfToken), false);
    }
  });

  test('5. Frontend code never exposes Gemini or Cloudflare secrets, uses FLUX.1 schnell on server, and SQL migrations force RLS', () => {
    const frontendFiles = [
      'src/services/aiMusicManagerApi.ts',
      'src/services/aiMusicDiagnostics.ts',
      'src/services/artworkPipelineCore.ts',
      'src/services/musicBrainz.ts',
      'src/components/developer/AiMusicManagerPanel.tsx',
      'src/components/DeveloperPage.tsx',
      '.env.example',
    ];
    for (const rel of frontendFiles) {
      const content = readRepoFile(rel);
      assert.equal(content.includes('@google/genai'), false, `${rel} must never import @google/genai in frontend`);
      assert.equal(/VITE_GEMINI/i.test(content), false, `${rel} must never expose VITE_GEMINI env vars`);
      assert.equal(/VITE_CLOUDFLARE/i.test(content), false, `${rel} must never expose VITE_CLOUDFLARE env vars`);
    }

    const migration004 = readRepoFile('supabase/migrations/004_ai_music_manager_secrets.sql');
    assert.ok(migration004.includes('enable row level security'));
    assert.ok(migration004.includes('force row level security'));
    assert.ok(migration004.includes('revoke all on table public.admin_server_secrets from public, anon, authenticated'));
    assert.ok(migration004.includes('using (false)'));

    const migration005 = readRepoFile('supabase/migrations/005_ai_artwork_pipeline.sql');
    assert.ok(migration005.includes('ai_artwork_jobs'));
    assert.ok(migration005.includes('ai_artwork_settings'));
    assert.ok(migration005.includes('idx_ai_artwork_jobs_active_unique'));
    assert.ok(migration005.includes('force row level security'));
    assert.ok(migration005.includes('revoke all on table public.ai_artwork_jobs from public, anon, authenticated'));

    const edgeFn = readRepoFile('supabase/functions/music-admin/index.ts');
    assert.ok(edgeFn.includes("from 'https://esm.sh/@google/genai@2.32.0'"));
    assert.ok(edgeFn.includes('ai.interactions.create'));
    assert.ok(edgeFn.includes("'gemini-4-hydrogen'"));
    assert.equal(edgeFn.includes('gemini-3.1-flash-lite-image'), false);
    assert.ok(edgeFn.includes("'@cf/black-forest-labs/flux-1-schnell'"));
  });

  test('6. Cloudflare error mapping, read-back persistence check, and live FLUX endpoint test', async () => {
    SupabaseService.getCategoryConfig = (cat) => ({
      url: `https://${cat}-test.supabase.co`,
      anonKey: `${cat}-anon-key`,
      bucket: 'music',
      tableName: 'songs',
      isConfigured: true,
    });

    const aal2Owner = makeOwnerAal2Client();

    // Verify save fails cleanly with cloudflare_persistence_failed if server read-back reports not configured
    const lostPersistFetch: typeof fetch = async (_url, init) => {
      const payload = JSON.parse(String(init?.body || '{}'));
      if (payload.action === 'cloudflare-save-config') {
        return new Response(JSON.stringify({ ok: true, configured: true }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          configured: false,
          accountIdConfigured: false,
          apiTokenConfigured: false,
          source: 'none',
          accountIdHint: null,
          tokenHint: null,
        }),
        { status: 200 }
      );
    };

    await assert.rejects(
      () =>
        saveCloudflareConfig(
          aal2Owner,
          'cf_account_0123456789abcdef',
          'cf_api_token_secret_0123456789_TOKEN',
          { fetchImpl: lostPersistFetch }
        ),
      (err: any) => err instanceof MusicAdminError && err.code === 'cloudflare_persistence_failed'
    );

    // Verify distinct mapped Cloudflare error codes
    const errorCases: Array<[number, string, string]> = [
      [400, 'MISSING_CLOUDFLARE_ACCOUNT_ID', 'missing_cloudflare_account_id'],
      [400, 'MISSING_CLOUDFLARE_API_TOKEN', 'missing_cloudflare_api_token'],
      [401, 'CLOUDFLARE_INVALID_CREDENTIALS', 'cloudflare_invalid_credentials'],
      [403, 'CLOUDFLARE_INSUFFICIENT_PERMISSIONS', 'cloudflare_insufficient_permissions'],
      [404, 'CLOUDFLARE_INVALID_ACCOUNT', 'cloudflare_invalid_account'],
      [429, 'CLOUDFLARE_RATE_LIMITED', 'cloudflare_rate_limited'],
      [429, 'CLOUDFLARE_DAILY_QUOTA_EXHAUSTED', 'cloudflare_daily_quota_exhausted'],
      [502, 'CLOUDFLARE_NETWORK_UNAVAILABLE', 'cloudflare_network_unavailable'],
      [503, 'SECRETS_TABLE_MISSING', 'secrets_table_missing'],
    ];

    for (const [status, serverCode, expectedClientCode] of errorCases) {
      const errFetch: typeof fetch = async () =>
        new Response(JSON.stringify({ ok: false, code: serverCode, error: `Simulated ${serverCode}` }), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      await assert.rejects(
        () => testCloudflareConnection(aal2Owner, { fetchImpl: errFetch }),
        (err: any) => err instanceof MusicAdminError && err.code === expectedClientCode
      );
    }

    // Verify backend tests the live FLUX.1 schnell /ai/run endpoint directly
    const edgeFn = readRepoFile('supabase/functions/music-admin/index.ts');
    assert.ok(edgeFn.includes('/ai/run/${CLOUDFLARE_FLUX_MODEL}'));
    assert.ok(edgeFn.includes('CLOUDFLARE_PERSISTENCE_FAILED'));
    assert.ok(edgeFn.includes('CLOUDFLARE_INVALID_CREDENTIALS'));
    assert.ok(edgeFn.includes('CLOUDFLARE_INSUFFICIENT_PERMISSIONS'));
  });

  test('7. INVALID_PROJECT root cause fixed: canonical catalog validation & global action isolation', async () => {
    SupabaseService.getCategoryConfig = (cat) => ({
      url: `https://${cat}-test.supabase.co`,
      anonKey: `${cat}-anon-key`,
      bucket: 'music',
      tableName: 'songs',
      isConfigured: true,
    });

    const aal2Owner = makeOwnerAal2Client();

    // If an older deployed Edge Function returns INVALID_PROJECT for global actions (cloudflare-status, artwork-queue-status, etc.),
    // client maps it honestly to `edge_outdated` instead of falsely blaming catalog selection.
    const outdatedEdgeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          ok: false,
          code: 'INVALID_PROJECT',
          error: 'Invalid or protected target project. Only jtec_main, nasheed, love_chill, and afrobeat are permitted.',
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      );

    await assert.rejects(
      () => getCloudflareConfigStatus(aal2Owner, { fetchImpl: outdatedEdgeFetch }),
      (err: any) => err instanceof MusicAdminError && err.code === 'edge_outdated'
    );

    // Backend music-admin/index.ts now validates PROJECT_SCOPED_ACTIONS before running isManagedCatalogTarget,
    // returning UNKNOWN_ACTION instead of falling through to INVALID_PROJECT.
    const edgeFn = readRepoFile('supabase/functions/music-admin/index.ts');
    assert.ok(edgeFn.includes('PROJECT_SCOPED_ACTIONS'));
    assert.ok(edgeFn.includes("code: 'UNKNOWN_ACTION'"));

    const { assertManagedCatalogTarget } = await import('../musicAdminCore');
    for (const valid of ['love_chill', 'nasheed', 'afrobeat', 'jtec_main'] as const) {
      assert.equal(assertManagedCatalogTarget(valid), valid);
    }
    for (const invalid of ['LOVE & CHILL', 'AFROBEAT', 'NASHEED', 'jtec_party', 'unknown', '']) {
      assert.throws(() => assertManagedCatalogTarget(invalid));
    }
  });

  test('8. Mobile UI Redesign: 5-icon bottom nav inside AiMusicManagerPanel & responsive DeveloperPage header', () => {
    const panelSrc = readRepoFile('src/components/developer/AiMusicManagerPanel.tsx');
    // Compact bottom nav with 5 equal-width icons inside panel
    assert.ok(panelSrc.includes('aria-label="AI Music Manager tools"'));
    assert.ok(panelSrc.includes('grid-cols-5'));
    assert.ok(panelSrc.includes('pb-[max(0.5rem,env(safe-area-inset-bottom))]'));
    assert.ok(panelSrc.includes('overflow-y-auto overflow-x-hidden space-y-4 pb-6'));
    // Five recognizable icons only in AI_MANAGER_NAV_ITEMS
    assert.ok(panelSrc.includes('icon: ImageIcon'));
    assert.ok(panelSrc.includes('icon: Wand2'));
    assert.ok(panelSrc.includes('icon: CopyCheck'));
    assert.ok(panelSrc.includes('icon: ShieldCheck'));
    assert.ok(panelSrc.includes('icon: Cloud'));
    // Separate Account ID and API Token status labels & explicit lifecycle states
    assert.ok(panelSrc.includes('NOT CONFIGURED'));
    assert.ok(panelSrc.includes('CONNECTION FAILED'));
    assert.ok(panelSrc.includes('SAVING'));
    assert.ok(panelSrc.includes('TESTING'));
    assert.ok(panelSrc.includes('CONNECTED'));
    // Stable ref for onUnauthorized avoids re-fetching when switching tabs / parent re-renders
    assert.ok(panelSrc.includes('onUnauthorizedRef'));

    // DeveloperPage mobile two-row responsive header & bounded ai_music_manager wrapper + auth controls intact
    const devPageSrc = readRepoFile('src/components/DeveloperPage.tsx');
    assert.ok(devPageSrc.includes('flex-col gap-2 sm:flex-row sm:items-center sm:justify-between'));
    assert.ok(devPageSrc.includes('Developer Portal'));
    assert.ok(devPageSrc.includes('Admin Authenticated'));
    assert.ok(devPageSrc.includes('2FA Active'));
    assert.ok(devPageSrc.includes('Sign Out'));
    assert.ok(devPageSrc.includes('Close Developer Portal'));
    assert.ok(devPageSrc.includes("activeTab === 'ai_music_manager'"));
    assert.ok(devPageSrc.includes('flex-1 min-h-0 flex flex-col overflow-hidden'));
    assert.ok(devPageSrc.includes('verifyAdminAuthorization'));
    assert.ok(devPageSrc.includes('recordAdminAuditEvent'));
  });
});

