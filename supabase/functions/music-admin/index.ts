// ==============================================================================
// JTEC MUSIC — PRIVILEGED MULTI-PROJECT MUSIC MANAGER EDGE FUNCTION
// ==============================================================================
// Deploy to `jtec_main` ONLY (`supabase functions deploy music-admin`).
//
// Security guarantees:
// 1. Verifies caller JWT against `jtec_main` Auth on every request.
// 2. Rejects anonymous, unconfirmed, or banned users.
// 3. Strictly enforces AAL2 + TOTP (`aal === 'aal2'`, `'totp'` in `amr`,
//    verified TOTP factor in `auth.mfa_factors`).
// 4. Strictly enforces active `role = 'owner'` in `public.admin_users` matching
//    verified `auth.users.email` AND `verify_admin_access()` RPC.
// 5. Never accepts or accesses JTEC Party (`jtec_party`).
// 6. Uses server-only Deno secrets for `love_chill` (via JTEC Main via
//    `getMainServerAuthConfig()`), `nasheed`, and `afrobeat` (strictly
//    isolated; never exposed to frontend code, Vite env vars, or APK).
// ==============================================================================

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';
import { GoogleGenAI } from 'https://esm.sh/@google/genai@2.32.0';

type TargetProject = 'jtec_main' | 'nasheed' | 'love_chill';
type ManagedCatalogTarget = TargetProject | 'afrobeat';

interface ProjectServerConfig {
  key: ManagedCatalogTarget;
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
}

interface VerifiedOwnerContext {
  userId: string;
  email: string;
  role: 'owner';
}

const ALLOWED_PROJECTS = new Set<TargetProject>(['jtec_main', 'nasheed', 'love_chill']);
const EDGE_FUNCTION_VERSION = '2026-12-26-cf-flux-steps-v9';
const CLOUDFLARE_FLUX_MODEL = '@cf/black-forest-labs/flux-1-schnell';

const PROJECT_SCOPED_ACTIONS = new Set([
  'list-songs',
  'create-upload-url',
  'cleanup-upload',
  'insert-song',
  'update-song',
  'replace-song-audio',
  'replace-song-cover',
  'delete-song',
]);

function isManagedCatalogTarget(value: unknown): value is ManagedCatalogTarget {
  return typeof value === 'string' && (ALLOWED_PROJECTS.has(value as TargetProject) || value === 'afrobeat');
}

