import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import type { CloudSong } from '../../types/music';
import { resetAdminLoginThrottle, touchAdminActivity } from '../adminAuth';
import { scanCatalogDuplicates, auditCatalogQuality } from '../aiMusicDiagnostics';
import { normalizeCloudSongRow } from '../musicAdminCore';
import {
  CLOUDFLARE_FLUX_MODEL,
  ALLOWED_AUTO_ARTWORK_CATALOGS,
  NARUTO_CHARACTER_NAMES,
  KNOWN_FALLBACK_COVER_FILENAMES,
  isKnownFallbackCoverUrl,
  hasValidRealCoverUrl,
  inspectSongCoverFields,
  inferTrackIdentity,
  buildNinjaAnimeCoverPrompt,
  encodeArtworkJobMeta,
  parseArtworkJobMeta,
  computeArtworkDailyStats,
  parseCloudflareRateLimitHeaders,
  computeNextUtcMidnightIso,
  computeExponentialBackoffSeconds,
  validateGeneratedImageBytes,
} from '../artworkPipelineCore';
import {
  computeAudioSampleFeatures,
  analyzeTrackAudioSample,
} from '../audioFeatureAnalyzer';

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
const { uploadSongAdmin, MusicAdminError } = await import('../musicAdminApi');
const {
  createInitialBulkQueueItems,
  runBulkUploadBatch,
} = await import('../bulkUploadManager');
const {
  getArtworkQueueStatus,
  getArtworkGallery,
  reviewArtworkJob,
  markArtworkNotificationsRead,
  setArtworkAutoEnabled,
  scanMissingCoversForQueue,
  processArtworkQueueBatch,
  retryFailedArtworkJobs,
  enqueueSongArtworkJob,
} = await import('../aiMusicManagerApi');

const ROOT = process.cwd();
const readRepoFile = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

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

