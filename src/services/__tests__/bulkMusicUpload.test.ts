import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { SupabaseClient, User } from '@supabase/supabase-js';
import type { UploadOptions as TusUploadOptions, PreviousUpload as TusPreviousUpload } from 'tus-js-client';
import {
  resetAdminLoginThrottle,
  touchAdminActivity,
} from '../adminAuth';
import {
  SIGNED_STANDARD_UPLOAD_MAX_BYTES,
  SUPABASE_TUS_CHUNK_SIZE,
  SUPABASE_TUS_RETRY_DELAYS,
  buildUniqueStoragePath,
  deriveDirectStorageTusEndpoint,
  extractSupabaseProjectRef,
  isExpiredOrInvalidUploadSignatureError,
  shouldUseResumableUpload,
  verifySupabaseUploadProjectMatch,
} from '../musicAdminCore';
import { extractAudioMetadata } from '../id3Parser';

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

(globalThis as any).localStorage = mockLocalStorage;
(globalThis as any).sessionStorage = mockSessionStorage;
(globalThis as any).window = {
  localStorage: mockLocalStorage,
  sessionStorage: mockSessionStorage,
  addEventListener: () => {},
  removeEventListener: () => {},
};
if (typeof (globalThis as any).navigator === 'undefined') {
  (globalThis as any).navigator = { userAgent: 'Mozilla/5.0 Chrome/130.0 Linux', onLine: true };
}

const { SupabaseService } = await import('../supabase');
const {
  MusicAdminError,
  computeStableFileHash,
  listProjectSongsAdmin,
  uploadSongAdmin,
  replaceSongAudioAdmin,
  replaceSongCoverAdmin,
} = await import('../musicAdminApi');
const {
  createInitialBulkQueueItems,
  analyzeBulkUploadItems,
  runBulkUploadBatch,
} = await import('../bulkUploadManager');

function makeOwnerUser(): User {
  return {
    id: 'owner-uuid-1',
    aud: 'authenticated',
    created_at: '2026-01-01T00:00:00Z',
    email: 'fatormajohn999@gmail.com',
    email_confirmed_at: '2026-01-01T00:00:00Z',
    is_anonymous: false,
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: {},
  };
}

function buildId3v23Tag(frames: Array<{ id: string; text?: string; apicMime?: string; apicBytes?: Uint8Array }>): Uint8Array {
  const encodedFrames: Uint8Array[] = [];
  for (const frame of frames) {
    let payload: Uint8Array;
    if (frame.id === 'APIC') {
      const mimeBytes = new TextEncoder().encode(frame.apicMime || 'image/jpeg');
      const imgBytes = frame.apicBytes || new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
      payload = new Uint8Array(1 + mimeBytes.length + 1 + 1 + 1 + imgBytes.length);
      let p = 0;
      payload[p++] = 0; // ISO-8859-1
      payload.set(mimeBytes, p);
      p += mimeBytes.length;
      payload[p++] = 0; // mime terminator
      payload[p++] = 3; // front cover
      payload[p++] = 0; // empty description terminator
      payload.set(imgBytes, p);
    } else {
      const txtBytes = new TextEncoder().encode(frame.text || '');
      payload = new Uint8Array(1 + txtBytes.length);
      payload[0] = 3; // UTF-8
      payload.set(txtBytes, 1);
    }

    const out = new Uint8Array(10 + payload.length);
    for (let i = 0; i < 4; i++) out[i] = frame.id.charCodeAt(i);
    const sz = payload.length;
    out[4] = (sz >>> 24) & 0xff;
    out[5] = (sz >>> 16) & 0xff;
    out[6] = (sz >>> 8) & 0xff;
    out[7] = sz & 0xff;
    out.set(payload, 10);
    encodedFrames.push(out);
  }

  const totalBodySize = encodedFrames.reduce((sum, f) => sum + f.length, 0);
  const full = new Uint8Array(10 + totalBodySize + 32);
  full[0] = 0x49; // I
  full[1] = 0x44; // D
  full[2] = 0x33; // 3
  full[3] = 3; // v2.3
  full[4] = 0;
  full[5] = 0;
  full[6] = (totalBodySize >> 21) & 0x7f;
  full[7] = (totalBodySize >> 14) & 0x7f;
  full[8] = (totalBodySize >> 7) & 0x7f;
  full[9] = totalBodySize & 0x7f;

  let offset = 10;
  for (const frameBytes of encodedFrames) {
    full.set(frameBytes, offset);
    offset += frameBytes.length;
  }
  return full;
}