function isOriginAllowed(origin: string | null): boolean {
  if (!origin) return false;
  const extra = (Deno.env.get('MUSIC_ADMIN_ALLOWED_ORIGINS') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (extra.includes(origin)) return true;

  return (
    origin === 'http://localhost' ||
    origin === 'https://localhost' ||
    origin === 'capacitor://localhost' ||
    /^http:\/\/localhost:\d+$/.test(origin) ||
    /^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
    /^https:\/\/[a-z0-9-]+\.github\.io$/i.test(origin) ||
    /^https:\/\/[a-z0-9-]+\.aistudio\.google\.com$/i.test(origin) ||
    /^https:\/\/[a-z0-9-]+\.usercontent\.goog$/i.test(origin) ||
    /^https:\/\/ais-(?:dev|pre)-[a-z0-9-]+(?:\.[a-z0-9-]+)?\.run\.app$/i.test(origin)
  );
}

function buildCorsHeaders(origin: string | null): Record<string, string> {
  const allowedOrigin = isOriginAllowed(origin) ? origin! : 'https://localhost';
  return {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-upsert',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function deriveDirectStorageTusEndpoint(supabaseUrl: string): string {
  const trimmed = String(supabaseUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname;
    if (host.endsWith('.supabase.co') && !host.endsWith('.storage.supabase.co')) {
      const ref = host.slice(0, -'.supabase.co'.length);
      return `${parsed.protocol}//${ref}.storage.supabase.co/storage/v1/upload/resumable`;
    }
    return `${parsed.origin}/storage/v1/upload/resumable`;
  } catch {
    return `${trimmed}/storage/v1/upload/resumable`;
  }
}

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  corsHeaders: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

function getMainServerAuthConfig(): { url: string; anonKey: string; adminKey: string } {
  const url = (Deno.env.get('MUSIC_ADMIN_MAIN_URL') || Deno.env.get('SUPABASE_URL') || '').trim().replace(/\/+$/, '');
  const anonKey = (Deno.env.get('MUSIC_ADMIN_MAIN_ANON_KEY') || Deno.env.get('SUPABASE_ANON_KEY') || '').trim();
  const adminKey = (Deno.env.get('MUSIC_ADMIN_MAIN_KEY') || Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '').trim();
  return { url, anonKey, adminKey };
}

function getTargetProjectConfig(project: ManagedCatalogTarget): ProjectServerConfig {
  if (project === 'jtec_main') {
    const main = getMainServerAuthConfig();
    const musicBucket = (Deno.env.get('MUSIC_ADMIN_MAIN_BUCKET') || 'music').trim();
    const tableName = (Deno.env.get('MUSIC_ADMIN_MAIN_TABLE') || 'songs').trim();
    const missingEnvHints: string[] = [];
    if (!main.url) missingEnvHints.push('MUSIC_ADMIN_MAIN_URL');
    if (!main.adminKey) missingEnvHints.push('MUSIC_ADMIN_MAIN_KEY');
    return {
      key: 'jtec_main',
      label: 'JTEC MUSIC',
      url: main.url,
      adminKey: main.adminKey,
      musicBucket,
      artworkBucket: 'artwork',
      tableName,
      isConfigured: Boolean(main.url && main.adminKey),
      hasUrl: Boolean(main.url),
      hasAdminKey: Boolean(main.adminKey),
      missingEnvHints,
    };
  }

  if (project === 'nasheed') {
    const url = (
      Deno.env.get('MUSIC_ADMIN_NASHEED_URL') ||
      Deno.env.get('NASHEED_SUPABASE_URL') ||
      ''
    ).trim().replace(/\/+$/, '');
    const adminKey = (
      Deno.env.get('MUSIC_ADMIN_NASHEED_KEY') ||
      Deno.env.get('NASHEED_ADMIN_KEY') ||
      Deno.env.get('NASHEED_SERVICE_ROLE_KEY') ||
      ''
    ).trim();
    const musicBucket = (Deno.env.get('MUSIC_ADMIN_NASHEED_BUCKET') || 'music').trim();
    const tableName = (Deno.env.get('MUSIC_ADMIN_NASHEED_TABLE') || 'songs').trim();
    const missingEnvHints: string[] = [];
    if (!url) missingEnvHints.push('MUSIC_ADMIN_NASHEED_URL');
    if (!adminKey) missingEnvHints.push('MUSIC_ADMIN_NASHEED_KEY');
    return {
      key: 'nasheed',
      label: 'NASHEED',
      url,
      adminKey,
      musicBucket,
      artworkBucket: 'artwork',
      tableName,
      isConfigured: Boolean(url && adminKey),
      hasUrl: Boolean(url),
      hasAdminKey: Boolean(adminKey),
      missingEnvHints,
    };
  }

  if (project === 'afrobeat') {
    const url = (
      Deno.env.get('MUSIC_ADMIN_AFROBEAT_URL') ||
      Deno.env.get('AFROBEAT_SUPABASE_URL') ||
      ''
    ).trim().replace(/\/+$/, '');
    const adminKey = (
      Deno.env.get('MUSIC_ADMIN_AFROBEAT_KEY') ||
      Deno.env.get('AFROBEAT_ADMIN_KEY') ||
      Deno.env.get('AFROBEAT_SERVICE_ROLE_KEY') ||
      ''
    ).trim();
    const musicBucket = (Deno.env.get('MUSIC_ADMIN_AFROBEAT_BUCKET') || 'music').trim();
    const tableName = (Deno.env.get('MUSIC_ADMIN_AFROBEAT_TABLE') || 'songs').trim();
    const missingEnvHints: string[] = [];
    if (!url) missingEnvHints.push('MUSIC_ADMIN_AFROBEAT_URL');
    if (!adminKey) missingEnvHints.push('MUSIC_ADMIN_AFROBEAT_KEY');
    return {
      key: 'afrobeat',
      label: 'AFROBEAT',
      url,
      adminKey,
      musicBucket,
      artworkBucket: 'artwork',
      tableName,
      isConfigured: Boolean(url && adminKey),
      hasUrl: Boolean(url),
      hasAdminKey: Boolean(adminKey),
      missingEnvHints,
    };
  }

  // LOVE & CHILL now owns the existing JTEC Main Supabase backend.
  // Use getMainServerAuthConfig() directly without requiring MUSIC_ADMIN_LOVE_CHILL_URL/KEY.
  const main = getMainServerAuthConfig();
  const musicBucket = (
    Deno.env.get('MUSIC_ADMIN_LOVE_CHILL_BUCKET') ||
    Deno.env.get('MUSIC_ADMIN_MAIN_BUCKET') ||
    'music'
  ).trim();
  const artworkBucket = (
    Deno.env.get('MUSIC_ADMIN_LOVE_CHILL_ARTWORK_BUCKET') ||
    Deno.env.get('MUSIC_ADMIN_MAIN_ARTWORK_BUCKET') ||
    'artwork'
  ).trim();
  const tableName = (
    Deno.env.get('MUSIC_ADMIN_LOVE_CHILL_TABLE') ||
    Deno.env.get('MUSIC_ADMIN_MAIN_TABLE') ||
    'songs'
  ).trim();
  const missingEnvHints: string[] = [];
  if (!main.url) missingEnvHints.push('MUSIC_ADMIN_MAIN_URL');
  if (!main.adminKey) missingEnvHints.push('MUSIC_ADMIN_MAIN_KEY');
  return {
    key: 'love_chill',
    label: 'LOVE & CHILL',
    url: main.url,
    adminKey: main.adminKey,
    musicBucket,
    artworkBucket,
    tableName,
    isConfigured: Boolean(main.url && main.adminKey),
    hasUrl: Boolean(main.url),
    hasAdminKey: Boolean(main.adminKey),
    missingEnvHints,
  };
}

function decodeJwtPayload(jwt: string): Record<string, any> | null {
  try {
    const parts = jwt.split('.');
    if (parts.length !== 3) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const jsonStr = atob(b64 + pad);
    return JSON.parse(jsonStr);
  } catch {
    return null;
  }
}

function hasTotpAmr(amr: unknown): boolean {
  if (!Array.isArray(amr)) return false;
  return amr.some((item) => {
    if (typeof item === 'string') return item === 'totp';
    if (item && typeof item === 'object') return (item as Record<string, unknown>).method === 'totp';
    return false;
  });
}

function hasAnonymousAmr(amr: unknown): boolean {
  if (!Array.isArray(amr)) return false;
  return amr.some((item) => {
    if (typeof item === 'string') return item === 'anonymous';
    if (item && typeof item === 'object') return (item as Record<string, unknown>).method === 'anonymous';
    return false;
  });
}

async function verifyMainOwnerAal2(authHeader: string | null): Promise<{
  ok: true;
  owner: VerifiedOwnerContext;
  mainAdminClient: SupabaseClient;
  mainUserClient: SupabaseClient;
} | {
  ok: false;
  status: number;
  code: string;
  error: string;
}> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Missing Authorization Bearer token.' };
  }

  const jwt = authHeader.slice('Bearer '.length).trim();
  if (!jwt) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Empty Authorization Bearer token.' };
  }

  const mainCfg = getMainServerAuthConfig();
  if (!mainCfg.url || !mainCfg.adminKey) {
    return {
      ok: false,
      status: 503,
      code: 'SERVER_MISCONFIGURED',
      error: 'Edge Function missing JTEC Main server credentials.',
    };
  }

  const mainAdminClient = createClient(mainCfg.url, mainCfg.adminKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  // Cryptographically verify JWT via JTEC Main Auth API
  const { data: userData, error: userErr } = await mainAdminClient.auth.getUser(jwt);
  const user = userData?.user;
  if (userErr || !user) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Invalid or expired JTEC Main session.' };
  }

  if ((user as any).is_anonymous === true || user.app_metadata?.provider === 'anonymous') {
    return { ok: false, status: 403, code: 'FORBIDDEN', error: 'Anonymous sessions are rejected.' };
  }

  if (!user.email || !user.email_confirmed_at) {
    return { ok: false, status: 403, code: 'FORBIDDEN', error: 'Owner email must be verified.' };
  }

  const bannedUntil = (user as any).banned_until ? new Date((user as any).banned_until).getTime() : 0;
  if (bannedUntil > Date.now()) {
    return { ok: false, status: 403, code: 'FORBIDDEN', error: 'Account is suspended.' };
  }

  const claims = decodeJwtPayload(jwt);
  if (!claims || claims.sub !== user.id) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'JWT subject mismatch.' };
  }
  if (claims.is_anonymous === true || hasAnonymousAmr(claims.amr)) {
    return { ok: false, status: 403, code: 'FORBIDDEN', error: 'Anonymous authentication method rejected.' };
  }
  if (claims.aal !== 'aal2' || !hasTotpAmr(claims.amr)) {
    return {
      ok: false,
      status: 403,
      code: 'MFA_AAL2_REQUIRED',
      error: 'Verified TOTP AAL2 session is required on JTEC Main.',
    };
  }

  // Verify authoritative owner row in public.admin_users
  const { data: adminRow, error: adminRowErr } = await mainAdminClient
    .from('admin_users')
    .select('user_id, email, role, is_active')
    .eq('user_id', user.id)
    .maybeSingle();

  if (
    adminRowErr ||
    !adminRow ||
    adminRow.is_active !== true ||
    adminRow.role !== 'owner' ||
    String(adminRow.email || '').toLowerCase() !== user.email.toLowerCase()
  ) {
    return {
      ok: false,
      status: 403,
      code: 'OWNER_REQUIRED',
      error: 'Account is not an active authorized JTEC owner.',
    };
  }

  // Verify user-scoped verify_admin_access() RPC when anon key is available
  const userScopedKey = mainCfg.anonKey || mainCfg.adminKey;
  const mainUserClient = createClient(mainCfg.url, userScopedKey, {
    global: { headers: { Authorization: `Bearer ${jwt}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  const { data: verifyRpc, error: verifyRpcErr } = await mainUserClient.rpc('verify_admin_access');
  if (
    verifyRpcErr ||
    !verifyRpc ||
    verifyRpc.is_admin !== true ||
    verifyRpc.is_active === false ||
    verifyRpc.role !== 'owner' ||
    verifyRpc.has_verified_mfa !== true ||
    verifyRpc.current_aal !== 'aal2'
  ) {
    return {
      ok: false,
      status: 403,
      code: 'AAL2_VERIFICATION_FAILED',
      error: verifyRpc?.reason || 'Server owner AAL2 verification failed.',
    };
  }

  // Verify at least one verified TOTP factor on the Auth user record
  const { data: factorUser } = await mainAdminClient.auth.admin.getUserById(user.id);
  const factors = Array.isArray((factorUser?.user as any)?.factors) ? (factorUser?.user as any).factors : [];
  const hasVerifiedTotp = factors.some(
    (f: any) => f?.factor_type === 'totp' && f?.status === 'verified'
  );
  if (factors.length > 0 && !hasVerifiedTotp) {
    return {
      ok: false,
      status: 403,
      code: 'MFA_FACTOR_REQUIRED',
      error: 'Verified TOTP factor is required.',
    };
  }

  return {
    ok: true,
    owner: {
      userId: user.id,
      email: user.email,
      role: 'owner',
    },
    mainAdminClient,
    mainUserClient,
  };
}

function makeTargetClient(cfg: ProjectServerConfig): SupabaseClient {
  return createClient(cfg.url, cfg.adminKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

function validateSafeObjectPath(rawPath: string, bucket: 'music' | 'artwork'): string {
  const clean = String(rawPath || '').trim().replace(/^\/+/, '');
  if (!clean || clean.includes('..') || clean.includes('\\')) {
    throw new Error('Invalid storage path.');
  }
  if (bucket === 'artwork' && !clean.startsWith('covers/')) {
    throw new Error('Artwork path must reside inside covers/.');
  }
  if (bucket === 'music' && !clean.startsWith('tracks/')) {
    throw new Error('Audio uploads must reside inside tracks/.');
  }
  return clean;
}

function extractMissingColumn(error: { message?: string; details?: string } | null | undefined): string | null {
  if (!error) return null;
  const text = `${error.message || ''} ${error.details || ''}`;
  const m1 = text.match(/Could not find the '([a-zA-Z0-9_]+)' column/i);
  if (m1?.[1]) return m1[1];
  const m2 = text.match(/column\s+"?([a-zA-Z0-9_]+)"?(?:\s+of\s+relation\s+"?[a-zA-Z0-9_]+"?)?\s+does not exist/i);
  if (m2?.[1]) return m2[1];
  return null;
}

async function executeAdaptiveDbOp<T extends { error: any }>(
  payload: Record<string, unknown>,
  op: (candidate: Record<string, unknown>) => Promise<T>
): Promise<T> {
  const working: Record<string, unknown> = { ...payload };
  for (let i = 0; i < 8; i++) {
    const res = await op(working);
    if (!res.error) return res;
    const missing = extractMissingColumn(res.error);
    if (missing && Object.prototype.hasOwnProperty.call(working, missing)) {
      delete working[missing];
      continue;
    }
    return res;
  }
  return op(working);
}

async function measureBucketRecursive(
  client: SupabaseClient,
  bucketName: string
): Promise<{ count: number; bytes: number; error?: string }> {
  let fileCount = 0;
  let totalBytes = 0;
  const limit = 1000;
  const foldersToExplore: string[] = [''];
  const visited = new Set<string>();

  try {
    while (foldersToExplore.length > 0) {
      const currentFolder = foldersToExplore.pop()!;
      if (visited.has(currentFolder)) continue;
      visited.add(currentFolder);

      let offset = 0;
      let hasMore = true;

      while (hasMore) {
        const { data, error } = await client.storage.from(bucketName).list(currentFolder, {
          limit,
          offset,
          sortBy: { column: 'name', order: 'asc' },
        });

        if (error) {
          return { count: fileCount, bytes: totalBytes, error: error.message };
        }
        if (!data || data.length === 0) {
          hasMore = false;
          break;
        }

        for (const item of data) {
          const size = item.metadata?.size ?? (item as any).size ?? 0;
          if (!item.id && !item.metadata) {
            const sub = currentFolder ? `${currentFolder}/${item.name}` : item.name;
            if (!visited.has(sub)) foldersToExplore.push(sub);
          } else {
            fileCount += 1;
            totalBytes += Number(size) || 0;
          }
        }

        if (data.length < limit) {
          hasMore = false;
        } else {
          offset += limit;
        }
      }
    }
    return { count: fileCount, bytes: totalBytes };
  } catch (err: any) {
    return { count: fileCount, bytes: totalBytes, error: err?.message || 'Storage measurement error' };
  }
}

async function listAllSongs(
  client: SupabaseClient,
  tableName: string,
  opts?: { limit?: number; offset?: number; search?: string }
): Promise<{ rows: any[]; totalCount: number | null }> {
  const cleanSearch = String(opts?.search || '').trim();
  if (typeof opts?.limit === 'number' && opts.limit > 0) {
    const safeLimit = Math.min(Math.max(Math.floor(opts.limit), 1), 250);
    const safeOffset = Math.max(Math.floor(Number(opts.offset) || 0), 0);

    const buildQuery = (withOrder: boolean) => {
      let q = client.from(tableName).select('*', { count: 'exact' });
      if (cleanSearch) {
        const escaped = cleanSearch.replace(/[,%()]/g, ' ').trim();
        if (escaped) {
          q = q.or(`title.ilike.%${escaped}%,artist.ilike.%${escaped}%,genre.ilike.%${escaped}%,file_name.ilike.%${escaped}%`);
        }
      }
      if (withOrder) q = q.order('created_at', { ascending: false });
      return q.range(safeOffset, safeOffset + safeLimit - 1);
    };

    let res = await buildQuery(true);
    if (res.error) {
      const code = String(res.error.code || '').toUpperCase();
      const msg = String(res.error.message || '').toLowerCase();
      if (code === '42703' || msg.includes('created_at')) {
        res = await buildQuery(false);
      }
    }
    if (res.error) throw new Error(res.error.message);
    return { rows: res.data || [], totalCount: typeof res.count === 'number' ? res.count : null };
  }

  const pageSize = 1000;
  const allRows: any[] = [];
  let offset = 0;
  let useCreatedAtOrder = true;

  while (true) {
    const query = client.from(tableName).select('*');
    const ordered = useCreatedAtOrder ? query.order('created_at', { ascending: false }) : query;
    const { data, error } = await ordered.range(offset, offset + pageSize - 1);

    if (error) {
      const code = String(error.code || '').toUpperCase();
      const msg = String(error.message || '').toLowerCase();
      if (useCreatedAtOrder && offset === 0 && (code === '42703' || msg.includes('created_at'))) {
        useCreatedAtOrder = false;
        continue;
      }
      throw new Error(error.message);
    }

    const batch = data || [];
    allRows.push(...batch);
    if (batch.length < pageSize) break;
    offset += pageSize;
  }

  return { rows: allRows, totalCount: allRows.length };
}

function extractArtworkPath(url: string | null | undefined, artworkBucket: string): string | null {
  const raw = String(url || '').trim();
  if (!raw || raw.startsWith('data:')) return null;
  try {
    const u = new URL(raw);
    const marker = `/storage/v1/object/public/${artworkBucket}/`;
    const idx = u.pathname.indexOf(marker);
    if (idx >= 0) {
      const rel = decodeURIComponent(u.pathname.slice(idx + marker.length)).replace(/^\/+/, '');
      return rel && !rel.includes('..') ? rel : null;
    }
  } catch {
    return null;
  }
  return null;
}

async function writeAuditLogBestEffort(
  mainUserClient: SupabaseClient,
  action: string,
  details: Record<string, unknown>
): Promise<void> {
  try {
    await mainUserClient.rpc('log_admin_action', {
      p_action: action,
      p_details: details,
    });
  } catch {
    // Non-blocking audit log on main project
  }
}

function isDeterministicContentHash(rawHash: string): boolean {
  const h = String(rawHash || '').trim();
  if (!h) return false;
  // Synthetic fallback hashes are strictly numeric timestamps like sha256_1733200000000
  if (/^sha256_\d{10,16}$/i.test(h)) return false;
  return h.length >= 16;
}

async function findExistingSongByPathOrHash(
  client: SupabaseClient,
  tableName: string,
  filePath: string,
  fileHash: string
): Promise<Record<string, any> | null> {
  if (filePath) {
    const byFilePath = await client
      .from(tableName)
      .select('*')
      .eq('file_path', filePath)
      .limit(1)
      .maybeSingle();
    if (!byFilePath.error && byFilePath.data) {
      return byFilePath.data;
    }

    const byStoragePath = await client
      .from(tableName)
      .select('*')
      .eq('storage_path', filePath)
      .limit(1)
      .maybeSingle();
    if (!byStoragePath.error && byStoragePath.data) {
      return byStoragePath.data;
    }
  }

  if (isDeterministicContentHash(fileHash)) {
    const byHash = await client
      .from(tableName)
      .select('*')
      .eq('file_hash', fileHash)
      .limit(1)
      .maybeSingle();
    if (!byHash.error && byHash.data) {
      return byHash.data;
    }
  }

  return null;
}

async function isAudioPathReferencedInTable(
  client: SupabaseClient,
  tableName: string,
  audioPath: string
): Promise<boolean> {
  const byFilePath = await client
    .from(tableName)
    .select('id')
    .eq('file_path', audioPath)
    .limit(1)
    .maybeSingle();
  if (!byFilePath.error && byFilePath.data) return true;

  const byStoragePath = await client
    .from(tableName)
    .select('id')
    .eq('storage_path', audioPath)
    .limit(1)
    .maybeSingle();
  if (!byStoragePath.error && byStoragePath.data) return true;

  return false;
}

async function isCoverPathReferencedInTable(
  client: SupabaseClient,
  tableName: string,
  coverPath: string
): Promise<boolean> {
  const pattern = `%/${coverPath}%`;
  const byCoverUrl = await client
    .from(tableName)
    .select('id')
    .ilike('cover_url', pattern)
    .limit(1)
    .maybeSingle();
  if (!byCoverUrl.error && byCoverUrl.data) return true;

  const byArtworkUrl = await client
    .from(tableName)
    .select('id')
    .ilike('artwork_url', pattern)
    .limit(1)
    .maybeSingle();
  if (!byArtworkUrl.error && byArtworkUrl.data) return true;

  return false;
}

async function probeProjectStatus(cfg: ProjectServerConfig): Promise<Record<string, unknown>> {
  const base: Record<string, unknown> = {
    configured: cfg.isConfigured,
    label: cfg.label,
    musicBucket: cfg.musicBucket,
    artworkBucket: cfg.artworkBucket,
    tableName: cfg.tableName,
    hasUrl: cfg.hasUrl,
    hasAdminKey: cfg.hasAdminKey,
    missingEnvHints: cfg.missingEnvHints,
    dbReachable: false,
    musicBucketReady: false,
    artworkBucketReady: false,
    diagnosticsError: cfg.isConfigured ? null : `Missing server secrets: ${cfg.missingEnvHints.join(', ')}`,
  };

  if (!cfg.isConfigured) {
    return base;
  }

  try {
    const client = makeTargetClient(cfg);
    const [dbRes, musicRes, artRes] = await Promise.all([
      client.from(cfg.tableName).select('id').limit(1),
      client.storage.from(cfg.musicBucket).list('', { limit: 1 }),
      client.storage.from(cfg.artworkBucket).list('', { limit: 1 }),
    ]);

    base.dbReachable = !dbRes.error;
    base.musicBucketReady = !musicRes.error;
    base.artworkBucketReady = !artRes.error;

    const errors: string[] = [];
    if (dbRes.error) errors.push(`DB: ${dbRes.error.message}`);
    if (musicRes.error) errors.push(`Music bucket: ${musicRes.error.message}`);
    if (artRes.error) errors.push(`Artwork bucket: ${artRes.error.message}`);
    if (errors.length > 0) {
      base.diagnosticsError = errors.join(' | ');
    }
  } catch (err: any) {
    base.diagnosticsError = err?.message || 'Status probe failed.';
  }

  return base;
}

const GEMINI_SECRET_KEY_NAME = 'gemini_api_key';
const CF_ACCOUNT_KEY_NAME = 'cloudflare_account_id';
const CF_TOKEN_KEY_NAME = 'cloudflare_api_token';

function sanitizeSecretMessage(input: unknown, ...knownSecrets: (string | null | undefined)[]): string {
  let msg =
    typeof input === 'string'
      ? input
      : input instanceof Error
      ? input.message
      : typeof input === 'object' && input && 'message' in input
      ? String((input as any).message)
      : String(input || 'Unknown error');

  for (const s of knownSecrets) {
    if (s && s.length >= 6) {
      msg = msg.split(s).join('[REDACTED_KEY]');
    }
  }
  msg = msg.replace(/AIza[0-9A-Za-z\-_]{16,}/g, '[REDACTED_KEY]');
  return msg;
}

function buildMaskedKeyHint(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length <= 4) return '••••';
  return `••••${trimmed.slice(-4)}`;
}

async function resolveServerGeminiKey(mainAdminClient: SupabaseClient): Promise<{
  apiKey: string | null;
  configured: boolean;
  source: 'database' | 'env' | 'none';
  hasDatabaseKey: boolean;
  hasEnvKey: boolean;
  keyHint: string | null;
  updatedAt: string | null;
  secretsTableReady: boolean;
}> {
  const envKey = String(Deno.env.get('GEMINI_API_KEY') || '').trim();
  let dbSecret = '';
  let dbHint: string | null = null;
  let dbUpdatedAt: string | null = null;
  let secretsTableReady = true;

  try {
    const { data, error } = await mainAdminClient
      .from('admin_server_secrets')
      .select('secret_value, key_hint, updated_at')
      .eq('key_name', GEMINI_SECRET_KEY_NAME)
      .maybeSingle();

    if (error) {
      const code = String(error.code || '').toUpperCase();
      const msg = String(error.message || '').toLowerCase();
      if (code === '42P01' || msg.includes('admin_server_secrets') || msg.includes('does not exist')) {
        secretsTableReady = false;
      }
    } else if (data && typeof data.secret_value === 'string' && data.secret_value.trim()) {
      dbSecret = data.secret_value.trim();
      dbHint = typeof data.key_hint === 'string' && data.key_hint ? data.key_hint : buildMaskedKeyHint(dbSecret);
      dbUpdatedAt = typeof data.updated_at === 'string' ? data.updated_at : null;
    }
  } catch {
    secretsTableReady = false;
  }

  const hasDatabaseKey = Boolean(dbSecret);
  const hasEnvKey = Boolean(envKey);
  const apiKey = dbSecret || envKey || null;
  const source: 'database' | 'env' | 'none' = hasDatabaseKey ? 'database' : hasEnvKey ? 'env' : 'none';
  const keyHint = dbHint || (hasEnvKey ? buildMaskedKeyHint(envKey) : null);

  return {
    apiKey,
    configured: Boolean(apiKey),
    source,
    hasDatabaseKey,
    hasEnvKey,
    keyHint,
    updatedAt: dbUpdatedAt,
    secretsTableReady,
  };
}

async function resolveCloudflareConfig(mainAdminClient: SupabaseClient): Promise<{
  accountId: string | null;
  apiToken: string | null;
  configured: boolean;
  accountIdConfigured: boolean;
  apiTokenConfigured: boolean;
  source: 'database' | 'env' | 'none';
  accountIdSource: 'database' | 'env' | 'none';
  apiTokenSource: 'database' | 'env' | 'none';
  hasDatabaseConfig: boolean;
  hasDatabaseAccountId: boolean;
  hasDatabaseApiToken: boolean;
  hasEnvConfig: boolean;
  accountIdHint: string | null;
  tokenHint: string | null;
  updatedAt: string | null;
  accountIdUpdatedAt: string | null;
  apiTokenUpdatedAt: string | null;
  secretsTableReady: boolean;
}> {
  const envAccountId = String(Deno.env.get('CLOUDFLARE_ACCOUNT_ID') || '').trim();
  const envToken = String(Deno.env.get('CLOUDFLARE_API_TOKEN') || '').trim();
  let dbAccountId = '';
  let dbToken = '';
  let dbAccountHint: string | null = null;
  let dbTokenHint: string | null = null;
  let dbUpdatedAt: string | null = null;
  let dbAccountUpdatedAt: string | null = null;
  let dbTokenUpdatedAt: string | null = null;
  let secretsTableReady = true;

  try {
    const { data, error } = await mainAdminClient
      .from('admin_server_secrets')
      .select('key_name, secret_value, key_hint, updated_at')
      .in('key_name', [CF_ACCOUNT_KEY_NAME, CF_TOKEN_KEY_NAME]);

    if (error) {
      const code = String(error.code || '').toUpperCase();
      const msg = String(error.message || '').toLowerCase();
      if (code === '42P01' || msg.includes('admin_server_secrets') || msg.includes('does not exist')) {
        secretsTableReady = false;
      }
    } else if (Array.isArray(data)) {
      for (const row of data) {
        const val = typeof row?.secret_value === 'string' ? row.secret_value.trim() : '';
        if (!val) continue;
        const rowUpdated = typeof row.updated_at === 'string' ? row.updated_at : null;
        if (row.key_name === CF_ACCOUNT_KEY_NAME) {
          dbAccountId = val;
          dbAccountHint = row.key_hint || buildMaskedKeyHint(val);
          dbAccountUpdatedAt = rowUpdated;
        } else if (row.key_name === CF_TOKEN_KEY_NAME) {
          dbToken = val;
          dbTokenHint = row.key_hint || buildMaskedKeyHint(val);
          dbTokenUpdatedAt = rowUpdated;
        }
        if (rowUpdated && (!dbUpdatedAt || rowUpdated > dbUpdatedAt)) {
          dbUpdatedAt = rowUpdated;
        }
      }
    }
  } catch {
    secretsTableReady = false;
  }

  const hasDatabaseAccountId = Boolean(dbAccountId);
  const hasDatabaseApiToken = Boolean(dbToken);
  const hasDatabaseConfig = hasDatabaseAccountId && hasDatabaseApiToken;
  const hasEnvConfig = Boolean(envAccountId && envToken);
  const accountId = dbAccountId || envAccountId || null;
  const apiToken = dbToken || envToken || null;
  const accountIdSource: 'database' | 'env' | 'none' = dbAccountId ? 'database' : envAccountId ? 'env' : 'none';
  const apiTokenSource: 'database' | 'env' | 'none' = dbToken ? 'database' : envToken ? 'env' : 'none';
  const source: 'database' | 'env' | 'none' = hasDatabaseConfig ? 'database' : hasEnvConfig ? 'env' : 'none';

  return {
    accountId,
    apiToken,
    configured: Boolean(accountId && apiToken),
    accountIdConfigured: Boolean(accountId),
    apiTokenConfigured: Boolean(apiToken),
    source,
    accountIdSource,
    apiTokenSource,
    hasDatabaseConfig,
    hasDatabaseAccountId,
    hasDatabaseApiToken,
    hasEnvConfig,
    accountIdHint: dbAccountHint || (envAccountId ? buildMaskedKeyHint(envAccountId) : null),
    tokenHint: dbTokenHint || (envToken ? buildMaskedKeyHint(envToken) : null),
    updatedAt: dbUpdatedAt,
    accountIdUpdatedAt: dbAccountUpdatedAt,
    apiTokenUpdatedAt: dbTokenUpdatedAt,
    secretsTableReady,
  };
}

function createServerGeminiClient(apiKey: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

const KNOWN_FALLBACK_COVER_FILENAMES = [
  'pwa-192x192.png',
  'pwa-512x512.png',
  'pwa-maskable-512.png',
  'icon-192.png',
  'icon-512.png',
  'apple-touch-icon.png',
  'favicon.svg',
  'jtec-android-apk-icon.svg',
  'jtec-android-apk-logo.svg',
  'jtec-pwa-icon.svg',
  'jtec-pwa-logo.svg',
  'jtec-pwa-maskable.svg',
  'jtec-website-logo.svg',
] as const;

const KNOWN_FALLBACK_FILENAME_SET = new Set<string>(KNOWN_FALLBACK_COVER_FILENAMES);

const KNOWN_DEFAULT_COVER_PATH_PATTERN =
  /(?:^|\/)(?:default[-_]?cover|placeholder(?:[-_]?cover|[-_]?art|[-_]?artwork)?|no[-_]?cover|missing[-_]?cover|fallback[-_]?cover|album[-_]?placeholder|cover[-_]?placeholder)(?:\.(?:png|jpe?g|webp|svg|avif|gif))?$/i;

function extractNormalizedPathForCoverCheck(rawUrl: string): string {
  const clean = String(rawUrl || '').trim();
  if (!clean) return '';

  let pathname = clean;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(clean)) {
      const parsed = new URL(clean);
      pathname = parsed.pathname;
    } else {
      pathname = clean.split(/[?#]/)[0];
    }
  } catch {
    pathname = clean.split(/[?#]/)[0];
  }

  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // Keep raw pathname if percent-encoding is malformed
  }

  return pathname.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase();
}

function isKnownFallbackCoverUrl(rawUrl: unknown): boolean {
  const clean = String(rawUrl || '').trim();
  if (!clean) return false;
  if (/^data:image\/svg\+xml/i.test(clean)) return true;

  const normalizedPath = extractNormalizedPathForCoverCheck(clean);
  if (!normalizedPath) return false;

  const segments = normalizedPath.split('/').filter(Boolean);
  const basename = segments[segments.length - 1] || '';
  if (basename && KNOWN_FALLBACK_FILENAME_SET.has(basename)) {
    return true;
  }

  if (basename) {
    const withoutUploadPrefix = basename.replace(/^\d{10,16}_[a-z0-9]{4,12}_/i, '');
    if (withoutUploadPrefix && KNOWN_FALLBACK_FILENAME_SET.has(withoutUploadPrefix)) {
      return true;
    }
  }

  if (KNOWN_DEFAULT_COVER_PATH_PATTERN.test(normalizedPath)) {
    return true;
  }

  return false;
}

function hasValidRealCoverUrl(rawUrl: unknown): boolean {
  const clean = String(rawUrl || '').trim();
  if (!clean) return false;
  if (isKnownFallbackCoverUrl(clean)) return false;
  if (/^data:image\/(png|jpeg|jpg|webp|avif);base64,[a-z0-9+/=]{16,}/i.test(clean)) {
    return true;
  }
  try {
    const parsed = new URL(clean);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function inspectSongCoverFields(
  song: { artwork_url?: unknown; cover_url?: unknown } | null | undefined
): {
  hasValidCover: boolean;
  validCoverUrl: string | null;
  status: 'valid' | 'missing' | 'fallback' | 'invalid';
  rawArtworkUrl: string;
  rawCoverUrl: string;
} {
  const rawArtworkUrl = String(song?.artwork_url || '').trim();
  const rawCoverUrl = String(song?.cover_url || '').trim();

  if (hasValidRealCoverUrl(rawArtworkUrl)) {
    return {
      hasValidCover: true,
      validCoverUrl: rawArtworkUrl,
      status: 'valid',
      rawArtworkUrl,
      rawCoverUrl,
    };
  }
  if (hasValidRealCoverUrl(rawCoverUrl)) {
    return {
      hasValidCover: true,
      validCoverUrl: rawCoverUrl,
      status: 'valid',
      rawArtworkUrl,
      rawCoverUrl,
    };
  }

  const candidates = [rawArtworkUrl, rawCoverUrl].filter(Boolean);
  if (candidates.length === 0 || candidates.some((u) => /^data:image\/svg\+xml/i.test(u))) {
    return {
      hasValidCover: false,
      validCoverUrl: null,
      status: 'missing',
      rawArtworkUrl,
      rawCoverUrl,
    };
  }
  if (candidates.some((u) => isKnownFallbackCoverUrl(u))) {
    return {
      hasValidCover: false,
      validCoverUrl: null,
      status: 'fallback',
      rawArtworkUrl,
      rawCoverUrl,
    };
  }
  return {
    hasValidCover: false,
    validCoverUrl: null,
    status: 'invalid',
    rawArtworkUrl,
    rawCoverUrl,
  };
}

function cleanTrackNoise(raw: string): string {
  return String(raw || '')
    .replace(/^\d{10,16}_[a-z0-9]{4,12}_/i, '')
    .replace(/\.(mp3|m4a|wav|flac|ogg|opus|aac|webm)$/i, '')
    .replace(/\[(official\s*(music\s*)?(video|audio|visualizer)?|lyrics?|hd|hq|320kbps|128kbps)\]/gi, ' ')
    .replace(/\((official\s*(music\s*)?(video|audio|visualizer)?|lyrics?|audio)\)/gi, ' ')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stableHashInt(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

type ArtworkReviewStatus = 'pending_review' | 'approved' | 'rejected' | 'applied';
type ArtworkNotificationType =
  | 'generated'
  | 'saved'
  | 'applied'
  | 'approved'
  | 'rejected'
  | 'failed'
  | 'quota_paused';

type ArtworkMoodTag =
  | 'sad'
  | 'romantic'
  | 'peaceful'
  | 'energetic'
  | 'dark'
  | 'inspirational';

type ArtworkAnalysisSource = 'metadata' | 'metadata_plus_audio_sample';

interface ArtworkJobMeta {
  v: 2;
  summary: string;
  character: string;
  style: string;
  expression: string;
  pose: string;
  scene: string;
  prompt: string;
  reviewStatus: ArtworkReviewStatus;
  applied: boolean;
  appliedAt: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  previousCoverUrl: string | null;
  autoApplied: boolean;
  analysisSource?: ArtworkAnalysisSource;
  analysisSummary?: string | null;
}

interface ArtworkNotificationItem {
  id: string;
  type: ArtworkNotificationType;
  title: string;
  message: string;
  jobId: string | null;
  songId: string | null;
  songTitle: string | null;
  targetProject: ManagedCatalogTarget | null;
  coverUrl: string | null;
  createdAt: string;
  read: boolean;
}

interface NarutoCharacterProfile {
  name: string;
  visual: string;
  moodTags: ArtworkMoodTag[];
  expressions: string[];
  poses: string[];
  scenes: string[];
}

const NARUTO_CHARACTER_PROFILES: NarutoCharacterProfile[] = [
  {
    name: 'Naruto Uzumaki',
    visual: 'spiky golden-blond shinobi youth in black and orange high-collar ninja jacket with blue headband and glowing warm amber aura',
    moodTags: ['energetic', 'inspirational', 'peaceful'],
    expressions: ['determined fiery grin', 'warm hopeful smile looking toward the sunrise', 'focused resolute eyes glowing with resolve'],
    poses: ['dynamic mid-air lunge trailing golden wind swirls', 'confident standing portrait atop ancient cliff monument', 'relaxed back-turned glance over shoulder as wind lifts cloak'],
    scenes: ['sun-drenched hidden leaf village rooftops at golden hour', 'misty mountain ridge overlooking glowing sea of clouds', 'shimmering waterfall valley lit by warm dusk rays'],
  },
  {
    name: 'Sasuke Uchiha',
    visual: 'dark-haired lone shinobi swordsman in crisp indigo-and-white open collar cloak with purple rope belt and sleek katana hilt',
    moodTags: ['dark', 'sad', 'energetic'],
    expressions: ['stoic intense side-glance', 'brooding reflective gaze through falling rain', 'sharp fearless focus framed by crackling blue sparks'],
    poses: ['calm crouch on rain-slicked torii beam gripping katana', 'three-quarter silhouette walking through misty corridor', 'dramatic close portrait lit by electric cobalt rim light'],
    scenes: ['stormy midnight stone bridge crackling with distant lightning', 'ancient moonlit shrine courtyard drifting with ash and embers', 'dark rain-soaked bamboo avenue reflecting blue moonlight'],
  },
  {
    name: 'Itachi Uchiha',
    visual: 'serene raven-haired shinobi wanderer in flowing obsidian cloak lined with faint crimson cloud motifs, calm piercing gaze and low tied ponytail',
    moodTags: ['sad', 'dark', 'peaceful'],
    expressions: ['bittersweet tranquil gaze', 'quiet contemplative half-profile', 'solemn compassionate eyes shadowed by moonlight'],
    poses: ['still silhouette perched atop wooden power pole beneath full moon', 'gentle side-profile standing calmly as black feathers swirl around cloak', 'atmospheric medium portrait turning slightly into drifting mist'],
    scenes: ['giant luminous crimson-tinted full moon over quiet tile rooftops', 'twilight cedar forest filled with drifting obsidian crows and embers', 'rain-softened lantern pathway leading into indigo fog'],
  },
  {
    name: 'Kakashi Hatake',
    visual: 'silver-haired laid-back shinobi mentor wearing dark green tactical vest, tilted metal headband, and fabric lower-face mask',
    moodTags: ['romantic', 'peaceful', 'sad'],
    expressions: ['relaxed crinkled-eye smile', 'quiet thoughtful glance at the horizon', 'sharp vigilant gaze through swirling mist'],
    poses: ['casual lean against weathered stone rail holding a small pocketbook', 'balanced standing stance on mossy cedar branch', 'intimate portrait framed by warm twilight lantern bokeh'],
    scenes: ['quiet cherry-blossom cliff overlooking misty pine valley', 'foggy stone memorial clearing under soft dawn rays', 'dusk rooftop balcony illuminated by warm paper lanterns'],
  },
  {
    name: 'Minato Namikaze',
    visual: 'bright-haired swift shinobi hero in billowing white flame-hemmed haori cloak over blue tactical gear, carrying a gleaming three-pronged kunai',
    moodTags: ['inspirational', 'romantic', 'energetic'],
    expressions: ['gentle confident smile', 'calm protective gaze in warm breeze', 'fierce lightning-fast focus'],
    poses: ['heroic mid-stride stance with flowing white cloak billowing wide', 'graceful rooftop landing trailing golden spark ribbons', 'warm side-profile gazing across sunset valley'],
    scenes: ['amber sunset canyon streaked with golden wind flashes', 'high cliff overlooking glowing village lanterns at twilight', 'bright storm-breaking sky filled with radiant gold rays'],
  },
  {
    name: 'Hinata Hyuga',
    visual: 'graceful indigo-haired kunoichi with gentle pale lavender eyes, wearing a lavender-and-cream hooded ninja jacket and flowing dark hair',
    moodTags: ['romantic', 'peaceful', 'inspirational'],
    expressions: ['tender shy smile beneath drifting blossoms', 'serene hopeful gaze illuminated by moonlight', 'quiet determined resolve with soft aura'],
    poses: ['delicate portrait catching glowing cherry blossom petals in open hands', 'graceful martial stance surrounded by soft pale-blue wind rings', 'peaceful side-profile sitting beside reflective mirror lake'],
    scenes: ['moonlit sakura garden shimmering with floating lanterns', 'tranquil wooden veranda beside still indigo water at dusk', 'dreamy twilight meadow glowing with gentle fireflies'],
  },
  {
    name: 'Gaara',
    visual: 'auburn-haired desert shinobi guardian in deep crimson cloak carrying a carved sandstone gourd across his back, intense sea-green eyes',
    moodTags: ['sad', 'peaceful', 'dark'],
    expressions: ['quiet solitary calm', 'fierce unwavering determination', 'soft reflective look toward open night sky'],
    poses: ['regal silhouette standing atop swirling golden sand dunes', 'medium portrait framed by drifting desert dust catching sunset light', 'calm crossed-arm stance watching crescent moon rise'],
    scenes: ['vast wind-sculpted desert canyon under violet starry sky', 'amber sandstorm citadel bathed in warm sunset glow', 'high sandstone parapet overlooking illuminated oasis town'],
  },
  {
    name: 'Jiraiya',
    visual: 'boisterous wild white-haired sage shinobi with twin crimson cheek markings, red sleeveless haori coat, and large rolled parchment scroll on his back',
    moodTags: ['inspirational', 'peaceful', 'romantic'],
    expressions: ['hearty charismatic grin', 'wise nostalgic gaze toward sunset', 'spirited playful confidence'],
    poses: ['relaxed seat on lantern-lit wooden ledge writing in a scroll', 'dynamic sage stance framed by billowing white hair and mist', 'heroic back silhouette gazing over misty mountain peaks'],
    scenes: ['steaming bamboo hot-spring village glowing with amber dusk', 'ancient mossy mountain temple shrouded in golden clouds', 'sunset highway bridge bordered by fluttering crimson banners'],
  },
  {
    name: 'Pain (Nagato)',
    visual: 'copper-haired austere shinobi leader with subtle metallic studs, dark high-collared obsidian cloak drifting in relentless silver rain, glowing ringed eyes',
    moodTags: ['dark', 'sad'],
    expressions: ['stoic solemn stillness', 'piercing dramatic intensity', 'distant sorrowful calm'],
    poses: ['levitating silhouette against stormy towering skyline', 'three-quarter rain-soaked portrait looking downward from high ledge', 'dramatic wide shot overlooking industrial mist towers'],
    scenes: ['rain-drenched steel-and-stone futurist pagoda skyline at midnight', 'towering storm clouds pierced by cold slate lightning rays', 'elevated gargoyle ledge reflecting neon twilight mist'],
  },
  {
    name: 'Shikamaru Nara',
    visual: 'laid-back pineapple-ponytail shinobi strategist in dark olive tactical vest, resting quietly with sharp intelligent eyes',
    moodTags: ['peaceful', 'romantic'],
    expressions: ['calm half-smiling smirk', 'thoughtful relaxed gaze at drifting clouds', 'composed tactical concentration'],
    poses: ['leaning comfortably on grassy hillside watching twilight sky', 'seated cross-legged beside glowing lanterns and wooden board game', 'quiet rooftop silhouette bathed in afternoon breeze'],
    scenes: ['sweeping green hilltop overlooking sunset clouds and village lights', 'cozy twilight courtyard framed by hanging warm lanterns', 'autumn forest clearing carpeted in crimson maple leaves'],
  },
  {
    name: 'Tsunade',
    visual: 'commanding blonde kunoichi leader in sage-green haori jacket over crisp cream wrap, warm amber eyes and small violet diamond forehead mark',
    moodTags: ['romantic', 'inspirational', 'energetic'],
    expressions: ['warm fearless smile', 'composed regal determination', 'reflective evening calm'],
    poses: ['confident balcony portrait overlooking glowing village at dusk', 'graceful standing stance with silk haori catching evening breeze', 'dynamic sunlit close-up with radiant gold highlights'],
    scenes: ['high wooden terrace overlooking warm lantern-lit skyline', 'golden hour blossom courtyard with drifting petals', 'majestic mountain pagoda balcony under starry dusk sky'],
  },
  {
    name: 'Sakura Haruno',
    visual: 'rose-pink-haired kunoichi warrior in crimson sleeveless tunic and white gloves, bright emerald eyes glowing with vitality and warmth',
    moodTags: ['romantic', 'inspirational', 'energetic'],
    expressions: ['radiant confident smile', 'gentle emotional twilight glance', 'determined fierce focus'],
    poses: ['expressive portrait framed by swirling pink cherry blossoms', 'kinetic balanced landing trailing glowing jade light', 'quiet side-profile holding warm glowing lantern at dusk'],
    scenes: ['blooming spring avenue bathed in rose-gold sunset light', 'misty stone garden reflecting sakura canopies in water', 'vibrant evening festival bridge glowing with soft coral lanterns'],
  },
  {
    name: 'Killer Bee',
    visual: 'energetic braided-hair shinobi rapper wearing tinted round shades, crisp white scarf, and shoulder blades slung across his back',
    moodTags: ['energetic', 'inspirational'],
    expressions: ['joyful hyped grin', 'bold rhythmic swagger', 'cool relaxed vibe nodding to the beat'],
    poses: ['dynamic rhythmic stance with flowing scarf and ink-wave trails', 'bold low-angle portrait framed by neon sound-wave brushstrokes', 'vibrant mid-stride pose clutching scrolled lyric notebook'],
    scenes: ['electrifying cloud-peak canyon glowing with tangerine sunset and cyan lightning', 'vibrant rain-slicked pagoda street bursting with warm festival neon', 'dramatic misty mountain amphitheater swept by golden sound ripples'],
  },
  {
    name: 'Rock Lee',
    visual: 'earnest bowl-cut martial artist shinobi in emerald training jumpsuit, crisp white ankle wraps, bushy brows, and fiery orange scarf',
    moodTags: ['inspirational', 'energetic'],
    expressions: ['passionate unstoppable grin', 'focused intense martial determination', 'warm earnest smile under bright sky'],
    poses: ['explosive high-kick silhouette bursting with wind pressure rings', 'disciplined warm-up stance atop dawn training ground', 'dynamic forward sprint kicking up glowing leaf swirls'],
    scenes: ['radiant sunrise clearing ringed by towering ancient cedars', 'dusty golden-hour mountain path drifting with autumn leaves', 'misty waterfall training basin sparkling with morning spray'],
  },
  {
    name: 'Obito Uchiha',
    visual: 'masked enigmatic shinobi wanderer holding cracked ceramic half-mask beside dark spiky hair and billowing navy cloak',
    moodTags: ['sad', 'dark', 'romantic'],
    expressions: ['haunted bittersweet gaze', 'quiet reflective solitude', 'intense brooding resolve'],
    poses: ['dramatic twilight silhouette standing in swirling dark petals', 'three-quarter profile glancing back toward distant sunset horizon', 'contemplative portrait amid drifting embers and blue rain'],
    scenes: ['shattered dusk cliff overlooking glowing crimson twilight clouds', 'quiet rain-swept stone path fading into deep violet mist', 'dramatic canyon bathed in split sunset gold and midnight blue'],
  },
  {
    name: 'Madara Uchiha',
    visual: 'imposing long-haired legendary shinobi in layered crimson lacquered armor plates and billowing indigo scarf, fierce commanding presence',
    moodTags: ['dark', 'energetic'],
    expressions: ['imperious calm confidence', 'dramatic blazing intensity', 'cool aloof stare over battlefield mist'],
    poses: ['epic wide portrait standing atop jagged cliff overlooking storm horizon', 'dynamic flowing hair framed by swirling crimson embers', 'majestic side-profile lit by burning orange moonlight'],
    scenes: ['colossal volcanic ridge lit by giant twilight moon and embers', 'ancient fog-choked valley framed by twin colossal stone statues', 'storm-torn crimson dusk sky reflecting off dark obsidian rock'],
  },
];

const MOOD_PROFILES: Array<{
  tag: ArtworkMoodTag;
  match: RegExp;
  mood: string;
  atmosphere: string;
  palette: string;
}> = [
  {
    tag: 'inspirational',
    match: /\b(rise|hope|dream\s*big|victory|believe|courage|dawn|sunrise|champion|never\s*give\s*up|glory|inspire|inspirational|determination|overcome|hero|wings|shine)\b/i,
    mood: 'Sunrise Determination',
    atmosphere: 'uplifting golden sunrise breaking through storm clouds, hopeful wind currents and radiant horizon light',
    palette: 'radiant sunrise gold, warm amber, sky cerulean, crisp ivory highlights',
  },
  {
    tag: 'sad',
    match: /\b(sad|heartbreak|broken\s*heart|tears|lonely|loneliness|broken|alone|memory|sorry|goodbye|cry|hurt|missing\s*you|miss\s*you|pain|regret|rain)\b/i,
    mood: 'Rainy Heartbreak',
    atmosphere: 'emotional rainfall reflections, quiet solitude, windswept cloak and glistening silver droplets',
    palette: 'stormy slate blue, cold silver rain, muted indigo, subtle pale ember accent',
  },
  {
    tag: 'dark',
    match: /\b(dark|shadow|ghost|drill|revenge|demon|curse|midnight\s*storm|thunder|villain|abyss|mysterious|danger|blood|ash|eclipse|void)\b/i,
    mood: 'Shadowed Intensity',
    atmosphere: 'mysterious dramatic chiaroscuro rim lighting, swirling embers, heavy mist and towering silhouettes',
    palette: 'obsidian black, crimson ember glow, deep violet mist, steel silver highlights',
  },
  {
    tag: 'peaceful',
    match: /\b(nasheed|spiritual|prayer|quran|devotion|peace|peaceful|dua|dhikr|sabr|hymn|acoustic|faith|ramadan|calm|serenity|meditat\w*|gentle|nature)\b/i,
    mood: 'Peaceful Serenity',
    atmosphere: 'calm nature stillness, gentle moonlight or morning rays, drifting golden dust motes and soft breeze',
    palette: 'deep midnight indigo, soft crescent silver, antique warm gold, serene sage green',
  },
  {
    tag: 'romantic',
    match: /\b(love|romance|romantic|affection|chill|r&b|soul|heart|slow|night|midnight|dream|velvet|lofi|sleep|soft|sweet|baby|kiss|forever|yours)\b/i,
    mood: 'Romantic Twilight',
    atmosphere: 'warm affectionate twilight scenery, glowing lantern bokeh, drifting cherry blossoms in soft breeze',
    palette: 'velvet plum, dusky rose-coral, twilight teal, warm amber lantern glow',
  },
  {
    tag: 'energetic',
    match: /\b(afrobeat|afro|amapiano|lagos|party|dance|groove|hype|energy|energetic|power|powerful|vibe|bass|trap|hip\s*hop|drum|festival|fire|fast|run|beat|action)\b/i,
    mood: 'Electric Action Energy',
    atmosphere: 'powerful dynamic kinetic energy, glowing ink-brush motion trails and explosive wind shockwaves',
    palette: 'electric cyan, sunset tangerine, royal violet, deep obsidian shadows',
  },
];

function encodeArtworkJobMetaServer(meta: ArtworkJobMeta): string {
  return JSON.stringify({
    v: 2,
    summary: String(meta.summary || '').slice(0, 180),
    character: String(meta.character || '').slice(0, 80),
    style: String(meta.style || 'Naruto Shippuden-inspired anime').slice(0, 80),
    expression: String(meta.expression || '').slice(0, 140),
    pose: String(meta.pose || '').slice(0, 180),
    scene: String(meta.scene || '').slice(0, 180),
    prompt: String(meta.prompt || '').slice(0, 1400),
    reviewStatus: meta.reviewStatus,
    applied: Boolean(meta.applied),
    appliedAt: meta.appliedAt || null,
    reviewedAt: meta.reviewedAt || null,
    reviewNote: meta.reviewNote ? String(meta.reviewNote).slice(0, 240) : null,
    previousCoverUrl: meta.previousCoverUrl || null,
    autoApplied: Boolean(meta.autoApplied),
    ...(meta.analysisSource ? { analysisSource: meta.analysisSource } : {}),
    ...(meta.analysisSummary ? { analysisSummary: String(meta.analysisSummary).slice(0, 220) } : {}),
  });
}

function parseArtworkJobMetaServer(
  rawPromptSummary: string | null | undefined,
  jobStatus: string,
  hasGeneratedCover: boolean,
  fallbackGenre?: string | null,
  fallbackMood?: string | null
): ArtworkJobMeta {
  const raw = String(rawPromptSummary || '').trim();
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.v === 2) {
        const rs: ArtworkReviewStatus =
          parsed.reviewStatus === 'pending_review' ||
          parsed.reviewStatus === 'approved' ||
          parsed.reviewStatus === 'rejected' ||
          parsed.reviewStatus === 'applied'
            ? parsed.reviewStatus
            : hasGeneratedCover && jobStatus === 'completed'
            ? 'applied'
            : 'pending_review';
        const analysisSource: ArtworkAnalysisSource | undefined =
          parsed.analysisSource === 'metadata_plus_audio_sample' || parsed.analysisSource === 'metadata'
            ? parsed.analysisSource
            : undefined;
        return {
          v: 2,
          summary: String(parsed.summary || '').trim(),
          character: String(parsed.character || '').trim(),
          style: String(parsed.style || 'Naruto Shippuden-inspired anime').trim(),
          expression: String(parsed.expression || '').trim(),
          pose: String(parsed.pose || '').trim(),
          scene: String(parsed.scene || '').trim(),
          prompt: String(parsed.prompt || '').trim(),
          reviewStatus: rs,
          applied: Boolean(parsed.applied),
          appliedAt: typeof parsed.appliedAt === 'string' ? parsed.appliedAt : null,
          reviewedAt: typeof parsed.reviewedAt === 'string' ? parsed.reviewedAt : null,
          reviewNote: typeof parsed.reviewNote === 'string' ? parsed.reviewNote : null,
          previousCoverUrl: typeof parsed.previousCoverUrl === 'string' ? parsed.previousCoverUrl : null,
          autoApplied: Boolean(parsed.autoApplied),
          analysisSource,
          analysisSummary: typeof parsed.analysisSummary === 'string' ? parsed.analysisSummary : null,
        };
      }
    } catch {
      // Fallback below
    }
  }
  const fallbackSummary =
    raw || [fallbackGenre, fallbackMood].filter(Boolean).join(' · ') || 'Anime Cover';
  const legacyApplied = jobStatus === 'completed' && hasGeneratedCover;
  return {
    v: 2,
    summary: fallbackSummary,
    character: '',
    style: 'Anime cover',
    expression: '',
    pose: '',
    scene: '',
    prompt: '',
    reviewStatus: legacyApplied ? 'applied' : 'pending_review',
    applied: legacyApplied,
    appliedAt: null,
    reviewedAt: null,
    reviewNote: null,
    previousCoverUrl: null,
    autoApplied: legacyApplied,
  };
}

function computeArtworkDailyStatsServer(jobs: Array<Record<string, any>>) {
  const now = new Date();
  const utcDayPrefix = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(
    now.getUTCDate()
  ).padStart(2, '0')}`;

  const seenTotal = new Set<string>();
  const seenToday = new Set<string>();
  let pendingReview = 0;
  let applied = 0;
  let failed = 0;
  let rejected = 0;
  let pending = 0;
  let processing = 0;
  let retryWait = 0;

  for (const job of jobs) {
    const status = String(job.status || '');
    if (status === 'pending') {
      pending += 1;
      continue;
    }
    if (status === 'analyzing' || status === 'generating' || status === 'saving') {
      processing += 1;
      continue;
    }
    if (status === 'retry_wait') {
      retryWait += 1;
      continue;
    }
    if (status === 'failed') {
      failed += 1;
      continue;
    }
    if (status !== 'completed') continue;

    const coverUrl = String(job.generated_cover_url || '').trim();
    const coverPath = String(job.generated_cover_path || '').trim();
    if (!coverPath || !hasValidRealCoverUrl(coverUrl)) continue;

    const dedupeKey = `${job.target_project}:${job.song_id}:${coverPath}`;
    if (seenTotal.has(dedupeKey)) continue;
    seenTotal.add(dedupeKey);

    if (job.completed_at && String(job.completed_at).startsWith(utcDayPrefix)) {
      seenToday.add(dedupeKey);
    }

    const meta = parseArtworkJobMetaServer(
      job.prompt_summary,
      status,
      true,
      job.analyzed_genre,
      job.analyzed_mood
    );
    if (meta.reviewStatus === 'rejected') {
      rejected += 1;
    } else if (meta.applied || meta.reviewStatus === 'applied' || meta.reviewStatus === 'approved') {
      applied += 1;
    } else {
      pendingReview += 1;
    }
  }

  return {
    generatedToday: seenToday.size,
    pendingReview,
    applied,
    failed,
    totalGenerated: seenTotal.size,
    rejected,
    pending,
    processing,
    retryWait,
  };
}

const NOTIFICATIONS_SETTINGS_ID = 'notifications_log';
const MAX_STORED_NOTIFICATIONS = 100;

async function readArtworkNotifications(mainAdminClient: SupabaseClient): Promise<ArtworkNotificationItem[]> {
  try {
    const { data, error } = await mainAdminClient
      .from('ai_artwork_settings')
      .select('cloudflare_last_error')
      .eq('id', NOTIFICATIONS_SETTINGS_ID)
      .maybeSingle();
    if (error || !data?.cloudflare_last_error) return [];
    const parsed = JSON.parse(String(data.cloudflare_last_error));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function appendArtworkNotification(
  mainAdminClient: SupabaseClient,
  entry: Omit<ArtworkNotificationItem, 'id' | 'createdAt' | 'read'>,
  secretsToRedact: Array<string | null | undefined> = []
): Promise<void> {
  try {
    const existing = await readArtworkNotifications(mainAdminClient);
    const nextItem: ArtworkNotificationItem = {
      id: `ntf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      type: entry.type,
      title: sanitizeSecretMessage(entry.title, ...secretsToRedact).slice(0, 120),
      message: sanitizeSecretMessage(entry.message, ...secretsToRedact).slice(0, 320),
      jobId: entry.jobId || null,
      songId: entry.songId || null,
      songTitle: entry.songTitle ? String(entry.songTitle).slice(0, 160) : null,
      targetProject: entry.targetProject || null,
      coverUrl: entry.coverUrl || null,
      createdAt: new Date().toISOString(),
      read: false,
    };
    const merged = [nextItem, ...existing].slice(0, MAX_STORED_NOTIFICATIONS);
    await mainAdminClient
      .from('ai_artwork_settings')
      .upsert(
        {
          id: NOTIFICATIONS_SETTINGS_ID,
          auto_enabled: true,
          cloudflare_last_error: JSON.stringify(merged),
          updated_at: nextItem.createdAt,
        },
        { onConflict: 'id' }
      );
  } catch {
    // Notification persistence failure must never break artwork processing
  }
}

function enrichJobRow(row: Record<string, any>): Record<string, any> {
  const hasCover = Boolean(row?.generated_cover_path) && hasValidRealCoverUrl(row?.generated_cover_url);
  const meta = parseArtworkJobMetaServer(
    row?.prompt_summary,
    String(row?.status || ''),
    hasCover,
    row?.analyzed_genre,
    row?.analyzed_mood
  );
  return {
    ...row,
    prompt_summary: meta.summary || row?.prompt_summary || '',
    meta,
  };
}

function buildOriginalNinjaPromptFromMetadata(input: {
  catalog: string;
  title?: string;
  artist?: string;
  album?: string;
  genre?: string;
  mood?: string;
  fileName?: string;
  geminiTheme?: string;
  characterHint?: string;
  excludeCharacters?: string[];
  variationSeed?: string | number;
  analysisSource?: ArtworkAnalysisSource;
  audioSummary?: string;
  audioEnergy?: 'low' | 'medium' | 'high';
  audioBrightness?: 'dark' | 'balanced' | 'bright';
}): {
  cleanTitle: string;
  cleanArtist: string;
  genre: string;
  mood: string;
  moodTag: ArtworkMoodTag;
  character: string;
  expression: string;
  pose: string;
  scene: string;
  style: string;
  prompt: string;
  promptSummary: string;
  analysisSource: ArtworkAnalysisSource;
  analysisSummary: string;
} {
  const fileClean = cleanTrackNoise(input.fileName || '');
  const titleClean = cleanTrackNoise(input.title || '');
  const cleanTitle =
    titleClean && !/^(untitled|track|audio|song|unknown)$/i.test(titleClean)
      ? titleClean
      : fileClean || 'Untitled Track';

  const rawArtist = String(input.artist || '').trim();
  const cleanArtist =
    rawArtist && !/^(unknown|unknown artist)$/i.test(rawArtist) ? rawArtist : 'Independent Artist';

  const defaultGenre =
    input.catalog === 'nasheed'
      ? 'Nasheed'
      : input.catalog === 'afrobeat'
      ? 'Afrobeat'
      : input.catalog === 'love_chill'
      ? 'Love & Chill'
      : 'Music';

  const rawGenre = String(input.genre || '').trim();
  const genre =
    rawGenre && !/^(music|unknown|other|general)$/i.test(rawGenre) ? rawGenre : defaultGenre;

  const combined = `${cleanTitle} ${cleanArtist} ${input.album || ''} ${genre} ${input.mood || ''} ${input.geminiTheme || ''} ${input.audioSummary || ''} ${input.catalog}`;
  let profile = MOOD_PROFILES.find((m) => m.tag === 'peaceful')!;
  let matched = false;
  for (const candidate of MOOD_PROFILES) {
    if (candidate.match.test(combined)) {
      profile = candidate;
      matched = true;
      break;
    }
  }
  if (!matched) {
    if (input.audioEnergy === 'high') {
      profile = MOOD_PROFILES.find((m) => m.tag === 'energetic')!;
    } else if (input.audioBrightness === 'dark' && input.audioEnergy === 'low') {
      profile = MOOD_PROFILES.find((m) => m.tag === 'sad')!;
    } else {
      const defaultTag: ArtworkMoodTag =
        input.catalog === 'nasheed'
          ? 'peaceful'
          : input.catalog === 'love_chill'
          ? 'romantic'
          : 'energetic';
      profile = MOOD_PROFILES.find((m) => m.tag === defaultTag) || MOOD_PROFILES[0];
    }
  }

  const mood = String(input.mood || '').trim() || profile.mood;
  const seedKey = `${input.catalog}:${cleanTitle}:${cleanArtist}:${genre}:${mood}:${input.variationSeed ?? 1}`;
  const hash = stableHashInt(seedKey);

  let chosenProfile: NarutoCharacterProfile | undefined;
  const hintClean = String(input.characterHint || '').trim().toLowerCase();
  if (hintClean && hintClean !== 'auto') {
    chosenProfile = NARUTO_CHARACTER_PROFILES.find(
      (p) => p.name.toLowerCase() === hintClean || p.name.toLowerCase().includes(hintClean)
    );
  }
  if (!chosenProfile) {
    const moodMatches = NARUTO_CHARACTER_PROFILES.filter((p) => p.moodTags.includes(profile.tag));
    const pool = moodMatches.length > 0 ? moodMatches : NARUTO_CHARACTER_PROFILES;
    const excluded = new Set((input.excludeCharacters || []).map((c) => c.trim().toLowerCase()));
    const freshPool = pool.filter((p) => !excluded.has(p.name.toLowerCase()));
    const activePool = freshPool.length > 0 ? freshPool : pool;
    chosenProfile = activePool[hash % activePool.length];
  }

  const expression = chosenProfile.expressions[(hash >>> 4) % chosenProfile.expressions.length];
  const pose = chosenProfile.poses[(hash >>> 7) % chosenProfile.poses.length];
  const scene = chosenProfile.scenes[(hash >>> 10) % chosenProfile.scenes.length];
  const style = 'Naruto Shippuden-inspired anime';

  const analysisSource: ArtworkAnalysisSource =
    input.analysisSource === 'metadata_plus_audio_sample' || Boolean(input.audioSummary)
      ? 'metadata_plus_audio_sample'
      : 'metadata';
  const analysisSummary =
    analysisSource === 'metadata_plus_audio_sample' && input.audioSummary
      ? `Metadata + bounded audio sample (${input.audioSummary})`
      : 'Metadata inference only (audio waveform unavailable)';

  const atmosphereParts = [profile.atmosphere];
  if (input.geminiTheme) atmosphereParts.push(input.geminiTheme);
  if (input.audioSummary) atmosphereParts.push(`audio feel: ${input.audioSummary}`);
  const atmosphere = atmosphereParts.join(', ');
  const negativeGuard =
    'no copyrighted logos, no franchise title logos, no existing album covers, no copied movie screenshots, no official anime promo posters, no text, no letters, no watermark, no signature, no typography';

  const prompt = [
    `Original Naruto Shippuden-inspired 2D anime album cover illustration in 1:1 square format crafted uniquely for the ${genre} track vibe (${mood}).`,
    `Character & Direction: ${chosenProfile.name} — ${chosenProfile.visual}. Expression & emotion: ${expression}.`,
    `Pose & Composition: ${pose}, distinctive framing and unique facial angle tailored for mobile thumbnail legibility (do not repeat generic front-facing portraits).`,
    `Scene & Environment: ${scene}, expressive cel-shading and richly painted anime sky.`,
    `Lighting & Color Harmony: ${atmosphere}; palette of ${profile.palette}.`,
    `Art Quality: crisp hand-drawn Shippuden-era linework blended with atmospheric painterly depth, dramatic rim lighting, dynamic wind/particle storytelling.`,
    `Strict Constraints: ${negativeGuard}.`,
  ].join(' ');

  return {
    cleanTitle,
    cleanArtist,
    genre,
    mood,
    moodTag: profile.tag,
    character: chosenProfile.name,
    expression,
    pose,
    scene,
    style,
    prompt,
    promptSummary: `${chosenProfile.name} · ${mood}`,
    analysisSource,
    analysisSummary,
  };
}

function validateGeneratedImageBytesServer(bytes: Uint8Array): {
  ok: true;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  ext: 'png' | 'jpg' | 'webp';
} | {
  ok: false;
  error: string;
} {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 512) {
    return { ok: false, error: 'Generated image payload is empty or corrupted.' };
  }
  if (bytes.byteLength > 6 * 1024 * 1024) {
    return { ok: false, error: 'Generated image exceeds 6 MB size limit.' };
  }
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { ok: true, mimeType: 'image/png', ext: 'png' };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ok: true, mimeType: 'image/jpeg', ext: 'jpg' };
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { ok: true, mimeType: 'image/webp', ext: 'webp' };
  }
  return { ok: false, error: 'Cloudflare response bytes did not match PNG, JPEG, or WebP header.' };
}

function parseCloudflareRateLimitServer(status: number, headers: Headers, errBody: any): {
  isRateLimit: boolean;
  isDailyQuotaExhausted: boolean;
  waitSeconds: number;
  retryAfterIso: string;
  remaining: number | null;
  reason: string;
} {
  const nowMs = Date.now();
  const retryAfterRaw = (headers.get('retry-after') || '').trim();
  const rateLimitRaw = (headers.get('ratelimit') || '').trim();

  let remaining: number | null = null;
  let resetDeltaSeconds: number | null = null;
  if (rateLimitRaw) {
    const rM = rateLimitRaw.match(/(?:^|[;\s,])r\s*=\s*(\d+)/i);
    const tM = rateLimitRaw.match(/(?:^|[;\s,])t\s*=\s*(\d+)/i);
    if (rM?.[1]) remaining = Number(rM[1]);
    if (tM?.[1]) resetDeltaSeconds = Number(tM[1]);
  }

  let retryAfterSeconds: number | null = null;
  if (retryAfterRaw) {
    if (/^\d+$/.test(retryAfterRaw)) {
      retryAfterSeconds = Number(retryAfterRaw);
    } else {
      const parsed = Date.parse(retryAfterRaw);
      if (Number.isFinite(parsed)) {
        retryAfterSeconds = Math.max(1, Math.ceil((parsed - nowMs) / 1000));
      }
    }
  }

  const errList = Array.isArray(errBody?.errors) ? errBody.errors : [];
  const errCodes = errList.map((e: any) => Number(e?.code)).filter((n: number) => Number.isFinite(n));
  const rawMessage = [errBody?.error, ...errList.map((e: any) => e?.message)].filter(Boolean).join(' ');

  const isDailyText = /(daily|neurons?|free\s*tier|quota\s*exceeded|day\s*limit|allocation)/i.test(rawMessage);
  const isRateLimit =
    status === 429 ||
    errCodes.includes(1015) ||
    errCodes.includes(3021) ||
    /rate\s*limit|too\s*many\s*requests/i.test(rawMessage) ||
    remaining === 0;

  const isDailyQuotaExhausted =
    isDailyText ||
    (isRateLimit && (retryAfterSeconds !== null && retryAfterSeconds > 1800)) ||
    (isRateLimit && (resetDeltaSeconds !== null && resetDeltaSeconds > 1800));

  let waitSeconds = retryAfterSeconds ?? resetDeltaSeconds ?? (isRateLimit ? 60 : 0);
  let retryAfterIso = new Date(nowMs + Math.max(1, waitSeconds) * 1000).toISOString();

  if (isDailyQuotaExhausted && waitSeconds < 600) {
    const now = new Date(nowMs);
    const utcMid = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 1, 0, 0);
    retryAfterIso = new Date(utcMid).toISOString();
    waitSeconds = Math.max(60, Math.ceil((utcMid - nowMs) / 1000));
  }

  const reason =
    rawMessage ||
    (isDailyQuotaExhausted
      ? 'Cloudflare Workers AI daily free limit reached; queued jobs will resume automatically after quota reset.'
      : isRateLimit
      ? `Cloudflare Workers AI rate limit active; retrying after ${waitSeconds}s.`
      : '');

  return { isRateLimit, isDailyQuotaExhausted, waitSeconds, retryAfterIso, remaining, reason };
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/^data:image\/[a-zA-Z+.-]+;base64,/, '').replace(/\s+/g, '');
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

async function fetchMusicBrainzTagHintBestEffort(title: string, artist: string): Promise<string | null> {
  const cleanT = cleanTrackNoise(title);
  if (!cleanT || /^(untitled|track|audio|song)$/i.test(cleanT)) return null;
  const parts = [`recording:"${cleanT.replace(/"/g, '')}"`];
  if (artist && !/^(unknown|unknown artist|independent artist)$/i.test(artist)) {
    parts.push(`artist:"${artist.replace(/"/g, '')}"`);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3500);
  try {
    const res = await fetch(
      `https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(parts.join(' AND '))}&fmt=json&limit=1`,
      {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'JTEC-Music-Catalog-Artwork/1.0',
        },
        signal: ctrl.signal,
      }
    );
    if (!res.ok) return null;
    const json = await res.json();
    const rec = Array.isArray(json?.recordings) ? json.recordings[0] : null;
    if (!rec) return null;
    const tags = Array.isArray(rec.tags) ? rec.tags : [];
    const topTag = tags.sort((a: any, b: any) => (Number(b?.count) || 0) - (Number(a?.count) || 0))[0]?.name;
    return typeof topTag === 'string' && topTag.trim() ? topTag.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function analyzeSongIdentityForArtwork(
  song: Record<string, any>,
  catalog: string,
  mainAdminClient: SupabaseClient,
  options: {
    characterHint?: string;
    excludeCharacters?: string[];
    analysisSource?: ArtworkAnalysisSource;
    audioSummary?: string;
    audioEnergy?: 'low' | 'medium' | 'high';
    audioBrightness?: 'dark' | 'balanced' | 'bright';
    musicBrainzGenre?: string;
  } = {}
): Promise<{
  genre: string;
  mood: string;
  moodTag: ArtworkMoodTag;
  character: string;
  expression: string;
  pose: string;
  scene: string;
  style: string;
  prompt: string;
  promptSummary: string;
  analysisSource: ArtworkAnalysisSource;
  analysisSummary: string;
}> {
  const rawTitle = String(song.title || '').trim();
  const rawArtist = String(song.artist || '').trim();
  const rawGenre = String(song.genre || '').trim();
  const rawMood = String(song.mood || '').trim();
  const fileName = String(song.file_name || '').trim();

  const mbGenre = options.musicBrainzGenre?.trim() || (await fetchMusicBrainzTagHintBestEffort(rawTitle || fileName, rawArtist));

  let geminiGenre = '';
  let geminiMood = '';
  let geminiTheme = '';
  try {
    const gemini = await resolveServerGeminiKey(mainAdminClient);
    if (gemini.apiKey) {
      const ai = createServerGeminiClient(gemini.apiKey);
      const interaction = await Promise.race([
        ai.interactions.create({
          model: 'gemini-4-hydrogen',
          system_instruction:
            'Extract concise genre, 2-word mood, and 4-word visual atmospheric theme for Naruto Shippuden-inspired anime album cover art. Return strict JSON only.',
          input: `Catalog: ${catalog}\nTitle: ${rawTitle}\nArtist: ${rawArtist}\nGenre: ${rawGenre}\nFile: ${fileName}\nMusicBrainz Tag: ${mbGenre || 'none'}`,
          store: false,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: {
              type: 'object',
              properties: {
                genre: { type: 'string' },
                mood: { type: 'string' },
                visual_theme: { type: 'string' },
              },
              required: ['genre', 'mood', 'visual_theme'],
            },
          },
        }),
        new Promise<null>((_, reject) => setTimeout(() => reject(new Error('timeout')), 5500)),
      ]);
      if (interaction && (interaction as any).output_text) {
        const parsed = JSON.parse(String((interaction as any).output_text).trim());
        geminiGenre = String(parsed?.genre || '').trim().slice(0, 60);
        geminiMood = String(parsed?.mood || '').trim().slice(0, 60);
        geminiTheme = String(parsed?.visual_theme || '').trim().slice(0, 100);
      }
    }
  } catch {
    // Gemini enrichment is strictly optional; fall back cleanly without blocking
  }

  return buildOriginalNinjaPromptFromMetadata({
    catalog,
    title: rawTitle,
    artist: rawArtist,
    album: String(song.album || '').trim(),
    genre: geminiGenre || mbGenre || rawGenre,
    mood: geminiMood || rawMood,
    fileName,
    geminiTheme,
    characterHint: options.characterHint,
    excludeCharacters: options.excludeCharacters,
    variationSeed: `${song.id || ''}_${Date.now()}`,
    analysisSource: options.analysisSource,
    audioSummary: options.audioSummary,
    audioEnergy: options.audioEnergy,
    audioBrightness: options.audioBrightness,
  });
}

async function generateCoverWithCloudflareFlux(params: {
  accountId: string;
  apiToken: string;
  prompt: string;
}): Promise<{
  ok: true;
  bytes: Uint8Array;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  ext: 'png' | 'jpg' | 'webp';
  remaining: number | null;
} | {
  ok: false;
  rateLimited: boolean;
  dailyExhausted: boolean;
  retryAfterIso: string | null;
  remaining: number | null;
  error: string;
}> {
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(params.accountId)}/ai/run/${CLOUDFLARE_FLUX_MODEL}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 35000);

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${params.apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        prompt: params.prompt,
        steps: 4,
      }),
      signal: controller.signal,
    });

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const rateHeaderInfo = parseCloudflareRateLimitServer(res.status, res.headers, null);

    if (!res.ok) {
      let errBody: any = null;
      try {
        errBody = contentType.includes('json') ? await res.json() : { error: await res.text() };
      } catch {
        errBody = null;
      }
      const rateInfo = parseCloudflareRateLimitServer(res.status, res.headers, errBody);
      return {
        ok: false,
        rateLimited: rateInfo.isRateLimit,
        dailyExhausted: rateInfo.isDailyQuotaExhausted,
        retryAfterIso: rateInfo.isRateLimit || rateInfo.isDailyQuotaExhausted ? rateInfo.retryAfterIso : null,
        remaining: rateInfo.remaining,
        error: sanitizeSecretMessage(
          rateInfo.reason || `Cloudflare Workers AI returned HTTP ${res.status}.`,
          params.apiToken,
          params.accountId
        ),
      };
    }

    let rawBytes: Uint8Array;
    if (contentType.startsWith('image/')) {
      rawBytes = new Uint8Array(await res.arrayBuffer());
    } else {
      const json = await res.json();
      const b64 = json?.result?.image || json?.image || '';
      if (typeof b64 !== 'string' || !b64) {
        const errMsg = Array.isArray(json?.errors)
          ? json.errors.map((e: any) => e?.message).filter(Boolean).join('; ')
          : 'Cloudflare returned empty image output.';
        return {
          ok: false,
          rateLimited: false,
          dailyExhausted: false,
          retryAfterIso: null,
          remaining: rateHeaderInfo.remaining,
          error: sanitizeSecretMessage(errMsg, params.apiToken, params.accountId),
        };
      }
      rawBytes = decodeBase64ToBytes(b64);
    }

    const valid = validateGeneratedImageBytesServer(rawBytes);
    if (!valid.ok) {
      return {
        ok: false,
        rateLimited: false,
        dailyExhausted: false,
        retryAfterIso: null,
        remaining: rateHeaderInfo.remaining,
        error: valid.error,
      };
    }

    return {
      ok: true,
      bytes: rawBytes,
      mimeType: valid.mimeType,
      ext: valid.ext,
      remaining: rateHeaderInfo.remaining,
    };
  } catch (err: any) {
    return {
      ok: false,
      rateLimited: false,
      dailyExhausted: false,
      retryAfterIso: null,
      remaining: null,
      error: sanitizeSecretMessage(
        err?.name === 'AbortError' ? 'Cloudflare FLUX.1 schnell request timed out.' : err?.message || 'Cloudflare request failed.',
        params.apiToken,
        params.accountId
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function readArtworkSettings(mainAdminClient: SupabaseClient): Promise<{
  tableReady: boolean;
  autoEnabled: boolean;
  cloudflareDailyBlockedUntil: string | null;
  cloudflareLastError: string | null;
  cloudflareRatelimitRemaining: number | null;
  cloudflareRatelimitResetAt: string | null;
  updatedAt: string | null;
}> {
  try {
    const { data, error } = await mainAdminClient
      .from('ai_artwork_settings')
      .select('*')
      .eq('id', 'default')
      .maybeSingle();

    if (error) {
      const code = String(error.code || '').toUpperCase();
      const msg = String(error.message || '').toLowerCase();
      if (code === '42P01' || msg.includes('ai_artwork_settings') || msg.includes('does not exist')) {
        return {
          tableReady: false,
          autoEnabled: true,
          cloudflareDailyBlockedUntil: null,
          cloudflareLastError: null,
          cloudflareRatelimitRemaining: null,
          cloudflareRatelimitResetAt: null,
          updatedAt: null,
        };
      }
      throw new Error(error.message);
    }

    return {
      tableReady: true,
      autoEnabled: data ? data.auto_enabled !== false : true,
      cloudflareDailyBlockedUntil: data?.cloudflare_daily_blocked_until || null,
      cloudflareLastError: data?.cloudflare_last_error || null,
      cloudflareRatelimitRemaining:
        typeof data?.cloudflare_ratelimit_remaining === 'number' ? data.cloudflare_ratelimit_remaining : null,
      cloudflareRatelimitResetAt: data?.cloudflare_ratelimit_reset_at || null,
      updatedAt: data?.updated_at || null,
    };
  } catch {
    return {
      tableReady: false,
      autoEnabled: true,
      cloudflareDailyBlockedUntil: null,
      cloudflareLastError: null,
      cloudflareRatelimitRemaining: null,
      cloudflareRatelimitResetAt: null,
      updatedAt: null,
    };
  }
}

async function enqueueSongArtworkJobIfNeeded(params: {
  mainAdminClient: SupabaseClient;
  targetProject: ManagedCatalogTarget;
  song: Record<string, any>;
  forceRegenerate?: boolean;
  characterHint?: string;
  analysisSource?: ArtworkAnalysisSource;
  analysisSummary?: string;
}): Promise<{ queued: boolean; skipped?: boolean; reason?: string; job?: Record<string, any> | null }> {
  const { mainAdminClient, targetProject, song, forceRegenerate, characterHint, analysisSource, analysisSummary } = params;
  const songId = String(song?.id || '').trim();
  if (!songId) return { queued: false, skipped: true, reason: 'missing_song_id' };

  const coverCheck = inspectSongCoverFields(song);
  if (!forceRegenerate && coverCheck.hasValidCover) {
    return { queued: false, skipped: true, reason: 'already_has_valid_cover' };
  }

  const nowIso = new Date().toISOString();
  const cleanHint = characterHint && characterHint !== 'auto' ? String(characterHint).trim().slice(0, 80) : '';
  const initialMeta = encodeArtworkJobMetaServer({
    v: 2,
    summary: cleanHint ? `Requested: ${cleanHint}` : 'Queued for Naruto Shippuden-inspired cover',
    character: cleanHint,
    style: 'Naruto Shippuden-inspired anime',
    expression: '',
    pose: '',
    scene: '',
    prompt: '',
    reviewStatus: 'pending_review',
    applied: false,
    appliedAt: null,
    reviewedAt: null,
    reviewNote: null,
    previousCoverUrl: coverCheck.validCoverUrl,
    autoApplied: false,
    analysisSource: analysisSource || 'metadata',
    analysisSummary: analysisSummary ? String(analysisSummary).slice(0, 220) : null,
  });

  const payload = {
    target_project: targetProject,
    song_id: songId,
    song_title: String(song.title || 'Untitled').trim().slice(0, 200),
    song_artist: String(song.artist || 'Unknown Artist').trim().slice(0, 200),
    song_genre: String(song.genre || 'Music').trim().slice(0, 100),
    file_name: String(song.file_name || '').trim().slice(0, 240),
    status: 'pending',
    attempts: 0,
    next_retry_at: null,
    error_message: null,
    prompt_summary: initialMeta,
    force_regenerate: Boolean(forceRegenerate),
    updated_at: nowIso,
  };

  const { data: inserted, error } = await mainAdminClient
    .from('ai_artwork_jobs')
    .insert(payload)
    .select('*')
    .maybeSingle();

  if (!error && inserted) {
    return { queued: true, job: inserted };
  }

  // Unique active index conflict (23505) -> return existing active job safely
  const code = String(error?.code || '').toUpperCase();
  if (code === '23505' || String(error?.message || '').toLowerCase().includes('duplicate')) {
    const { data: existing } = await mainAdminClient
      .from('ai_artwork_jobs')
      .select('*')
      .eq('target_project', targetProject)
      .eq('song_id', songId)
      .in('status', ['pending', 'analyzing', 'generating', 'saving', 'retry_wait'])
      .maybeSingle();
    return { queued: false, skipped: true, reason: 'already_queued', job: existing || null };
  }

  return { queued: false, skipped: true, reason: error?.message || 'enqueue_error' };
}

async function processArtworkQueueBatch(params: {
  mainAdminClient: SupabaseClient;
  mainUserClient: SupabaseClient;
  batchSize: number;
  targetProjectFilter?: ManagedCatalogTarget | null;
  targetJobId?: string | null;
  forceRunRetryWait?: boolean;
}): Promise<{
  processed: number;
  completed: number;
  retryWait: number;
  failed: number;
  throttled: boolean;
  busy?: boolean;
  blockedUntil: string | null;
  reason?: string;
  lastError?: string | null;
  lastJob?: {
    id: string;
    song_id: string;
    target_project: ManagedCatalogTarget;
    status: string;
    error_message: string | null;
    generated_cover_path: string | null;
    generated_cover_url: string | null;
    review_status: 'pending_review' | 'approved' | 'applied' | 'rejected' | null;
    applied: boolean;
    staged_for_review: boolean;
  } | null;
}> {
  const { mainAdminClient, mainUserClient, targetProjectFilter, targetJobId, forceRunRetryWait } = params;
  // Strictly process 1 song at a time for safe concurrency & Cloudflare quota stability
  const safeBatchSize = 1;

  const settings = await readArtworkSettings(mainAdminClient);
  if (!settings.tableReady) {
    return {
      processed: 0,
      completed: 0,
      retryWait: 0,
      failed: 0,
      throttled: false,
      blockedUntil: null,
      reason: 'Artwork queue tables missing. Apply 005_ai_artwork_pipeline.sql first.',
    };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  if (settings.cloudflareDailyBlockedUntil && settings.cloudflareDailyBlockedUntil > nowIso) {
    return {
      processed: 0,
      completed: 0,
      retryWait: 0,
      failed: 0,
      throttled: true,
      blockedUntil: settings.cloudflareDailyBlockedUntil,
      reason: settings.cloudflareLastError || 'Cloudflare quota cooldown active.',
    };
  }

  const cf = await resolveCloudflareConfig(mainAdminClient);
  if (!cf.configured || !cf.accountId || !cf.apiToken) {
    return {
      processed: 0,
      completed: 0,
      retryWait: 0,
      failed: 0,
      throttled: false,
      blockedUntil: null,
      reason: 'CLOUDFLARE_NOT_CONFIGURED',
    };
  }

  // Recover any stale active job older than 5 minutes so a crashed worker never freezes the queue
  try {
    const staleBefore = new Date(nowMs - 5 * 60 * 1000).toISOString();
    await mainAdminClient
      .from('ai_artwork_jobs')
      .update({
        status: 'retry_wait',
        next_retry_at: nowIso,
        error_message: 'Recovered from interrupted worker run; retrying safely.',
        updated_at: nowIso,
      })
      .in('status', ['analyzing', 'generating', 'saving'])
      .lte('updated_at', staleBefore);
  } catch {
    // Non-blocking stale recovery
  }

  // Concurrency guard: if another active job updated within the last 90 seconds, wait cleanly
  try {
    const activeSince = new Date(nowMs - 90 * 1000).toISOString();
    const { data: activeJobs } = await mainAdminClient
      .from('ai_artwork_jobs')
      .select('id, updated_at')
      .in('status', ['analyzing', 'generating', 'saving'])
      .limit(5);
    const hasFreshLock = Array.isArray(activeJobs) && activeJobs.some((j: any) => j?.updated_at && String(j.updated_at) > activeSince);
    if (hasFreshLock) {
      return {
        processed: 0,
        completed: 0,
        retryWait: 0,
        failed: 0,
        throttled: false,
        busy: true,
        blockedUntil: null,
        reason: 'Another artwork job is currently running. Processing one song at a time.',
      };
    }
  } catch {
    // Proceed cleanly to atomic optimistic claim below
  }

  // Read recent generated characters so consecutive songs never repeat the same character/face
  const recentCharacters: string[] = [];
  try {
    const { data: recentRows } = await mainAdminClient
      .from('ai_artwork_jobs')
      .select('prompt_summary')
      .eq('status', 'completed')
      .order('completed_at', { ascending: false })
      .limit(10);
    for (const r of recentRows || []) {
      const m = parseArtworkJobMetaServer(r?.prompt_summary, 'completed', true);
      if (m.character && !recentCharacters.includes(m.character)) {
        recentCharacters.push(m.character);
      }
      if (recentCharacters.length >= 6) break;
    }
  } catch {
    // Non-blocking character variety lookup
  }

  let queueCandidates: Array<Record<string, any>> = [];
  if (targetJobId) {
    let targetedQ = mainAdminClient
      .from('ai_artwork_jobs')
      .select('*')
      .eq('id', targetJobId)
      .in('status', ['pending', 'retry_wait']);
    if (targetProjectFilter) {
      targetedQ = targetedQ.eq('target_project', targetProjectFilter);
    }
    const { data: targetedRow } = await targetedQ.maybeSingle();
    if (targetedRow) {
      const nextRetryMs = targetedRow.next_retry_at ? Date.parse(String(targetedRow.next_retry_at)) : 0;
      const isDue = !nextRetryMs || !Number.isFinite(nextRetryMs) || nextRetryMs <= Date.now();
      if (isDue || forceRunRetryWait) {
        queueCandidates = [targetedRow];
      }
    }
  } else {
    let candidateQuery = mainAdminClient
      .from('ai_artwork_jobs')
      .select('*')
      .or(`status.eq.pending,and(status.eq.retry_wait,next_retry_at.is.null),and(status.eq.retry_wait,next_retry_at.lte.${nowIso})`)
      .order('created_at', { ascending: true })
      .limit(5);

    if (targetProjectFilter) {
      candidateQuery = candidateQuery.eq('target_project', targetProjectFilter);
    }

    const { data: candidates, error: candErr } = await candidateQuery;
    if (candErr) {
      throw new Error(`Failed reading artwork job queue: ${candErr.message}`);
    }
    queueCandidates = Array.isArray(candidates) ? candidates : [];
  }

  let processed = 0;
  let completed = 0;
  let retryWait = 0;
  let failed = 0;
  let throttled = false;
  let blockedUntil: string | null = null;
  let stopReason: string | undefined;
  let lastError: string | null = null;
  let lastJob: {
    id: string;
    song_id: string;
    target_project: ManagedCatalogTarget;
    status: string;
    error_message: string | null;
    generated_cover_path: string | null;
    generated_cover_url: string | null;
    review_status: 'pending_review' | 'approved' | 'applied' | 'rejected' | null;
    applied: boolean;
    staged_for_review: boolean;
  } | null = null;

  for (const cand of queueCandidates) {
    if (processed >= safeBatchSize) break;

    // Optimistic atomic claim so overlapping runs never double-process a job
    const nextAttempts = (Number(cand.attempts) || 0) + 1;
    const { data: claimed } = await mainAdminClient
      .from('ai_artwork_jobs')
      .update({
        status: 'analyzing',
        attempts: nextAttempts,
        started_at: cand.started_at || new Date().toISOString(),
        updated_at: new Date().toISOString(),
        error_message: null,
      })
      .eq('id', cand.id)
      .in('status', ['pending', 'retry_wait'])
      .select('*')
      .maybeSingle();

    if (!claimed) continue;
    processed += 1;

    const project = claimed.target_project as ManagedCatalogTarget;
    if (!isManagedCatalogTarget(project)) {
      const errMsg = `Unsupported target project "${claimed.target_project}".`;
      await mainAdminClient
        .from('ai_artwork_jobs')
        .update({
          status: 'failed',
          error_message: errMsg,
          updated_at: new Date().toISOString(),
        })
        .eq('id', claimed.id);
      lastError = errMsg;
      lastJob = {
        id: claimed.id,
        song_id: claimed.song_id,
        target_project: claimed.target_project,
        status: 'failed',
        error_message: errMsg,
        generated_cover_path: null,
        generated_cover_url: null,
        review_status: null,
        applied: false,
        staged_for_review: false,
      };
      failed += 1;
      continue;
    }

    const cfg = getTargetProjectConfig(project);
    if (!cfg.isConfigured) {
      const errMsg = `Target catalog "${cfg.label}" server credentials not configured (${cfg.missingEnvHints.join(', ')}).`;
      await mainAdminClient
        .from('ai_artwork_jobs')
        .update({
          status: 'retry_wait',
          next_retry_at: new Date(Date.now() + 300_000).toISOString(),
          error_message: errMsg,
          updated_at: new Date().toISOString(),
        })
        .eq('id', claimed.id);
      lastError = errMsg;
      lastJob = {
        id: claimed.id,
        song_id: claimed.song_id,
        target_project: project,
        status: 'retry_wait',
        error_message: errMsg,
        generated_cover_path: null,
        generated_cover_url: null,
        review_status: null,
        applied: false,
        staged_for_review: false,
      };
      retryWait += 1;
      continue;
    }

    const targetClient = makeTargetClient(cfg);

    try {
      // 1. Re-fetch song row strictly from its target catalog (never cross-catalog)
      const { data: songRow, error: songErr } = await targetClient
        .from(cfg.tableName)
        .select('*')
        .eq('id', claimed.song_id)
        .maybeSingle();

      if (songErr) {
        throw new Error(`Target catalog read error: ${songErr.message}`);
      }
      if (!songRow) {
        const errMsg = 'Song record no longer exists in target catalog.';
        await mainAdminClient
          .from('ai_artwork_jobs')
          .update({
            status: 'failed',
            error_message: errMsg,
            updated_at: new Date().toISOString(),
          })
          .eq('id', claimed.id);
        await appendArtworkNotification(
          mainAdminClient,
          {
            type: 'failed',
            title: 'Cover generation failed',
            message: `${claimed.song_title || 'Track'}: ${errMsg}`,
            jobId: claimed.id,
            songId: claimed.song_id,
            songTitle: claimed.song_title || 'Track',
            targetProject: project,
            coverUrl: null,
          },
          [cf.apiToken, cf.accountId]
        );
        lastError = errMsg;
        lastJob = {
          id: claimed.id,
          song_id: claimed.song_id,
          target_project: project,
          status: 'failed',
          error_message: errMsg,
          generated_cover_path: null,
          generated_cover_url: null,
          review_status: null,
          applied: false,
          staged_for_review: false,
        };
        failed += 1;
        continue;
      }

      const coverCheck = inspectSongCoverFields(songRow);
      const currentCover = coverCheck.validCoverUrl || '';
      if (!claimed.force_regenerate && coverCheck.hasValidCover && coverCheck.validCoverUrl) {
        await mainAdminClient
          .from('ai_artwork_jobs')
          .update({
            status: 'completed',
            generated_cover_url: coverCheck.validCoverUrl,
            error_message: null,
            completed_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq('id', claimed.id);
        lastError = null;
        lastJob = {
          id: claimed.id,
          song_id: claimed.song_id,
          target_project: project,
          status: 'completed',
          error_message: null,
          generated_cover_path: null,
          generated_cover_url: coverCheck.validCoverUrl,
          review_status: null,
          applied: false,
          staged_for_review: false,
        };
        completed += 1;
        continue;
      }

      // 2. Analyze track identity & build distinct Naruto Shippuden-inspired anime prompt
      const priorMeta = parseArtworkJobMetaServer(claimed.prompt_summary, claimed.status, false);
      const excludeForSong = [...recentCharacters];
      // When regenerating an existing song, also avoid characters previously used for THIS song
      if (claimed.force_regenerate) {
        try {
          const { data: songHistory } = await mainAdminClient
            .from('ai_artwork_jobs')
            .select('prompt_summary')
            .eq('target_project', project)
            .eq('song_id', claimed.song_id)
            .eq('status', 'completed')
            .order('completed_at', { ascending: false })
            .limit(8);
          for (const h of songHistory || []) {
            const hm = parseArtworkJobMetaServer(h?.prompt_summary, 'completed', true);
            if (hm.character && !excludeForSong.includes(hm.character)) {
              excludeForSong.unshift(hm.character);
            }
          }
        } catch {
          // Non-blocking per-song variety check
        }
      }

      const audioHintMatch = priorMeta.analysisSummary?.match(/\(([^)]+)\)/);
      const audioSummaryFromMeta =
        priorMeta.analysisSource === 'metadata_plus_audio_sample' && audioHintMatch?.[1]
          ? audioHintMatch[1].trim()
          : undefined;

      const analysis = await analyzeSongIdentityForArtwork(songRow, project, mainAdminClient, {
        characterHint: priorMeta.character || undefined,
        excludeCharacters: excludeForSong,
        analysisSource: priorMeta.analysisSource,
        audioSummary: audioSummaryFromMeta,
      });

      const hadValidExistingCover = coverCheck.hasValidCover;
      const buildMetaPayload = (overrides: Partial<ArtworkJobMeta>): string =>
        encodeArtworkJobMetaServer({
          v: 2,
          summary: analysis.promptSummary,
          character: analysis.character,
          style: analysis.style,
          expression: analysis.expression,
          pose: analysis.pose,
          scene: analysis.scene,
          prompt: analysis.prompt,
          reviewStatus: 'pending_review',
          applied: false,
          appliedAt: null,
          reviewedAt: null,
          reviewNote: null,
          previousCoverUrl: hadValidExistingCover ? currentCover : null,
          autoApplied: false,
          analysisSource: analysis.analysisSource,
          analysisSummary: analysis.analysisSummary,
          ...overrides,
        });

      await mainAdminClient
        .from('ai_artwork_jobs')
        .update({
          status: 'generating',
          analyzed_genre: analysis.genre,
          analyzed_mood: analysis.mood,
          prompt_summary: buildMetaPayload({ reviewStatus: 'pending_review', applied: false }),
          updated_at: new Date().toISOString(),
        })
        .eq('id', claimed.id);

      // 3. Call Cloudflare Workers AI FLUX.1 schnell
      const gen = await generateCoverWithCloudflareFlux({
        accountId: cf.accountId,
        apiToken: cf.apiToken,
        prompt: analysis.prompt,
      });

      if (!gen.ok) {
        if (gen.rateLimited || gen.dailyExhausted) {
          const retryIso = gen.retryAfterIso || new Date(Date.now() + 120_000).toISOString();
          await mainAdminClient
            .from('ai_artwork_settings')
            .upsert(
              {
                id: 'default',
                cloudflare_daily_blocked_until: retryIso,
                cloudflare_last_error: gen.error,
                cloudflare_ratelimit_remaining: gen.remaining,
                cloudflare_ratelimit_reset_at: retryIso,
                updated_at: new Date().toISOString(),
              },
              { onConflict: 'id' }
            );

          await mainAdminClient
            .from('ai_artwork_jobs')
            .update({
              status: 'retry_wait',
              attempts: Math.max(0, nextAttempts - 1),
              next_retry_at: retryIso,
              error_message: gen.error,
              updated_at: new Date().toISOString(),
            })
            .eq('id', claimed.id);

          await appendArtworkNotification(
            mainAdminClient,
            {
              type: 'quota_paused',
              title: gen.dailyExhausted ? 'Daily quota reached — paused' : 'Cloudflare rate limit — waiting',
              message: `${gen.error} Pending jobs remain queued and resume after ${new Date(retryIso).toLocaleString()}.`,
              jobId: claimed.id,
              songId: claimed.song_id,
              songTitle: claimed.song_title || songRow.title || 'Track',
              targetProject: project,
              coverUrl: null,
            },
            [cf.apiToken, cf.accountId]
          );

          retryWait += 1;
          throttled = true;
          blockedUntil = retryIso;
          stopReason = gen.error;
          lastError = gen.error;
          lastJob = {
            id: claimed.id,
            song_id: claimed.song_id,
            target_project: project,
            status: 'retry_wait',
            error_message: gen.error,
            generated_cover_path: null,
            generated_cover_url: null,
            review_status: null,
            applied: false,
            staged_for_review: false,
          };
          break;
        }

        const maxAttempts = Number(claimed.max_attempts) || 5;
        if (nextAttempts < maxAttempts) {
          const delaySec = Math.min(900, 15 * Math.pow(2, nextAttempts - 1));
          const retryIso = new Date(Date.now() + delaySec * 1000).toISOString();
          await mainAdminClient
            .from('ai_artwork_jobs')
            .update({
              status: 'retry_wait',
              next_retry_at: retryIso,
              error_message: gen.error,
              updated_at: new Date().toISOString(),
            })
            .eq('id', claimed.id);
          retryWait += 1;
          lastError = gen.error;
          lastJob = {
            id: claimed.id,
            song_id: claimed.song_id,
            target_project: project,
            status: 'retry_wait',
            error_message: gen.error,
            generated_cover_path: null,
            generated_cover_url: null,
            review_status: null,
            applied: false,
            staged_for_review: false,
          };
        } else {
          await mainAdminClient
            .from('ai_artwork_jobs')
            .update({
              status: 'failed',
              error_message: gen.error,
              updated_at: new Date().toISOString(),
            })
            .eq('id', claimed.id);
          await appendArtworkNotification(
            mainAdminClient,
            {
              type: 'failed',
              title: 'Cover generation failed',
              message: `${songRow.title || claimed.song_title || 'Track'}: ${gen.error}`,
              jobId: claimed.id,
              songId: claimed.song_id,
              songTitle: claimed.song_title || songRow.title || 'Track',
              targetProject: project,
              coverUrl: null,
            },
            [cf.apiToken, cf.accountId]
          );
          failed += 1;
          lastError = gen.error;
          lastJob = {
            id: claimed.id,
            song_id: claimed.song_id,
            target_project: project,
            status: 'failed',
            error_message: gen.error,
            generated_cover_path: null,
            generated_cover_url: null,
            review_status: null,
            applied: false,
            staged_for_review: false,
          };
        }
        continue;
      }

      // Clear any stale cooldown and record remaining header count if available
      await mainAdminClient
        .from('ai_artwork_settings')
        .upsert(
          {
            id: 'default',
            cloudflare_daily_blocked_until: null,
            cloudflare_last_error: null,
            cloudflare_ratelimit_remaining: gen.remaining,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'id' }
        );

      // 4. Transition to 'saving': upload to target catalog's artwork bucket
      await mainAdminClient
        .from('ai_artwork_jobs')
        .update({ status: 'saving', updated_at: new Date().toISOString() })
        .eq('id', claimed.id);

      const safeId = String(claimed.song_id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
      const coverPath = `covers/ai_${safeId}_${Date.now()}.${gen.ext}`;

      const { error: uploadErr } = await targetClient.storage
        .from(cfg.artworkBucket)
        .upload(coverPath, gen.bytes, {
          contentType: gen.mimeType,
          cacheControl: '31536000',
          upsert: true,
        });

      if (uploadErr) {
        throw new Error(`Target storage upload failed: ${uploadErr.message}`);
      }

      const { data: pubData } = targetClient.storage.from(cfg.artworkBucket).getPublicUrl(coverPath);
      const trustedPublicUrl = String(pubData?.publicUrl || '').trim();
      if (!trustedPublicUrl || !trustedPublicUrl.startsWith(cfg.url)) {
        await targetClient.storage.from(cfg.artworkBucket).remove([coverPath]).catch(() => {});
        throw new Error('Generated cover URL failed target project origin validation.');
      }

      // Final race guard: NEVER overwrite a valid existing cover without explicit gallery approval
      const { data: recheckedRow } = await targetClient
        .from(cfg.tableName)
        .select('id, cover_url, artwork_url')
        .eq('id', claimed.song_id)
        .maybeSingle();

      const recheckedCoverCheck = inspectSongCoverFields(recheckedRow);
      const shouldStageForReview = Boolean(claimed.force_regenerate) || recheckedCoverCheck.hasValidCover;
      const doneIso = new Date().toISOString();

      if (shouldStageForReview) {
        // Save candidate in Gallery as `pending_review` — existing song cover stays 100% untouched!
        const { error: stageSaveErr } = await mainAdminClient
          .from('ai_artwork_jobs')
          .update({
            status: 'completed',
            generated_cover_path: coverPath,
            generated_cover_url: trustedPublicUrl,
            prompt_summary: buildMetaPayload({
              reviewStatus: 'pending_review',
              applied: false,
              autoApplied: false,
              previousCoverUrl: recheckedCoverCheck.validCoverUrl,
            }),
            error_message: null,
            completed_at: doneIso,
            updated_at: doneIso,
          })
          .eq('id', claimed.id);

        if (stageSaveErr) {
          await targetClient.storage.from(cfg.artworkBucket).remove([coverPath]).catch(() => {});
          throw new Error(`Artwork job save failed: ${stageSaveErr.message}`);
        }

        await appendArtworkNotification(
          mainAdminClient,
          {
            type: 'saved',
            title: 'New cover ready for review',
            message: `${analysis.character} cover saved for "${songRow.title || claimed.song_title || 'Track'}". Existing cover was preserved until you approve.`,
            jobId: claimed.id,
            songId: claimed.song_id,
            songTitle: claimed.song_title || songRow.title || 'Track',
            targetProject: project,
            coverUrl: trustedPublicUrl,
          },
          [cf.apiToken, cf.accountId]
        );

        await writeAuditLogBestEffort(mainUserClient, 'ai_artwork_staged_for_review', {
          project,
          song_id: claimed.song_id,
          cover_path: coverPath,
          character: analysis.character,
        });

        completed += 1;
        lastError = null;
        lastJob = {
          id: claimed.id,
          song_id: claimed.song_id,
          target_project: project,
          status: 'completed',
          error_message: null,
          generated_cover_path: coverPath,
          generated_cover_url: trustedPublicUrl,
          review_status: 'pending_review',
          applied: false,
          staged_for_review: true,
        };
        continue;
      }

      // Song genuinely has no valid cover -> apply automatically to the target catalog record
      const updatePayload: Record<string, unknown> = {
        cover_url: trustedPublicUrl,
        artwork_url: trustedPublicUrl,
        updated_at: doneIso,
      };
      const { error: dbUpdateErr } = await executeAdaptiveDbOp(updatePayload, (candPayload) =>
        targetClient.from(cfg.tableName).update(candPayload).eq('id', claimed.song_id).select('id').maybeSingle()
      );

      if (dbUpdateErr) {
        await targetClient.storage.from(cfg.artworkBucket).remove([coverPath]).catch(() => {});
        throw new Error(`Song cover update failed: ${dbUpdateErr.message}`);
      }

      const { error: jobSaveErr } = await mainAdminClient
        .from('ai_artwork_jobs')
        .update({
          status: 'completed',
          generated_cover_path: coverPath,
          generated_cover_url: trustedPublicUrl,
          prompt_summary: buildMetaPayload({
            reviewStatus: 'applied',
            applied: true,
            appliedAt: doneIso,
            autoApplied: true,
          }),
          error_message: null,
          completed_at: doneIso,
          updated_at: doneIso,
        })
        .eq('id', claimed.id);

      if (jobSaveErr) {
        throw new Error(`Artwork job save failed after applying cover: ${jobSaveErr.message}`);
      }

      await appendArtworkNotification(
        mainAdminClient,
        {
          type: 'applied',
          title: 'Cover generated & applied',
          message: `${analysis.character} cover saved to ${cfg.label} and applied to "${songRow.title || claimed.song_title || 'Track'}".`,
          jobId: claimed.id,
          songId: claimed.song_id,
          songTitle: claimed.song_title || songRow.title || 'Track',
          targetProject: project,
          coverUrl: trustedPublicUrl,
        },
        [cf.apiToken, cf.accountId]
      );

      await writeAuditLogBestEffort(mainUserClient, 'ai_artwork_auto_saved', {
        project,
        song_id: claimed.song_id,
        cover_path: coverPath,
        character: analysis.character,
      });

      completed += 1;
      lastError = null;
      lastJob = {
        id: claimed.id,
        song_id: claimed.song_id,
        target_project: project,
        status: 'completed',
        error_message: null,
        generated_cover_path: coverPath,
        generated_cover_url: trustedPublicUrl,
        review_status: 'applied',
        applied: true,
        staged_for_review: false,
      };
    } catch (jobErr: any) {
      const msg = sanitizeSecretMessage(jobErr, cf.apiToken, cf.accountId, cfg.adminKey);
      lastError = msg;
      const maxAttempts = Number(claimed.max_attempts) || 5;
      if (nextAttempts < maxAttempts) {
        const delaySec = Math.min(900, 15 * Math.pow(2, nextAttempts - 1));
        await mainAdminClient
          .from('ai_artwork_jobs')
          .update({
            status: 'retry_wait',
            next_retry_at: new Date(Date.now() + delaySec * 1000).toISOString(),
            error_message: msg,
            updated_at: new Date().toISOString(),
          })
          .eq('id', claimed.id);
        retryWait += 1;
        lastJob = {
          id: claimed.id,
          song_id: claimed.song_id,
          target_project: project,
          status: 'retry_wait',
          error_message: msg,
          generated_cover_path: null,
          generated_cover_url: null,
          review_status: null,
          applied: false,
          staged_for_review: false,
        };
      } else {
        await mainAdminClient
          .from('ai_artwork_jobs')
          .update({
            status: 'failed',
            error_message: msg,
            updated_at: new Date().toISOString(),
          })
          .eq('id', claimed.id);
        await appendArtworkNotification(
          mainAdminClient,
          {
            type: 'failed',
            title: 'Cover generation failed',
            message: `${claimed.song_title || 'Track'}: ${msg}`,
            jobId: claimed.id,
            songId: claimed.song_id,
            songTitle: claimed.song_title || 'Track',
            targetProject: project,
            coverUrl: null,
          },
          [cf.apiToken, cf.accountId]
        );
        failed += 1;
        lastJob = {
          id: claimed.id,
          song_id: claimed.song_id,
          target_project: project,
          status: 'failed',
          error_message: msg,
          generated_cover_path: null,
          generated_cover_url: null,
          review_status: null,
          applied: false,
          staged_for_review: false,
        };
      }
    }
  }

  return {
    processed,
    completed,
    retryWait,
    failed,
    throttled,
    blockedUntil,
    reason: stopReason,
    lastError,
    lastJob,
  };
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get('Origin');
  const corsHeaders = buildCorsHeaders(origin);

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse(405, { error: 'Method not allowed.' }, corsHeaders);
  }

  const auth = await verifyMainOwnerAal2(req.headers.get('Authorization'));
  if (!auth.ok) {
    return jsonResponse(auth.status, { error: auth.error, code: auth.code }, corsHeaders);
  }

  let body: Record<string, any>;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(400, { error: 'Invalid JSON request body.' }, corsHeaders);
  }

  const action = String(body?.action || '').trim();
  if (!action) {
    return jsonResponse(400, { error: 'Missing action.' }, corsHeaders);
  }

  // 1. Server status across the music projects (never touches JTEC Party)
  if (action === 'status') {
    const [mainStatus, nasheedStatus, loveChillStatus, afrobeatStatus] = await Promise.all([
      probeProjectStatus(getTargetProjectConfig('jtec_main')),
      probeProjectStatus(getTargetProjectConfig('nasheed')),
      probeProjectStatus(getTargetProjectConfig('love_chill')),
      probeProjectStatus(getTargetProjectConfig('afrobeat')),
    ]);
    const projects: Record<ManagedCatalogTarget, Record<string, unknown>> = {
      jtec_main: mainStatus,
      nasheed: nasheedStatus,
      love_chill: loveChillStatus,
      afrobeat: afrobeatStatus,
    };
    return jsonResponse(
      200,
      { ok: true, version: EDGE_FUNCTION_VERSION, ownerEmail: auth.owner.email, projects },
      corsHeaders
    );
  }

  // 1b. Server-side Gemini API Key Management (stored strictly server-side; never returned raw)
  if (action === 'gemini-status') {
    const status = await resolveServerGeminiKey(auth.mainAdminClient);
    return jsonResponse(
      200,
      {
        ok: true,
        configured: status.configured,
        source: status.source,
        hasDatabaseKey: status.hasDatabaseKey,
        hasEnvKey: status.hasEnvKey,
        keyHint: status.keyHint,
        updatedAt: status.updatedAt,
        secretsTableReady: status.secretsTableReady,
      },
      corsHeaders
    );
  }

  if (action === 'gemini-save-key') {
    const rawKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
    if (!rawKey || rawKey.length < 20 || rawKey.length > 256 || /\s/.test(rawKey)) {
      return jsonResponse(
        400,
        { error: 'Please enter a valid Gemini API key (at least 20 characters, no spaces).', code: 'INVALID_API_KEY' },
        corsHeaders
      );
    }

    const keyHint = buildMaskedKeyHint(rawKey);
    const nowIso = new Date().toISOString();

    const { error: upsertErr } = await auth.mainAdminClient
      .from('admin_server_secrets')
      .upsert(
        {
          key_name: GEMINI_SECRET_KEY_NAME,
          secret_value: rawKey,
          key_hint: keyHint,
          updated_at: nowIso,
          updated_by: auth.owner.userId,
        },
        { onConflict: 'key_name' }
      );

    if (upsertErr) {
      const code = String(upsertErr.code || '').toUpperCase();
      const msg = String(upsertErr.message || '').toLowerCase();
      if (code === '42P01' || msg.includes('admin_server_secrets') || msg.includes('does not exist')) {
        return jsonResponse(
          400,
          {
            error: 'Server secrets table is missing on JTEC Main. Run supabase/migrations/004_ai_music_manager_secrets.sql in Supabase SQL Editor first.',
            code: 'SECRETS_TABLE_MISSING',
          },
          corsHeaders
        );
      }
      return jsonResponse(400, { error: sanitizeSecretMessage(upsertErr.message, rawKey) }, corsHeaders);
    }

    await writeAuditLogBestEffort(auth.mainUserClient, 'gemini_key_saved', {
      key_hint: keyHint,
    });

    const refreshed = await resolveServerGeminiKey(auth.mainAdminClient);
    return jsonResponse(
      200,
      {
        ok: true,
        configured: refreshed.configured,
        source: refreshed.source,
        hasDatabaseKey: refreshed.hasDatabaseKey,
        hasEnvKey: refreshed.hasEnvKey,
        keyHint: refreshed.keyHint,
        updatedAt: refreshed.updatedAt,
        secretsTableReady: refreshed.secretsTableReady,
      },
      corsHeaders
    );
  }

  if (action === 'gemini-remove-key') {
    const { error: delErr } = await auth.mainAdminClient
      .from('admin_server_secrets')
      .delete()
      .eq('key_name', GEMINI_SECRET_KEY_NAME);

    if (delErr) {
      const code = String(delErr.code || '').toUpperCase();
      const msg = String(delErr.message || '').toLowerCase();
      if (code === '42P01' || msg.includes('admin_server_secrets') || msg.includes('does not exist')) {
        return jsonResponse(
          400,
          {
            error: 'Server secrets table is missing on JTEC Main. Run supabase/migrations/004_ai_music_manager_secrets.sql first.',
            code: 'SECRETS_TABLE_MISSING',
          },
          corsHeaders
        );
      }
      return jsonResponse(400, { error: delErr.message }, corsHeaders);
    }

    await writeAuditLogBestEffort(auth.mainUserClient, 'gemini_key_removed', {});
    const refreshed = await resolveServerGeminiKey(auth.mainAdminClient);
    return jsonResponse(
      200,
      {
        ok: true,
        configured: refreshed.configured,
        source: refreshed.source,
        hasDatabaseKey: refreshed.hasDatabaseKey,
        hasEnvKey: refreshed.hasEnvKey,
        keyHint: refreshed.keyHint,
        updatedAt: refreshed.updatedAt,
        secretsTableReady: refreshed.secretsTableReady,
      },
      corsHeaders
    );
  }

  if (action === 'gemini-test-connection') {
    const resolved = await resolveServerGeminiKey(auth.mainAdminClient);
    if (!resolved.apiKey) {
      return jsonResponse(
        503,
        {
          ok: false,
          code: 'GEMINI_NOT_CONFIGURED',
          error: 'Gemini API is not configured. Save a Gemini API key in Gemini API Settings first.',
        },
        corsHeaders
      );
    }

    const startedAt = Date.now();
    try {
      const ai = createServerGeminiClient(resolved.apiKey);
      const interaction = await ai.interactions.create({
        model: 'gemini-4-hydrogen',
        input: 'Reply with OK.',
        store: false,
      });

      const latencyMs = Date.now() - startedAt;
      await writeAuditLogBestEffort(auth.mainUserClient, 'gemini_key_tested', {
        ok: true,
        source: resolved.source,
        latency_ms: latencyMs,
      });

      return jsonResponse(
        200,
        {
          ok: true,
          model: 'gemini-4-hydrogen',
          source: resolved.source,
          keyHint: resolved.keyHint,
          reply: (interaction?.output_text || 'OK').trim().slice(0, 80),
          latencyMs,
        },
        corsHeaders
      );
    } catch (err: any) {
      return jsonResponse(
        502,
        {
          ok: false,
          code: 'GEMINI_REQUEST_FAILED',
          error: `Gemini connection test failed: ${sanitizeSecretMessage(err, resolved.apiKey)}`,
        },
        corsHeaders
      );
    }
  }

  // 1c. Server-side AI Metadata Assistant (returns 503 GEMINI_NOT_CONFIGURED if no key configured)
  if (action === 'ai-suggest-metadata') {
    const resolved = await resolveServerGeminiKey(auth.mainAdminClient);
    if (!resolved.apiKey) {
      return jsonResponse(
        503,
        {
          ok: false,
          code: 'GEMINI_NOT_CONFIGURED',
          error: 'Gemini API is not configured. Configure a Gemini API key in Developer Options -> AI Music Manager -> Gemini API Settings before running AI analysis.',
        },
        corsHeaders
      );
    }

    const song = body?.song;
    if (!song || typeof song !== 'object') {
      return jsonResponse(400, { error: 'Song metadata payload is required.' }, corsHeaders);
    }

    const catalogLabel = String(body?.catalog || '').trim();
    const musicBrainzContext = body?.musicBrainzMatch ? JSON.stringify(body.musicBrainzMatch).slice(0, 1200) : '';
    const promptInput = [
      'Analyze this music track record and suggest clean, accurate catalog metadata.',
      `Catalog section: ${catalogLabel || 'General'}`,
      `Current Title: ${String(song.title || '')}`,
      `Current Artist: ${String(song.artist || '')}`,
      `Current Album: ${String(song.album || '')}`,
      `Current Genre: ${String(song.genre || '')}`,
      `Current Mood: ${String(song.mood || '')}`,
      `Original File Name: ${String(song.file_name || '')}`,
      `Duration Seconds: ${Number(song.duration) || 0}`,
      musicBrainzContext ? `Verified MusicBrainz Match Hint: ${musicBrainzContext}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    try {
      const ai = createServerGeminiClient(resolved.apiKey);
      const interaction = await ai.interactions.create({
        model: 'gemini-4-hydrogen',
        system_instruction:
          'You are a careful music catalog archivist. Clean noisy filenames (bitrate tags, URLs, track numbers, underscores), separate artist vs featured artist cleanly when clearly encoded in filename/title, preserve authentic Nigerian/Afrobeats, Nasheed, or Chill titles without inventing fake artists or albums, and return concise metadata including a 1-3 word mood descriptor (e.g. "Warm & Mellow", "Upbeat Groove", "Peaceful Devotion"). If MusicBrainz match info is provided and matches the file, prefer it.',
        input: promptInput,
        store: false,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Cleaned track title without bitrate tags or file extension.' },
              artist: { type: 'string', description: 'Primary artist name.' },
              genre: { type: 'string', description: 'Concise primary genre.' },
              album: { type: 'string', description: 'Album or Single name.' },
              mood: { type: 'string', description: 'Short 1-3 word mood description.' },
              reasoning: { type: 'string', description: 'Brief 1-sentence explanation of suggested edits.' },
            },
            required: ['title', 'artist', 'genre', 'album', 'mood', 'reasoning'],
          },
        },
      });

      const rawText = interaction?.output_text?.trim() || '{}';
      const parsed = JSON.parse(rawText);

      await writeAuditLogBestEffort(auth.mainUserClient, 'ai_metadata_analyzed', {
        catalog: catalogLabel || null,
        song_id: song.id || null,
      });

      return jsonResponse(
        200,
        {
          ok: true,
          model: 'gemini-4-hydrogen',
          suggestion: {
            title: String(parsed.title || song.title || '').trim(),
            artist: String(parsed.artist || song.artist || '').trim(),
            genre: String(parsed.genre || song.genre || '').trim(),
            album: String(parsed.album || song.album || 'Single').trim(),
            mood: String(parsed.mood || '').trim(),
            reasoning: String(parsed.reasoning || '').trim(),
          },
        },
        corsHeaders
      );
    } catch (err: any) {
      return jsonResponse(
        502,
        {
          ok: false,
          code: 'GEMINI_REQUEST_FAILED',
          error: `AI metadata analysis failed: ${sanitizeSecretMessage(err, resolved.apiKey)}`,
        },
        corsHeaders
      );
    }
  }

  // 1d. Cloudflare Workers AI Credentials & Live FLUX Endpoint Connection Test (stored strictly server-side)
  if (action === 'cloudflare-status') {
    const [cf, settings] = await Promise.all([
      resolveCloudflareConfig(auth.mainAdminClient),
      readArtworkSettings(auth.mainAdminClient),
    ]);
    return jsonResponse(
      200,
      {
        ok: true,
        model: CLOUDFLARE_FLUX_MODEL,
        configured: cf.configured,
        accountIdConfigured: cf.accountIdConfigured,
        apiTokenConfigured: cf.apiTokenConfigured,
        source: cf.source,
        accountIdSource: cf.accountIdSource,
        apiTokenSource: cf.apiTokenSource,
        hasDatabaseConfig: cf.hasDatabaseConfig,
        hasDatabaseAccountId: cf.hasDatabaseAccountId,
        hasDatabaseApiToken: cf.hasDatabaseApiToken,
        hasEnvConfig: cf.hasEnvConfig,
        accountIdHint: cf.accountIdHint,
        tokenHint: cf.tokenHint,
        updatedAt: cf.updatedAt,
        accountIdUpdatedAt: cf.accountIdUpdatedAt,
        apiTokenUpdatedAt: cf.apiTokenUpdatedAt,
        secretsTableReady: cf.secretsTableReady,
        queueTablesReady: settings.tableReady,
        autoEnabled: settings.autoEnabled,
      },
      corsHeaders
    );
  }

  if (action === 'cloudflare-save-config') {
    const accountId = typeof body?.accountId === 'string' ? body.accountId.trim() : '';
    const apiToken = typeof body?.apiToken === 'string' ? body.apiToken.trim() : '';

    if (!accountId) {
      return jsonResponse(
        400,
        { error: 'Cloudflare Account ID is required.', code: 'MISSING_CLOUDFLARE_ACCOUNT_ID' },
        corsHeaders
      );
    }
    if (accountId.length < 16 || /\s/.test(accountId)) {
      return jsonResponse(
        400,
        { error: 'Cloudflare Account ID must be at least 16 characters with no spaces.', code: 'INVALID_CLOUDFLARE_CONFIG' },
        corsHeaders
      );
    }
    if (!apiToken) {
      return jsonResponse(
        400,
        { error: 'Cloudflare API Token is required.', code: 'MISSING_CLOUDFLARE_API_TOKEN' },
        corsHeaders
      );
    }
    if (apiToken.length < 20 || /\s/.test(apiToken)) {
      return jsonResponse(
        400,
        { error: 'Cloudflare Workers AI API Token must be at least 20 characters with no spaces.', code: 'INVALID_CLOUDFLARE_CONFIG' },
        corsHeaders
      );
    }

    const nowIso = new Date().toISOString();
    const accountHint = buildMaskedKeyHint(accountId);
    const tokenHint = buildMaskedKeyHint(apiToken);

    // Atomic single-statement upsert of both credentials; rejects together if constraint or DB fails
    const { error: upsertErr } = await auth.mainAdminClient
      .from('admin_server_secrets')
      .upsert(
        [
          {
            key_name: CF_ACCOUNT_KEY_NAME,
            secret_value: accountId,
            key_hint: accountHint,
            updated_at: nowIso,
            updated_by: auth.owner.userId,
          },
          {
            key_name: CF_TOKEN_KEY_NAME,
            secret_value: apiToken,
            key_hint: tokenHint,
            updated_at: nowIso,
            updated_by: auth.owner.userId,
          },
        ],
        { onConflict: 'key_name' }
      );

    if (upsertErr) {
      const code = String(upsertErr.code || '').toUpperCase();
      const msg = String(upsertErr.message || '').toLowerCase();
      if (
        code === '42P01' ||
        code === '23514' ||
        msg.includes('admin_server_secrets') ||
        msg.includes('check') ||
        msg.includes('does not exist')
      ) {
        return jsonResponse(
          400,
          {
            error: 'Server database migration missing or outdated. Run supabase/migrations/004_ai_music_manager_secrets.sql and 005_ai_artwork_pipeline.sql in JTEC Main SQL Editor first.',
            code: 'SECRETS_TABLE_MISSING',
          },
          corsHeaders
        );
      }
      return jsonResponse(
        502,
        {
          error: `Supabase request failed while saving Cloudflare secrets: ${sanitizeSecretMessage(upsertErr.message, apiToken, accountId)}`,
          code: 'SUPABASE_SAVE_FAILED',
        },
        corsHeaders
      );
    }

    // Read back from database BEFORE reporting success to guarantee atomic persistence
    const [refreshed, settings] = await Promise.all([
      resolveCloudflareConfig(auth.mainAdminClient),
      readArtworkSettings(auth.mainAdminClient),
    ]);

    if (!refreshed.configured || !refreshed.hasDatabaseAccountId || !refreshed.hasDatabaseApiToken) {
      return jsonResponse(
        500,
        {
          error: 'Persistence check failed: saved credentials could not be read back from admin_server_secrets.',
          code: 'CLOUDFLARE_PERSISTENCE_FAILED',
        },
        corsHeaders
      );
    }

    // Default automatic cover generation to ON once provider is confirmed persisted, and clear old cooldown
    if (settings.tableReady) {
      await auth.mainAdminClient
        .from('ai_artwork_settings')
        .upsert(
          {
            id: 'default',
            auto_enabled: true,
            cloudflare_daily_blocked_until: null,
            cloudflare_last_error: null,
            updated_at: nowIso,
            updated_by: auth.owner.userId,
          },
          { onConflict: 'id' }
        )
        .then(() => {}, () => {});
    }

    await writeAuditLogBestEffort(auth.mainUserClient, 'cloudflare_config_saved', {
      account_hint: accountHint,
      token_hint: tokenHint,
    });

    const refreshedSettings = await readArtworkSettings(auth.mainAdminClient);
    return jsonResponse(
      200,
      {
        ok: true,
        model: CLOUDFLARE_FLUX_MODEL,
        configured: refreshed.configured,
        accountIdConfigured: refreshed.accountIdConfigured,
        apiTokenConfigured: refreshed.apiTokenConfigured,
        source: refreshed.source,
        accountIdSource: refreshed.accountIdSource,
        apiTokenSource: refreshed.apiTokenSource,
        hasDatabaseConfig: refreshed.hasDatabaseConfig,
        hasDatabaseAccountId: refreshed.hasDatabaseAccountId,
        hasDatabaseApiToken: refreshed.hasDatabaseApiToken,
        hasEnvConfig: refreshed.hasEnvConfig,
        accountIdHint: refreshed.accountIdHint,
        tokenHint: refreshed.tokenHint,
        updatedAt: refreshed.updatedAt,
        accountIdUpdatedAt: refreshed.accountIdUpdatedAt,
        apiTokenUpdatedAt: refreshed.apiTokenUpdatedAt,
        secretsTableReady: refreshed.secretsTableReady,
        queueTablesReady: refreshedSettings.tableReady,
        autoEnabled: refreshedSettings.autoEnabled,
      },
      corsHeaders
    );
  }

  if (action === 'cloudflare-remove-config') {
    const { error: delErr } = await auth.mainAdminClient
      .from('admin_server_secrets')
      .delete()
      .in('key_name', [CF_ACCOUNT_KEY_NAME, CF_TOKEN_KEY_NAME]);

    if (delErr) {
      const code = String(delErr.code || '').toUpperCase();
      const msg = String(delErr.message || '').toLowerCase();
      if (code === '42P01' || msg.includes('admin_server_secrets') || msg.includes('does not exist')) {
        return jsonResponse(
          400,
          {
            error: 'Server secrets table is missing on JTEC Main. Run supabase/migrations/004_ai_music_manager_secrets.sql and 005_ai_artwork_pipeline.sql first.',
            code: 'SECRETS_TABLE_MISSING',
          },
          corsHeaders
        );
      }
      return jsonResponse(502, { error: `Supabase delete failed: ${delErr.message}` }, corsHeaders);
    }

    await writeAuditLogBestEffort(auth.mainUserClient, 'cloudflare_config_removed', {});
    const [refreshed, settings] = await Promise.all([
      resolveCloudflareConfig(auth.mainAdminClient),
      readArtworkSettings(auth.mainAdminClient),
    ]);
    return jsonResponse(
      200,
      {
        ok: true,
        model: CLOUDFLARE_FLUX_MODEL,
        configured: refreshed.configured,
        accountIdConfigured: refreshed.accountIdConfigured,
        apiTokenConfigured: refreshed.apiTokenConfigured,
        source: refreshed.source,
        accountIdSource: refreshed.accountIdSource,
        apiTokenSource: refreshed.apiTokenSource,
        hasDatabaseConfig: refreshed.hasDatabaseConfig,
        hasDatabaseAccountId: refreshed.hasDatabaseAccountId,
        hasDatabaseApiToken: refreshed.hasDatabaseApiToken,
        hasEnvConfig: refreshed.hasEnvConfig,
        accountIdHint: refreshed.accountIdHint,
        tokenHint: refreshed.tokenHint,
        updatedAt: refreshed.updatedAt,
        accountIdUpdatedAt: refreshed.accountIdUpdatedAt,
        apiTokenUpdatedAt: refreshed.apiTokenUpdatedAt,
        secretsTableReady: refreshed.secretsTableReady,
        queueTablesReady: settings.tableReady,
        autoEnabled: settings.autoEnabled,
      },
      corsHeaders
    );
  }

  if (action === 'cloudflare-test-connection') {
    const cf = await resolveCloudflareConfig(auth.mainAdminClient);
    if (!cf.accountIdConfigured && !cf.apiTokenConfigured) {
      return jsonResponse(
        503,
        {
          ok: false,
          code: 'CLOUDFLARE_NOT_CONFIGURED',
          error: 'Cloudflare Account ID and API Token are not configured yet.',
        },
        corsHeaders
      );
    }
    if (!cf.accountIdConfigured || !cf.accountId) {
      return jsonResponse(
        503,
        {
          ok: false,
          code: 'MISSING_CLOUDFLARE_ACCOUNT_ID',
          error: 'Cloudflare Account ID is missing. Save both Account ID and API Token.',
        },
        corsHeaders
      );
    }
    if (!cf.apiTokenConfigured || !cf.apiToken) {
      return jsonResponse(
        503,
        {
          ok: false,
          code: 'MISSING_CLOUDFLARE_API_TOKEN',
          error: 'Cloudflare API Token is missing. Save both Account ID and API Token.',
        },
        corsHeaders
      );
    }

    const startedAt = Date.now();
    try {
      const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cf.accountId)}/ai/run/${CLOUDFLARE_FLUX_MODEL}`;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${cf.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          prompt: 'minimal geometric orb on dark obsidian studio background',
          steps: 1,
        }),
      });
      const latencyMs = Date.now() - startedAt;
      const contentType = String(res.headers.get('content-type') || '').toLowerCase();

      if (res.ok && contentType.startsWith('image/')) {
        const bytes = new Uint8Array(await res.arrayBuffer());
        const check = validateGeneratedImageBytes(bytes);
        if (!check.ok) {
          return jsonResponse(
            502,
            {
              ok: false,
              code: 'CLOUDFLARE_REQUEST_FAILED',
              error: `FLUX endpoint responded but image verification failed: ${check.error}`,
            },
            corsHeaders
          );
        }

        await writeAuditLogBestEffort(auth.mainUserClient, 'cloudflare_config_tested', {
          ok: true,
          model: CLOUDFLARE_FLUX_MODEL,
          latency_ms: latencyMs,
        });

        return jsonResponse(
          200,
          {
            ok: true,
            model: CLOUDFLARE_FLUX_MODEL,
            modelAvailable: true,
            source: cf.source,
            accountIdHint: cf.accountIdHint,
            tokenHint: cf.tokenHint,
            latencyMs,
          },
          corsHeaders
        );
      }

      const data = await res.json().catch(() => null);
      if (res.ok && data?.success !== false && typeof data?.result?.image === 'string') {
        const bin = atob(data.result.image);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const check = validateGeneratedImageBytes(bytes);
        if (!check.ok) {
          return jsonResponse(
            502,
            {
              ok: false,
              code: 'CLOUDFLARE_REQUEST_FAILED',
              error: `FLUX endpoint returned invalid image data: ${check.error}`,
            },
            corsHeaders
          );
        }

        await writeAuditLogBestEffort(auth.mainUserClient, 'cloudflare_config_tested', {
          ok: true,
          model: CLOUDFLARE_FLUX_MODEL,
          latency_ms: latencyMs,
        });

        return jsonResponse(
          200,
          {
            ok: true,
            model: CLOUDFLARE_FLUX_MODEL,
            modelAvailable: true,
            source: cf.source,
            accountIdHint: cf.accountIdHint,
            tokenHint: cf.tokenHint,
            latencyMs,
          },
          corsHeaders
        );
      }

      const rateInfo = parseCloudflareRateLimitHeaders(res.status, res.headers, data);
      const errList = Array.isArray(data?.errors) ? data.errors : [];
      const errCodes = errList.map((e: any) => Number(e?.code)).filter((n: number) => Number.isFinite(n));
      const rawErrMsg = errList.map((e: any) => e?.message).filter(Boolean).join('; ') || `HTTP ${res.status}`;
      const cleanErrMsg = sanitizeSecretMessage(rawErrMsg, cf.apiToken, cf.accountId);

      if (rateInfo.isRateLimit || res.status === 429) {
        return jsonResponse(
          429,
          {
            ok: false,
            code: rateInfo.isDailyQuotaExhausted ? 'CLOUDFLARE_DAILY_QUOTA_EXHAUSTED' : 'CLOUDFLARE_RATE_LIMITED',
            error: rateInfo.isDailyQuotaExhausted
              ? `Cloudflare daily free quota exhausted until ${new Date(rateInfo.retryAfterIso).toLocaleString()}. (${cleanErrMsg})`
              : `Cloudflare rate limit active (retry in ${rateInfo.waitSeconds}s). (${cleanErrMsg})`,
          },
          corsHeaders
        );
      }

      if (res.status === 401 || errCodes.includes(10000) || errCodes.includes(9106) || /authentication error|invalid token/i.test(cleanErrMsg)) {
        return jsonResponse(
          502,
          {
            ok: false,
            code: 'CLOUDFLARE_INVALID_CREDENTIALS',
            error: `Invalid Cloudflare credentials: API Token rejected by Cloudflare (${cleanErrMsg}).`,
          },
          corsHeaders
        );
      }

      if (res.status === 403 || errCodes.includes(9109) || /permission|not authorized|unauthorized/i.test(cleanErrMsg)) {
        return jsonResponse(
          502,
          {
            ok: false,
            code: 'CLOUDFLARE_INSUFFICIENT_PERMISSIONS',
            error: `Insufficient Cloudflare token permissions: grant "Workers AI: Read & Edit" for this Account ID (${cleanErrMsg}).`,
          },
          corsHeaders
        );
      }

      if (res.status === 404 || errCodes.includes(7003) || /could not route|account|not found/i.test(cleanErrMsg)) {
        return jsonResponse(
          502,
          {
            ok: false,
            code: 'CLOUDFLARE_INVALID_ACCOUNT',
            error: `Invalid Cloudflare Account ID or FLUX.1 schnell model unavailable (${cleanErrMsg}).`,
          },
          corsHeaders
        );
      }

      return jsonResponse(
        502,
        {
          ok: false,
          code: 'CLOUDFLARE_REQUEST_FAILED',
          error: `Cloudflare FLUX test failed: ${cleanErrMsg}`,
        },
        corsHeaders
      );
    } catch (err: any) {
      return jsonResponse(
        502,
        {
          ok: false,
          code: 'CLOUDFLARE_NETWORK_UNAVAILABLE',
          error: `Network unavailable while contacting Cloudflare Workers AI: ${sanitizeSecretMessage(err, cf.apiToken, cf.accountId)}`,
        },
        corsHeaders
      );
    }
  }

  // 1e. Automatic AI Artwork Queue Controls & Worker Actions
  if (action === 'artwork-set-auto-enabled') {
    const enabled = Boolean(body?.autoEnabled);
    const nowIso = new Date().toISOString();
    const { error } = await auth.mainAdminClient
      .from('ai_artwork_settings')
      .upsert(
        {
          id: 'default',
          auto_enabled: enabled,
          updated_at: nowIso,
          updated_by: auth.owner.userId,
        },
        { onConflict: 'id' }
      );

    if (error) {
      return jsonResponse(400, { error: error.message }, corsHeaders);
    }

    await writeAuditLogBestEffort(auth.mainUserClient, 'ai_artwork_auto_toggled', { auto_enabled: enabled });
    return jsonResponse(200, { ok: true, autoEnabled: enabled }, corsHeaders);
  }

  if (action === 'artwork-queue-status') {
    const [cf, settings] = await Promise.all([
      resolveCloudflareConfig(auth.mainAdminClient),
      readArtworkSettings(auth.mainAdminClient),
    ]);

    const limit = Math.min(Math.max(Number(body?.limit) || 25, 1), 100);
    const offset = Math.max(Number(body?.offset) || 0, 0);
    const statusFilter = typeof body?.statusFilter === 'string' && body.statusFilter.trim() ? body.statusFilter.trim() : null;
    const catalogFilter = typeof body?.catalogFilter === 'string' && isManagedCatalogTarget(body.catalogFilter) ? body.catalogFilter : null;

    if (!settings.tableReady) {
      return jsonResponse(
        200,
        {
          ok: true,
          queueTablesReady: false,
          autoEnabled: settings.autoEnabled,
          cloudflareConfigured: cf.configured,
          quota: {
            blockedUntil: null,
            lastError: null,
            ratelimitRemaining: null,
            ratelimitResetAt: null,
          },
          counts: {
            pending: 0,
            processing: 0,
            retry_wait: 0,
            completed: 0,
            failed: 0,
            total: 0,
          },
          jobs: [],
          totalJobs: 0,
        },
        corsHeaders
      );
    }

    const countStatus = async (statuses: string[]): Promise<number> => {
      let q = auth.mainAdminClient
        .from('ai_artwork_jobs')
        .select('id', { count: 'exact', head: true })
        .in('status', statuses);
      if (catalogFilter) q = q.eq('target_project', catalogFilter);
      const { count } = await q;
      return Number(count) || 0;
    };

    let jobsQuery = auth.mainAdminClient
      .from('ai_artwork_jobs')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (catalogFilter) jobsQuery = jobsQuery.eq('target_project', catalogFilter);
    if (statusFilter === 'processing') {
      jobsQuery = jobsQuery.in('status', ['analyzing', 'generating', 'saving']);
    } else if (statusFilter && statusFilter !== 'all') {
      jobsQuery = jobsQuery.eq('status', statusFilter);
    }

    const [pendingCount, processingCount, retryWaitCount, completedCount, failedCount, jobsRes, statsRes, notifications] = await Promise.all([
      countStatus(['pending']),
      countStatus(['analyzing', 'generating', 'saving']),
      countStatus(['retry_wait']),
      countStatus(['completed']),
      countStatus(['failed']),
      jobsQuery,
      (() => {
        let sq = auth.mainAdminClient
          .from('ai_artwork_jobs')
          .select('status, target_project, song_id, generated_cover_path, generated_cover_url, prompt_summary, analyzed_genre, analyzed_mood, completed_at')
          .limit(2000);
        if (catalogFilter) sq = sq.eq('target_project', catalogFilter);
        return sq;
      })(),
      readArtworkNotifications(auth.mainAdminClient),
    ]);

    const dailyStats = computeArtworkDailyStatsServer(Array.isArray(statsRes?.data) ? statsRes.data : []);
    const unreadNotifications = notifications.reduce((acc, n) => (n.read ? acc : acc + 1), 0);

    return jsonResponse(
      200,
      {
        ok: true,
        queueTablesReady: true,
        autoEnabled: settings.autoEnabled,
        cloudflareConfigured: cf.configured,
        quota: {
          blockedUntil: settings.cloudflareDailyBlockedUntil,
          lastError: settings.cloudflareLastError,
          ratelimitRemaining: settings.cloudflareRatelimitRemaining,
          ratelimitResetAt: settings.cloudflareRatelimitResetAt,
        },
        counts: {
          pending: pendingCount,
          processing: processingCount,
          retry_wait: retryWaitCount,
          completed: completedCount,
          failed: failedCount,
          total: pendingCount + processingCount + retryWaitCount + completedCount + failedCount,
        },
        dailyStats,
        unreadNotifications,
        notifications: notifications.slice(0, 50),
        jobs: (jobsRes.data || []).map((row: Record<string, any>) => enrichJobRow(row)),
        totalJobs: Number(jobsRes.count) || 0,
      },
      corsHeaders
    );
  }

  if (action === 'artwork-gallery') {
    const settings = await readArtworkSettings(auth.mainAdminClient);
    if (!settings.tableReady) {
      return jsonResponse(
        200,
        {
          ok: true,
          queueTablesReady: false,
          items: [],
          totalItems: 0,
          dailyStats: computeArtworkDailyStatsServer([]),
          notifications: [],
          unreadNotifications: 0,
        },
        corsHeaders
      );
    }

    const limit = Math.min(Math.max(Number(body?.limit) || 24, 1), 100);
    const offset = Math.max(Number(body?.offset) || 0, 0);
    const reviewFilter = typeof body?.reviewFilter === 'string' ? body.reviewFilter.trim() : 'all';
    const catalogFilter =
      typeof body?.catalogFilter === 'string' && isManagedCatalogTarget(body.catalogFilter)
        ? body.catalogFilter
        : null;

    const galleryPageSize = 500;
    const allRows: any[] = [];
    let scanOffset = 0;
    while (true) {
      let pageQuery = auth.mainAdminClient
        .from('ai_artwork_jobs')
        .select('*')
        .order('created_at', { ascending: false })
        .range(scanOffset, scanOffset + galleryPageSize - 1);
      if (catalogFilter) pageQuery = pageQuery.eq('target_project', catalogFilter);
      const pageRes = await pageQuery;
      if (pageRes.error) {
        return jsonResponse(400, { error: pageRes.error.message }, corsHeaders);
      }
      const batch = Array.isArray(pageRes.data) ? pageRes.data : [];
      allRows.push(...batch);
      if (batch.length < galleryPageSize) break;
      scanOffset += galleryPageSize;
    }

    const notifications = await readArtworkNotifications(auth.mainAdminClient);
    const dailyStats = computeArtworkDailyStatsServer(allRows);
    const unreadNotifications = notifications.reduce((acc, n) => (n.read ? acc : acc + 1), 0);

    const galleryRows = allRows
      .filter((r: any) => r.status === 'completed' && r.generated_cover_path && hasValidRealCoverUrl(r.generated_cover_url))
      .map((r: any) => enrichJobRow(r))
      .filter((r: any) => {
        if (!reviewFilter || reviewFilter === 'all') return true;
        if (reviewFilter === 'applied') return r.meta.applied || r.meta.reviewStatus === 'applied' || r.meta.reviewStatus === 'approved';
        return r.meta.reviewStatus === reviewFilter;
      });

    return jsonResponse(
      200,
      {
        ok: true,
        queueTablesReady: true,
        items: galleryRows.slice(offset, offset + limit),
        totalItems: galleryRows.length,
        dailyStats,
        notifications: notifications.slice(0, 60),
        unreadNotifications,
      },
      corsHeaders
    );
  }

  if (action === 'artwork-review') {
    const jobId = String(body?.jobId || '').trim();
    const decision = String(body?.decision || '').trim();
    const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 240) : null;

    if (!jobId || (decision !== 'approve' && decision !== 'reject')) {
      return jsonResponse(
        400,
        { error: 'Valid jobId and decision ("approve" or "reject") are required.' },
        corsHeaders
      );
    }

    const { data: jobRow, error: jobErr } = await auth.mainAdminClient
      .from('ai_artwork_jobs')
      .select('*')
      .eq('id', jobId)
      .maybeSingle();

    if (jobErr || !jobRow) {
      return jsonResponse(404, { error: 'Artwork gallery item not found.' }, corsHeaders);
    }

    const project = jobRow.target_project as ManagedCatalogTarget;
    if (!isManagedCatalogTarget(project)) {
      return jsonResponse(403, { error: 'Invalid or protected target project.', code: 'INVALID_PROJECT' }, corsHeaders);
    }

    const coverUrl = String(jobRow.generated_cover_url || '').trim();
    if (!jobRow.generated_cover_path || !hasValidRealCoverUrl(coverUrl)) {
      return jsonResponse(400, { error: 'This job does not contain a saved generated cover image.' }, corsHeaders);
    }

    const currentMeta = parseArtworkJobMetaServer(
      jobRow.prompt_summary,
      String(jobRow.status || ''),
      true,
      jobRow.analyzed_genre,
      jobRow.analyzed_mood
    );
    const nowIso = new Date().toISOString();

    if (decision === 'reject') {
      const updatedMeta = encodeArtworkJobMetaServer({
        ...currentMeta,
        reviewStatus: 'rejected',
        applied: currentMeta.applied,
        reviewedAt: nowIso,
        reviewNote: note,
      });

      const { data: updatedJob, error: updErr } = await auth.mainAdminClient
        .from('ai_artwork_jobs')
        .update({ prompt_summary: updatedMeta, updated_at: nowIso })
        .eq('id', jobId)
        .select('*')
        .maybeSingle();

      if (updErr) {
        return jsonResponse(400, { error: updErr.message }, corsHeaders);
      }

      await appendArtworkNotification(auth.mainAdminClient, {
        type: 'rejected',
        title: 'Cover rejected',
        message: `Rejected generated cover for "${jobRow.song_title || 'Track'}". Existing song artwork was kept unchanged.`,
        jobId,
        songId: jobRow.song_id,
        songTitle: jobRow.song_title || 'Track',
        targetProject: project,
        coverUrl,
      });

      await writeAuditLogBestEffort(auth.mainUserClient, 'ai_artwork_rejected', {
        project,
        song_id: jobRow.song_id,
        job_id: jobId,
      });

      const updatedNotifications = await readArtworkNotifications(auth.mainAdminClient);
      const updatedUnread = updatedNotifications.reduce((acc, n) => (n.read ? acc : acc + 1), 0);

      return jsonResponse(
        200,
        {
          ok: true,
          item: enrichJobRow(updatedJob || jobRow),
          notifications: updatedNotifications.slice(0, 60),
          unreadNotifications: updatedUnread,
        },
        corsHeaders
      );
    }

    // Approve & apply explicitly to the target catalog song record
    const targetCfg = getTargetProjectConfig(project);
    if (!targetCfg.isConfigured) {
      return jsonResponse(
        503,
        { error: `Server credentials missing for ${targetCfg.label}.`, code: 'PROJECT_NOT_CONFIGURED' },
        corsHeaders
      );
    }

    if (!coverUrl.startsWith(targetCfg.url)) {
      return jsonResponse(
        400,
        { error: 'Generated cover URL origin does not match target catalog project.' },
        corsHeaders
      );
    }

    const targetClient = makeTargetClient(targetCfg);
    const updatePayload: Record<string, unknown> = {
      cover_url: coverUrl,
      artwork_url: coverUrl,
      updated_at: nowIso,
    };
    const { error: songUpdateErr } = await executeAdaptiveDbOp(updatePayload, (candPayload) =>
      targetClient.from(targetCfg.tableName).update(candPayload).eq('id', jobRow.song_id).select('id').maybeSingle()
    );

    if (songUpdateErr) {
      return jsonResponse(400, { error: `Failed to apply cover to song: ${songUpdateErr.message}` }, corsHeaders);
    }

    const updatedMeta = encodeArtworkJobMetaServer({
      ...currentMeta,
      reviewStatus: 'approved',
      applied: true,
      appliedAt: nowIso,
      reviewedAt: nowIso,
      reviewNote: note,
    });

    const { data: updatedJob, error: updErr } = await auth.mainAdminClient
      .from('ai_artwork_jobs')
      .update({ prompt_summary: updatedMeta, updated_at: nowIso })
      .eq('id', jobId)
      .select('*')
      .maybeSingle();

    if (updErr) {
      return jsonResponse(400, { error: updErr.message }, corsHeaders);
    }

    await appendArtworkNotification(auth.mainAdminClient, {
      type: 'approved',
      title: 'Cover approved & applied',
      message: `Applied ${currentMeta.character || 'anime'} cover to "${jobRow.song_title || 'Track'}" in ${targetCfg.label}.`,
      jobId,
      songId: jobRow.song_id,
      songTitle: jobRow.song_title || 'Track',
      targetProject: project,
      coverUrl,
    });

    await writeAuditLogBestEffort(auth.mainUserClient, 'ai_artwork_approved_applied', {
      project,
      song_id: jobRow.song_id,
      job_id: jobId,
    });

    const updatedNotifications = await readArtworkNotifications(auth.mainAdminClient);
    const updatedUnread = updatedNotifications.reduce((acc, n) => (n.read ? acc : acc + 1), 0);

    return jsonResponse(
      200,
      {
        ok: true,
        item: enrichJobRow(updatedJob || jobRow),
        notifications: updatedNotifications.slice(0, 60),
        unreadNotifications: updatedUnread,
      },
      corsHeaders
    );
  }

  if (action === 'artwork-notifications-mark-read') {
    const notificationId = typeof body?.notificationId === 'string' ? body.notificationId.trim() : '';
    const markAll = Boolean(body?.markAll);
    const existing = await readArtworkNotifications(auth.mainAdminClient);
    const updated = existing.map((n) =>
      markAll || (notificationId && n.id === notificationId) ? { ...n, read: true } : n
    );
    await auth.mainAdminClient
      .from('ai_artwork_settings')
      .upsert(
        {
          id: NOTIFICATIONS_SETTINGS_ID,
          auto_enabled: true,
          cloudflare_last_error: JSON.stringify(updated),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'id' }
      );
    const unreadNotifications = updated.reduce((acc, n) => (n.read ? acc : acc + 1), 0);
    return jsonResponse(200, { ok: true, unreadNotifications, notifications: updated.slice(0, 60) }, corsHeaders);
  }

  if (action === 'scan-missing-covers') {
    const settings = await readArtworkSettings(auth.mainAdminClient);
    if (!settings.tableReady) {
      return jsonResponse(
        400,
        {
          error: 'Artwork queue tables missing on JTEC Main. Run supabase/migrations/005_ai_artwork_pipeline.sql first.',
          code: 'QUEUE_TABLE_MISSING',
        },
        corsHeaders
      );
    }

    const requestedTarget = body?.targetProject;
    const targetsToScan: ManagedCatalogTarget[] =
      requestedTarget === 'all' || !requestedTarget
        ? ['love_chill', 'afrobeat', 'nasheed']
        : isManagedCatalogTarget(requestedTarget)
        ? [requestedTarget]
        : [];

    if (targetsToScan.length === 0) {
      return jsonResponse(403, { error: 'Invalid or protected target project.', code: 'INVALID_PROJECT' }, corsHeaders);
    }

    const perCatalogSummary: Record<string, { scanned: number; missingCover: number; queued: number; alreadyQueued: number; error?: string }> = {};
    let totalQueued = 0;
    let totalMissing = 0;

    for (const catalogKey of targetsToScan) {
      const targetCfg = getTargetProjectConfig(catalogKey);
      if (!targetCfg.isConfigured) {
        perCatalogSummary[catalogKey] = {
          scanned: 0,
          missingCover: 0,
          queued: 0,
          alreadyQueued: 0,
          error: `Server secrets missing for ${targetCfg.label}`,
        };
        continue;
      }

      try {
        const targetClient = makeTargetClient(targetCfg);
        const { rows } = await listAllSongs(targetClient, targetCfg.tableName);
        let missing = 0;
        let queued = 0;
        let alreadyQueued = 0;

        for (const row of rows) {
          const coverCheck = inspectSongCoverFields(row);
          if (coverCheck.hasValidCover) continue;
          missing += 1;
          const res = await enqueueSongArtworkJobIfNeeded({
            mainAdminClient: auth.mainAdminClient,
            targetProject: catalogKey,
            song: row,
          });
          if (res.queued) queued += 1;
          else if (res.reason === 'already_queued') alreadyQueued += 1;
        }

        totalMissing += missing;
        totalQueued += queued;
        perCatalogSummary[catalogKey] = {
          scanned: rows.length,
          missingCover: missing,
          queued,
          alreadyQueued,
        };
      } catch (err: any) {
        perCatalogSummary[catalogKey] = {
          scanned: 0,
          missingCover: 0,
          queued: 0,
          alreadyQueued: 0,
          error: err?.message || 'Catalog scan failed.',
        };
      }
    }

    await writeAuditLogBestEffort(auth.mainUserClient, 'ai_artwork_catalog_scanned', {
      targets: targetsToScan,
      total_missing: totalMissing,
      total_queued: totalQueued,
    });

    return jsonResponse(
      200,
      {
        ok: true,
        totalMissing,
        totalQueued,
        catalogs: perCatalogSummary,
      },
      corsHeaders
    );
  }

  if (action === 'process-artwork-queue') {
    const batchSize = Number(body?.batchSize) || 2;
    const targetProjectFilter = isManagedCatalogTarget(body?.targetProject) ? body.targetProject : null;
    const targetJobId = typeof body?.jobId === 'string' && body.jobId.trim() ? body.jobId.trim() : null;
    const forceRunRetryWait = Boolean(body?.forceRunRetryWait);
    try {
      const result = await processArtworkQueueBatch({
        mainAdminClient: auth.mainAdminClient,
        mainUserClient: auth.mainUserClient,
        batchSize,
        targetProjectFilter,
        targetJobId,
        forceRunRetryWait,
      });

      if (result.reason === 'CLOUDFLARE_NOT_CONFIGURED') {
        return jsonResponse(
          503,
          {
            ok: false,
            code: 'CLOUDFLARE_NOT_CONFIGURED',
            error: 'Cloudflare Workers AI is not configured. Add Account ID & API Token first.',
          },
          corsHeaders
        );
      }

      return jsonResponse(200, { ok: true, ...result }, corsHeaders);
    } catch (err: any) {
      return jsonResponse(500, { error: err?.message || 'Queue processing error.' }, corsHeaders);
    }
  }

  if (action === 'artwork-retry-failed') {
    const includeRetryWait = Boolean(body?.includeRetryWait ?? true);
    const catalogFilter = isManagedCatalogTarget(body?.targetProject) ? body.targetProject : null;
    const statuses = includeRetryWait ? ['failed', 'retry_wait'] : ['failed'];

    let q = auth.mainAdminClient
      .from('ai_artwork_jobs')
      .update({
        status: 'pending',
        attempts: 0,
        next_retry_at: null,
        error_message: null,
        updated_at: new Date().toISOString(),
      })
      .in('status', statuses);
    if (catalogFilter) q = q.eq('target_project', catalogFilter);

    const { data, error } = await q.select('id');
    if (error) {
      return jsonResponse(400, { error: error.message }, corsHeaders);
    }

    // Clear daily cooldown override only when admin explicitly retries
    await auth.mainAdminClient
      .from('ai_artwork_settings')
      .upsert(
        {
          id: 'default',
          cloudflare_daily_blocked_until: null,
          cloudflare_last_error: null,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'id' }
      )
      .then(() => {}, () => {});

    return jsonResponse(
      200,
      { ok: true, resetCount: Array.isArray(data) ? data.length : 0 },
      corsHeaders
    );
  }

  if (action === 'enqueue-artwork-job') {
    const targetProject = body?.targetProject as ManagedCatalogTarget;
    const songId = String(body?.songId || '').trim();
    const forceRegenerate = Boolean(body?.forceRegenerate);
    const characterHint = typeof body?.characterHint === 'string' ? body.characterHint.trim().slice(0, 80) : undefined;
    const rawAnalysisSource = body?.analysisSource;
    const analysisSource: ArtworkAnalysisSource | undefined =
      rawAnalysisSource === 'metadata_plus_audio_sample' || rawAnalysisSource === 'metadata'
        ? rawAnalysisSource
        : undefined;
    const analysisSummary =
      typeof body?.analysisSummary === 'string' ? body.analysisSummary.trim().slice(0, 220) : undefined;
    if (!isManagedCatalogTarget(targetProject) || !songId) {
      return jsonResponse(400, { error: 'Valid targetProject and songId are required.' }, corsHeaders);
    }

    const targetCfg = getTargetProjectConfig(targetProject);
    if (!targetCfg.isConfigured) {
      return jsonResponse(
        503,
        { error: `Server credentials missing for ${targetCfg.label}.`, code: 'PROJECT_NOT_CONFIGURED' },
        corsHeaders
      );
    }

    const targetClient = makeTargetClient(targetCfg);
    const { data: songRow, error: songErr } = await targetClient
      .from(targetCfg.tableName)
      .select('*')
      .eq('id', songId)
      .maybeSingle();

    if (songErr || !songRow) {
      return jsonResponse(404, { error: songErr?.message || 'Song not found in target catalog.' }, corsHeaders);
    }

    const res = await enqueueSongArtworkJobIfNeeded({
      mainAdminClient: auth.mainAdminClient,
      targetProject,
      song: songRow,
      forceRegenerate,
      characterHint,
      analysisSource,
      analysisSummary,
    });

    return jsonResponse(200, { ok: true, ...res, job: res.job ? enrichJobRow(res.job) : null }, corsHeaders);
  }

  // 2. Privileged recursive Storage Monitor stats across the 3 music projects
  if (action === 'storage-stats') {
    const results: Record<string, unknown> = {};
    for (const key of ['jtec_main', 'nasheed', 'love_chill', 'afrobeat'] as ManagedCatalogTarget[]) {
      const cfg = getTargetProjectConfig(key);
      if (!cfg.isConfigured) {
        results[key] = {
          categoryKey: key,
          projectName: cfg.label,
          isConfigured: false,
          musicFilesCount: 0,
          musicBytes: 0,
          artworkFilesCount: 0,
          artworkBytes: 0,
          totalBytes: 0,
          recentUploads: [],
          error: `Server credentials missing for ${cfg.label}.`,
        };
        continue;
      }

      try {
        const targetClient = makeTargetClient(cfg);
        const musicRes = await measureBucketRecursive(targetClient, cfg.musicBucket);
        if (musicRes.error) {
          throw new Error(`Music bucket error: ${musicRes.error}`);
        }
        const artworkRes = await measureBucketRecursive(targetClient, cfg.artworkBucket);
        if (artworkRes.error) {
          throw new Error(`Artwork bucket error: ${artworkRes.error}`);
        }

        let recentUploads: Array<{ title: string; artist: string; date: string; size: number }> = [];
        const { data: recentRows, error: recentErr } = await targetClient
          .from(cfg.tableName)
          .select('title, artist, created_at, file_size')
          .order('created_at', { ascending: false })
          .limit(5);

        if (recentErr) {
          throw new Error(`Database query failed: ${recentErr.message}`);
        }

        recentUploads = (recentRows || []).map((r: any) => ({
          title: r.title || 'Untitled',
          artist: r.artist || 'Unknown Artist',
          date: r.created_at ? new Date(r.created_at).toLocaleDateString() : 'Recent',
          size: Number(r.file_size) || 0,
        }));

        results[key] = {
          categoryKey: key,
          projectName: cfg.label,
          isConfigured: true,
          musicFilesCount: musicRes.count,
          musicBytes: musicRes.bytes,
          artworkFilesCount: artworkRes.count,
          artworkBytes: artworkRes.bytes,
          totalBytes: musicRes.bytes + artworkRes.bytes,
          recentUploads,
        };
      } catch (err: any) {
        results[key] = {
          categoryKey: key,
          projectName: cfg.label,
          isConfigured: true,
          musicFilesCount: 0,
          musicBytes: 0,
          artworkFilesCount: 0,
          artworkBytes: 0,
          totalBytes: 0,
          recentUploads: [],
          error: err?.message || 'Failed to measure storage',
        };
      }
    }

    return jsonResponse(200, { ok: true, stats: results }, corsHeaders);
  }

  // Reject unknown/unsupported actions explicitly before project validation so global actions never misreport INVALID_PROJECT
  if (!PROJECT_SCOPED_ACTIONS.has(action)) {
    return jsonResponse(
      400,
      {
        error: `Action "${action}" is not supported by this deployed music-admin Edge Function.`,
        code: 'UNKNOWN_ACTION',
        version: EDGE_FUNCTION_VERSION,
      },
      corsHeaders
    );
  }

  // All remaining project-scoped actions require explicit valid targetProject (never JTEC Party)
  const targetProject = body?.targetProject as ManagedCatalogTarget;
  if (!isManagedCatalogTarget(targetProject)) {
    return jsonResponse(
      403,
      { error: 'Invalid or protected target project. Only jtec_main, nasheed, love_chill, and afrobeat are permitted.', code: 'INVALID_PROJECT' },
      corsHeaders
    );
  }

  const cfg = getTargetProjectConfig(targetProject);
  if (!cfg.isConfigured) {
    return jsonResponse(
      503,
      {
        error: `Server credentials for ${cfg.label} (${targetProject}) are not configured in Edge Function secrets.`,
        code: 'PROJECT_NOT_CONFIGURED',
        missingEnvHints: cfg.missingEnvHints,
      },
      corsHeaders
    );
  }

  const targetClient = makeTargetClient(cfg);

  try {
    if (action === 'list-songs') {
      const limit = typeof body?.limit === 'number' && body.limit > 0 ? body.limit : undefined;
      const offset = typeof body?.offset === 'number' && body.offset >= 0 ? body.offset : 0;
      const search = typeof body?.search === 'string' ? body.search : undefined;
      const includeStorageAudit = body?.includeStorageAudit === true;

      const listRes = await listAllSongs(targetClient, cfg.tableName, { limit, offset, search });
      const storageAudit = includeStorageAudit
        ? await measureBucketRecursive(targetClient, cfg.musicBucket)
        : null;

      return jsonResponse(
        200,
        {
          ok: true,
          rows: listRes.rows,
          totalCount: listRes.totalCount,
          projectUrl: cfg.url,
          musicBucket: cfg.musicBucket,
          artworkBucket: cfg.artworkBucket,
          storageAudioCount: storageAudit ? (storageAudit.error ? null : storageAudit.count) : null,
          storageAuditError: storageAudit ? storageAudit.error || null : null,
        },
        corsHeaders
      );
    }

    if (action === 'create-upload-url') {
      const bucketKind = body?.bucket === 'artwork' ? 'artwork' : 'music';
      const bucketName = bucketKind === 'artwork' ? cfg.artworkBucket : cfg.musicBucket;
      const safePath = validateSafeObjectPath(String(body?.path || ''), bucketKind);
      const upsert = Boolean(body?.upsert);

      const { data, error } = await targetClient.storage
        .from(bucketName)
        .createSignedUploadUrl(safePath, { upsert });
      if (error || !data?.signedUrl || !data?.token) {
        return jsonResponse(400, { error: error?.message || 'Could not create signed upload URL.' }, corsHeaders);
      }

      const { data: pubData } = targetClient.storage.from(bucketName).getPublicUrl(safePath);
      return jsonResponse(
        200,
        {
          ok: true,
          signedUrl: data.signedUrl,
          token: data.token,
          path: safePath,
          bucket: bucketName,
          publicUrl: pubData?.publicUrl || '',
          tusEndpoint: deriveDirectStorageTusEndpoint(cfg.url),
        },
        corsHeaders
      );
    }

    if (action === 'cleanup-upload') {
      const removedAudio: string[] = [];
      const removedCovers: string[] = [];

      const rawAudioPath = body?.audioPath ? String(body.audioPath).trim() : '';
      if (rawAudioPath) {
        const safeAudioPath = validateSafeObjectPath(rawAudioPath, 'music');
        const referenced = await isAudioPathReferencedInTable(targetClient, cfg.tableName, safeAudioPath);
        if (!referenced) {
          const { error: rmErr } = await targetClient.storage.from(cfg.musicBucket).remove([safeAudioPath]);
          if (!rmErr) removedAudio.push(safeAudioPath);
        }
      }

      const rawCoverPath = body?.coverPath ? String(body.coverPath).trim() : '';
      if (rawCoverPath) {
        const safeCoverPath = validateSafeObjectPath(rawCoverPath, 'artwork');
        const referenced = await isCoverPathReferencedInTable(targetClient, cfg.tableName, safeCoverPath);
        if (!referenced) {
          const { error: rmErr } = await targetClient.storage.from(cfg.artworkBucket).remove([safeCoverPath]);
          if (!rmErr) removedCovers.push(safeCoverPath);
        }
      }

      return jsonResponse(200, { ok: true, removedAudio, removedCovers }, corsHeaders);
    }

    if (action === 'insert-song') {
      const song = body?.song;
      if (!song || typeof song.title !== 'string' || !song.title.trim()) {
        return jsonResponse(400, { error: 'Song title is required.' }, corsHeaders);
      }

      const filePath = validateSafeObjectPath(String(song.storage_path || song.file_path || '').trim(), 'music');
      const audioUrl = String(song.public_url || song.audio_url || '').trim();
      const coverCheck = inspectSongCoverFields(song);
      // Never persist synthetic SVG placeholders or known fallback icon paths as real artwork; leave empty so pipeline generates cover
      const coverUrl = coverCheck.hasValidCover && coverCheck.validCoverUrl ? coverCheck.validCoverUrl : '';
      const fileHash = String(song.file_hash || `sha256_${Date.now()}`).trim();
      const uploadedCoverPath = body?.uploadedCoverPath
        ? validateSafeObjectPath(String(body.uploadedCoverPath), 'artwork')
        : null;

      // Idempotent duplicate check before inserting so retried interrupted uploads never create duplicate DB rows
      const existingRow = await findExistingSongByPathOrHash(targetClient, cfg.tableName, filePath, fileHash);
      if (existingRow) {
        const existingPath = String(existingRow.storage_path || existingRow.file_path || '').trim();
        if (existingPath && existingPath !== filePath) {
          await targetClient.storage.from(cfg.musicBucket).remove([filePath]).catch(() => {});
          if (uploadedCoverPath) {
            await targetClient.storage.from(cfg.artworkBucket).remove([uploadedCoverPath]).catch(() => {});
          }
        }
        return jsonResponse(200, { ok: true, row: existingRow, deduplicated: true }, corsHeaders);
      }

      const insertPayload = {
        title: song.title.trim().slice(0, 250),
        artist: String(song.artist || 'Unknown Artist').trim().slice(0, 250) || 'Unknown Artist',
        album: String(song.album || 'Single').trim().slice(0, 250) || 'Single',
        genre: String(song.genre || 'Music').trim().slice(0, 120) || 'Music',
        duration: Number(song.duration) || 0,
        file_name: String(song.file_name || 'track.mp3').trim().slice(0, 250) || 'track.mp3',
        file_path: filePath,
        storage_path: filePath,
        file_size: Number(song.file_size) || 0,
        file_type: String(song.file_type || 'audio/mpeg').trim().slice(0, 120) || 'audio/mpeg',
        audio_url: audioUrl,
        public_url: audioUrl,
        cover_url: coverUrl,
        artwork_url: coverUrl,
        file_hash: fileHash,
      };

      const { data: inserted, error: insertErr } = await executeAdaptiveDbOp(insertPayload, (candidate) =>
        targetClient.from(cfg.tableName).insert(candidate).select('*').maybeSingle()
      );

      if (insertErr) {
        // Safe cleanup of newly uploaded objects if database insert failed
        const referencedAudio = await isAudioPathReferencedInTable(targetClient, cfg.tableName, filePath);
        if (filePath && !referencedAudio) {
          await targetClient.storage.from(cfg.musicBucket).remove([filePath]).catch(() => {});
        }
        if (uploadedCoverPath) {
          const referencedCover = await isCoverPathReferencedInTable(targetClient, cfg.tableName, uploadedCoverPath);
          if (!referencedCover) {
            await targetClient.storage.from(cfg.artworkBucket).remove([uploadedCoverPath]).catch(() => {});
          }
        }
        return jsonResponse(400, { error: `Database insert failed: ${insertErr.message}` }, corsHeaders);
      }

      await writeAuditLogBestEffort(auth.mainUserClient, 'song_uploaded', {
        project: targetProject,
        song_id: inserted?.id || null,
        title: insertPayload.title,
        file_path: filePath,
      });

      // Automatically enqueue AI artwork job when uploaded track has no valid cover (never blocks upload)
      let artworkJob: Record<string, any> | null = null;
      if (inserted && !hasValidRealCoverUrl(coverUrl)) {
        try {
          const settings = await readArtworkSettings(auth.mainAdminClient);
          if (settings.tableReady && settings.autoEnabled) {
            const enq = await enqueueSongArtworkJobIfNeeded({
              mainAdminClient: auth.mainAdminClient,
              targetProject,
              song: inserted,
            });
            artworkJob = enq.job || null;
            const runtime = (globalThis as any).EdgeRuntime;
            if (enq.queued && runtime && typeof runtime.waitUntil === 'function') {
              runtime.waitUntil(
                processArtworkQueueBatch({
                  mainAdminClient: auth.mainAdminClient,
                  mainUserClient: auth.mainUserClient,
                  batchSize: 1,
                  targetProjectFilter: targetProject,
                }).catch(() => {})
              );
            }
          }
        } catch {
          // Artwork automation failure must never block or fail music upload
        }
      }

      return jsonResponse(200, { ok: true, row: inserted, artworkJob }, corsHeaders);
    }

    if (action === 'update-song') {
      const songId = String(body?.songId || '').trim();
      const meta = body?.metadata || {};
      if (!songId || typeof meta.title !== 'string' || !meta.title.trim()) {
        return jsonResponse(400, { error: 'Song ID and title are required.' }, corsHeaders);
      }

      const updatePayload: Record<string, unknown> = {
        title: meta.title.trim().slice(0, 250),
        artist: String(meta.artist || 'Unknown Artist').trim().slice(0, 250) || 'Unknown Artist',
        album: String(meta.album || 'Single').trim().slice(0, 250) || 'Single',
        genre: String(meta.genre || 'Music').trim().slice(0, 120) || 'Music',
        updated_at: new Date().toISOString(),
      };
      if (typeof meta.mood === 'string') {
        updatePayload.mood = meta.mood.trim().slice(0, 120);
      }

      const { data: updated, error: updateErr } = await executeAdaptiveDbOp(updatePayload, (candidate) =>
        targetClient.from(cfg.tableName).update(candidate).eq('id', songId).select('*').maybeSingle()
      );

      if (updateErr) {
        return jsonResponse(400, { error: updateErr.message }, corsHeaders);
      }

      await writeAuditLogBestEffort(auth.mainUserClient, 'song_edited', {
        project: targetProject,
        song_id: songId,
        title: updatePayload.title,
      });

      return jsonResponse(200, { ok: true, row: updated }, corsHeaders);
    }

    if (action === 'replace-song-audio') {
      const songId = String(body?.songId || '').trim();
      const newPath = validateSafeObjectPath(String(body?.newPath || ''), 'music');
      const newPublicUrl = String(body?.publicUrl || '').trim();
      const oldPath = body?.oldPath ? String(body.oldPath).trim() : '';

      if (!songId || !newPublicUrl) {
        return jsonResponse(400, { error: 'Song ID and new audio URL are required.' }, corsHeaders);
      }

      const updatePayload = {
        file_path: newPath,
        storage_path: newPath,
        audio_url: newPublicUrl,
        public_url: newPublicUrl,
        file_name: String(body?.fileName || 'track.mp3').trim().slice(0, 250),
        file_size: Number(body?.fileSize) || 0,
        file_type: String(body?.fileType || 'audio/mpeg').trim().slice(0, 120),
        duration: Number(body?.duration) || 0,
        updated_at: new Date().toISOString(),
      };

      const { data: updated, error: updateErr } = await executeAdaptiveDbOp(updatePayload, (candidate) =>
        targetClient.from(cfg.tableName).update(candidate).eq('id', songId).select('*').maybeSingle()
      );

      if (updateErr) {
        await targetClient.storage.from(cfg.musicBucket).remove([newPath]).catch(() => {});
        return jsonResponse(400, { error: updateErr.message }, corsHeaders);
      }

      if (oldPath && oldPath !== newPath) {
        await targetClient.storage.from(cfg.musicBucket).remove([oldPath]).catch(() => {});
      }

      await writeAuditLogBestEffort(auth.mainUserClient, 'song_replaced', {
        project: targetProject,
        song_id: songId,
        audio_changed: true,
        file_path: newPath,
      });

      return jsonResponse(200, { ok: true, row: updated }, corsHeaders);
    }

    if (action === 'replace-song-cover') {
      const songId = String(body?.songId || '').trim();
      const newCoverUrl = String(body?.newCoverUrl || '').trim();
      const oldCoverUrl = body?.oldCoverUrl ? String(body.oldCoverUrl).trim() : '';

      if (!songId || !newCoverUrl) {
        return jsonResponse(400, { error: 'Song ID and new cover URL are required.' }, corsHeaders);
      }

      const updatePayload = {
        cover_url: newCoverUrl,
        artwork_url: newCoverUrl,
        updated_at: new Date().toISOString(),
      };

      const { data: updated, error: updateErr } = await executeAdaptiveDbOp(updatePayload, (candidate) =>
        targetClient.from(cfg.tableName).update(candidate).eq('id', songId).select('*').maybeSingle()
      );

      if (updateErr) {
        const uploadedCoverPath = extractArtworkPath(newCoverUrl, cfg.artworkBucket);
        if (uploadedCoverPath) {
          await targetClient.storage.from(cfg.artworkBucket).remove([uploadedCoverPath]).catch(() => {});
        }
        return jsonResponse(400, { error: updateErr.message }, corsHeaders);
      }

      const oldArtworkPath = extractArtworkPath(oldCoverUrl, cfg.artworkBucket);
      const newArtworkPath = extractArtworkPath(newCoverUrl, cfg.artworkBucket);
      if (oldArtworkPath && oldArtworkPath !== newArtworkPath) {
        await targetClient.storage.from(cfg.artworkBucket).remove([oldArtworkPath]).catch(() => {});
      }

      await writeAuditLogBestEffort(auth.mainUserClient, 'song_replaced', {
        project: targetProject,
        song_id: songId,
        cover_changed: true,
      });

      return jsonResponse(200, { ok: true, row: updated }, corsHeaders);
    }

    if (action === 'delete-song') {
      const songId = String(body?.songId || '').trim();
      if (!songId) {
        return jsonResponse(400, { error: 'Song ID is required.' }, corsHeaders);
      }

      const { data: existingRow } = await targetClient
        .from(cfg.tableName)
        .select('*')
        .eq('id', songId)
        .maybeSingle();

      const { error: deleteErr } = await targetClient
        .from(cfg.tableName)
        .delete()
        .eq('id', songId);

      if (deleteErr) {
        return jsonResponse(400, { error: deleteErr.message }, corsHeaders);
      }

      const audioPath =
        (typeof existingRow?.storage_path === 'string' && existingRow.storage_path.trim()) ||
        (typeof existingRow?.file_path === 'string' && existingRow.file_path.trim()) ||
        (typeof body?.filePath === 'string' ? body.filePath.trim() : '');

      if (audioPath) {
        await targetClient.storage.from(cfg.musicBucket).remove([audioPath]).catch(() => {});
      }

      const coverUrl =
        (typeof existingRow?.artwork_url === 'string' && existingRow.artwork_url.trim()) ||
        (typeof existingRow?.cover_url === 'string' && existingRow.cover_url.trim()) ||
        (typeof body?.coverUrl === 'string' ? body.coverUrl.trim() : '');
      const coverPath = extractArtworkPath(coverUrl, cfg.artworkBucket);
      if (coverPath) {
        await targetClient.storage.from(cfg.artworkBucket).remove([coverPath]).catch(() => {});
      }

      await writeAuditLogBestEffort(auth.mainUserClient, 'song_deleted', {
        project: targetProject,
        song_id: songId,
        file_path: audioPath || null,
      });

      return jsonResponse(200, { ok: true }, corsHeaders);
    }

    return jsonResponse(400, { error: `Unknown action "${action}".` }, corsHeaders);
  } catch (err: any) {
    return jsonResponse(500, { error: err?.message || 'Internal server error.' }, corsHeaders);
  }
});
