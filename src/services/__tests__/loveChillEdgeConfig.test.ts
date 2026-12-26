import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

interface MockDbState {
  songsByProjectUrl: Record<string, Array<Record<string, any>>>;
  artworkUploadsByProjectUrl: Record<string, Array<{ bucket: string; path: string; bytes: Uint8Array; contentType: string }>>;
  artworkJobs: Array<Record<string, any>>;
  artworkSettingsById: Record<string, Record<string, any>>;
  serverSecrets: Record<string, Record<string, any>>;
  ownerUser: { id: string; email: string };
}

function makeFakeJwt(sub: string): string {
  const b64url = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({
    sub,
    aal: 'aal2',
    amr: [{ method: 'totp' }],
    is_anonymous: false,
  })}.sig`;
}

function createMockSupabaseFactory(state: MockDbState) {
  const clientCalls: Array<{ url: string; key: string }> = [];

  function makeQueryBuilder(projectUrl: string, table: string) {
    let op: 'select' | 'insert' | 'update' | 'upsert' | 'delete' = 'select';
    let payload: any = null;
    const eqFilters: Array<[string, any]> = [];
    const inFilters: Array<[string, any[]]> = [];
    const lteFilters: Array<[string, any]> = [];
    let ilikeFilter: [string, string] | null = null;
    let orExpr: string | null = null;
    let limitCount: number | null = null;

    const getTableRows = (): Array<Record<string, any>> => {
      if (table === 'ai_artwork_jobs') return state.artworkJobs;
      if (table === 'ai_artwork_settings') return Object.values(state.artworkSettingsById);
      if (table === 'admin_server_secrets') return Object.values(state.serverSecrets);
      if (table === 'admin_users') {
        return [
          {
            user_id: state.ownerUser.id,
            email: state.ownerUser.email,
            role: 'owner',
            is_active: true,
          },
        ];
      }
      if (!state.songsByProjectUrl[projectUrl]) {
        state.songsByProjectUrl[projectUrl] = [];
      }
      return state.songsByProjectUrl[projectUrl];
    };

    const matchesRow = (row: Record<string, any>): boolean => {
      for (const [col, val] of eqFilters) {
        if (row[col] !== val) return false;
      }
      for (const [col, vals] of inFilters) {
        if (!vals.includes(row[col])) return false;
      }
      for (const [col, val] of lteFilters) {
        if (row[col] == null || String(row[col]) > String(val)) return false;
      }
      if (ilikeFilter) {
        const [col, pattern] = ilikeFilter;
        const needle = pattern.replace(/%/g, '').toLowerCase();
        if (!String(row[col] || '').toLowerCase().includes(needle)) return false;
      }
      if (orExpr && table === 'ai_artwork_jobs') {
        // Handles: status.eq.pending,and(status.eq.retry_wait,next_retry_at.is.null),and(status.eq.retry_wait,next_retry_at.lte.<iso>)
        const status = row.status;
        if (status !== 'pending' && status !== 'retry_wait') return false;
      }
      return true;
    };

    const exec = async (singleMode: 'many' | 'maybeSingle' = 'many') => {
      const rows = getTableRows();

      if (op === 'select') {
        let matched = rows.filter(matchesRow);
        if (typeof limitCount === 'number') matched = matched.slice(0, limitCount);
        if (singleMode === 'maybeSingle') {
          return { data: matched[0] || null, error: null, count: matched.length };
        }
        return { data: matched, error: null, count: matched.length };
      }

      if (op === 'insert') {
        const row = {
          id: payload.id || `job-${rows.length + 1}`,
          created_at: new Date().toISOString(),
          ...payload,
        };
        if (table === 'ai_artwork_jobs') {
          const dup = state.artworkJobs.find(
            (j) =>
              j.target_project === row.target_project &&
              j.song_id === row.song_id &&
              ['pending', 'analyzing', 'generating', 'saving', 'retry_wait'].includes(j.status)
          );
          if (dup) {
            return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
          }
          state.artworkJobs.push(row);
        } else {
          rows.push(row);
        }
        return { data: singleMode === 'maybeSingle' ? row : [row], error: null };
      }

      if (op === 'upsert') {
        if (table === 'ai_artwork_settings') {
          const rowId = String(payload.id || 'default');
          state.artworkSettingsById[rowId] = { ...(state.artworkSettingsById[rowId] || {}), ...payload };
          const saved = state.artworkSettingsById[rowId];
          return { data: singleMode === 'maybeSingle' ? saved : [saved], error: null };
        }
        if (table === 'admin_server_secrets') {
          state.serverSecrets[payload.key_name] = { ...(state.serverSecrets[payload.key_name] || {}), ...payload };
          return { data: payload, error: null };
        }
        return { data: payload, error: null };
      }

      if (op === 'update') {
        const matched = rows.filter(matchesRow);
        for (const r of matched) {
          Object.assign(r, payload);
        }
        return {
          data: singleMode === 'maybeSingle' ? matched[0] || null : matched,
          error: null,
        };
      }

      if (op === 'delete') {
        const remaining = rows.filter((r) => !matchesRow(r));
        if (table !== 'ai_artwork_jobs' && table !== 'ai_artwork_settings' && table !== 'admin_server_secrets') {
          state.songsByProjectUrl[projectUrl] = remaining;
        }
        return { data: null, error: null };
      }

      return { data: null, error: null };
    };

    const builder: any = {
      select: () => builder,
      insert: (data: any) => {
        op = 'insert';
        payload = data;
        return builder;
      },
      update: (data: any) => {
        op = 'update';
        payload = data;
        return builder;
      },
      upsert: (data: any) => {
        op = 'upsert';
        payload = data;
        return builder;
      },
      delete: () => {
        op = 'delete';
        return builder;
      },
      eq: (col: string, val: any) => {
        eqFilters.push([col, val]);
        return builder;
      },
      in: (col: string, vals: any[]) => {
        inFilters.push([col, vals]);
        return builder;
      },
      lte: (col: string, val: any) => {
        lteFilters.push([col, val]);
        return builder;
      },
      ilike: (col: string, pat: string) => {
        ilikeFilter = [col, pat];
        return builder;
      },
      or: (expr: string) => {
        orExpr = expr;
        return builder;
      },
      order: () => builder,
      limit: (n: number) => {
        limitCount = n;
        return builder;
      },
      range: async (from: number, to: number) => {
        const res = await exec('many');
        const sliced = Array.isArray(res.data) ? res.data.slice(from, to + 1) : [];
        return { data: sliced, error: null, count: res.count };
      },
      maybeSingle: () => exec('maybeSingle'),
      then: (resolve: any, reject: any) => exec('many').then(resolve, reject),
    };

    return builder;
  }

  const createClient = (url: string, key: string) => {
    clientCalls.push({ url, key });
    return {
      auth: {
        getUser: async () => ({
          data: {
            user: {
              id: state.ownerUser.id,
              email: state.ownerUser.email,
              email_confirmed_at: '2026-01-01T00:00:00Z',
              is_anonymous: false,
              app_metadata: { provider: 'email' },
            },
          },
          error: null,
        }),
        admin: {
          getUserById: async () => ({
            data: {
              user: {
                id: state.ownerUser.id,
                factors: [{ id: 'totp-1', factor_type: 'totp', status: 'verified' }],
              },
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
              is_active: true,
              role: 'owner',
              has_verified_mfa: true,
              current_aal: 'aal2',
            },
            error: null,
          };
        }
        return { data: null, error: null };
      },
      from: (table: string) => makeQueryBuilder(url, table),
      storage: {
        from: (bucket: string) => ({
          list: async () => {
            if (bucket === 'artwork') {
              const uploads = state.artworkUploadsByProjectUrl[url] || [];
              return {
                data: uploads.map((u) => ({ name: u.path, metadata: { size: u.bytes.length } })),
                error: null,
              };
            }
            const songs = state.songsByProjectUrl[url] || [];
            return {
              data: songs.map((s) => ({ name: s.file_path || `${s.id}.mp3`, metadata: { size: s.file_size || 1024 } })),
              error: null,
            };
          },
          upload: async (filePath: string, bytes: Uint8Array, opts: { contentType?: string }) => {
            if (!state.artworkUploadsByProjectUrl[url]) {
              state.artworkUploadsByProjectUrl[url] = [];
            }
            state.artworkUploadsByProjectUrl[url].push({
              bucket,
              path: filePath,
              bytes,
              contentType: opts?.contentType || 'image/png',
            });
            return { data: { path: filePath }, error: null };
          },
          getPublicUrl: (filePath: string) => ({
            data: { publicUrl: `${url}/storage/v1/object/public/${bucket}/${filePath}` },
          }),
          remove: async () => ({ data: [], error: null }),
        }),
      },
    };
  };

  return { createClient, clientCalls };
}

function loadMusicAdminEdgeRuntime(
  envMap: Record<string, string | undefined>,
  state: MockDbState,
  opts: {
    cloudflareRateLimit429?: boolean;
    cloudflareBase64Response?: Uint8Array;
    cloudflareRequests?: Array<{ url: string; body: Record<string, unknown> }>;
  } = {}
) {
  const srcPath = path.resolve(process.cwd(), 'supabase/functions/music-admin/index.ts');
  const rawTs = fs.readFileSync(srcPath, 'utf8');

  // Strip remote ESM imports so the exact Edge Function source compiles and runs in Node/Bun
  const withoutImports = rawTs
    .replace(/^import\s+\{[^}]*\}\s+from\s+'https:\/\/esm\.sh\/@supabase\/supabase-js[^']*';\s*$/m, '')
    .replace(/^import\s+\{[^}]*\}\s+from\s+'https:\/\/esm\.sh\/@google\/genai[^']*';\s*$/m, '');

  const transpiled = ts.transpileModule(withoutImports, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;

  let serveHandler: ((req: Request) => Promise<Response>) | null = null;
  const { createClient, clientCalls } = createMockSupabaseFactory(state);

  const validPng = new Uint8Array(1024);
  validPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);

  const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url.includes('api.cloudflare.com/client/v4/accounts/')) {
      if (opts.cloudflareRequests) {
        opts.cloudflareRequests.push({
          url,
          body: init?.body ? JSON.parse(String(init.body)) : {},
        });
      }
      if (opts.cloudflareRateLimit429) {
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 3021, message: 'Daily free Neurons allocation exceeded for cf-tok-secret-123456' }],
          }),
          { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '3600' } }
        );
      }
      if (opts.cloudflareBase64Response) {
        const b64 = Buffer.from(opts.cloudflareBase64Response).toString('base64');
        return new Response(JSON.stringify({ result: { image: b64 }, success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Ratelimit': '"default";r=48;t=60' },
        });
      }
      return new Response(validPng, {
        status: 200,
        headers: { 'Content-Type': 'image/png', 'Ratelimit': '"default";r=49;t=60' },
      });
    }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const mockDeno = {
    env: {
      get: (key: string) => envMap[key],
    },
    serve: (handler: (req: Request) => Promise<Response>) => {
      serveHandler = handler;
    },
  };

  class MockGoogleGenAI {}

  const exportsObj: Record<string, any> = {};
  const fn = new Function(
    'exports',
    'Deno',
    'createClient',
    'GoogleGenAI',
    'fetch',
    `${transpiled}