function makeMockAdminAndStorageClient(opts: {
  existingRowsByPath?: Record<string, any>;
  existingRowsByHash?: Record<string, any>;
  failCoverUpload?: boolean;
  failDbInsert?: boolean;
  onStorageRemove?: (bucket: string, paths: string[]) => void;
  onDbInsert?: (payload: Record<string, any>) => void;
} = {}) {
  const owner = makeOwnerUser();
  const auditCalls: string[] = [];

  const client = {
    auditCalls,
    auth: {
      getSession: async () => ({
        data: {
          session: {
            access_token: 'owner-aal2-jwt',
            refresh_token: 'refresh-tok',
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
      auditCalls.push(fn);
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
    from: (_table: string) => ({
      select: () => ({
        eq: (col: string, val: string) => ({
          limit: () => ({
            maybeSingle: async () => {
              if ((col === 'file_path' || col === 'storage_path') && opts.existingRowsByPath?.[val]) {
                return { data: opts.existingRowsByPath[val], error: null };
              }
              if (col === 'file_hash' && opts.existingRowsByHash?.[val]) {
                return { data: opts.existingRowsByHash[val], error: null };
              }
              return { data: null, error: null };
            },
          }),
        }),
      }),
      insert: (payload: Record<string, any>) => {
        opts.onDbInsert?.(payload);
        const result = opts.failDbInsert
          ? { data: null, error: { message: 'violates constraint' } }
          : { data: { id: 'inserted-row-1', ...payload }, error: null };
        return {
          error: result.error,
          select: () => ({
            maybeSingle: async () => result,
          }),
        };
      },
    }),
    storage: {
      from: (bucket: string) => ({
        upload: async () => {
          if (bucket === 'artwork' && opts.failCoverUpload) {
            return { data: null, error: { message: 'artwork bucket write denied' } };
          }
          return { data: { path: 'ok' }, error: null };
        },
        uploadToSignedUrl: async () => {
          if (bucket === 'artwork' && opts.failCoverUpload) {
            return { data: null, error: { message: 'signed cover upload failed' } };
          }
          return { data: { path: 'ok' }, error: null };
        },
        remove: async (paths: string[]) => {
          opts.onStorageRemove?.(bucket, paths);
          return { data: [], error: null };
        },
        getPublicUrl: (p: string) => ({
          data: { publicUrl: `https://jtec_main-test.supabase.co/storage/v1/object/public/${bucket}/${p}` },
        }),
      }),
    },
  };

  return client as unknown as SupabaseClient;
}

describe('Bulk Music Upload, 6 MB TUS Protocol, Orphan Cleanup & Duplicate Prevention', () => {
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
      url: `https://${cat}-ref.supabase.co`,
      anonKey: `${cat}-anon-key`,
      bucket: 'music',
      tableName: 'songs',
      isConfigured: true,
    });
  });

  afterEach(() => {
    SupabaseService.getCategoryConfig = originalGetCategoryConfig;
    SupabaseService.getClientForCategory = originalGetClientForCategory;
  });

  test('1. Direct TUS endpoint conversion, 6 MB chunk size, unique storage paths, and resumeFromPreviousUpload', async () => {
    assert.equal(SUPABASE_TUS_CHUNK_SIZE, 6 * 1024 * 1024);
    assert.deepEqual([...SUPABASE_TUS_RETRY_DELAYS], [0, 3000, 5000, 10000, 20000]);
    assert.equal(
      deriveDirectStorageTusEndpoint('https://abcdef123.supabase.co'),
      'https://abcdef123.storage.supabase.co/storage/v1/upload/resumable'
    );
    assert.equal(
      deriveDirectStorageTusEndpoint('https://custom.audio.example.com'),
      'https://custom.audio.example.com/storage/v1/upload/resumable'
    );

    const p1 = buildUniqueStoragePath('tracks', 'Same Track?.mp3');
    const p2 = buildUniqueStoragePath('tracks', 'Same Track?.mp3');
    assert.ok(p1.startsWith('tracks/'));
    assert.ok(p1.endsWith('_Same_Track_.mp3'));
    assert.notEqual(p1, p2, 'Unique storage paths must never collide for identical filenames');

    const adminClient = makeMockAdminAndStorageClient();
    const publicClient = makeMockAdminAndStorageClient();
    SupabaseService.getClientForCategory = () => publicClient;

    let capturedTusOptions: TusUploadOptions | null = null;
    let resumedPreviousUpload: TusPreviousUpload | null = null;
    const fakePrev: TusPreviousUpload = {
      size: 1024,
      metadata: { objectName: 'tracks/test.mp3' },
      creationTime: '2026-01-01T00:00:00Z',
      urlStorageKey: 'tus::test::key',
      uploadUrl: 'https://nasheed-ref.storage.supabase.co/storage/v1/upload/resumable/test',
      parallelUploadUrls: null,
    };

    assert.equal(SIGNED_STANDARD_UPLOAD_MAX_BYTES, 6 * 1024 * 1024);
    assert.equal(shouldUseResumableUpload(3 * 1024 * 1024), false);
    assert.equal(shouldUseResumableUpload(6 * 1024 * 1024), false);
    assert.equal(shouldUseResumableUpload(6 * 1024 * 1024 + 1), true);
    assert.equal(isExpiredOrInvalidUploadSignatureError('Invalid or expired signature token'), true);
    assert.equal(isExpiredOrInvalidUploadSignatureError('Network connection reset'), false);

    // >6 MB file MUST use TUS resumable upload
    const audioFile = new File([new Uint8Array(7 * 1024 * 1024)], 'nasheed_track.mp3', { type: 'audio/mpeg' });

    const edgeActions: string[] = [];
    const result = await uploadSongAdmin(
      adminClient,
      'nasheed',
      {
        audioFile,
        coverFile: null,
        previewCoverDataUrl: 'data:image/svg+xml;utf8,%3Csvg%3E%3C/svg%3E',
        title: 'Peaceful Breeze',
        artist: 'Vocalist A',
        album: 'Reflections',
        genre: 'Nasheed',
        duration: 145,
      },
      undefined,
      {
        fetchImpl: async (_input, init) => {
          const body = JSON.parse(String(init?.body || '{}'));
          edgeActions.push(body.action);
          if (body.action === 'create-upload-url') {
            assert.equal(body.upsert, true);
            return new Response(
              JSON.stringify({
                ok: true,
                signedUrl: 'https://nasheed-ref.supabase.co/signed',
                token: 'signed-upload-token-xyz',
                path: body.path,
                bucket: 'music',
                publicUrl: `https://nasheed-ref.supabase.co/storage/v1/object/public/music/${body.path}`,
                tusEndpoint: 'https://nasheed-ref.storage.supabase.co/storage/v1/upload/resumable',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (body.action === 'insert-song') {
            return new Response(
              JSON.stringify({
                ok: true,
                row: {
                  id: 'song-99',
                  title: body.song.title,
                  artist: body.song.artist,
                  album: body.song.album,
                  genre: body.song.genre,
                  file_path: body.song.file_path,
                  audio_url: body.song.audio_url,
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(JSON.stringify({ error: 'unexpected' }), { status: 400 });
        },
        tusUploadFactory: (file, options) => {
          capturedTusOptions = options;
          return {
            findPreviousUploads: async () => [fakePrev],
            resumeFromPreviousUpload: (prev) => {
              resumedPreviousUpload = prev;
            },
            start: () => {
              options.onProgress?.(1024, (file as File).size);
              options.onProgress?.((file as File).size, (file as File).size);
              options.onSuccess?.({ lastResponse: {} as any });
            },
            abort: async () => {},
          };
        },
      }
    );

    assert.ok(result);
    assert.equal(result.title, 'Peaceful Breeze');
    assert.deepEqual(edgeActions, ['create-upload-url', 'insert-song']);
    assert.ok(capturedTusOptions);
    assert.equal(capturedTusOptions!.endpoint, 'https://nasheed-ref.storage.supabase.co/storage/v1/upload/resumable');
    assert.equal(capturedTusOptions!.chunkSize, 6 * 1024 * 1024);
    assert.equal((capturedTusOptions!.headers as Record<string, string>)['x-signature'], 'signed-upload-token-xyz');
    assert.equal((capturedTusOptions!.headers as Record<string, string>)['apikey'], 'nasheed-anon-key');
    assert.equal((capturedTusOptions!.headers as Record<string, string>)['x-upsert'], 'true');
    assert.equal(resumedPreviousUpload, fakePrev);
  });

  test('2. Multi-file metadata extraction reads ID3v2 TIT2/TPE1/TALB/TCON genre, APIC artwork, and procedural fallback independently per track', async () => {
    const taggedBytes = buildId3v23Tag([
      { id: 'TIT2', text: 'Desert Horizon' },
      { id: 'TPE1', text: 'Artist One' },
      { id: 'TALB', text: 'Midnight Album' },
      { id: 'TCON', text: '(17)' },
      { id: 'APIC', apicMime: 'image/png', apicBytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
    ]);
    const file1 = new File([taggedBytes.buffer as ArrayBuffer], 'raw_file_one.mp3', { type: 'audio/mpeg' });
    const file2 = new File([new Uint8Array([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4])], 'Duo Artist - Calm Night.mp3', {
      type: 'audio/mpeg',
    });

    const meta1 = await extractAudioMetadata(file1);
    assert.equal(meta1.title, 'Desert Horizon');
    assert.equal(meta1.artist, 'Artist One');
    assert.equal(meta1.album, 'Midnight Album');
    assert.equal(meta1.genre, 'Rock');
    assert.ok(meta1.artworkBlob, 'APIC artwork blob must be extracted per file');

    const meta2 = await extractAudioMetadata(file2);
    assert.equal(meta2.title, 'Calm Night');
    assert.equal(meta2.artist, 'Duo Artist');
    assert.equal(meta2.genre, undefined);
    assert.ok(meta2.artworkUrl?.startsWith('data:image/svg+xml'), 'Missing APIC must fall back to procedural SVG cover');

    // Also test batch queue analyzer assigns distinct storagePaths & deterministic fileHashes
    const queue = createInitialBulkQueueItems([file1, file2], 'love_chill');
    const updates: Record<string, any> = {};
    await analyzeBulkUploadItems(queue, 'love_chill', (id, patch) => {
      updates[id] = { ...(updates[id] || {}), ...patch };
    });

    assert.equal(updates[queue[0].id].title, 'Desert Horizon');
    assert.equal(updates[queue[0].id].genre, 'Rock');
    assert.equal(updates[queue[1].id].title, 'Calm Night');
    assert.equal(updates[queue[1].id].genre, 'Chill'); // category default when ID3 genre absent
    assert.ok(updates[queue[0].id].fileHash?.startsWith('sha256_'));
    assert.notEqual(queue[0].storagePath, queue[1].storagePath);
    assert.notEqual(updates[queue[0].id].fileHash, updates[queue[1].id].fileHash);
  });

  test('3. Artwork upload failure propagates error AND cleans up orphaned audio object in both Edge Function and jtec_main direct fallback', async () => {
    const coverBlob = new File([new Uint8Array([1, 2, 3, 4])], 'cover.jpg', { type: 'image/jpeg' });
    const audioFile = new File([new Uint8Array([5, 6, 7, 8])], 'broken_art.mp3', { type: 'audio/mpeg' });

    // Edge Function mode (`love_chill`)
    const edgeCalls: Array<{ action: string; audioPath?: string }> = [];
    const failingCoverPublicClient = makeMockAdminAndStorageClient({ failCoverUpload: true });
    SupabaseService.getClientForCategory = () => failingCoverPublicClient;

    await assert.rejects(
      () =>
        uploadSongAdmin(
          makeMockAdminAndStorageClient(),
          'love_chill',
          {
            audioFile,
            coverFile: coverBlob,
            title: 'Broken Art Edge',
            artist: 'Artist',
            album: 'Single',
            genre: 'Chill',
            duration: 120,
          },
          undefined,
          {
            fetchImpl: async (_input, init) => {
              const body = JSON.parse(String(init?.body || '{}'));
              edgeCalls.push({ action: body.action, audioPath: body.audioPath });
              if (body.action === 'create-upload-url') {
                return new Response(
                  JSON.stringify({
                    ok: true,
                    signedUrl: 'https://love_chill-ref.supabase.co/signed',
                    token: 'tok',
                    path: body.path,
                    bucket: body.bucket === 'artwork' ? 'artwork' : 'music',
                    publicUrl: `https://love_chill-ref.supabase.co/storage/v1/object/public/${body.bucket}/${body.path}`,
                  }),
                  { status: 200, headers: { 'Content-Type': 'application/json' } }
                );
              }
              if (body.action === 'cleanup-upload') {
                return new Response(JSON.stringify({ ok: true }), {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                });
              }
              return new Response(JSON.stringify({ error: 'unexpected' }), { status: 400 });
            },
            tusUploadFactory: (_f, opts) => ({
              findPreviousUploads: async () => [],
              resumeFromPreviousUpload: () => {},
              start: () => opts.onSuccess?.({ lastResponse: {} as any }),
              abort: async () => {},
            }),
          }
        ),
      (err: any) => err instanceof MusicAdminError && err.message.includes('Cover artwork upload failed')
    );

    assert.equal(edgeCalls.some((c) => c.action === 'cleanup-upload' && c.audioPath?.startsWith('tracks/')), true);
    assert.equal(edgeCalls.some((c) => c.action === 'insert-song'), false, 'Must NEVER insert DB row if cover fails');

    // Direct `jtec_main` fallback mode
    const removed: Array<{ bucket: string; paths: string[] }> = [];
    const directClient = makeMockAdminAndStorageClient({
      failCoverUpload: true,
      onStorageRemove: (bucket, paths) => removed.push({ bucket, paths }),
    });

    await assert.rejects(
      () =>
        uploadSongAdmin(
          directClient,
          'jtec_main',
          {
            audioFile,
            coverFile: coverBlob,
            title: 'Broken Art Direct',
            artist: 'Artist',
            album: 'Single',
            genre: 'Super Bass',
            duration: 90,
            fixedAudioPath: 'tracks/orphan_audio.mp3',
          },
          undefined,
          {
            fetchImpl: async () => new Response('Not Found', { status: 404 }),
            tusUploadFactory: (_f, opts) => ({
              findPreviousUploads: async () => [],
              resumeFromPreviousUpload: () => {},
              start: () => opts.onSuccess?.({ lastResponse: {} as any }),
              abort: async () => {},
            }),
          }
        ),
      (err: any) => err instanceof MusicAdminError && err.message.includes('Cover artwork upload failed')
    );

    assert.deepEqual(removed, [{ bucket: 'music', paths: ['tracks/orphan_audio.mp3'] }]);
  });

  test('4. Database insertion failure propagates error AND cleans up orphaned audio + cover storage files', async () => {
    const coverBlob = new File([new Uint8Array([1, 2, 3, 4])], 'cover.jpg', { type: 'image/jpeg' });
    const audioFile = new File([new Uint8Array([5, 6, 7, 8])], 'db_fail.mp3', { type: 'audio/mpeg' });
    const removed: Array<{ bucket: string; paths: string[] }> = [];

    const directClient = makeMockAdminAndStorageClient({
      failDbInsert: true,
      onStorageRemove: (bucket, paths) => removed.push({ bucket, paths }),
    });

    await assert.rejects(
      () =>
        uploadSongAdmin(
          directClient,
          'jtec_main',
          {
            audioFile,
            coverFile: coverBlob,
            title: 'DB Fail Song',
            artist: 'Artist',
            album: 'Single',
            genre: 'Super Bass',
            duration: 180,
            fixedAudioPath: 'tracks/db_fail_audio.mp3',
            fixedCoverPath: 'covers/db_fail_cover.jpg',
          },
          undefined,
          {
            fetchImpl: async () => new Response('Not Found', { status: 404 }),
            tusUploadFactory: (_f, opts) => ({
              findPreviousUploads: async () => [],
              resumeFromPreviousUpload: () => {},
              start: () => opts.onSuccess?.({ lastResponse: {} as any }),
              abort: async () => {},
            }),
          }
        ),
      (err: any) => err instanceof MusicAdminError && err.message.includes('Database insert failed')
    );

    assert.deepEqual(removed, [
      { bucket: 'music', paths: ['tracks/db_fail_audio.mp3'] },
      { bucket: 'artwork', paths: ['covers/db_fail_cover.jpg'] },
    ]);
  });

  test('5. Multi-file sequential batch handles partial failure, cancellation, retry-failed-only, deduplication, and locked target project isolation', async () => {
    const files = [
      new File([new Uint8Array([1, 1, 1, 1])], 'track_one.mp3', { type: 'audio/mpeg' }),
      new File([new Uint8Array([2, 2, 2, 2])], 'track_two.mp3', { type: 'audio/mpeg' }),
      new File([new Uint8Array([3, 3, 3, 3])], 'track_three.mp3', { type: 'audio/mpeg' }),
    ];

    let items = createInitialBulkQueueItems(files, 'nasheed');
    const hash0 = await computeStableFileHash(files[0]);
    const hash1 = await computeStableFileHash(files[1]);
    const hash2 = await computeStableFileHash(files[2]);

    items = items.map((it, idx) => ({
      ...it,
      status: 'pending',
      fileHash: [hash0, hash1, hash2][idx],
    }));

    const applyUpdate = (id: string, patch: Record<string, any>) => {
      items = items.map((it) => (it.id === id ? { ...it, ...patch } : it));
    };

    const uploadHistory: Array<{ id: string; title: string; category: string; fixedPath?: string; hash?: string }> = [];
    const controller = new AbortController();

    // First batch: #1 succeeds, #2 fails with network error, #3 succeeds (continuing past failure!)
    const summary1 = await runBulkUploadBatch({
      adminClient: makeMockAdminAndStorageClient(),
      targetCategory: 'nasheed',
      items,
      signal: controller.signal,
      onItemUpdate: applyUpdate,
      uploadFn: async (_client, cat, params, _onProgress, _opts) => {
        uploadHistory.push({
          id: items.find((i) => i.title === params.title)?.id || '',
          title: params.title,
          category: cat,
          fixedPath: params.fixedAudioPath,
          hash: params.fileHash,
        });
        if (params.title === 'track two') {
          throw new MusicAdminError('request_failed', 'Transient network timeout');
        }
        return null;
      },
    });

    assert.equal(summary1.targetCategory, 'nasheed');
    assert.equal(summary1.succeeded, 2);
    assert.equal(summary1.failed, 1);
    assert.equal(items[0].status, 'completed');
    assert.equal(items[1].status, 'failed');
    assert.equal(items[2].status, 'completed');
    assert.equal(uploadHistory.every((u) => u.category === 'nasheed'), true);

    // Retry batch: must NEVER re-upload #1 or #3, and must reuse exact fixedAudioPath + fileHash for #2!
    const retryHistory: Array<{ title: string; fixedPath?: string; hash?: string }> = [];
    const retryController = new AbortController();
    const summaryRetry = await runBulkUploadBatch({
      adminClient: makeMockAdminAndStorageClient(),
      targetCategory: 'nasheed',
      items,
      signal: retryController.signal,
      onItemUpdate: applyUpdate,
      uploadFn: async (_client, _cat, params, _onProgress, opts) => {
        retryHistory.push({
          title: params.title,
          fixedPath: params.fixedAudioPath,
          hash: params.fileHash,
        });
        // Simulate server deduplication if track already persisted on interrupted request
        opts?.onDeduplicated?.({
          id: 'existing-song-2',
          title: params.title,
          artist: params.artist,
          album: params.album,
          genre: params.genre,
          duration: 100,
          file_name: params.audioFile.name,
          file_path: params.fixedAudioPath || '',
          file_size: params.audioFile.size,
          audio_url: 'https://nasheed-ref.supabase.co/storage/v1/object/public/music/track_two.mp3',
          cover_url: '',
          file_hash: params.fileHash || '',
          created_at: '2026-01-01T00:00:00Z',
        });
        return null;
      },
    });

    assert.equal(summaryRetry.skippedCompleted, 2);
    assert.equal(summaryRetry.totalTargeted, 1);
    assert.equal(summaryRetry.succeeded, 1);
    assert.equal(summaryRetry.deduplicated, 1);
    assert.equal(retryHistory.length, 1);
    assert.equal(retryHistory[0].title, 'track two');
    assert.equal(retryHistory[0].fixedPath, items[1].storagePath);
    assert.equal(retryHistory[0].hash, hash1);

    // Cancellation during an active upload aborts cleanly without terminating resumable state
    const cancelQueue = createInitialBulkQueueItems([files[0], files[1]], 'love_chill').map((it) => ({
      ...it,
      status: 'pending' as const,
    }));
    const cancelCtrl = new AbortController();
    const cancelUpdates: Record<string, any> = {};
    const summaryCancelled = await runBulkUploadBatch({
      adminClient: makeMockAdminAndStorageClient(),
      targetCategory: 'love_chill',
      items: cancelQueue,
      signal: cancelCtrl.signal,
      onItemUpdate: (id, patch) => {
        cancelUpdates[id] = { ...(cancelUpdates[id] || {}), ...patch };
      },
      uploadFn: async () => {
        cancelCtrl.abort();
        throw new MusicAdminError('cancelled', 'Upload cancelled by user.');
      },
    });

    assert.equal(summaryCancelled.cancelled, 2);
    assert.equal(summaryCancelled.succeeded, 0);
    assert.equal(cancelUpdates[cancelQueue[0].id].status, 'cancelled');
    assert.equal(cancelUpdates[cancelQueue[1].id].status, 'cancelled');
  });

  test('6. Duplicate DB prevention returns existing row cleanly without double-insert in direct fallback', async () => {
    const audioFile = new File([new Uint8Array([9, 8, 7, 6])], 'dup_song.mp3', { type: 'audio/mpeg' });
    const fileHash = await computeStableFileHash(audioFile);
    let insertCount = 0;

    const existingRow = {
      id: 'existing-song-123',
      title: 'Already Stored Track',
      artist: 'JTEC Artist',
      album: 'Album',
      genre: 'Super Bass',
      file_path: 'tracks/existing_path.mp3',
      audio_url: 'https://jtec_main-ref.supabase.co/storage/v1/object/public/music/tracks/existing_path.mp3',
      file_hash: fileHash,
    };

    const removed: Array<{ bucket: string; paths: string[] }> = [];
    const directClient = makeMockAdminAndStorageClient({
      existingRowsByHash: { [fileHash]: existingRow },
      onDbInsert: () => {
        insertCount += 1;
      },
      onStorageRemove: (bucket, paths) => removed.push({ bucket, paths }),
    });

    let deduplicatedTriggered = false;
    const returned = await uploadSongAdmin(
      directClient,
      'jtec_main',
      {
        audioFile,
        coverFile: null,
        title: 'Already Stored Track',
        artist: 'JTEC Artist',
        album: 'Album',
        genre: 'Super Bass',
        duration: 120,
        fixedAudioPath: 'tracks/retry_different_path.mp3',
        fileHash,
      },
      undefined,
      {
        fetchImpl: async () => new Response('Not Found', { status: 404 }),
        tusUploadFactory: (_f, opts) => ({
          findPreviousUploads: async () => [],
          resumeFromPreviousUpload: () => {},
          start: () => opts.onSuccess?.({ lastResponse: {} as any }),
          abort: async () => {},
        }),
        onDeduplicated: () => {
          deduplicatedTriggered = true;
        },
      }
    );

    assert.equal(insertCount, 0, 'Duplicate song must NOT trigger another DB insert');
    assert.equal(deduplicatedTriggered, true);
    assert.equal(returned?.id, 'existing-song-123');
    assert.deepEqual(removed, [{ bucket: 'music', paths: ['tracks/retry_different_path.mp3'] }]);
  });

  test('7. New deployment workflow, bulk manager, and config maintain zero leaked service-role secrets and zero JTEC Party coupling', () => {
    const filesToCheck = [
      'src/services/bulkUploadManager.ts',
      'src/services/musicAdminApi.ts',
      'src/services/musicAdminCore.ts',
      'src/components/developer/MusicManagerPanel.tsx',
      '.github/workflows/deploy-music-admin.yml',
      'supabase/config.toml',
    ];

    for (const rel of filesToCheck) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      assert.equal(/SERVICE_ROLE/i.test(content), false, `${rel} must never reference SERVICE_ROLE`);
      assert.equal(content.includes('dihyzyqhppmqtkheqpbs'), false, `${rel} must never reference JTEC Party project`);
    }

    const configToml = fs.readFileSync(path.resolve(process.cwd(), 'supabase/config.toml'), 'utf8');
    assert.ok(configToml.includes('[functions.music-admin]'));
    assert.ok(configToml.includes('verify_jwt = false'));
  });

  test('8. Love & Chill single upload, bulk upload, audio replacement, and cover upload verify matching JTEC Main project and preserve x-signature TUS auth', async () => {
    const makeRefJwt = (ref: string) => {
      const b64 = (obj: Record<string, unknown>) =>
        Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
      return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ role: 'anon', ref })}.sig`;
    };

    const mainRef = 'jtecmainref123';
    const otherRef = 'oldlovechill999';
    const mainUrl = `https://${mainRef}.supabase.co`;
    const mainTus = `https://${mainRef}.storage.supabase.co/storage/v1/upload/resumable`;
    const mainAnonKey = makeRefJwt(mainRef);
    const wrongAnonKey = makeRefJwt(otherRef);

    assert.equal(extractSupabaseProjectRef(mainUrl), mainRef);
    assert.equal(extractSupabaseProjectRef(mainTus), mainRef);
    assert.equal(extractSupabaseProjectRef('https://custom.audio.example.com'), null);

    // Matching URL + anonKey + ticket passes
    assert.equal(
      verifySupabaseUploadProjectMatch({
        configUrl: mainUrl,
        anonKey: mainAnonKey,
        tusEndpoint: mainTus,
        signedUrl: `${mainUrl}/storage/v1/object/upload/sign/music/tracks/a.mp3?token=t`,
        publicUrl: `${mainUrl}/storage/v1/object/public/music/tracks/a.mp3`,
      }).ok,
      true
    );

    // Mismatched anon key ref rejected
    assert.equal(
      verifySupabaseUploadProjectMatch({
        configUrl: mainUrl,
        anonKey: wrongAnonKey,
        tusEndpoint: mainTus,
      }).ok,
      false
    );

    // Mismatched signed upload endpoint ref rejected
    assert.equal(
      verifySupabaseUploadProjectMatch({
        configUrl: mainUrl,
        anonKey: mainAnonKey,
        tusEndpoint: `https://${otherRef}.storage.supabase.co/storage/v1/upload/resumable`,
      }).ok,
      false
    );

    // Point both jtec_main and love_chill to canonical JTEC Main
    SupabaseService.getCategoryConfig = () => ({
      url: mainUrl,
      anonKey: mainAnonKey,
      bucket: 'music',
      tableName: 'songs',
      isConfigured: true,
    });

    const publicClient = makeMockAdminAndStorageClient();
    SupabaseService.getClientForCategory = () => publicClient;
    const adminClient = makeMockAdminAndStorageClient();

    const capturedTusHeaders: Array<Record<string, string>> = [];
    const capturedEndpoints: string[] = [];

    const mockEdgeFetch = (ticketRef: string): typeof fetch => async (_input, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      const ticketUrl = `https://${ticketRef}.supabase.co`;
      if (body.action === 'create-upload-url') {
        return new Response(
          JSON.stringify({
            ok: true,
            signedUrl: `${ticketUrl}/storage/v1/object/upload/sign/${body.bucket}/${body.path}?token=sig-1`,
            token: 'sig-token-abc',
            path: body.path,
            bucket: body.bucket,
            publicUrl: `${ticketUrl}/storage/v1/object/public/${body.bucket}/${body.path}`,
            tusEndpoint: `https://${ticketRef}.storage.supabase.co/storage/v1/upload/resumable`,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (body.action === 'insert-song') {
        return new Response(
          JSON.stringify({ ok: true, row: { id: 'lc-new-1', ...body.song } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const tusFactory = (file: File | Blob, opts: TusUploadOptions) => {
      capturedEndpoints.push(String(opts.endpoint || ''));
      capturedTusHeaders.push({ ...(opts.headers as Record<string, string>) });
      return {
        findPreviousUploads: async () => [],
        resumeFromPreviousUpload: () => {},
        start: () => {
          opts.onProgress?.((file as File).size, (file as File).size);
          opts.onSuccess?.({ lastResponse: {} as any });
        },
        abort: async () => {},
      };
    };

    const audioFile = new File([new Uint8Array(7 * 1024 * 1024)], 'velvet.mp3', { type: 'audio/mpeg' });
    const coverFile = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'cover.jpg', { type: 'image/jpeg' });

    // Single Love & Chill upload (audio + cover) uses JTEC Main URL, anonKey, and x-signature (no Bearer)
    await uploadSongAdmin(
      adminClient,
      'love_chill',
      {
        audioFile,
        coverFile,
        title: 'Velvet Evening',
        artist: 'Luna',
        album: 'Chill',
        genre: 'Chill',
        duration: 180,
      },
      undefined,
      { fetchImpl: mockEdgeFetch(mainRef), tusUploadFactory: tusFactory }
    );

    // Replace audio on Love & Chill uses matching JTEC Main project & x-signature
    await replaceSongAudioAdmin(
      adminClient,
      'love_chill',
      {
        id: 'lc-new-1',
        title: 'Velvet Evening',
        artist: 'Luna',
        album: 'Chill',
        genre: 'Chill',
        duration: 180,
        file_name: 'velvet.mp3',
        file_path: 'tracks/old.mp3',
        file_size: 1024,
        audio_url: `${mainUrl}/storage/v1/object/public/music/tracks/old.mp3`,
        cover_url: '',
        file_hash: 'hash_1',
        created_at: '2026-01-01T00:00:00Z',
      },
      audioFile,
      180,
      { fetchImpl: mockEdgeFetch(mainRef), tusUploadFactory: tusFactory }
    );

    // Replace cover on Love & Chill uses matching JTEC Main project
    const tinyJpegDataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    await replaceSongCoverAdmin(
      adminClient,
      'love_chill',
      {
        id: 'lc-new-1',
        title: 'Velvet Evening',
        artist: 'Luna',
        album: 'Chill',
        genre: 'Chill',
        duration: 180,
        file_name: 'velvet.mp3',
        file_path: 'tracks/old.mp3',
        file_size: 1024,
        audio_url: `${mainUrl}/storage/v1/object/public/music/tracks/old.mp3`,
        cover_url: '',
        file_hash: 'hash_1',
        created_at: '2026-01-01T00:00:00Z',
      },
      tinyJpegDataUrl,
      { fetchImpl: mockEdgeFetch(mainRef) }
    );

    assert.equal(capturedEndpoints.length, 2);
    for (const ep of capturedEndpoints) {
      assert.equal(ep, mainTus);
    }
    for (const hdrs of capturedTusHeaders) {
      assert.equal(hdrs['apikey'], mainAnonKey);
      assert.equal(hdrs['x-signature'], 'sig-token-abc');
      assert.equal(hdrs['authorization'], undefined, 'Signed TUS upload must keep x-signature and not add Bearer authorization');
    }

    // Mismatched Edge Function signed ticket is blocked before TUS start
    await assert.rejects(
      () =>
        uploadSongAdmin(
          adminClient,
          'love_chill',
          {
            audioFile,
            coverFile: null,
            title: 'Mismatched Track',
            artist: 'Luna',
            album: 'Chill',
            genre: 'Chill',
            duration: 180,
          },
          undefined,
          { fetchImpl: mockEdgeFetch(otherRef), tusUploadFactory: tusFactory }
        ),
      (err: any) => err instanceof MusicAdminError && /mismatch/i.test(err.message)
    );
    assert.equal(capturedEndpoints.length, 2, 'Mismatched ticket must never initiate a TUS upload');
  });

  test('9. 3 MB file uses signed standard upload (zero Bearer), expired signature requests one fresh ticket, and failed insert cleans up orphan without duplicate row', async () => {
    const mainRef = 'jtecmainref999';
    const mainUrl = `https://${mainRef}.supabase.co`;
    const makeRefJwt = (ref: string) => {
      const b64 = (obj: Record<string, unknown>) =>
        Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
      return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ role: 'anon', ref })}.sig`;
    };
    const mainAnonKey = makeRefJwt(mainRef);
    SupabaseService.getCategoryConfig = () => ({
      url: mainUrl,
      anonKey: mainAnonKey,
      bucket: 'music',
      tableName: 'songs',
      isConfigured: true,
    });

    let signedUploadAttempts = 0;
    let tusInvocations = 0;
    const uploadedPaths: string[] = [];
    const cleanedPaths: string[] = [];
    const insertedRows: Array<Record<string, any>> = [];
    let failFirstInsert = true;

    const anonStorageClient = {
      storage: {
        from: (bucket: string) => ({
          uploadToSignedUrl: async (filePath: string, token: string, _file: File) => {
            signedUploadAttempts += 1;
            uploadedPaths.push(`${bucket}:${filePath}:${token}`);
            if (signedUploadAttempts === 1) {
              return { data: null, error: { message: 'Invalid JWT signature: token expired' } };
            }
            return { data: { path: filePath }, error: null };
          },
          getPublicUrl: (p: string) => ({
            data: { publicUrl: `${mainUrl}/storage/v1/object/public/${bucket}/${p}` },
          }),
        }),
      },
    } as unknown as SupabaseClient;

    SupabaseService.getClientForCategory = () => anonStorageClient;
    const adminClient = makeMockAdminAndStorageClient();

    let ticketSeq = 0;
    const edgeFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      if (body.action === 'create-upload-url') {
        ticketSeq += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            signedUrl: `${mainUrl}/storage/v1/object/upload/sign/${body.bucket}/${body.path}?token=tok-${ticketSeq}`,
            token: `tok-${ticketSeq}`,
            path: body.path,
            bucket: body.bucket,
            publicUrl: `${mainUrl}/storage/v1/object/public/${body.bucket}/${body.path}`,
            tusEndpoint: `https://${mainRef}.storage.supabase.co/storage/v1/upload/resumable`,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (body.action === 'cleanup-upload') {
        cleanedPaths.push(String(body.audioPath || ''));
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (body.action === 'insert-song') {
        if (failFirstInsert) {
          failFirstInsert = false;
          return new Response(JSON.stringify({ error: 'temporary database timeout' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        insertedRows.push(body.song);
        return new Response(
          JSON.stringify({ ok: true, row: { id: 'song-3mb-1', ...body.song } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const tusFactory = () => {
      tusInvocations += 1;
      throw new Error('3 MB file must NOT invoke TUS resumable upload');
    };

    const file3Mb = new File([new Uint8Array(3 * 1024 * 1024)], 'three_mb_song.mp3', { type: 'audio/mpeg' });

    // First attempt: signed upload attempt 1 fails with expired signature -> auto requests fresh ticket (tok-2) -> succeeds, then insert-song fails -> orphan cleanup runs
    await assert.rejects(
      () =>
        uploadSongAdmin(
          adminClient,
          'love_chill',
          {
            audioFile: file3Mb,
            coverFile: null,
            title: 'Three MB Track',
            artist: 'Artist',
            album: 'Single',
            genre: 'Chill',
            duration: 180,
            fixedAudioPath: 'tracks/fixed_3mb.mp3',
          },
          undefined,
          { fetchImpl: edgeFetch, tusUploadFactory: tusFactory }
        ),
      /temporary database timeout/i
    );

    assert.equal(tusInvocations, 0, '3 MB file must use signed standard upload, not TUS');
    assert.equal(signedUploadAttempts, 2, 'Expired signature must automatically retry once with a fresh ticket');
    assert.equal(ticketSeq, 2);
    assert.ok(uploadedPaths[0].endsWith(':tok-1'));
    assert.ok(uploadedPaths[1].endsWith(':tok-2'));
    assert.deepEqual(cleanedPaths, ['tracks/fixed_3mb.mp3']);
    assert.equal(insertedRows.length, 0);

    // Retry upload: succeeds with exactly one DB row
    const saved = await uploadSongAdmin(
      adminClient,
      'love_chill',
      {
        audioFile: file3Mb,
        coverFile: null,
        title: 'Three MB Track',
        artist: 'Artist',
        album: 'Single',
        genre: 'Chill',
        duration: 180,
        fixedAudioPath: 'tracks/fixed_3mb.mp3',
      },
      undefined,
      { fetchImpl: edgeFetch, tusUploadFactory: tusFactory }
    );
    assert.equal(saved?.id, 'song-3mb-1');
    assert.equal(insertedRows.length, 1);

    // Expired TUS signature retry requests fresh ticket and skips dead previous upload URL (forceFresh)
    const file7Mb = new File([new Uint8Array(7 * 1024 * 1024)], 'seven_mb_song.mp3', { type: 'audio/mpeg' });
    let tusAttempt = 0;
    let findPrevCalledCount = 0;
    let capturedTokens: string[] = [];
    const tusRetryFactory = (_f: File | Blob, opts: TusUploadOptions) => {
      tusAttempt += 1;
      capturedTokens.push(String((opts.headers as Record<string, string>)['x-signature'] || ''));
      return {
        findPreviousUploads: async () => {
          findPrevCalledCount += 1;
          return [];
        },
        resumeFromPreviousUpload: () => {},
        start: () => {
          if (tusAttempt === 1) {
            opts.onError?.(new Error('403 Invalid or expired signature'));
          } else {
            opts.onSuccess?.({ lastResponse: {} as any });
          }
        },
        abort: async () => {},
      };
    };

    await uploadSongAdmin(
      adminClient,
      'love_chill',
      {
        audioFile: file7Mb,
        coverFile: null,
        title: 'Seven MB Track',
        artist: 'Artist',
        album: 'Single',
        genre: 'Chill',
        duration: 240,
      },
      undefined,
      { fetchImpl: edgeFetch, tusUploadFactory: tusRetryFactory }
    );
    assert.equal(tusAttempt, 2, 'Expired TUS signature must retry once with fresh ticket');
    assert.equal(findPrevCalledCount, 1, 'Fresh TUS retry must NOT reuse dead previous upload URL');
    assert.notEqual(capturedTokens[0], capturedTokens[1]);
  });

  test('10. NASHEED catalog loading returns explicit missing-env diagnostic, rejects project mismatch, and normalizes server project URLs', async () => {
    const adminClient = makeMockAdminAndStorageClient();

    // Missing NASHEED frontend env vars -> explicit error naming exact env vars (never falls back to JTEC Main)
    SupabaseService.getCategoryConfig = (cat) => {
      if (cat === 'nasheed') {
        return {
          url: '',
          anonKey: '',
          bucket: 'music',
          tableName: 'songs',
          isConfigured: false,
        };
      }
      return {
        url: 'https://main-only.supabase.co',
        anonKey: 'main-anon',
        bucket: 'music',
        tableName: 'songs',
        isConfigured: true,
      };
    };

    await assert.rejects(
      () =>
        listProjectSongsAdmin(adminClient, 'nasheed', {
          fetchImpl: async () => new Response('Not Found', { status: 404 }),
        }),
      (err: any) =>
        err instanceof MusicAdminError &&
        err.code === 'project_unconfigured' &&
        err.message.includes('VITE_SUPABASE_NASHEED_URL') &&
        err.message.includes('VITE_SUPABASE_NASHEED_ANON_KEY')
    );

    // Server & frontend project mismatch is rejected cleanly
    SupabaseService.getCategoryConfig = () => ({
      url: 'https://nasheed-frontend-a.supabase.co',
      anonKey: 'ns-anon',
      bucket: 'music',
      tableName: 'songs',
      isConfigured: true,
    });

    await assert.rejects(
      () =>
        listProjectSongsAdmin(adminClient, 'nasheed', {
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                ok: true,
                rows: [],
                totalCount: 0,
                projectUrl: 'https://nasheed-server-b.supabase.co',
                musicBucket: 'music',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            ),
        }),
      (err: any) => err instanceof MusicAdminError && /mismatch/i.test(err.message)
    );

    // Matching NASHEED server project normalizes relative storage paths against NASHEED URL
    const listRes = await listProjectSongsAdmin(adminClient, 'nasheed', {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            ok: true,
            projectUrl: 'https://nasheed-frontend-a.supabase.co',
            musicBucket: 'music',
            artworkBucket: 'artwork',
            totalCount: 1,
            rows: [
              {
                id: 'ns-1',
                title: 'Serene Dawn',
                artist: 'Vocalist',
                file_path: 'tracks/serene.mp3',
                audio_url: '',
                cover_url: '',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        ),
    });
    assert.equal(listRes.songs.length, 1);
    assert.equal(
      listRes.songs[0].audio_url,
      'https://nasheed-frontend-a.supabase.co/storage/v1/object/public/music/tracks/serene.mp3'
    );
  });
});