describe('AI Artwork Pipeline — Automatic Cloudflare FLUX, Queue Resilience & Performance', () => {
  const originalGetCategoryConfig = SupabaseService.getCategoryConfig;
  const originalGetClientForCategory = SupabaseService.getClientForCategory;

  beforeEach(() => {
    mockLocalStorage.clear();
    mockSessionStorage.clear();
    mockLocalStorage.setItem('jtec-admin-stay-signed-in', 'true');
    mockLocalStorage.setItem('jtec-admin-last-opened', String(Date.now()));
    resetAdminLoginThrottle();
    touchAdminActivity();

    SupabaseService.getCategoryConfig = (cat) => ({
      url: `https://${cat}-test.supabase.co`,
      anonKey: `${cat}-anon-key`,
      bucket: 'music',
      tableName: 'songs',
      isConfigured: true,
    });

    SupabaseService.getClientForCategory = () =>
      ({
        storage: {
          from: () => ({
            uploadToSignedUrl: async (filePath: string) => ({
              data: { path: filePath },
              error: null,
            }),
          }),
        },
      } as unknown as SupabaseClient);
  });

  afterEach(() => {
    SupabaseService.getCategoryConfig = originalGetCategoryConfig;
    SupabaseService.getClientForCategory = originalGetClientForCategory;
  });

  test('1. SVG placeholder is never persisted as real cover and triggers automatic queuing', async () => {
    assert.equal(hasValidRealCoverUrl(''), false);
    assert.equal(hasValidRealCoverUrl(null), false);
    assert.equal(hasValidRealCoverUrl('data:image/svg+xml;utf8,<svg></svg>'), false);
    assert.equal(hasValidRealCoverUrl('https://cdn.example.com/artwork/real.png'), true);
    assert.equal(hasValidRealCoverUrl('data:image/jpeg;base64,' + 'A'.repeat(32)), true);

    const aal2Owner = makeOwnerAal2Client();
    const audioFile = new File([new Uint8Array(2048)], 'lagos_midnight.mp3', { type: 'audio/mpeg' });
    let insertedCoverUrl: unknown = undefined;

    const mockTusFactory = (_file: File | Blob, opts: any) => ({
      start: () => {
        opts.onProgress?.(_file.size, _file.size);
        opts.onSuccess?.();
      },
      abort: async () => {},
      findPreviousUploads: async () => [],
      resumeFromPreviousUpload: () => {},
    });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/functions/v1/music-admin')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.action === 'create-upload-url') {
          return new Response(
            JSON.stringify({
              ok: true,
              uploadMode: 'standard_signed_url',
              token: 'tus-token-1',
              path: body.path || 'tracks/lagos_midnight.mp3',
              bucket: 'music',
              signedUrl: 'https://afrobeat-test.supabase.co/storage/v1/object/upload/sign/music/tracks/lagos_midnight.mp3?token=abc',
              publicUrl: 'https://afrobeat-test.supabase.co/storage/v1/object/public/music/tracks/lagos_midnight.mp3',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (body.action === 'insert-song') {
          insertedCoverUrl = body.song.cover_url;
          return new Response(
            JSON.stringify({
              ok: true,
              row: { id: 'song-afro-1', ...body.song },
              artworkJob: { id: 'job-1', status: 'pending', target_project: 'afrobeat', song_id: 'song-afro-1' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
      }
      return new Response('{}', { status: 200 });
    };

    const result = await uploadSongAdmin(
      aal2Owner,
      'afrobeat',
      {
        title: 'Lagos Midnight',
        artist: 'Kola Vibes',
        album: 'Night Moves',
        genre: 'Afrobeat',
        duration: 195,
        audioFile,
        coverFile: null,
        previewCoverDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      },
      undefined,
      { fetchImpl: mockFetch, tusUploadFactory: mockTusFactory }
    );

    assert.equal(insertedCoverUrl, '', 'Synthetic SVG placeholder must NOT be stored as cover_url');
    assert.equal(result?.id, 'song-afro-1');
  });

  test('2. Song uploaded with valid existing raster cover preserves cover untouched', async () => {
    const aal2Owner = makeOwnerAal2Client();
    const audioFile = new File([new Uint8Array(2048)], 'has_cover.mp3', { type: 'audio/mpeg' });
    const coverFile = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16])], 'cover.jpg', {
      type: 'image/jpeg',
    });

    let insertedCoverUrl = '';
    const mockTusFactory = (_file: File | Blob, opts: any) => ({
      start: () => {
        opts.onProgress?.(_file.size, _file.size);
        opts.onSuccess?.();
      },
      abort: async () => {},
      findPreviousUploads: async () => [],
      resumeFromPreviousUpload: () => {},
    });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/functions/v1/music-admin')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.action === 'create-upload-url') {
          const isCover = body.bucket === 'artwork';
          return new Response(
            JSON.stringify({
              ok: true,
              uploadMode: 'standard_signed_url',
              token: isCover ? 'cover-tok' : 'audio-tok',
              path: body.path || (isCover ? 'covers/c.jpg' : 'tracks/has_cover.mp3'),
              bucket: isCover ? 'artwork' : 'music',
              signedUrl: isCover
                ? 'https://love_chill-test.supabase.co/storage/v1/object/upload/sign/artwork/covers/c.jpg?token=1'
                : 'https://love_chill-test.supabase.co/storage/v1/object/upload/sign/music/tracks/has_cover.mp3?token=2',
              publicUrl: isCover
                ? 'https://love_chill-test.supabase.co/storage/v1/object/public/artwork/covers/c.jpg'
                : 'https://love_chill-test.supabase.co/storage/v1/object/public/music/tracks/has_cover.mp3',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (body.action === 'insert-song') {
          insertedCoverUrl = body.song.cover_url;
          return new Response(
            JSON.stringify({ ok: true, row: { id: 'song-with-cover', ...body.song }, artworkJob: null }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
      }
      return new Response(JSON.stringify({ Key: 'covers/c.jpg' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const origGlobalFetch = globalThis.fetch;
    globalThis.fetch = mockFetch;
    try {
      await uploadSongAdmin(
        aal2Owner,
        'love_chill',
        {
          title: 'Existing Cover Song',
          artist: 'Soul Singer',
          album: 'Real Art',
          genre: 'R&B',
          duration: 180,
          audioFile,
          coverFile,
        },
        undefined,
        { fetchImpl: mockFetch, tusUploadFactory: mockTusFactory }
      );
    } finally {
      globalThis.fetch = origGlobalFetch;
    }

    assert.equal(
      insertedCoverUrl,
      'https://love_chill-test.supabase.co/storage/v1/object/public/artwork/covers/c.jpg'
    );
    assert.equal(hasValidRealCoverUrl(insertedCoverUrl), true);

    // Explicit non-forced enqueue for song with valid cover reports skipped
    const skipFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({ ok: true, queued: false, skipped: true, reason: 'Song already has valid artwork.' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    const enqueueRes = await enqueueSongArtworkJob(
      aal2Owner,
      { targetProject: 'love_chill', songId: 'song-with-cover', forceRegenerate: false },
      { fetchImpl: skipFetch }
    );
    assert.equal(enqueueRes.queued, false);
    assert.equal(enqueueRes.skipped, true);
  });

  test('3. Multi-song bulk upload completes uploads fast without waiting on AI image generation', async () => {
    const aal2Owner = makeOwnerAal2Client();
    const files = [
      new File([new Uint8Array(1024)], 'track_one.mp3', { type: 'audio/mpeg' }),
      new File([new Uint8Array(1024)], 'track_two.mp3', { type: 'audio/mpeg' }),
      new File([new Uint8Array(1024)], 'track_three.mp3', { type: 'audio/mpeg' }),
    ];
    const items = createInitialBulkQueueItems(files, 'nasheed').map((item) => ({
      ...item,
      status: 'pending' as const,
      stageText: 'Ready',
    }));

    const insertedTitles: string[] = [];
    const mockTusFactory = (_file: File | Blob, opts: any) => ({
      start: () => {
        opts.onProgress?.(_file.size, _file.size);
        opts.onSuccess?.();
      },
      abort: async () => {},
      findPreviousUploads: async () => [],
      resumeFromPreviousUpload: () => {},
    });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/functions/v1/music-admin')) {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.action === 'create-upload-url') {
          return new Response(
            JSON.stringify({
              ok: true,
              uploadMode: 'standard_signed_url',
              token: 'tok-' + insertedTitles.length,
              path: body.path || 'tracks/file.mp3',
              bucket: 'music',
              signedUrl: 'https://nasheed-test.supabase.co/storage/v1/object/upload/sign/music/' + body.path,
              publicUrl: 'https://nasheed-test.supabase.co/storage/v1/object/public/music/' + body.path,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (body.action === 'insert-song') {
          insertedTitles.push(body.song.title);
          return new Response(
            JSON.stringify({ ok: true, row: { id: `nasheed-${insertedTitles.length}`, ...body.song } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
      }
      return new Response('{}', { status: 200 });
    };

    const controller = new AbortController();
    const summary = await runBulkUploadBatch({
      adminClient: aal2Owner,
      targetCategory: 'nasheed',
      items,
      signal: controller.signal,
      onItemUpdate: () => {},
      apiOptions: { fetchImpl: mockFetch, tusUploadFactory: mockTusFactory },
    });

    assert.equal(summary.succeeded, 3);
    assert.equal(summary.failed, 0);
    assert.equal(insertedTitles.length, 3);
  });

  test('4 & 5 & 8. Queue API persists state across calls, processes batches, and safely retries failed jobs', async () => {
    const aal2Owner = makeOwnerAal2Client();
    const calls: any[] = [];

    const queueFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      calls.push(body);
      switch (body.action) {
        case 'artwork-set-auto-enabled':
          return new Response(JSON.stringify({ ok: true, autoEnabled: body.autoEnabled }), { status: 200 });
        case 'scan-missing-covers':
          return new Response(
            JSON.stringify({
              ok: true,
              totalMissing: 4,
              totalQueued: 3,
              catalogs: {
                love_chill: { scanned: 20, missingCover: 2, queued: 2, alreadyQueued: 0 },
                afrobeat: { scanned: 10, missingCover: 1, queued: 1, alreadyQueued: 0 },
                nasheed: { scanned: 15, missingCover: 1, queued: 0, alreadyQueued: 1 },
              },
            }),
            { status: 200 }
          );
        case 'process-artwork-queue':
          return new Response(
            JSON.stringify({
              ok: true,
              processed: 2,
              completed: 2,
              retryWait: 0,
              failed: 0,
              throttled: false,
              blockedUntil: null,
            }),
            { status: 200 }
          );
        case 'artwork-retry-failed':
          return new Response(JSON.stringify({ ok: true, resetCount: 2 }), { status: 200 });
        case 'artwork-queue-status':
        default:
          return new Response(
            JSON.stringify({
              ok: true,
              queueTablesReady: true,
              autoEnabled: true,
              cloudflareConfigured: true,
              quota: { blockedUntil: null, lastError: null, ratelimitRemaining: 42, ratelimitResetAt: null },
              counts: { pending: 1, processing: 0, retry_wait: 0, completed: 2, failed: 0, total: 3 },
              jobs: [
                {
                  id: 'job-done-1',
                  target_project: 'afrobeat',
                  song_id: 'song-1',
                  song_title: 'Lagos Midnight',
                  song_artist: 'Kola Vibes',
                  song_genre: 'Afrobeat',
                  file_name: 'lagos.mp3',
                  status: 'completed',
                  attempts: 1,
                  max_attempts: 5,
                  next_retry_at: null,
                  error_message: null,
                  generated_cover_path: 'ai-covers/song-1.png',
                  generated_cover_url: 'https://afrobeat-test.supabase.co/storage/v1/object/public/artwork/ai-covers/song-1.png',
                  analyzed_genre: 'Afrobeat',
                  analyzed_mood: 'Electric Kinetic Groove',
                  prompt_summary: 'Original anime shinobi cover',
                  force_regenerate: false,
                  created_at: '2026-12-17T00:00:00Z',
                  started_at: '2026-12-17T00:00:01Z',
                  updated_at: '2026-12-17T00:00:05Z',
                  completed_at: '2026-12-17T00:00:05Z',
                },
              ],
              totalJobs: 3,
            }),
            { status: 200 }
          );
      }
    };

    const toggled = await setArtworkAutoEnabled(aal2Owner, true, { fetchImpl: queueFetch });
    assert.equal(toggled.autoEnabled, true);

    const scanRes = await scanMissingCoversForQueue(aal2Owner, 'all', { fetchImpl: queueFetch });
    assert.equal(scanRes.totalQueued, 3);

    const batchRes = await processArtworkQueueBatch(aal2Owner, { batchSize: 2 }, { fetchImpl: queueFetch });
    assert.equal(batchRes.completed, 2);

    const retryRes = await retryFailedArtworkJobs(aal2Owner, { includeRetryWait: true }, { fetchImpl: queueFetch });
    assert.equal(retryRes.resetCount, 2);

    const statusRes = await getArtworkQueueStatus(aal2Owner, { limit: 25, offset: 0 }, { fetchImpl: queueFetch });
    assert.equal(statusRes.counts.completed, 2);
    assert.equal(statusRes.quota.ratelimitRemaining, 42);
    assert.ok(statusRes.jobs[0].generated_cover_url?.includes('afrobeat-test.supabase.co/storage/v1/object/public/artwork/'));
  });

  test('6. Cloudflare 429 Retry-After, Ratelimit headers, daily quota exhaustion & exponential backoff', () => {
    const fixedNow = Date.UTC(2026, 11, 17, 14, 0, 0);

    // Short burst 429 with Retry-After and Ratelimit headers
    const burstLimit = parseCloudflareRateLimitHeaders(
      429,
      { 'Retry-After': '45', 'Ratelimit': '"default";r=0;t=45' },
      { success: false, errors: [{ code: 1015, message: 'Rate limit exceeded' }] },
      fixedNow
    );
    assert.equal(burstLimit.isRateLimit, true);
    assert.equal(burstLimit.isDailyQuotaExhausted, false);
    assert.equal(burstLimit.waitSeconds, 45);
    assert.equal(burstLimit.remaining, 0);

    // Daily Neurons quota exhausted -> pauses cleanly until next UTC midnight
    const dailyLimit = parseCloudflareRateLimitHeaders(
      429,
      {},
      { success: false, errors: [{ code: 3021, message: 'Daily free Neurons allocation exceeded for today' }] },
      fixedNow
    );
    assert.equal(dailyLimit.isRateLimit, true);
    assert.equal(dailyLimit.isDailyQuotaExhausted, true);
    assert.equal(dailyLimit.retryAfterIso, computeNextUtcMidnightIso(fixedNow));
    assert.ok(dailyLimit.waitSeconds > 3600);

    // Exponential backoff grows safely and caps at 900s
    assert.equal(computeExponentialBackoffSeconds(1), 15);
    assert.equal(computeExponentialBackoffSeconds(2), 30);
    assert.equal(computeExponentialBackoffSeconds(3), 60);
    assert.equal(computeExponentialBackoffSeconds(8), 900);
  });

  test('7 & 9. Strict catalog isolation across Love & Chill, Afrobeat, Nasheed and JTEC Party exclusion', async () => {
    const edgeSrc = readRepoFile('supabase/functions/music-admin/index.ts');
    const migration005 = readRepoFile('supabase/migrations/005_ai_artwork_pipeline.sql');

    assert.deepEqual([...ALLOWED_AUTO_ARTWORK_CATALOGS], ['love_chill', 'afrobeat', 'nasheed', 'jtec_main']);
    assert.equal(ALLOWED_AUTO_ARTWORK_CATALOGS.includes('jtec_party' as any), false);

    // Unique active partial index guarantees no duplicate active jobs per (target_project, song_id)
    assert.ok(migration005.includes('create unique index if not exists idx_ai_artwork_jobs_active_unique'));
    assert.ok(migration005.includes('on public.ai_artwork_jobs (target_project, song_id)'));

    // Edge Function strictly restricts targets via isManagedCatalogTarget and writes covers to each catalog's own artworkBucket
    assert.ok(edgeSrc.includes('function isManagedCatalogTarget'));
    assert.ok(edgeSrc.includes('if (!isManagedCatalogTarget('));
    assert.ok(edgeSrc.includes('.from(cfg.artworkBucket)'));
    assert.equal(edgeSrc.includes('PARTY_SUPABASE'), false);

    // Client API also strictly rejects jtec_party & display labels for upload/enqueue/scan
    const aal2Owner = makeOwnerAal2Client();
    await assert.rejects(
      () =>
        uploadSongAdmin(aal2Owner, 'jtec_party' as any, {
          audioFile: new File([new Uint8Array(64)], 'x.mp3', { type: 'audio/mpeg' }),
          coverFile: null,
          title: 'X',
          artist: 'Y',
          album: 'Z',
          genre: 'Music',
          duration: 10,
        }),
      (err: any) => err instanceof MusicAdminError
    );

    for (const invalidTarget of ['jtec_party', 'LOVE & CHILL', 'AFROBEAT', 'NASHEED', 'unknown']) {
      await assert.rejects(
        () =>
          enqueueSongArtworkJob(aal2Owner, {
            targetProject: invalidTarget as any,
            songId: 'song-1',
          }),
        (err: any) => err instanceof MusicAdminError && err.code === 'invalid_project'
      );
      await assert.rejects(
        () => scanMissingCoversForQueue(aal2Owner, invalidTarget as any),
        (err: any) => err instanceof MusicAdminError && err.code === 'invalid_project'
      );
    }

    // Music Admin Edge Function uses Cloudflare FLUX.1 schnell and keeps JTEC Party out
    assert.equal(CLOUDFLARE_FLUX_MODEL, '@cf/black-forest-labs/flux-1-schnell');
  });

  test('10a. Naruto Shippuden-inspired anime prompt generator supports diverse characters, avoids repeats/logos/text, and validates image bytes', () => {
    assert.ok(NARUTO_CHARACTER_NAMES.length >= 16, 'Expected at least 16 distinct character profiles');

    const nasheedId = inferTrackIdentity({
      catalog: 'nasheed',
      title: 'Peaceful Dawn',
      artist: 'Reciter',
    });
    const afrobeatId = inferTrackIdentity({
      catalog: 'afrobeat',
      title: 'Lagos Dance Party',
      artist: 'DJ Kola',
      excludeCharacters: [nasheedId.character],
    });
    const hintedId = inferTrackIdentity({
      catalog: 'love_chill',
      title: 'Rainy Midnight',
      artist: 'Sora',
      characterHint: 'Itachi Uchiha',
    });

    assert.notEqual(nasheedId.character, afrobeatId.character, 'excludeCharacters must avoid repeating the same character');
    assert.equal(hintedId.character, 'Itachi Uchiha', 'Explicit characterHint must be respected');

    const nasheedPrompt = buildNinjaAnimeCoverPrompt(nasheedId, 1);
    const afrobeatPrompt = buildNinjaAnimeCoverPrompt(afrobeatId, 2);

    assert.notEqual(nasheedPrompt.prompt, afrobeatPrompt.prompt);
    assert.notEqual(nasheedPrompt.numericSeed, afrobeatPrompt.numericSeed);
    assert.ok(nasheedPrompt.prompt.includes('1:1 square'));
    assert.ok(nasheedPrompt.prompt.includes('Naruto Shippuden-inspired'));
    assert.ok(nasheedPrompt.prompt.includes('no copyrighted logos'));
    assert.ok(nasheedPrompt.prompt.includes('no existing album covers'));
    assert.ok(nasheedPrompt.prompt.includes('no copied movie screenshots'));
    assert.ok(nasheedPrompt.prompt.includes('no text, no letters, no watermark'));

    // Valid PNG magic header
    const validPng = new Uint8Array(1024);
    validPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const pngCheck = validateGeneratedImageBytes(validPng);
    assert.equal(pngCheck.ok, true);
    if (pngCheck.ok) {
      assert.equal(pngCheck.mimeType, 'image/png');
      assert.equal(pngCheck.ext, 'png');
    }

    // Valid JPEG magic header
    const validJpg = new Uint8Array(1024);
    validJpg.set([0xff, 0xd8, 0xff, 0xe0], 0);
    const jpgCheck = validateGeneratedImageBytes(validJpg);
    assert.equal(jpgCheck.ok, true);
    if (jpgCheck.ok) {
      assert.equal(jpgCheck.mimeType, 'image/jpeg');
      assert.equal(jpgCheck.ext, 'jpg');
    }

    // Corrupt / JSON text payload masquerading as image is rejected before storage write
    const fakeJsonBytes = new TextEncoder().encode('{"error":"bad gateway"}'.repeat(40));
    const invalidCheck = validateGeneratedImageBytes(fakeJsonBytes);
    assert.equal(invalidCheck.ok, false);

    const tinyBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    assert.equal(validateGeneratedImageBytes(tinyBytes).ok, false);
  });

  test('10b. Indexed duplicate scanner handles 1,500 tracks rapidly without main-thread O(n^2) freeze', () => {
    const bigCatalog: CloudSong[] = [];
    for (let i = 0; i < 1500; i++) {
      bigCatalog.push({
        id: `perf-${i}`,
        title: i % 300 === 0 ? 'Midnight Echo' : `Unique Song Number ${i} Sunset Vibe`,
        artist: i % 300 === 0 ? 'Kola Vibes' : `Artist ${i}`,
        album: 'Perf Test',
        duration: 200,
        genre: 'Afrobeat',
        cover_url: 'https://cdn.example.com/c.jpg',
        audio_url: `https://cdn.example.com/${i}.mp3`,
        file_name: `song_${i}.mp3`,
        file_size: 4_000_000 + i,
        file_type: 'audio/mpeg',
        file_hash: `sha256_${i.toString(16).padStart(32, '0')}`,
        created_at: '2026-12-01T00:00:00Z',
      });
    }

    const start = performance.now();
    const report = scanCatalogDuplicates(bigCatalog);
    const elapsedMs = performance.now() - start;

    assert.equal(report.totalTracks, 1500);
    assert.equal(report.metadataGroupCount, 1);
    assert.ok(elapsedMs < 750, `Expected indexed duplicate scan < 750ms, took ${elapsedMs.toFixed(1)}ms`);
  });

  test('11. Zero-migration metadata encoding, accurate daily stats, gallery, review & notification client APIs', async () => {
    // a) v2 JSON metadata round-trip + legacy plain-text fallback
    const encoded = encodeArtworkJobMeta({
      v: 2,
      summary: 'Afrobeat · Kakashi Hatake',
      character: 'Kakashi Hatake',
      style: 'Naruto Shippuden-inspired anime',
      expression: 'relaxed crinkled-eye smile',
      pose: 'casual lean on stone rail',
      scene: 'quiet cherry-blossom cliff',
      prompt: 'Original Naruto Shippuden-inspired 2D anime cover',
      reviewStatus: 'pending_review',
      applied: false,
      appliedAt: null,
      reviewedAt: null,
      reviewNote: null,
      previousCoverUrl: 'https://cdn.example.com/old.jpg',
      autoApplied: false,
    });
    const parsed = parseArtworkJobMeta(encoded, 'completed', true);
    assert.equal(parsed.character, 'Kakashi Hatake');
    assert.equal(parsed.reviewStatus, 'pending_review');
    assert.equal(parsed.applied, false);
    assert.equal(parsed.previousCoverUrl, 'https://cdn.example.com/old.jpg');

    const legacy = parseArtworkJobMeta('R&B · Warm Velvet Midnight', 'completed', true);
    assert.equal(legacy.summary, 'R&B · Warm Velvet Midnight');
    assert.equal(legacy.reviewStatus, 'applied');
    assert.equal(legacy.applied, true);

    // b) Daily stats exclude failed jobs, no-op skipped completions, and duplicate cover paths
    const fixedNow = Date.UTC(2026, 11, 22, 12, 0, 0);
    const todayIso = '2026-12-22T09:00:00.000Z';
    const yesterdayIso = '2026-12-21T09:00:00.000Z';
    const pendingMeta = encodeArtworkJobMeta({
      v: 2,
      summary: 'Pending review cover',
      character: 'Hinata Hyuga',
      style: 'Naruto Shippuden-inspired anime',
      expression: 'tender smile',
      pose: 'catching petals',
      scene: 'sakura garden',
      prompt: 'prompt',
      reviewStatus: 'pending_review',
      applied: false,
      appliedAt: null,
      reviewedAt: null,
      reviewNote: null,
      previousCoverUrl: 'https://cdn.example.com/prev.jpg',
      autoApplied: false,
    });
    const rejectedMeta = encodeArtworkJobMeta({
      v: 2,
      summary: 'Rejected cover',
      character: 'Sasuke Uchiha',
      style: 'Naruto Shippuden-inspired anime',
      expression: 'stoic',
      pose: 'standing',
      scene: 'bridge',
      prompt: 'prompt',
      reviewStatus: 'rejected',
      applied: false,
      appliedAt: null,
      reviewedAt: todayIso,
      reviewNote: 'Try warmer lighting',
      previousCoverUrl: null,
      autoApplied: false,
    });

    const stats = computeArtworkDailyStats(
      [
        {
          status: 'completed',
          target_project: 'love_chill',
          song_id: 's1',
          generated_cover_path: 'covers/ai_s1_a.png',
          generated_cover_url: 'https://jtec.supabase.co/storage/v1/object/public/artwork/covers/ai_s1_a.png',
          prompt_summary: pendingMeta,
          completed_at: todayIso,
        },
        // Duplicate of s1 path — must NOT be double counted
        {
          status: 'completed',
          target_project: 'love_chill',
          song_id: 's1',
          generated_cover_path: 'covers/ai_s1_a.png',
          generated_cover_url: 'https://jtec.supabase.co/storage/v1/object/public/artwork/covers/ai_s1_a.png',
          prompt_summary: pendingMeta,
          completed_at: todayIso,
        },
        // Auto-applied yesterday
        {
          status: 'completed',
          target_project: 'nasheed',
          song_id: 's2',
          generated_cover_path: 'covers/ai_s2_a.png',
          generated_cover_url: 'https://nasheed.supabase.co/storage/v1/object/public/artwork/covers/ai_s2_a.png',
          prompt_summary: 'Nasheed · Peaceful',
          completed_at: yesterdayIso,
        },
        // Rejected today
        {
          status: 'completed',
          target_project: 'love_chill',
          song_id: 's3',
          generated_cover_path: 'covers/ai_s3_a.png',
          generated_cover_url: 'https://jtec.supabase.co/storage/v1/object/public/artwork/covers/ai_s3_a.png',
          prompt_summary: rejectedMeta,
          completed_at: todayIso,
        },
        // No-op skipped completion (no cover path) — must NOT count
        {
          status: 'completed',
          target_project: 'love_chill',
          song_id: 's4',
          generated_cover_path: null,
          generated_cover_url: null,
          prompt_summary: 'Skipped — valid cover already exists',
          completed_at: todayIso,
        },
        // Failed job — must only increment failed
        {
          status: 'failed',
          target_project: 'love_chill',
          song_id: 's5',
          generated_cover_path: null,
          generated_cover_url: null,
          completed_at: null,
        },
      ],
      fixedNow
    );

    assert.equal(stats.totalGenerated, 3);
    assert.equal(stats.generatedToday, 2);
    assert.equal(stats.pendingReview, 1);
    assert.equal(stats.applied, 1);
    assert.equal(stats.rejected, 1);
    assert.equal(stats.failed, 1);

    // c) Client APIs: getArtworkGallery, reviewArtworkJob (handles `item` payload), markArtworkNotificationsRead
    const aal2Owner = makeOwnerAal2Client();
    const apiFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      if (body.action === 'artwork-gallery') {
        return new Response(
          JSON.stringify({
            ok: true,
            items: [{ id: 'job-gal-1', target_project: 'love_chill', song_id: 's1', status: 'completed', meta: parsed }],
            totalItems: 1,
            dailyStats: stats,
            unreadNotifications: 1,
            notifications: [
              {
                id: 'n1',
                type: 'saved',
                title: 'Cover ready',
                message: 'Saved candidate',
                jobId: 'job-gal-1',
                songId: 's1',
                songTitle: 'Song One',
                targetProject: 'love_chill',
                coverUrl: 'https://jtec.supabase.co/storage/v1/object/public/artwork/covers/ai_s1_a.png',
                createdAt: todayIso,
                read: false,
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (body.action === 'artwork-review') {
        return new Response(
          JSON.stringify({
            ok: true,
            item: {
              id: body.jobId,
              target_project: 'love_chill',
              song_id: 's1',
              status: 'completed',
              meta: { ...parsed, reviewStatus: body.decision === 'approve' ? 'approved' : 'rejected', applied: body.decision === 'approve' },
            },
          }),
          { status: 200 }
        );
      }
      if (body.action === 'artwork-notifications-mark-read') {
        return new Response(JSON.stringify({ ok: true, unreadNotifications: 0, notifications: [] }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const gal = await getArtworkGallery(aal2Owner, { limit: 16, offset: 0, reviewFilter: 'pending_review' }, { fetchImpl: apiFetch });
    assert.equal(gal.totalItems, 1);
    assert.equal(gal.unreadNotifications, 1);

    const approved = await reviewArtworkJob(aal2Owner, { jobId: 'job-gal-1', decision: 'approve', note: 'Looks great' }, { fetchImpl: apiFetch });
    assert.equal(approved.job.id, 'job-gal-1');
    assert.equal(approved.applied, true);

    const marked = await markArtworkNotificationsRead(aal2Owner, { markAll: true }, { fetchImpl: apiFetch });
    assert.equal(marked.unreadNotifications, 0);
  });

  test('12. Fallback icon detection, dual-field cover preservation, and shared valid cover review', async () => {
    // Empty values are missing
    assert.equal(isKnownFallbackCoverUrl(''), false);
    assert.equal(isKnownFallbackCoverUrl(null), false);
    assert.equal(hasValidRealCoverUrl(''), false);
    assert.equal(inspectSongCoverFields({ artwork_url: '', cover_url: null }).status, 'missing');
    assert.equal(inspectSongCoverFields({ artwork_url: '', cover_url: null }).hasValidCover, false);

    // Relative default fallback from FullPlayer.tsx
    assert.equal(isKnownFallbackCoverUrl('./pwa-192x192.png'), true);
    assert.equal(hasValidRealCoverUrl('./pwa-192x192.png'), false);
    assert.equal(inspectSongCoverFields({ cover_url: './pwa-192x192.png' }).status, 'fallback');

    // Full HTTPS URL ending in pwa-192x192.png (with and without query/hash params)
    assert.equal(isKnownFallbackCoverUrl('https://jtec-music.com/pwa-192x192.png'), true);
    assert.equal(isKnownFallbackCoverUrl('https://jtec-music.com/icons/pwa-192x192.png?v=123#icon'), true);
    assert.equal(hasValidRealCoverUrl('https://jtec-music.com/pwa-192x192.png?v=123'), false);
    assert.equal(
      inspectSongCoverFields({ cover_url: 'https://jtec-music.com/pwa-192x192.png?v=123' }).status,
      'fallback'
    );

    // Supabase Storage URL containing known fallback filename (direct & timestamp-prefixed)
    assert.equal(
      isKnownFallbackCoverUrl('https://jtec-main-live.supabase.co/storage/v1/object/public/artwork/pwa-192x192.png'),
      true
    );
    assert.equal(
      isKnownFallbackCoverUrl(
        'https://jtec-main-live.supabase.co/storage/v1/object/public/artwork/covers/1730000000_ab12cd_pwa-192x192.png?download='
      ),
      true
    );
    assert.equal(
      isKnownFallbackCoverUrl('https://jtec-main-live.supabase.co/storage/v1/object/public/artwork/covers/jtec-pwa-icon.svg'),
      true
    );
    assert.equal(
      isKnownFallbackCoverUrl('https://cdn.example.com/assets/default-cover.png'),
      true
    );
    assert.equal(
      isKnownFallbackCoverUrl('https://cdn.example.com/assets/placeholder_artwork.jpg'),
      true
    );

    // Every confirmed JTEC fallback filename is detected
    for (const fileName of KNOWN_FALLBACK_COVER_FILENAMES) {
      assert.equal(isKnownFallbackCoverUrl(`./${fileName}`), true, `Expected ./${fileName} to be detected as fallback`);
      assert.equal(
        isKnownFallbackCoverUrl(`https://jtec-main-live.supabase.co/storage/v1/object/public/artwork/covers/${fileName}`),
        true,
        `Expected Supabase URL ending with ${fileName} to be detected as fallback`
      );
    }

    // Procedural SVG placeholder is missing / invalid
    const svgPlaceholder = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"></svg>';
    assert.equal(isKnownFallbackCoverUrl(svgPlaceholder), true);
    assert.equal(hasValidRealCoverUrl(svgPlaceholder), false);
    assert.equal(inspectSongCoverFields({ cover_url: svgPlaceholder }).status, 'missing');

    // Genuine HTTPS album artwork (including on JTEC's domain) stays valid
    const jtecHostedValid = 'https://jtec-music.com/releases/midnight-rain-cover.jpg';
    const sharedValidCover = 'https://jtec-main-live.supabase.co/storage/v1/object/public/artwork/covers/shared_album_ep.jpg';
    assert.equal(isKnownFallbackCoverUrl(jtecHostedValid), false);
    assert.equal(hasValidRealCoverUrl(jtecHostedValid), true);
    assert.equal(inspectSongCoverFields({ cover_url: jtecHostedValid }).status, 'valid');
    assert.equal(isKnownFallbackCoverUrl(sharedValidCover), false);
    assert.equal(hasValidRealCoverUrl(sharedValidCover), true);

    // Dual-field preservation: genuine artwork in EITHER artwork_url or cover_url wins
    const fromArtworkUrl = inspectSongCoverFields({
      artwork_url: jtecHostedValid,
      cover_url: './pwa-192x192.png',
    });
    assert.equal(fromArtworkUrl.hasValidCover, true);
    assert.equal(fromArtworkUrl.validCoverUrl, jtecHostedValid);

    const fromCoverUrl = inspectSongCoverFields({
      artwork_url: './pwa-192x192.png',
      cover_url: sharedValidCover,
    });
    assert.equal(fromCoverUrl.hasValidCover, true);
    assert.equal(fromCoverUrl.validCoverUrl, sharedValidCover);

    // normalizeCloudSongRow must not let a fallback artwork_url shadow a genuine cover_url
    const normalized = normalizeCloudSongRow({
      id: 'norm-1',
      title: 'Saved Cover',
      artist: 'Artist',
      artwork_url: './pwa-192x192.png',
      cover_url: sharedValidCover,
      audio_url: 'https://jtec-main-live.supabase.co/storage/v1/object/public/music/tracks/a.mp3',
    });
    assert.equal(normalized.cover_url, sharedValidCover);
    assert.equal(normalized.artwork_url, './pwa-192x192.png');

    // auditCatalogQuality flags fallback icons as missing_cover, preserves dual-field valid covers,
    // and reports repeated valid covers in read-only sharedCoverReview (NOT as missing_cover)
    const songs: CloudSong[] = [
      {
        id: 'q-fallback',
        title: 'Fallback Track',
        artist: 'Artist A',
        album: 'Single',
        duration: 180,
        genre: 'Afrobeat',
        cover_url: 'https://jtec-main-live.supabase.co/storage/v1/object/public/artwork/pwa-192x192.png?v=2',
        audio_url: 'https://cdn.example.com/a.mp3',
        file_name: 'a.mp3',
        file_size: 4000000,
        file_hash: 'hash_a_1234567890',
        created_at: '2026-12-01T00:00:00Z',
      },
      {
        id: 'q-svg',
        title: 'SVG Track',
        artist: 'Artist B',
        album: 'Single',
        duration: 180,
        genre: 'Chill',
        cover_url: svgPlaceholder,
        audio_url: 'https://cdn.example.com/b.mp3',
        file_name: 'b.mp3',
        file_size: 4000000,
        file_hash: 'hash_b_1234567890',
        created_at: '2026-12-01T00:00:00Z',
      },
      {
        id: 'q-dual-valid',
        title: 'Dual Field Track',
        artist: 'Artist C',
        album: 'EP',
        duration: 180,
        genre: 'R&B',
        artwork_url: './pwa-192x192.png',
        cover_url: sharedValidCover,
        audio_url: 'https://cdn.example.com/c.mp3',
        file_name: 'c.mp3',
        file_size: 4000000,
        file_hash: 'hash_c_1234567890',
        created_at: '2026-12-01T00:00:00Z',
      },
      {
        id: 'q-shared-valid-2',
        title: 'Shared Album Track 2',
        artist: 'Artist C',
        album: 'EP',
        duration: 190,
        genre: 'R&B',
        cover_url: sharedValidCover,
        audio_url: 'https://cdn.example.com/d.mp3',
        file_name: 'd.mp3',
        file_size: 4000000,
        file_hash: 'hash_d_1234567890',
        created_at: '2026-12-01T00:00:00Z',
      },
    ];

    const report = await auditCatalogQuality(songs, { checkAudioReachability: false });
    assert.equal(report.countsByCategory.missing_cover, 2);
    assert.equal(report.healthyTracks, 2);
    const fallbackItem = report.items.find((r) => r.song.id === 'q-fallback');
    const svgItem = report.items.find((r) => r.song.id === 'q-svg');
    const dualValidItem = report.items.find((r) => r.song.id === 'q-dual-valid');
    assert.ok(fallbackItem?.issues.some((i) => i.code === 'FALLBACK_ICON_COVER'));
    assert.ok(svgItem?.issues.some((i) => i.code === 'GENERATED_PLACEHOLDER_COVER'));
    assert.equal(
      dualValidItem?.issues.some((i) => i.category === 'missing_cover'),
      false
    );
    assert.equal(report.sharedCoverReview.length, 1);
    assert.equal(report.sharedCoverReview[0].coverUrl, sharedValidCover);
    assert.equal(report.sharedCoverReview[0].songIds.length, 2);
  });

  test('13. loadAllCatalogSongsPaginated fetches every track past 80 and past 1,000 rows without truncation', async () => {
    const { loadAllCatalogSongsPaginated } = await import('../aiMusicManagerApi');
    const total = 1050;
    const allSongs: CloudSong[] = Array.from({ length: total }, (_, idx) => ({
      id: `song-${idx + 1}`,
      title: `Track ${idx + 1}`,
      artist: `Artist ${(idx % 20) + 1}`,
      album: 'Catalog',
      duration: 180,
      genre: 'R&B',
      cover_url: idx % 3 === 0 ? `https://cdn.example.com/c/${idx + 1}.jpg` : '',
      audio_url: `https://cdn.example.com/a/${idx + 1}.mp3`,
      file_name: `track_${idx + 1}.mp3`,
      file_size: 4_000_000,
      file_hash: `hash_${idx + 1}`,
      created_at: '2026-12-01T00:00:00Z',
    }));

    const seenOffsets: number[] = [];
    const progressCalls: Array<[number, number | null]> = [];
    const res = await loadAllCatalogSongsPaginated(null, 'love_chill', {
      pageSize: 200,
      onProgress: (loaded, t) => progressCalls.push([loaded, t]),
      listFn: async (_client, _cat, opts) => {
        const offset = opts?.offset ?? 0;
        const limit = opts?.limit ?? 200;
        seenOffsets.push(offset);
        return {
          songs: allSongs.slice(offset, offset + limit),
          totalCount: total,
          storageAudioCount: null,
          storageAuditError: null,
          source: 'server',
        };
      },
    });

    assert.equal(res.songs.length, total);
    assert.equal(res.totalCount, total);
    assert.equal(res.pagesFetched, 6);
    assert.deepEqual(seenOffsets, [0, 200, 400, 600, 800, 1000]);
    assert.equal(progressCalls[progressCalls.length - 1][0], total);

    // Rejects JTEC Party strictly
    await assert.rejects(
      () => loadAllCatalogSongsPaginated(null, 'jtec_party' as any),
      /Invalid catalog/
    );
  });

  test('14. All 6 visual mood directions map cleanly and bounded audio analyzer reports honest metadata fallback', async () => {
    const moodCases: Array<{ title: string; genre: string; catalog: string; expected: string }> = [
      { title: 'Broken Heart Tears in the Rain', genre: 'Ballad', catalog: 'love_chill', expected: 'sad' },
      { title: 'Sweet Velvet Romance Tonight', genre: 'R&B', catalog: 'love_chill', expected: 'romantic' },
      { title: 'Peaceful Morning Serenity', genre: 'Nasheed', catalog: 'nasheed', expected: 'peaceful' },
      { title: 'Lagos Dance Party Bass Drop', genre: 'Afrobeat', catalog: 'afrobeat', expected: 'energetic' },
      { title: 'Dark Shadow Curse of the Abyss', genre: 'Drill', catalog: 'afrobeat', expected: 'dark' },
      { title: 'Rise and Believe in Victory', genre: 'Anthem', catalog: 'jtec_main', expected: 'inspirational' },
    ];

    for (const tc of moodCases) {
      const id = inferTrackIdentity({
        catalog: tc.catalog,
        title: tc.title,
        artist: 'Test Artist',
        genre: tc.genre,
      });
      assert.equal(id.moodTag, tc.expected, `"${tc.title}" should map to ${tc.expected}`);
      assert.equal(id.analysisSource, 'metadata');
      assert.ok(id.analysisSummary.toLowerCase().includes('metadata'));
      const built = buildNinjaAnimeCoverPrompt(id, tc.title);
      assert.ok(built.prompt.includes('1:1 square'));
      assert.ok(built.prompt.includes('no watermark'));
      assert.ok(built.prompt.includes('no text'));
    }

    // Pure PCM sample feature computation works accurately
    const pcm = new Float32Array(4096);
    for (let i = 0; i < pcm.length; i++) {
      pcm[i] = Math.sin(i * 0.25) * 0.32;
    }
    const audioRes = computeAudioSampleFeatures(pcm, 44100, 65536);
    assert.equal(audioRes.available, true);
    assert.equal(audioRes.source, 'bounded_audio_sample');
    assert.equal(audioRes.energyLevel, 'high');
    assert.ok(audioRes.summary && audioRes.summary.includes('high energy'));

    // Metadata envelope preserves analysisSource + analysisSummary without any new DB column
    const encoded = encodeArtworkJobMeta({
      v: 2,
      summary: 'Sasuke Uchiha · Shadowed Intensity',
      character: 'Sasuke Uchiha',
      style: 'Naruto Shippuden-inspired anime',
      expression: 'stoic intense side-glance',
      pose: 'calm crouch',
      scene: 'stormy bridge',
      prompt: 'test prompt',
      reviewStatus: 'pending_review',
      applied: false,
      appliedAt: null,
      reviewedAt: null,
      reviewNote: null,
      previousCoverUrl: 'https://cdn.example.com/old.jpg',
      autoApplied: false,
      analysisSource: 'metadata_plus_audio_sample',
      analysisSummary: `Metadata + bounded audio sample (${audioRes.summary})`,
    });
    const parsed = parseArtworkJobMeta(encoded, 'completed', true);
    assert.equal(parsed.analysisSource, 'metadata_plus_audio_sample');
    assert.ok(parsed.analysisSummary?.includes('high energy'));

    // Browser-less / missing Web Audio API fails honestly with unavailable source
    const unavailable = await analyzeTrackAudioSample('https://cdn.example.com/track.mp3');
    assert.equal(unavailable.available, false);
    assert.equal(unavailable.source, 'unavailable');
    assert.ok(unavailable.reason && unavailable.reason.length > 0);
  });

  test('15. Music Library UI includes all 4 isolated catalogs, status filters, search, pagination, and unblocked regeneration', () => {
    const panelSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/developer/AiMusicManagerPanel.tsx'), 'utf8');
    const libSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/developer/ArtworkLibraryBrowser.tsx'), 'utf8');

    // All 4 isolated catalogs in AI Manager, never JTEC Party
    assert.ok(panelSrc.includes("key: 'jtec_main'"));
    assert.ok(panelSrc.includes('...CLOUD_CATEGORIES.map'));
    assert.equal(panelSrc.includes("key: 'jtec_party'"), false);
    assert.ok(panelSrc.includes('loadAllCatalogSongsPaginated'));
    assert.ok(panelSrc.includes("setArtworkView('library')") || panelSrc.includes("artworkView === 'library'"));
    assert.equal(panelSrc.includes('forceSingleOverwrite'), false, 'Regeneration must not be blocked behind hidden checkbox');

    // ArtworkLibraryBrowser shows required labels, filters, search, pagination, and honest audio fallback
    assert.ok(libSrc.includes('REAL COVER'));
    assert.ok(libSrc.includes('FALLBACK'));
    assert.ok(libSrc.includes('MISSING'));
    assert.ok(libSrc.includes('INVALID'));
    assert.ok(libSrc.includes('Regenerate Cover'));
    assert.ok(libSrc.includes('Generate Cover'));
    assert.ok(libSrc.includes('file_name'));
    assert.ok(libSrc.includes('Has Cover'));
    assert.ok(libSrc.includes('LIBRARY_PAGE_SIZE'));
    assert.ok(libSrc.includes('analyzeTrackAudioSample'));
  });
});