exports.__getMainServerAuthConfig = getMainServerAuthConfig;
exports.__getTargetProjectConfig = getTargetProjectConfig;`
  );
  fn(exportsObj, mockDeno, createClient, MockGoogleGenAI, mockFetch);

  if (!serveHandler) {
    throw new Error('music-admin/index.ts did not register Deno.serve handler');
  }

  return {
    handler: serveHandler,
    getMainServerAuthConfig: exportsObj.__getMainServerAuthConfig as () => { url: string; anonKey: string; adminKey: string },
    getTargetProjectConfig: exportsObj.__getTargetProjectConfig as (project: 'jtec_main' | 'nasheed' | 'love_chill' | 'afrobeat') => {
      key: string;
      label: string;
      url: string;
      adminKey: string;
      musicBucket: string;
      artworkBucket: string;
      tableName: string;
      isConfigured: boolean;
      hasUrl: boolean;
      hasAdminKey: boolean;
      missingEnvHints: string[];
    },
    clientCalls,
  };
}

async function invokeEdge(
  handler: (req: Request) => Promise<Response>,
  body: Record<string, unknown>,
  sub = 'owner-user-1'
) {
  const jwt = makeFakeJwt(sub);
  const req = new Request('https://main-jtec.supabase.co/functions/v1/music-admin', {
    method: 'POST',
    headers: {
      Origin: 'https://localhost',
      Authorization: `Bearer ${jwt}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const res = await handler(req);
  const json = await res.json();
  return { status: res.status, json };
}

