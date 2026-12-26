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
        const status = row.status;
        if (orExpr.includes('status.eq.pending')) {
          if (status !== 'pending' && status !== 'retry_wait') return false;
          if (status === 'retry_wait') {
            const lteMatch = orExpr.match(/next_retry_at\.lte\.([^,)]+)/);
            if (row.next_retry_at && lteMatch && String(row.next_retry_at) > lteMatch[1]) {
              return false;
            }
          }
        } else if (orExpr.includes('next_retry_at.is.null')) {
          const lteMatch = orExpr.match(/next_retry_at\.lte\.([^,)]+)/);
          if (row.next_retry_at && lteMatch && String(row.next_retry_at) > lteMatch[1]) {
            return false;
          }
        }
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
            if ((state as any).__failStorageUpload) {
              return { data: null, error: { message: 'Simulated storage bucket outage' } };
            }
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
    cloudflareFail500?: boolean;
    cloudflareBase64Response?: Uint8Array;
    cloudflareRequests?: Array<{ url: string; body: Record<string, unknown> }>;
    forceDuplicateCloudflareImage?: boolean;
    failCharacterResearch?: boolean;
    researchRequests?: string[];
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

  const REFERENCE_FIXTURES: Record<string, { title: string; extract: string }> = {
    'Naruto Uzumaki': {
      title: 'Naruto Uzumaki',
      extract:
        '== Appearance ==\nNaruto Uzumaki is a teenage shinobi of Konohagakure with spiky golden-blonde hair, vivid blue eyes, and three distinctive whisker markings on each cheek. In Naruto Shippuden he wears an orange and black tracksuit jacket with the red Uzumaki spiral emblem on the back and a blue forehead protector headband.',
    },
    'Itachi Uchiha': {
      title: 'Itachi Uchiha',
      extract:
        '== Appearance ==\nItachi Uchiha is a slender Uchiha shinobi with youthful sharp facial features and prominent tear-trough lines under both eyes. He has long raven-black hair tied in a low ponytail framing his face, crimson Sharingan eyes with black tomoe, and wears a black Akatsuki cloak patterned with red clouds and a scratched Konoha forehead protector.',
    },
    'Minato Namikaze': {
      title: 'Minato Namikaze',
      extract:
        '== Appearance ==\nMinato Namikaze is a tall Konohagakure shinobi known as the Fourth Hokage with bright spiky yellow-blonde hair framing his jaw and sharp calm blue eyes. He wears a standard dark blue shinobi uniform beneath a green flak vest and a white high-collared Hokage haori cloak edged with red flames.',
    },
    'Sakura Haruno': {
      title: 'Sakura Haruno',
      extract:
        '== Appearance ==\nSakura Haruno is a kunoichi of Konohagakure with shoulder-length pastel pink hair, bright emerald-green eyes, and a determined youthful face. In Shippuden she wears a crimson sleeveless qipao tunic over black shorts, dark shinobi gloves, a red forehead protector headband worn like a hairband, and tall dark boots.',
    },
  };

  const mockFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);

    if (url.includes('naruto.fandom.com/api.php')) {
      if (opts.researchRequests) opts.researchRequests.push(url);
      if (opts.failCharacterResearch) {
        return new Response('Service Unavailable', { status: 503 });
      }
      const parsed = new URL(url);
      const requestedTitle = String(parsed.searchParams.get('titles') || '').trim();
      const fixture =
        REFERENCE_FIXTURES[requestedTitle] || {
          title: requestedTitle,
          extract: `== Appearance ==\n${requestedTitle} is a recognizable shinobi character from Naruto Shippuden of Konohagakure with sharp anime facial features, distinctive hair and eye colors, classic shinobi outfit, and forehead protector accessories.`,
        };
      return new Response(
        JSON.stringify({
          query: {
            pages: {
              '12345': {
                pageid: 12345,
                title: fixture.title,
                extract: fixture.extract,
              },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('en.wikipedia.org/api/rest_v1/page/summary/')) {
      if (opts.researchRequests) opts.researchRequests.push(url);
      if (opts.failCharacterResearch) {
        return new Response('Service Unavailable', { status: 503 });
      }
      const rawName = decodeURIComponent(url.split('/summary/')[1] || '').replace(/_/g, ' ');
      const fixture = REFERENCE_FIXTURES[rawName];
      const text = fixture
        ? fixture.extract.replace(/^== Appearance ==\s*/i, '')
        : `${rawName} is a ninja character appearing in the Naruto Shippuden manga and anime series, depicted with distinctive shinobi hair, eyes, and village attire.`;
      return new Response(
        JSON.stringify({
          title: rawName,
          extract: text,
          content_urls: {
            desktop: {
              page: `https://en.wikipedia.org/wiki/${encodeURIComponent(rawName.replace(/\s+/g, '_'))}`,
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('api.cloudflare.com/client/v4/accounts/')) {
      if (opts.cloudflareRequests) {
        opts.cloudflareRequests.push({
          url,
          body: init?.body ? JSON.parse(String(init.body)) : {},
        });
      }
      if (opts.cloudflareFail500) {
        return new Response(
          JSON.stringify({ success: false, errors: [{ message: 'Workers AI internal generation error' }] }),
          { status: 500, headers: { 'Content-Type': 'application/json' } }
        );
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
      if (opts.forceDuplicateCloudflareImage) {
        return new Response(validPng, {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Ratelimit': '"default";r=49;t=60' },
        });
      }
      // Derive unique deterministic PNG payload from request prompt so distinct prompts produce distinct images
      const reqBody = init?.body ? JSON.parse(String(init.body)) : {};
      const promptStr = String(reqBody?.prompt || '');
      const promptPng = new Uint8Array(1024);
      promptPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      let seedH = 2166136261;
      for (let i = 0; i < promptStr.length; i++) {
        seedH ^= promptStr.charCodeAt(i);
        seedH = Math.imul(seedH, 16777619);
      }
      for (let i = 8; i < promptPng.length; i++) {
        seedH ^= i;
        seedH = Math.imul(seedH, 16777619);
        promptPng[i] = (seedH >>> 24) & 0xff;
      }
      return new Response(promptPng, {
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

  test('10. Multi-batch full-queue drain processes all 12 jobs sequentially with accurate remainingPending, stale-lock recovery, and uncapped status stats past 500 rows', async () => {
    const mainUrl = 'https://jtec-main-live.supabase.co';
    const state = makeBaseState(mainUrl);
    state.artworkJobs = [];
    state.songsByProjectUrl[mainUrl] = [];

    // Seed 12 songs missing covers and 12 pending jobs (including 1 stale analyzing lock > 5 min old)
    for (let i = 1; i <= 12; i++) {
      state.songsByProjectUrl[mainUrl].push({
        id: `drain-song-${i}`,
        title: i % 2 === 0 ? `Midnight Rain ${i}` : `Sunrise Victory ${i}`,
        artist: `Artist ${i}`,
        genre: i % 2 === 0 ? 'R&B' : 'Afrobeat',
        cover_url: '',
        artwork_url: '',
        file_name: `drain_${i}.mp3`,
        audio_url: `${mainUrl}/storage/v1/object/public/music/tracks/drain_${i}.mp3`,
      });
      state.artworkJobs.push({
        id: `drain-job-${i}`,
        target_project: 'love_chill',
        song_id: `drain-song-${i}`,
        song_title: `Track ${i}`,
        song_artist: `Artist ${i}`,
        status: i === 1 ? 'analyzing' : 'pending',
        attempts: i === 1 ? 1 : 0,
        max_attempts: 5,
        next_retry_at: null,
        error_message: null,
        created_at: new Date(Date.now() - (20 - i) * 1000).toISOString(),
        updated_at:
          i === 1
            ? new Date(Date.now() - 10 * 60 * 1000).toISOString() // stale lock (>5 min)
            : new Date().toISOString(),
      });
    }

    // Add 1 future retry_wait job that must NOT inflate due count
    state.artworkJobs.push({
      id: 'future-retry-job',
      target_project: 'love_chill',
      song_id: 'drain-song-future',
      song_title: 'Future Retry',
      status: 'retry_wait',
      attempts: 1,
      max_attempts: 5,
      next_retry_at: new Date(Date.now() + 3600_000).toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    const runtime = loadMusicAdminEdgeRuntime(
      {
        MUSIC_ADMIN_MAIN_URL: mainUrl,
        MUSIC_ADMIN_MAIN_KEY: 'main-service-role',
      },
      state
    );

    const charactersUsed: string[] = [];
    let loops = 0;
    let lastRes: any = null;
    while (loops < 20) {
      loops += 1;
      const res = await invokeEdge(runtime.handler, {
        action: 'process-artwork-queue',
        batchSize: 1,
      });
      assert.equal(res.status, 200);
      lastRes = res.json;
      assert.equal(res.json.processed, 1);
      assert.equal(res.json.completed, 1);
      const job = state.artworkJobs.find((j) => j.id === res.json.lastJob?.id)!;
      const meta = JSON.parse(job.prompt_summary);
      if (meta.character) charactersUsed.push(meta.character);
      if (!res.json.hasMoreWork) break;
    }

    assert.equal(loops, 12, 'All 12 eligible jobs (11 pending + 1 stale recovered) must drain sequentially');
    assert.equal(lastRes.remainingPending, 0);
    assert.equal(lastRes.remainingDueRetryWait, 0);
    assert.equal(lastRes.hasMoreWork, false);

    // Consecutive jobs must never repeat the same character
    for (let i = 1; i < charactersUsed.length; i++) {
      assert.notEqual(
        charactersUsed[i],
        charactersUsed[i - 1],
        `Consecutive drain jobs ${i} and ${i + 1} repeated character ${charactersUsed[i]}`
      );
    }
    assert.ok(new Set(charactersUsed).size >= 6, `Expected strong variety across 12 jobs, got ${new Set(charactersUsed).size}`);

    // Confirm future retry_wait job was preserved untouched
    assert.equal(state.artworkJobs.find((j) => j.id === 'future-retry-job')?.status, 'retry_wait');

    // Verify artwork-queue-status paginates past 500 rows for dailyStats accurately
    const bulkState = makeBaseState(mainUrl);
    bulkState.artworkJobs = Array.from({ length: 560 }, (_, idx) => ({
      id: `stat-job-${idx + 1}`,
      target_project: 'love_chill',
      song_id: `stat-song-${idx + 1}`,
      status: 'completed',
      generated_cover_path: `covers/ai_stat_${idx + 1}.png`,
      generated_cover_url: `${mainUrl}/storage/v1/object/public/artwork/covers/ai_stat_${idx + 1}.png`,
      prompt_summary: 'Naruto Uzumaki · Sunrise Determination',
      completed_at: new Date().toISOString(),
      created_at: new Date(Date.now() - idx * 1000).toISOString(),
    }));
    const statusRes = await invokeEdge(
      loadMusicAdminEdgeRuntime(
        { MUSIC_ADMIN_MAIN_URL: mainUrl, MUSIC_ADMIN_MAIN_KEY: 'main-service-role' },
        bulkState
      ).handler,
      { action: 'artwork-queue-status', limit: 20, offset: 0 }
    );
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json.counts.completed, 560);
    assert.equal(statusRes.json.dailyStats.totalGenerated, 560, 'artwork-queue-status must NOT truncate stats at 500 rows');
  });

  test('11. Character research runs before FLUX for Naruto, Itachi, Minato, and Sakura with persistent caching, force refresh, failure gating, and full lifecycle states', async () => {
    const mainUrl = 'https://jtec-main-live.supabase.co';
    const state = makeBaseState(mainUrl);
    const researchRequests: string[] = [];
    const cfRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const runtime = loadMusicAdminEdgeRuntime(
      {
        MUSIC_ADMIN_MAIN_URL: mainUrl,
        MUSIC_ADMIN_MAIN_KEY: 'main-service-role',
      },
      state,
      {
        researchRequests,
        cloudflareRequests: cfRequests,
      }
    );

    const targets = [
      { name: 'Naruto Uzumaki', token: 'whisker' },
      { name: 'Itachi Uchiha', token: 'Sharingan' },
      { name: 'Minato Namikaze', token: 'Fourth Hokage' },
      { name: 'Sakura Haruno', token: 'pink hair' },
    ];

    // 1. Live lookup succeeds for all 4 requested characters with real source URLs & trust tiers
    for (const target of targets) {
      const res = await invokeEdge(runtime.handler, {
        action: 'research-artwork-character',
        character: target.name,
      });
      assert.equal(res.status, 200, `${target.name} research must succeed`);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.research.character, target.name);
      assert.equal(res.json.research.verified, true);
      assert.equal(res.json.research.cached, false);
      assert.equal(res.json.research.researchMethod, 'reference_web_lookup');
      assert.ok(res.json.research.sources.length >= 1);
      assert.ok(
        res.json.research.sources.some((s: any) => s.url.includes('naruto.fandom.com') && s.trustTier === 'database'),
        `${target.name} must cite Narutopedia database source`
      );
      assert.ok(
        String(res.json.visualDescription || '').toLowerCase().includes(target.token.toLowerCase()),
        `${target.name} description must contain authentic visual token "${target.token}"`
      );
    }

    const requestsAfterFirstPass = researchRequests.length;
    assert.ok(requestsAfterFirstPass >= 4);

    // 2. Second lookup hits persistent cache with zero extra outbound HTTP requests
    const cachedRes = await invokeEdge(runtime.handler, {
      action: 'research-artwork-character',
      character: 'Itachi Uchiha',
    });
    assert.equal(cachedRes.status, 200);
    assert.equal(cachedRes.json.research.cached, true);
    assert.equal(researchRequests.length, requestsAfterFirstPass, 'Cached research must not refetch external pages');

    // 3. forceRefresh bypasses cache and updates record
    const refreshRes = await invokeEdge(runtime.handler, {
      action: 'research-artwork-character',
      character: 'Itachi Uchiha',
      forceRefresh: true,
    });
    assert.equal(refreshRes.status, 200);
    assert.equal(refreshRes.json.research.cached, false);
    assert.ok(researchRequests.length > requestsAfterFirstPass, 'forceRefresh must fetch fresh reference data');

    // 4. artwork-research-cache lists persisted entries
    const cacheListRes = await invokeEdge(runtime.handler, { action: 'artwork-research-cache' });
    assert.equal(cacheListRes.status, 200);
    assert.equal(cacheListRes.json.entries.length, 4);

    // 5. Queue job uses verified cached research, separates researchSummary from prompt, and finishes COMPLETED
    const enqOk = await invokeEdge(runtime.handler, {
      action: 'enqueue-artwork-job',
      targetProject: 'love_chill',
      songId: 'lc-song-1',
      characterHint: 'Itachi Uchiha',
    });
    assert.equal(enqOk.status, 200);
    const procOk = await invokeEdge(runtime.handler, {
      action: 'process-artwork-queue',
      batchSize: 1,
      jobId: enqOk.json.job.id,
    });
    assert.equal(procOk.status, 200);
    assert.equal(procOk.json.completed, 1);
    assert.equal(procOk.json.lastJob?.research_status, 'COMPLETED');
    assert.equal(procOk.json.lastJob?.character, 'Itachi Uchiha');
    const doneJob = state.artworkJobs.find((j) => j.id === enqOk.json.job.id)!;
    const doneMeta = JSON.parse(doneJob.prompt_summary);
    assert.equal(doneMeta.researchStatus, 'COMPLETED');
    assert.equal(doneMeta.researchVerified, true);
    assert.equal(doneMeta.researchCached, true);
    assert.ok(doneMeta.researchSummary.includes('Sharingan'));
    assert.ok(doneMeta.researchSources.length >= 1);
    assert.notEqual(doneMeta.researchSummary, doneMeta.prompt, 'Research summary and final prompt must be separate');
    assert.ok(String(cfRequests[0].body.prompt).includes('Verified character appearance: Itachi Uchiha'));
    assert.deepEqual(Object.keys(cfRequests[0].body).sort(), ['prompt', 'steps']);

    // 6. Research failure returns 502 RESEARCH_FAILED and BLOCKS Cloudflare FLUX completely
    const failResearchState = makeBaseState(mainUrl);
    const blockedCfRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const failResearchRuntime = loadMusicAdminEdgeRuntime(
      { MUSIC_ADMIN_MAIN_URL: mainUrl, MUSIC_ADMIN_MAIN_KEY: 'main-service-role' },
      failResearchState,
      { failCharacterResearch: true, cloudflareRequests: blockedCfRequests }
    );
    const failDirect = await invokeEdge(failResearchRuntime.handler, {
      action: 'research-artwork-character',
      character: 'Naruto Uzumaki',
    });
    assert.equal(failDirect.status, 502);
    assert.equal(failDirect.json.code, 'RESEARCH_FAILED');

    const enqBlocked = await invokeEdge(failResearchRuntime.handler, {
      action: 'enqueue-artwork-job',
      targetProject: 'love_chill',
      songId: 'lc-song-1',
      characterHint: 'Naruto Uzumaki',
    });
    const procBlocked = await invokeEdge(failResearchRuntime.handler, {
      action: 'process-artwork-queue',
      batchSize: 1,
      jobId: enqBlocked.json.job.id,
    });
    assert.equal(procBlocked.status, 200);
    assert.equal(procBlocked.json.completed, 0);
    assert.equal(procBlocked.json.retryWait, 1);
    assert.equal(procBlocked.json.lastJob?.research_status, 'RESEARCH_FAILED');
    assert.equal(blockedCfRequests.length, 0, 'Cloudflare FLUX must NOT be called when character research fails');
    const blockedMeta = JSON.parse(
      failResearchState.artworkJobs.find((j) => j.id === enqBlocked.json.job.id)!.prompt_summary
    );
    assert.equal(blockedMeta.researchStatus, 'RESEARCH_FAILED');
    assert.equal(blockedMeta.researchVerified, false);
    assert.ok(blockedMeta.researchError);

    // 7. Generation failure sets GENERATION_FAILED
    const genFailState = makeBaseState(mainUrl);
    const genFailRuntime = loadMusicAdminEdgeRuntime(
      { MUSIC_ADMIN_MAIN_URL: mainUrl, MUSIC_ADMIN_MAIN_KEY: 'main-service-role' },
      genFailState,
      { cloudflareFail500: true }
    );
    const enqGenFail = await invokeEdge(genFailRuntime.handler, {
      action: 'enqueue-artwork-job',
      targetProject: 'love_chill',
      songId: 'lc-song-1',
      characterHint: 'Minato Namikaze',
    });
    const procGenFail = await invokeEdge(genFailRuntime.handler, {
      action: 'process-artwork-queue',
      batchSize: 1,
      jobId: enqGenFail.json.job.id,
    });
    assert.equal(procGenFail.status, 200);
    assert.equal(procGenFail.json.lastJob?.research_status, 'GENERATION_FAILED');

    // 8. Storage upload failure sets UPLOAD_FAILED
    const uploadFailState = makeBaseState(mainUrl);
    (uploadFailState as any).__failStorageUpload = true;
    const uploadFailRuntime = loadMusicAdminEdgeRuntime(
      { MUSIC_ADMIN_MAIN_URL: mainUrl, MUSIC_ADMIN_MAIN_KEY: 'main-service-role' },
      uploadFailState
    );
    const enqUpFail = await invokeEdge(uploadFailRuntime.handler, {
      action: 'enqueue-artwork-job',
      targetProject: 'love_chill',
      songId: 'lc-song-1',
      characterHint: 'Sakura Haruno',
    });
    const procUpFail = await invokeEdge(uploadFailRuntime.handler, {
      action: 'process-artwork-queue',
      batchSize: 1,
      jobId: enqUpFail.json.job.id,
    });
    assert.equal(procUpFail.status, 200);
    assert.equal(procUpFail.json.lastJob?.research_status, 'UPLOAD_FAILED');
  });

  test('12. Five songs featuring Naruto Uzumaki generate 5 unique cinematic scenes, duplicate images are rejected/not reused, and explicit manual reuse works', async () => {
    const mainUrl = 'https://jtec-main-live.supabase.co';
    const state = makeBaseState(mainUrl);
    state.artworkJobs = [];
    state.songsByProjectUrl[mainUrl] = [
      {
        id: 'naruto-song-1',
        title: 'Battle for Konoha Gate',
        artist: 'Ninja Strike',
        genre: 'Afrobeat',
        mood: 'Action',
        lyrics: 'lightning battle fight victory fire surge',
        file_name: 'naruto_action.mp3',
        file_path: 'tracks/naruto_action.mp3',
        cover_url: '',
        artwork_url: '',
      },
      {
        id: 'naruto-song-2',
        title: 'Alone Under Falling Rain',
        artist: 'Acoustic Soul',
        genre: 'Ballad',
        mood: 'Sad',
        lyrics: 'tears falling in grief goodbye memory rain',
        file_name: 'naruto_sad.mp3',
        file_path: 'tracks/naruto_sad.mp3',
        cover_url: '',
        artwork_url: '',
      },
      {
        id: 'naruto-song-3',
        title: 'Quiet Dawn Lotus Breeze',
        artist: 'Calm Horizons',
        genre: 'Ambient',
        mood: 'Peaceful',
        lyrics: 'gentle breeze prayer peace serene horizon',
        file_name: 'naruto_peaceful.mp3',
        file_path: 'tracks/naruto_peaceful.mp3',
        cover_url: '',
        artwork_url: '',
      },
      {
        id: 'naruto-song-4',
        title: 'Eclipse Storm Horizon',
        artist: 'Shadow Echo',
        genre: 'Drill',
        mood: 'Dark',
        lyrics: 'midnight eclipse shadow destiny rises',
        file_name: 'naruto_dramatic.mp3',
        file_path: 'tracks/naruto_dramatic.mp3',
        cover_url: '',
        artwork_url: '',
      },
      {
        id: 'naruto-song-5',
        title: 'Promises Together Tonight',
        artist: 'Velvet Duo',
        genre: 'R&B',
        mood: 'Romantic',
        lyrics: 'holding your heart close under lantern light together',
        file_name: 'naruto_interaction.mp3',
        file_path: 'tracks/naruto_interaction.mp3',
        cover_url: '',
        artwork_url: '',
      },
    ];

    const cfRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const runtime = loadMusicAdminEdgeRuntime(
      { MUSIC_ADMIN_MAIN_URL: mainUrl, MUSIC_ADMIN_MAIN_KEY: 'main-service-role' },
      state,
      { cloudflareRequests: cfRequests }
    );

    const jobIds: string[] = [];
    for (const song of state.songsByProjectUrl[mainUrl]) {
      const enq = await invokeEdge(runtime.handler, {
        action: 'enqueue-artwork-job',
        targetProject: 'love_chill',
        songId: song.id,
        characterHint: 'Naruto Uzumaki',
      });
      assert.equal(enq.status, 200);
      assert.equal(enq.json.queued, true);
      jobIds.push(enq.json.job.id);
    }

    for (let i = 0; i < 5; i++) {
      const proc = await invokeEdge(runtime.handler, {
        action: 'process-artwork-queue',
        batchSize: 1,
        jobId: jobIds[i],
      });
      assert.equal(proc.status, 200);
      assert.equal(proc.json.completed, 1, `Naruto song ${i + 1} must complete cleanly`);
    }

    const metas = jobIds.map((id) => JSON.parse(state.artworkJobs.find((j) => j.id === id)!.prompt_summary));
    // Research ran on first job and reused cache on subsequent 4 jobs
    assert.equal(metas[0].researchCached, false);
    for (let i = 1; i < 5; i++) {
      assert.equal(metas[i].researchCached, true, `Character research should be cached for job ${i + 1}`);
    }

    // All 5 preserve recognizable Naruto identity while generating 5 completely unique compositions & covers
    for (const m of metas) {
      assert.equal(m.character, 'Naruto Uzumaki');
      const lowerPrompt = String(m.prompt).toLowerCase();
      assert.ok(lowerPrompt.includes('naruto uzumaki'));
      assert.ok(lowerPrompt.includes('whisker'));
      assert.ok(lowerPrompt.includes('orange') || lowerPrompt.includes('blonde') || lowerPrompt.includes('golden'));
    }

    assert.equal(new Set(metas.map((m) => m.scene)).size, 5, '5 distinct environments/scenes required');
    assert.equal(new Set(metas.map((m) => m.pose)).size, 5, '5 distinct poses required');
    assert.equal(new Set(metas.map((m) => m.expression)).size, 5, '5 distinct facial expressions required');
    assert.equal(new Set(metas.map((m) => m.cameraAngle)).size, 5, '5 distinct camera angles required');
    assert.equal(new Set(metas.map((m) => m.lighting)).size, 5, '5 distinct lighting setups required');
    assert.equal(new Set(metas.map((m) => m.composition)).size, 5, '5 distinct compositions required');
    assert.equal(new Set(metas.map((m) => m.prompt)).size, 5, '5 distinct prompts required');
    assert.equal(new Set(metas.map((m) => m.promptSignature)).size, 5, '5 distinct prompt signatures required');
    assert.equal(new Set(metas.map((m) => m.generationSeed)).size, 5, '5 distinct internal seeds required');
    assert.equal(new Set(metas.map((m) => m.imageHash)).size, 5, '5 distinct image hashes required');
    assert.ok(
      new Set(metas.map((m) => m.scenarioType)).size >= 4,
      `Expected broad scenario variety across 5 songs, got ${metas.map((m) => m.scenarioType).join(', ')}`
    );

    const galleryRes = await invokeEdge(runtime.handler, { action: 'artwork-gallery', limit: 24, offset: 0 });
    assert.equal(galleryRes.status, 200);
    assert.equal(galleryRes.json.items.length, 5);
    assert.equal(
      new Set(galleryRes.json.items.map((item: any) => item.generated_cover_url)).size,
      5,
      'Gallery must expose 5 genuinely different cover URLs'
    );

    // Duplicate image detection refuses to assign or reuse identical generated bytes for a second song
    const dupState = makeBaseState(mainUrl);
    dupState.artworkJobs = [];
    dupState.songsByProjectUrl[mainUrl] = [
      { ...state.songsByProjectUrl[mainUrl][0], cover_url: '', artwork_url: '' },
      { ...state.songsByProjectUrl[mainUrl][1], cover_url: '', artwork_url: '' },
    ];
    const dupCfCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const dupRuntime = loadMusicAdminEdgeRuntime(
      { MUSIC_ADMIN_MAIN_URL: mainUrl, MUSIC_ADMIN_MAIN_KEY: 'main-service-role' },
      dupState,
      { forceDuplicateCloudflareImage: true, cloudflareRequests: dupCfCalls }
    );
    const dupEnq1 = await invokeEdge(dupRuntime.handler, {
      action: 'enqueue-artwork-job',
      targetProject: 'love_chill',
      songId: 'naruto-song-1',
      characterHint: 'Naruto Uzumaki',
    });
    const dupProc1 = await invokeEdge(dupRuntime.handler, {
      action: 'process-artwork-queue',
      batchSize: 1,
      jobId: dupEnq1.json.job.id,
    });
    assert.equal(dupProc1.json.completed, 1);

    const dupEnq2 = await invokeEdge(dupRuntime.handler, {
      action: 'enqueue-artwork-job',
      targetProject: 'love_chill',
      songId: 'naruto-song-2',
      characterHint: 'Naruto Uzumaki',
    });
    const dupProc2 = await invokeEdge(dupRuntime.handler, {
      action: 'process-artwork-queue',
      batchSize: 1,
      jobId: dupEnq2.json.job.id,
    });
    assert.equal(dupProc2.status, 200);
    assert.equal(dupProc2.json.completed, 0, 'Duplicate output must never be completed or assigned');
    assert.equal(dupProc2.json.retryWait, 1);
    assert.equal(dupProc2.json.lastJob?.research_status, 'GENERATION_FAILED');
    assert.match(String(dupProc2.json.lastError || ''), /duplicate/i);
    assert.equal(
      dupState.songsByProjectUrl[mainUrl].find((s) => s.id === 'naruto-song-2')!.cover_url,
      '',
      'Second song cover must remain unassigned when image bytes duplicate an existing song'
    );
    assert.equal(dupCfCalls.length, 3, 'First song (1 call) + second song initial (1 call) + second song automatic duplicate retry (1 call)');

    // Explicit manual reuse works ONLY when requested explicitly via artwork-reuse-existing
    const reuseRes = await invokeEdge(runtime.handler, {
      action: 'artwork-reuse-existing',
      sourceJobId: jobIds[0],
      targetProject: 'love_chill',
      songId: 'naruto-song-2',
      note: 'User chose to match single artwork',
    });
    assert.equal(reuseRes.status, 200);
    assert.equal(reuseRes.json.ok, true);
    const sourceUrl = state.artworkJobs.find((j) => j.id === jobIds[0])!.generated_cover_url;
    assert.equal(reuseRes.json.coverUrl, sourceUrl);
    assert.equal(
      state.songsByProjectUrl[mainUrl].find((s) => s.id === 'naruto-song-2')!.cover_url,
      sourceUrl
    );
    assert.equal(reuseRes.json.item.meta.reusedFromJobId, jobIds[0]);
  });
});