function makeBaseState(mainUrl: string): MockDbState {
  return {
    ownerUser: { id: 'owner-user-1', email: 'fatormajohn999@gmail.com' },
    artworkSettingsById: { default: { id: 'default', auto_enabled: true } },
    artworkJobs: [],
    serverSecrets: {
      cloudflare_account_id: { key_name: 'cloudflare_account_id', secret_value: 'cf-acc-123456' },
      cloudflare_api_token: { key_name: 'cloudflare_api_token', secret_value: 'cf-tok-secret-123456' },
    },
    songsByProjectUrl: {
      [mainUrl]: [
        {
          id: 'lc-song-1',
          title: 'Midnight Velvet',
          artist: 'Luna Ray',
          album: 'Late Night',
          genre: 'R&B',
          file_name: 'midnight_velvet.mp3',
          file_path: 'tracks/midnight_velvet.mp3',
          file_size: 4096,
          cover_url: '',
          artwork_url: '',
        },
        {
          id: 'lc-song-2',
          title: 'Ocean Breeze',
          artist: 'Sora',
          album: 'Calm',
          genre: 'Chill',
          file_name: 'ocean_breeze.mp3',
          file_path: 'tracks/ocean_breeze.mp3',
          file_size: 5120,
          cover_url: `${mainUrl}/storage/v1/object/public/artwork/covers/existing.jpg`,
          artwork_url: `${mainUrl}/storage/v1/object/public/artwork/covers/existing.jpg`,
        },
      ],
      'https://nasheed-isolated.supabase.co': [
        {
          id: 'ns-song-1',
          title: 'Dawn Reflection',
          artist: 'Reciter',
          genre: 'Nasheed',
          file_path: 'tracks/dawn.mp3',
          file_size: 3000,
          cover_url: 'https://nasheed-isolated.supabase.co/storage/v1/object/public/artwork/covers/ns1.jpg',
        },
      ],
    },
    artworkUploadsByProjectUrl: {},
  };
}

describe('music-admin Edge Function — Love & Chill JTEC Main Ownership & Afrobeat Isolation', () => {
  test('1. Love & Chill resolves via getMainServerAuthConfig() without MUSIC_ADMIN_LOVE_CHILL_URL or MUSIC_ADMIN_LOVE_CHILL_KEY', () => {
    const mainUrl = 'https://jtec-main-backend.supabase.co';
    const state = makeBaseState(mainUrl);
    const runtime = loadMusicAdminEdgeRuntime(
      {
        MUSIC_ADMIN_MAIN_URL: `${mainUrl}/`,
        MUSIC_ADMIN_MAIN_ANON_KEY: 'main-anon-key',
        MUSIC_ADMIN_MAIN_KEY: 'main-service-role-key',
        MUSIC_ADMIN_NASHEED_URL: 'https://nasheed-isolated.supabase.co',
        MUSIC_ADMIN_NASHEED_KEY: 'nasheed-service-role-key',
        // Explicitly omit MUSIC_ADMIN_LOVE_CHILL_* and MUSIC_ADMIN_AFROBEAT_*
      },
      state
    );

    const mainCfg = runtime.getMainServerAuthConfig();
    const loveCfg = runtime.getTargetProjectConfig('love_chill');
    const nasheedCfg = runtime.getTargetProjectConfig('nasheed');
    const afrobeatCfg = runtime.getTargetProjectConfig('afrobeat');

    assert.equal(loveCfg.isConfigured, true);
    assert.equal(loveCfg.url, mainCfg.url);
    assert.equal(loveCfg.adminKey, mainCfg.adminKey);
    assert.equal(loveCfg.musicBucket, 'music');
    assert.equal(loveCfg.artworkBucket, 'artwork');
    assert.equal(loveCfg.tableName, 'songs');
    assert.deepEqual(loveCfg.missingEnvHints, []);

    assert.equal(nasheedCfg.isConfigured, true);
    assert.equal(nasheedCfg.url, 'https://nasheed-isolated.supabase.co');
    assert.equal(nasheedCfg.adminKey, 'nasheed-service-role-key');

    assert.equal(afrobeatCfg.isConfigured, false);
    assert.equal(afrobeatCfg.url, '');
    assert.equal(afrobeatCfg.adminKey, '');
    assert.deepEqual(afrobeatCfg.missingEnvHints, ['MUSIC_ADMIN_AFROBEAT_URL', 'MUSIC_ADMIN_AFROBEAT_KEY']);
  });

  test('2. Love & Chill also works with standard SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY and preserves custom table/bucket overrides', () => {
    const mainUrl = 'https://jtec-main-fallback.supabase.co';
    const state = makeBaseState(mainUrl);
    const runtime = loadMusicAdminEdgeRuntime(
      {
        SUPABASE_URL: mainUrl,
        SUPABASE_ANON_KEY: 'main-anon',
        SUPABASE_SERVICE_ROLE_KEY: 'main-sr-key',
        MUSIC_ADMIN_LOVE_CHILL_TABLE: 'love_songs',
        MUSIC_ADMIN_LOVE_CHILL_BUCKET: 'love_music',
        MUSIC_ADMIN_LOVE_CHILL_ARTWORK_BUCKET: 'love_artwork',
      },
      state
    );

    const loveCfg = runtime.getTargetProjectConfig('love_chill');
    const afrobeatCfg = runtime.getTargetProjectConfig('afrobeat');

    assert.equal(loveCfg.isConfigured, true);
    assert.equal(loveCfg.url, mainUrl);
    assert.equal(loveCfg.adminKey, 'main-sr-key');
    assert.equal(loveCfg.tableName, 'love_songs');
    assert.equal(loveCfg.musicBucket, 'love_music');
    assert.equal(loveCfg.artworkBucket, 'love_artwork');

    assert.equal(afrobeatCfg.isConfigured, false);
    assert.equal(afrobeatCfg.url, '');
  });

  test('3. End-to-end status, list-songs, storage-stats, scan-missing-covers, and artwork queue save covers to JTEC Main while keeping Afrobeat isolated', async () => {
    const mainUrl = 'https://jtec-main-live.supabase.co';
    const state = makeBaseState(mainUrl);
    const runtime = loadMusicAdminEdgeRuntime(
      {
        MUSIC_ADMIN_MAIN_URL: mainUrl,
        MUSIC_ADMIN_MAIN_ANON_KEY: 'main-anon',
        MUSIC_ADMIN_MAIN_KEY: 'main-service-role',
        MUSIC_ADMIN_NASHEED_URL: 'https://nasheed-isolated.supabase.co',
        MUSIC_ADMIN_NASHEED_KEY: 'nasheed-service-role',
      },
      state
    );

    // a) Status shows love_chill configured & reachable, afrobeat unconfigured & isolated
    const statusRes = await invokeEdge(runtime.handler, { action: 'status' });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.projects.love_chill.configured, true);
    assert.equal(statusRes.json.projects.love_chill.dbReachable, true);
    assert.equal(statusRes.json.projects.love_chill.musicBucketReady, true);
    assert.equal(statusRes.json.projects.love_chill.artworkBucketReady, true);
    assert.equal(statusRes.json.projects.love_chill.artworkBucket, 'artwork');
    assert.equal(statusRes.json.projects.love_chill.tableName, 'songs');
    assert.equal(statusRes.json.projects.afrobeat.configured, false);
    assert.equal(statusRes.json.projects.afrobeat.dbReachable, false);

    // b) list-songs works for love_chill and rejects unconfigured afrobeat with 503 PROJECT_NOT_CONFIGURED
    const listLoveRes = await invokeEdge(runtime.handler, { action: 'list-songs', targetProject: 'love_chill' });
    assert.equal(listLoveRes.status, 200);
    assert.equal(listLoveRes.json.rows.length, 2);

    const listAfroRes = await invokeEdge(runtime.handler, { action: 'list-songs', targetProject: 'afrobeat' });
    assert.equal(listAfroRes.status, 503);
    assert.equal(listAfroRes.json.code, 'PROJECT_NOT_CONFIGURED');

    // c) storage-stats measures love_chill on JTEC Main and leaves afrobeat unconfigured
    const statsRes = await invokeEdge(runtime.handler, { action: 'storage-stats' });
    assert.equal(statsRes.status, 200);
    assert.equal(statsRes.json.stats.love_chill.isConfigured, true);
    assert.equal(statsRes.json.stats.love_chill.musicFilesCount, 2);
    assert.equal(statsRes.json.stats.afrobeat.isConfigured, false);

    // d) scan-missing-covers scans Love & Chill on JTEC Main, queues only the track missing a cover, and skips unconfigured Afrobeat
    const scanRes = await invokeEdge(runtime.handler, { action: 'scan-missing-covers', targetProject: 'all' });
    assert.equal(scanRes.status, 200);
    assert.equal(scanRes.json.catalogs.love_chill.scanned, 2);
    assert.equal(scanRes.json.catalogs.love_chill.missingCover, 1);
    assert.equal(scanRes.json.catalogs.love_chill.queued, 1);
    assert.equal(scanRes.json.catalogs.afrobeat.scanned, 0);
    assert.match(String(scanRes.json.catalogs.afrobeat.error || ''), /AFROBEAT/);

    // e) process-artwork-queue generates artwork, uploads to JTEC Main 'artwork' bucket, and updates JTEC Main 'songs' table
    const procRes = await invokeEdge(runtime.handler, { action: 'process-artwork-queue', batchSize: 1 });
    assert.equal(procRes.status, 200);
    assert.equal(procRes.json.processed, 1);
    assert.equal(procRes.json.completed, 1);

    const uploads = state.artworkUploadsByProjectUrl[mainUrl] || [];
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].bucket, 'artwork');
    assert.ok(uploads[0].path.startsWith('covers/ai_lc-song-1_'));

    const updatedSong = state.songsByProjectUrl[mainUrl].find((s) => s.id === 'lc-song-1')!;
    const existingSong = state.songsByProjectUrl[mainUrl].find((s) => s.id === 'lc-song-2')!;
    assert.ok(updatedSong.cover_url.startsWith(`${mainUrl}/storage/v1/object/public/artwork/covers/ai_lc-song-1_`));
    assert.equal(updatedSong.artwork_url, updatedSong.cover_url);
    assert.equal(existingSong.cover_url, `${mainUrl}/storage/v1/object/public/artwork/covers/existing.jpg`);
  });

  test('4. Afrobeat uses only its own credentials once configured and never merges into JTEC Main', () => {
    const mainUrl = 'https://jtec-main-live.supabase.co';
    const afroUrl = 'https://afrobeat-dedicated.supabase.co';
    const state = makeBaseState(mainUrl);
    const runtime = loadMusicAdminEdgeRuntime(
      {
        MUSIC_ADMIN_MAIN_URL: mainUrl,
        MUSIC_ADMIN_MAIN_KEY: 'main-service-role',
        MUSIC_ADMIN_AFROBEAT_URL: afroUrl,
        MUSIC_ADMIN_AFROBEAT_KEY: 'afrobeat-service-role',
      },
      state
    );

    const loveCfg = runtime.getTargetProjectConfig('love_chill');
    const afroCfg = runtime.getTargetProjectConfig('afrobeat');

    assert.equal(loveCfg.url, mainUrl);
    assert.equal(loveCfg.adminKey, 'main-service-role');
    assert.equal(afroCfg.isConfigured, true);
    assert.equal(afroCfg.url, afroUrl);
    assert.equal(afroCfg.adminKey, 'afrobeat-service-role');
    assert.notEqual(afroCfg.url, loveCfg.url);
  });

  test('5. Cover protection, gallery review (reject/approve), daily stats, concurrency lock & sanitized quota-pause notifications', async () => {
    const mainUrl = 'https://jtec-main-live.supabase.co';
    const state = makeBaseState(mainUrl);
    const originalCover = `${mainUrl}/storage/v1/object/public/artwork/covers/existing.jpg`;
    const runtime = loadMusicAdminEdgeRuntime(
      {
        MUSIC_ADMIN_MAIN_URL: mainUrl,
        MUSIC_ADMIN_MAIN_KEY: 'main-service-role',
      },
      state
    );

    // a) Missing-cover song auto-applies & writes persistent notification to notifications_log without touching 'default' settings
    const enqMissing = await invokeEdge(runtime.handler, {
      action: 'enqueue-artwork-job',
      targetProject: 'love_chill',
      songId: 'lc-song-1',
    });
    assert.equal(enqMissing.status, 200);
    assert.equal(enqMissing.json.queued, true);

    const proc1 = await invokeEdge(runtime.handler, { action: 'process-artwork-queue', batchSize: 1 });
    assert.equal(proc1.status, 200);
    assert.equal(proc1.json.completed, 1);
    assert.equal(state.artworkSettingsById.default.auto_enabled, true);
    assert.ok(state.artworkSettingsById.notifications_log?.cloudflare_last_error, 'notifications_log row must exist separately');

    // b) Force-regenerating a song with a valid existing cover stages candidate as pending_review and DOES NOT overwrite existing cover
    const enqExisting = await invokeEdge(runtime.handler, {
      action: 'enqueue-artwork-job',
      targetProject: 'love_chill',
      songId: 'lc-song-2',
      forceRegenerate: true,
      characterHint: 'Itachi Uchiha',
    });
    assert.equal(enqExisting.status, 200);
    assert.equal(enqExisting.json.queued, true);
    const existingJobId = enqExisting.json.job.id;

    const proc2 = await invokeEdge(runtime.handler, { action: 'process-artwork-queue', batchSize: 1 });
    assert.equal(proc2.status, 200);
    assert.equal(proc2.json.completed, 1);

    const protectedSong = state.songsByProjectUrl[mainUrl].find((s) => s.id === 'lc-song-2')!;
    assert.equal(protectedSong.cover_url, originalCover, 'Valid existing cover MUST NOT be overwritten without explicit approval');

    // c) Gallery reports accurate stats (2 total, 1 pending review, 1 applied, 0 failed)
    const galleryRes = await invokeEdge(runtime.handler, { action: 'artwork-gallery' });
    assert.equal(galleryRes.status, 200);
    assert.equal(galleryRes.json.dailyStats.totalGenerated, 2);
    assert.equal(galleryRes.json.dailyStats.pendingReview, 1);
    assert.equal(galleryRes.json.dailyStats.applied, 1);
    assert.equal(galleryRes.json.dailyStats.failed, 0);
    assert.ok(galleryRes.json.unreadNotifications >= 2);

    // d) Reject leaves song cover untouched
    const rejectRes = await invokeEdge(runtime.handler, {
      action: 'artwork-review',
      jobId: existingJobId,
      decision: 'reject',
      note: 'Want a brighter mood',
    });
    assert.equal(rejectRes.status, 200);
    assert.equal(rejectRes.json.item.meta.reviewStatus, 'rejected');
    assert.equal(protectedSong.cover_url, originalCover);

    // e) Explicit approve updates song cover to generated URL
    const approveRes = await invokeEdge(runtime.handler, {
      action: 'artwork-review',
      jobId: existingJobId,
      decision: 'approve',
    });
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.json.item.meta.reviewStatus, 'approved');
    assert.equal(approveRes.json.item.meta.applied, true);
    assert.notEqual(protectedSong.cover_url, originalCover);
    assert.ok(protectedSong.cover_url.startsWith(`${mainUrl}/storage/v1/object/public/artwork/`));

    // f) Fresh active lock returns busy: true without running a second concurrent job
    state.artworkJobs.push({
      id: 'job-active-lock',
      target_project: 'love_chill',
      song_id: 'lc-song-1',
      status: 'generating',
      attempts: 1,
      max_attempts: 5,
      updated_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    });
    const busyRes = await invokeEdge(runtime.handler, { action: 'process-artwork-queue', batchSize: 1 });
    assert.equal(busyRes.status, 200);
    assert.equal(busyRes.json.busy, true);
    assert.equal(busyRes.json.processed, 0);

    // g) Quota 429 pauses queue safely, leaves job in retry_wait, and redacts Cloudflare token from notifications
    const quotaState = makeBaseState(mainUrl);
    const quotaRuntime = loadMusicAdminEdgeRuntime(
      {
        MUSIC_ADMIN_MAIN_URL: mainUrl,
        MUSIC_ADMIN_MAIN_KEY: 'main-service-role',
      },
      quotaState,
      { cloudflareRateLimit429: true }
    );
    await invokeEdge(quotaRuntime.handler, {
      action: 'enqueue-artwork-job',
      targetProject: 'love_chill',
      songId: 'lc-song-1',
    });
    const throttledRes = await invokeEdge(quotaRuntime.handler, { action: 'process-artwork-queue', batchSize: 1 });
    assert.equal(throttledRes.status, 200);
    assert.equal(throttledRes.json.throttled, true);
    assert.equal(throttledRes.json.retryWait, 1);

    const notifRaw = String(quotaState.artworkSettingsById.notifications_log?.cloudflare_last_error || '');
    assert.ok(notifRaw.includes('quota_paused'), 'Quota pause notification should be persisted');
    assert.equal(notifRaw.includes('cf-tok-secret-123456'), false, 'Cloudflare API token must never leak into notifications');
  });

  test('6. Edge Function scanner uses identical fallback rules, queues fallback icons, and preserves valid dual-field covers', async () => {
    const coreSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/services/artworkPipelineCore.ts'), 'utf8');
    const edgeSrc = fs.readFileSync(path.resolve(process.cwd(), 'supabase/functions/music-admin/index.ts'), 'utf8');

    const extractList = (src: string) => {
      const m = src.match(/KNOWN_FALLBACK_COVER_FILENAMES\s*=\s*\[([\s\S]*?)\]\s*as const;/);
      assert.ok(m, 'KNOWN_FALLBACK_COVER_FILENAMES constant must exist');
      return Array.from(m[1].matchAll(/'([^']+)'/g)).map((x) => x[1]);
    };
    assert.deepEqual(
      extractList(edgeSrc),
      extractList(coreSrc),
      'Edge Function KNOWN_FALLBACK_COVER_FILENAMES must match artworkPipelineCore.ts'
    );

    const extractPattern = (src: string) => {
      const m = src.match(/KNOWN_DEFAULT_COVER_PATH_PATTERN\s*=\s*(\/[^;\n]+\/[a-z]*);/);
      assert.ok(m, 'KNOWN_DEFAULT_COVER_PATH_PATTERN constant must exist');
      return m[1];
    };
    assert.equal(
      extractPattern(edgeSrc),
      extractPattern(coreSrc),
      'Edge Function KNOWN_DEFAULT_COVER_PATH_PATTERN must match artworkPipelineCore.ts'
    );

    const mainUrl = 'https://jtec-main-live.supabase.co';
    const state = makeBaseState(mainUrl);
    state.songsByProjectUrl[mainUrl] = [
      {
        id: 'lc-fallback-storage',
        title: 'Fallback In Storage',
        artist: 'Luna Ray',
        genre: 'Chill',
        file_name: 'fb.mp3',
        file_path: 'tracks/fb.mp3',
        file_size: 4096,
        artwork_url: `${mainUrl}/storage/v1/object/public/artwork/pwa-192x192.png?v=1`,
        cover_url: `${mainUrl}/storage/v1/object/public/artwork/pwa-192x192.png?v=1`,
      },
      {
        id: 'lc-dual-preserve',
        title: 'Genuine In Cover Url',
        artist: 'Sora',
        genre: 'R&B',
        file_name: 'dual.mp3',
        file_path: 'tracks/dual.mp3',
        file_size: 4096,
        artwork_url: './pwa-192x192.png',
        cover_url: `${mainUrl}/storage/v1/object/public/artwork/covers/genuine_album.jpg`,
      },
    ];

    const runtime = loadMusicAdminEdgeRuntime(
      {
        MUSIC_ADMIN_MAIN_URL: mainUrl,
        MUSIC_ADMIN_MAIN_KEY: 'main-service-role',
      },
      state
    );

    const scanRes = await invokeEdge(runtime.handler, {
      action: 'scan-missing-covers',
      targetProject: 'love_chill',
    });
    assert.equal(scanRes.status, 200);
    assert.equal(scanRes.json.catalogs.love_chill.scanned, 2);
    assert.equal(scanRes.json.catalogs.love_chill.missingCover, 1);
    assert.equal(scanRes.json.catalogs.love_chill.queued, 1);

    assert.equal(state.artworkJobs.length, 1);
    assert.equal(state.artworkJobs[0].song_id, 'lc-fallback-storage');
  });

  test('7. Artwork review returns notifications, gallery paginates past 500 rows, regeneration avoids prior song character, and enqueue stores analysis context', async () => {
    const mainUrl = 'https://jtec-main-live.supabase.co';
    const state = makeBaseState(mainUrl);
    const runtime = loadMusicAdminEdgeRuntime(
      {
        MUSIC_ADMIN_MAIN_URL: mainUrl,
        MUSIC_ADMIN_MAIN_KEY: 'main-service-role',
      },
      state
    );

    // a) Enqueue with explicit analysisSource & analysisSummary (for existing real-cover song)
    const enq1 = await invokeEdge(runtime.handler, {
      action: 'enqueue-artwork-job',
      targetProject: 'love_chill',
      songId: 'lc-song-2',
      forceRegenerate: true,
      analysisSource: 'metadata_plus_audio_sample',
      analysisSummary: 'Metadata + bounded audio sample (high energy, bright tone, dynamic dynamics (3.2s sample))',
    });
    assert.equal(enq1.status, 200);
    assert.equal(enq1.json.queued, true);
    assert.equal(enq1.json.job.meta.analysisSource, 'metadata_plus_audio_sample');

    const proc1 = await invokeEdge(runtime.handler, { action: 'process-artwork-queue', batchSize: 1 });
    assert.equal(proc1.status, 200);
    assert.equal(proc1.json.completed, 1);

    const job1 = state.artworkJobs[0];
    const firstMeta = JSON.parse(job1.prompt_summary);
    assert.equal(firstMeta.analysisSource, 'metadata_plus_audio_sample');
    const firstCharacter = firstMeta.character;
    assert.ok(firstCharacter);

    // b) Reject returns updated notifications & unreadNotifications immediately
    const rejectRes = await invokeEdge(runtime.handler, {
      action: 'artwork-review',
      jobId: job1.id,
      decision: 'reject',
      note: 'Try another character',
    });
    assert.equal(rejectRes.status, 200);
    assert.ok(Array.isArray(rejectRes.json.notifications));
    assert.ok(rejectRes.json.notifications.length >= 1);
    assert.equal(typeof rejectRes.json.unreadNotifications, 'number');

    // c) Second regeneration for same song with auto character avoids the first character
    const enq2 = await invokeEdge(runtime.handler, {
      action: 'enqueue-artwork-job',
      targetProject: 'love_chill',
      songId: 'lc-song-2',
      forceRegenerate: true,
    });
    assert.equal(enq2.status, 200);
    assert.equal(enq2.json.queued, true);
    const proc2 = await invokeEdge(runtime.handler, { action: 'process-artwork-queue', batchSize: 1 });
    assert.equal(proc2.status, 200);
    assert.equal(proc2.json.completed, 1);
    const job2Meta = JSON.parse(state.artworkJobs[1].prompt_summary);
    assert.notEqual(job2Meta.character, firstCharacter, 'Regeneration must vary character when previous job exists for same song');

    // d) Gallery paginates past 500 completed rows without truncating at 500
    for (let i = 0; i < 520; i++) {
      state.artworkJobs.push({
        id: `bulk-gal-${i}`,
        target_project: 'love_chill',
        song_id: `bulk-song-${i}`,
        song_title: `Bulk Track ${i}`,
        song_artist: 'Artist',
        status: 'completed',
        generated_cover_path: `covers/bulk_${i}.png`,
        generated_cover_url: `${mainUrl}/storage/v1/object/public/artwork/covers/bulk_${i}.png`,
        prompt_summary: JSON.stringify({
          v: 2,
          summary: 'Anime',
          character: 'Naruto Uzumaki',
          style: 'Naruto Shippuden-inspired anime',
          expression: '',
          pose: '',
          scene: '',
          prompt: '',
          reviewStatus: 'applied',
          applied: true,
          appliedAt: new Date().toISOString(),
          reviewedAt: null,
          reviewNote: null,
          previousCoverUrl: null,
          autoApplied: true,
        }),
        completed_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
    }

    const galRes = await invokeEdge(runtime.handler, { action: 'artwork-gallery', limit: 24, offset: 0 });
    assert.equal(galRes.status, 200);
    assert.equal(galRes.json.totalItems, 522);
    assert.equal(galRes.json.items.length, 24);
  });

  test('8. Cloudflare FLUX.1 Schnell sends only prompt and steps:4, decodes Base64 image accurately, uploads to Storage, and updates song + job records', async () => {
    const edgeSrc = fs.readFileSync(path.resolve(process.cwd(), 'supabase/functions/music-admin/index.ts'), 'utf8');
    assert.equal(/\bnum_steps\b/.test(edgeSrc), false, 'num_steps must be removed from music-admin Edge Function');
    assert.equal(/\bnumericSeed\b/.test(edgeSrc), false, 'numericSeed must be removed from music-admin Edge Function');
    assert.ok(edgeSrc.includes('const EDGE_FUNCTION_VERSION = \'2026-12-26-cf-flux-steps-v9\''));

    const expectedPng = new Uint8Array(1024);
    expectedPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    for (let i = 8; i < expectedPng.length; i++) {
      expectedPng[i] = (i * 37) % 256;
    }

    const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mainUrl = 'https://jtec-main-live.supabase.co';
    const state = makeBaseState(mainUrl);
    const runtime = loadMusicAdminEdgeRuntime(
      {
        MUSIC_ADMIN_MAIN_URL: mainUrl,
        MUSIC_ADMIN_MAIN_KEY: 'main-service-role',
      },
      state,
      {
        cloudflareBase64Response: expectedPng,
        cloudflareRequests: capturedRequests,
      }
    );

    // Enqueue song missing cover and run sequential processor (batchSize: 1)
    const enqRes = await invokeEdge(runtime.handler, {
      action: 'enqueue-artwork-job',
      targetProject: 'love_chill',
      songId: 'lc-song-1',
    });
    assert.equal(enqRes.status, 200);
    assert.equal(enqRes.json.queued, true);

    const procRes = await invokeEdge(runtime.handler, { action: 'process-artwork-queue', batchSize: 1 });
    assert.equal(procRes.status, 200);
    assert.equal(procRes.json.processed, 1);
    assert.equal(procRes.json.completed, 1);

    // 1. Cloudflare request contains ONLY prompt and steps: 4 (no num_steps, width, height, or seed)
    assert.equal(capturedRequests.length, 1);
    assert.ok(capturedRequests[0].url.endsWith('/ai/run/@cf/black-forest-labs/flux-1-schnell'));
    assert.deepEqual(Object.keys(capturedRequests[0].body).sort(), ['prompt', 'steps']);
    assert.equal(typeof capturedRequests[0].body.prompt, 'string');
    assert.ok(String(capturedRequests[0].body.prompt).includes('Naruto Shippuden-inspired'));
    assert.equal(capturedRequests[0].body.steps, 4);
    assert.equal('num_steps' in capturedRequests[0].body, false);
    assert.equal('width' in capturedRequests[0].body, false);
    assert.equal('height' in capturedRequests[0].body, false);
    assert.equal('seed' in capturedRequests[0].body, false);

    // 2. Returned Base64 PNG decoded byte-for-byte and uploaded to Supabase Storage artwork bucket
    const uploads = state.artworkUploadsByProjectUrl[mainUrl] || [];
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].bucket, 'artwork');
    assert.equal(uploads[0].contentType, 'image/png');
    assert.ok(uploads[0].path.startsWith('covers/ai_lc-song-1_'));
    assert.deepEqual(Array.from(uploads[0].bytes), Array.from(expectedPng));

    // 3. Song artwork URL updated to exact uploaded public URL
    const expectedPublicUrl = `${mainUrl}/storage/v1/object/public/artwork/${uploads[0].path}`;
    const updatedSong = state.songsByProjectUrl[mainUrl].find((s) => s.id === 'lc-song-1')!;
    assert.equal(updatedSong.cover_url, expectedPublicUrl);
    assert.equal(updatedSong.artwork_url, expectedPublicUrl);

    // 4. Artwork job completed with matching storage path, public URL, and applied review metadata
    const job = state.artworkJobs.find((j) => j.id === enqRes.json.job.id)!;
    assert.equal(job.status, 'completed');
    assert.equal(job.generated_cover_path, uploads[0].path);
    assert.equal(job.generated_cover_url, expectedPublicUrl);
    const meta = JSON.parse(job.prompt_summary);
    assert.equal(meta.reviewStatus, 'applied');
    assert.equal(meta.applied, true);
    assert.equal(meta.autoApplied, true);
  });

  test('9. End-to-end NASHEED catalog loading, retry_wait resumption via jobId, lastJob summaries, and failure notifications', async () => {
    const mainUrl = 'https://jtec-main-live.supabase.co';
    const nasheedUrl = 'https://nasheed-isolated.supabase.co';
    const state = makeBaseState(mainUrl);
    const runtime = loadMusicAdminEdgeRuntime(
      {
        MUSIC_ADMIN_MAIN_URL: mainUrl,
        MUSIC_ADMIN_MAIN_KEY: 'main-service-role',
        MUSIC_ADMIN_NASHEED_URL: nasheedUrl,
        MUSIC_ADMIN_NASHEED_KEY: 'nasheed-service-role',
      },
      state
    );

    // a) list-songs returns projectUrl & bucket metadata for NASHEED, LOVE & CHILL, and JTEC Main
    const nsList = await invokeEdge(runtime.handler, { action: 'list-songs', targetProject: 'nasheed' });
    assert.equal(nsList.status, 200);
    assert.equal(nsList.json.rows.length, 1);
    assert.equal(nsList.json.projectUrl, nasheedUrl);
    assert.equal(nsList.json.musicBucket, 'music');
    assert.equal(nsList.json.artworkBucket, 'artwork');

    const lcList = await invokeEdge(runtime.handler, { action: 'list-songs', targetProject: 'love_chill' });
    assert.equal(lcList.status, 200);
    assert.equal(lcList.json.projectUrl, mainUrl);

    const jmList = await invokeEdge(runtime.handler, { action: 'list-songs', targetProject: 'jtec_main' });
    assert.equal(jmList.status, 200);
    assert.equal(jmList.json.projectUrl, mainUrl);

    // b) JTEC Party is strictly rejected
    const partyRes = await invokeEdge(runtime.handler, { action: 'list-songs', targetProject: 'jtec_party' });
    assert.equal(partyRes.status, 403);

    // c) Missing NASHEED env vars return 503 PROJECT_NOT_CONFIGURED (never falls back to JTEC Main)
    const unconfRuntime = loadMusicAdminEdgeRuntime(
      {
        MUSIC_ADMIN_MAIN_URL: mainUrl,
        MUSIC_ADMIN_MAIN_KEY: 'main-service-role',
      },
      makeBaseState(mainUrl)
    );
    const nsUnconf = await invokeEdge(unconfRuntime.handler, { action: 'list-songs', targetProject: 'nasheed' });
    assert.equal(nsUnconf.status, 503);
    assert.equal(nsUnconf.json.code, 'PROJECT_NOT_CONFIGURED');
    assert.match(String(nsUnconf.json.error || ''), /NASHEED/i);

    // d) retry_wait job with future next_retry_at resumes immediately when jobId + forceRunRetryWait are passed
    state.artworkJobs.push({
      id: 'job-retry-now',
      target_project: 'love_chill',
      song_id: 'lc-song-1',
      song_title: 'Midnight Velvet',
      song_artist: 'Luna Ray',
      status: 'retry_wait',
      attempts: 1,
      max_attempts: 5,
      next_retry_at: new Date(Date.now() + 3600_000).toISOString(),
      error_message: 'Previous timeout',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    const procRetry = await invokeEdge(runtime.handler, {
      action: 'process-artwork-queue',
      batchSize: 1,
      targetProject: 'love_chill',
      jobId: 'job-retry-now',
      forceRunRetryWait: true,
    });
    assert.equal(procRetry.status, 200);
    assert.equal(procRetry.json.processed, 1);
    assert.equal(procRetry.json.completed, 1);
    assert.equal(procRetry.json.lastJob?.id, 'job-retry-now');
    assert.equal(procRetry.json.lastJob?.status, 'completed');
    assert.equal(procRetry.json.lastJob?.applied, true);
    assert.ok(procRetry.json.lastJob?.generated_cover_url?.startsWith(`${mainUrl}/storage/v1/object/public/artwork/`));

    // e) Regenerating song with real existing cover stages candidate and preserves original cover
    const originalCover = `${mainUrl}/storage/v1/object/public/artwork/covers/existing.jpg`;
    const enqStaged = await invokeEdge(runtime.handler, {
      action: 'enqueue-artwork-job',
      targetProject: 'love_chill',
      songId: 'lc-song-2',
      forceRegenerate: true,
    });
    assert.equal(enqStaged.status, 200);
    const procStaged = await invokeEdge(runtime.handler, {
      action: 'process-artwork-queue',
      batchSize: 1,
      targetProject: 'love_chill',
      jobId: enqStaged.json.job.id,
      forceRunRetryWait: true,
    });
    assert.equal(procStaged.status, 200);
    assert.equal(procStaged.json.lastJob?.status, 'completed');
    assert.equal(procStaged.json.lastJob?.staged_for_review, true);
    assert.equal(procStaged.json.lastJob?.applied, false);
    assert.equal(procStaged.json.lastJob?.review_status, 'pending_review');
    assert.equal(
      state.songsByProjectUrl[mainUrl].find((s) => s.id === 'lc-song-2')!.cover_url,
      originalCover
    );

    // f) Failure emits safe lastError + lastJob + failure notification when max_attempts reached
    const failState = makeBaseState(mainUrl);
    failState.songsByProjectUrl[mainUrl] = failState.songsByProjectUrl[mainUrl].filter((s) => s.id !== 'lc-song-1');
    failState.artworkJobs.push({
      id: 'job-will-fail',
      target_project: 'love_chill',
      song_id: 'missing-song-999',
      song_title: 'Missing Song',
      status: 'pending',
      attempts: 4,
      max_attempts: 5,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const procFail = await invokeEdge(
      loadMusicAdminEdgeRuntime(
        { MUSIC_ADMIN_MAIN_URL: mainUrl, MUSIC_ADMIN_MAIN_KEY: 'main-service-role' },
        failState
      ).handler,
      { action: 'process-artwork-queue', batchSize: 1, jobId: 'job-will-fail', forceRunRetryWait: true }
    );
    assert.equal(procFail.status, 200);
    assert.equal(procFail.json.failed, 1);
    assert.equal(procFail.json.lastJob?.status, 'failed');
    assert.ok(procFail.json.lastError);
    const failNotifs = String(failState.artworkSettingsById.notifications_log?.cloudflare_last_error || '');
    assert.ok(failNotifs.includes('failed'), 'Failure notification should be persisted');
  });
});
