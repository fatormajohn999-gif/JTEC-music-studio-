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

type CharacterResearchStatus =
  | 'idle'
  | 'RESEARCHING'
  | 'CHARACTER_VERIFIED'
  | 'GENERATING'
  | 'UPLOADING'
  | 'COMPLETED'
  | 'RESEARCH_FAILED'
  | 'GENERATION_FAILED'
  | 'UPLOAD_FAILED';

type CharacterResearchTrustTier = 'official' | 'database' | 'encyclopedia';

interface CharacterResearchSource {
  title: string;
  url: string;
  domain: string;
  trustTier: CharacterResearchTrustTier;
}

interface CharacterResearchRecord {
  character: string;
  verified: boolean;
  faceStructure: string;
  hairstyleAndColor: string;
  eyes: string;
  clothingAndAccessories: string;
  distinctiveMarkings: string;
  specificDetails: string;
  visualSummary: string;
  sources: CharacterResearchSource[];
  researchMethod: 'gemini_google_search' | 'reference_web_lookup';
  researchedAt: string;
  cached?: boolean;
}

type ArtworkScenarioType =
  | 'action'
  | 'emotional'
  | 'peaceful'
  | 'dramatic'
  | 'interaction';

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
  researchStatus?: CharacterResearchStatus;
  researchVerified?: boolean;
  researchSummary?: string | null;
  researchSources?: CharacterResearchSource[];
  researchMethod?: 'gemini_google_search' | 'reference_web_lookup' | null;
  researchCached?: boolean;
  researchedAt?: string | null;
  researchError?: string | null;
  scenarioType?: ArtworkScenarioType;
  lighting?: string;
  composition?: string;
  cameraAngle?: string;
  generationSeed?: number;
  promptSignature?: string;
  imageHash?: string;
  bodySignature?: string;
  reusedFromJobId?: string | null;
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
  signatureProps: string;
  moodTags: ArtworkMoodTag[];
  expressions: string[];
  poses: string[];
  scenes: string[];
  cameraAngles: string[];
}

const NARUTO_CHARACTER_PROFILES: NarutoCharacterProfile[] = [
  {
    name: 'Naruto Uzumaki',
    visual: 'Naruto Uzumaki (teenage Shippuden shinobi, age 16–17), bright golden-yellow spiky hair jutting in sharp tufts, vivid cerulean-blue eyes, three distinct black whisker marks across each tanned cheek, navy-blue metal Konoha leaf forehead protector headband tied around his forehead with trailing cloth ribbons, orange-and-black high-collar Shippuden tracksuit jacket with black shoulders and red Uzumaki spiral emblem on the back, matching orange shinobi pants, white calf bandages, dark blue open-toe shinobi sandals',
    signatureProps: 'swirling bright sky-blue Rasengan chakra sphere in his palm or fluttering wind currents',
    moodTags: ['energetic', 'inspirational', 'peaceful'],
    expressions: [
      'determined fierce grin filled with unwavering willpower',
      'warm hopeful smile looking out toward the golden horizon',
      'focused resolute eyes shining with fierce inner strength',
      'quiet bittersweet reflection softened by evening rain on his cheek',
      'playful celebratory laugh beside glowing festival warmth',
      'serene calm gaze resting silently beneath drifting clouds',
    ],
    poses: [
      'standing heroically at the cliff edge with jacket fluttering in the wind and arms relaxed at his sides',
      'leaping forward dynamically through sunlit sky with one palm cradling a swirling blue chakra sphere',
      'glancing back over his shoulder in three-quarter view as breeze lifts his golden hair and headband tails',
      'seated thoughtfully on a weathered wooden swing beside a glowing twilight tree',
      'walking through warm bustling lantern light holding a steaming ramen bowl with relaxed stride',
      'kneeling briefly atop a mist-wrapped stone monument with one hand resting on his knee and eyes scanning the horizon',
    ],
    scenes: [
      'high rocky mountain ridge overlooking the sprawling Hidden Leaf Village rooftops, wooden watchtowers, and Hokage stone faces at golden sunrise',
      'sweeping Konoha canyon path beside towering ancient cedar trees and drifting morning clouds',
      'dramatic Valley of the End waterfall gorge drenched in warm sunset rays and rising mist',
      'quiet rain-speckled wooden village bridge glowing softly with amber lantern reflections across dark ripples',
      'warm evening Hidden Leaf Ichiraku street corner lined with drifting paper lanterns and friendly background silhouettes',
      'sunlit mossy forest clearing dappled with floating golden pollen beside a mirror-still alpine lake',
    ],
    cameraAngles: [
      'wide cinematic low-angle establishing shot with expansive sky',
      'dynamic three-quarter action framing with motion wind streaks',
      'heroic medium-wide film shot with layered foreground leaves and distant village depth',
      'intimate over-the-shoulder sunset medium shot with soft lantern foreground bokeh',
      'reflective symmetrical lakeside wide composition capturing crystal water reflections',
      'dramatic high-angle crane shot sweeping down over storm-lit canyon cliffs',
    ],
  },
  {
    name: 'Sasuke Uchiha',
    visual: 'Sasuke Uchiha (teenage Shippuden shinobi, age 16–17), jet-black raven spiky hair flaring backward in sharp duck-tail points with long straight bangs framing his pale sharp face, intense dark onyx or glowing crimson three-tomoe Sharingan eyes, crisp white short-sleeve kimono-style open-chest shirt exposing collarbone, dark navy hakama sash cloth over black trousers, thick braided purple rope belt tied around his waist, dark blue wrist forearm guards, black sandals',
    signatureProps: 'straight-bladed black-hilted Kusanagi katana and crackling blue-white lightning arcs (Chidori)',
    moodTags: ['dark', 'sad', 'energetic'],
    expressions: [
      'stoic cold side-glance filled with quiet intensity',
      'brooding emotional gaze softened by falling rain on his pale cheeks',
      'sharp fearless battle focus lit by crackling electric blue sparks',
    ],
    poses: [
      'poised crouch atop a wet wooden shrine torii beam gripping his straight katana hilt',
      'solitary three-quarter stance walking slowly through drifting rain and mist with cloak fluttering',
      'dramatic battle-ready lunge trailing crisp electric lightning bolts across his forearm',
    ],
    scenes: [
      'storm-swept midnight stone bridge over dark roaring water illuminated by distant cobalt lightning',
      'abandoned moonlit Uchiha stone shrine courtyard drifting with faint embers and silver fog',
      'rain-soaked ancient bamboo forest path glowing with cold sapphire moonlight reflections',
    ],
    cameraAngles: [
      'cinematic Dutch-angle medium-wide shot with dramatic rim lighting',
      'moody wide establishing frame emphasizing solitude and towering dark architecture',
      'intense over-the-shoulder profile with foreground rain streaks and shallow depth of field',
    ],
  },
  {
    name: 'Sakura Haruno',
    visual: 'Sakura Haruno (teenage Shippuden kunoichi, age 16–17), distinctive pastel bubblegum-pink chin-length bob hair with parted bangs curving softly around her face, vivid emerald-green eyes, slim athletic build, red cloth headband resting cleanly across her hair crown with metal Konoha leaf plate in front, crimson sleeveless qipao-inspired fitted tunic with white circular crest on the back over dark charcoal compression shorts, black elbow protectors, short black fingerless combat gloves, dark blue shinobi boots',
    signatureProps: 'delicate glowing emerald-green medical chakra mist around her palms or swirling pink sakura petals',
    moodTags: ['romantic', 'inspirational', 'energetic'],
    expressions: [
      'radiant confident smile warmed by afternoon sunlight',
      'tender emotional twilight glance catching drifting pink petals',
      'fierce unwavering battle resolve with glowing green eyes',
    ],
    poses: [
      'graceful three-quarter standing frame beneath falling cherry blossom petals with one hand gently raised',
      'powerful dynamic mid-air descent gathering crisp green chakra glow around her gloved fist',
      'serene side-profile resting by a wooden bridge railing gazing at sunset reflections',
    ],
    scenes: [
      'blooming Hidden Leaf spring avenue framed by traditional timber houses and sweeping sakura canopies at rose-gold sunset',
      'tranquil mossy stone temple garden reflecting swirling pink blossoms across clear pond water',
      'warm twilight festival bridge lined with glowing coral paper lanterns above a calm river',
    ],
    cameraAngles: [
      'soft cinematic medium-wide film shot with foreground bokeh cherry blossom petals',
      'dynamic low-angle action shot capturing wind-swept hair and tunic movement',
      'poetic side-angle widescreen-style square composition with golden backlighting',
    ],
  },
  {
    name: 'Kakashi Hatake',
    visual: 'Kakashi Hatake (adult Shippuden elite jonin, age 29–30), gravity-defying spiky silver-white hair swept sharply upward and sideways, dark blue fabric face mask covering his entire lower face from nose bridge to chin, dark blue metal Konoha leaf headband worn tilted down over his left eye, calm sharp dark right eye, thin vertical scar across left brow when visible, dark green padded Konoha flak vest with chest scrolls over navy long-sleeve shinobi bodysuit, fingerless metal-plated gloves, leg weapon pouch',
    signatureProps: 'small worn orange pocket novel tucked in one hand or subtle pale silver-blue lightning sparks',
    moodTags: ['romantic', 'peaceful', 'sad'],
    expressions: [
      'relaxed warm crinkled-eye smile behind his dark face mask',
      'quiet contemplative gaze watching drifting leaves fall',
      'calm vigilant jonin focus peering through swirling mist',
    ],
    poses: [
      'standing casually with one hand in pocket beside a weathered wooden railing beneath falling autumn leaves',
      'leaning relaxed against a mossy stone pillar reading a small orange pocketbook while breeze ruffles his hair',
      'composed three-quarter stance poised on a thick tree branch overlooking misty forest rooftops',
    ],
    scenes: [
      'golden-amber autumn Konoha forest pathway carpeted with swirling crimson and orange maple leaves',
      'quiet misty stone memorial clearing beneath towering cedar trees under soft silver dawn rays',
      'warm dusk wooden rooftop balcony overlooking glowing paper lanterns across the Hidden Leaf Village',
    ],
    cameraAngles: [
      'cinematic eye-level medium-wide shot with foreground falling maple leaves',
      'atmospheric wide establishing frame framed by leaning tree trunks and warm shafts of sunlight',
      'intimate film-still side profile with soft warm lantern bokeh',
    ],
  },
  {
    name: 'Itachi Uchiha',
    visual: 'Itachi Uchiha (adult Shippuden rogue shinobi, age 21), long sleek jet-black hair tied back in a low loose ponytail with two distinctive center-parted strands framing his pale face and jawline, unmistakably deep diagonal tear-trough stress lines running downward from the inner corners under both eyes, piercing crimson-red three-tomoe Sharingan eyes, black high-collar Akatsuki cloak lined inside with deep scarlet fabric and bold flat red cloud patterns edged in white, Konoha metal headband with a deep horizontal scratch slashed across the leaf emblem, dark slate shinobi sandals',
    signatureProps: 'swirling obsidian black crows scattering feathers into the stormy air',
    moodTags: ['sad', 'dark', 'peaceful'],
    expressions: [
      'quiet sorrowful compassionate gaze softened beneath falling rain',
      'calm unreadable half-profile shadowed by cool moonlight',
      'solemn intense crimson-eyed focus peering straight through silver raindrops',
    ],
    poses: [
      'standing motionless beneath heavy pouring rain with high-collared cloak gently billowing and crows lifting from behind him',
      'still perched silhouette atop a wet wooden utility pole against a luminous giant full moon',
      'three-quarter side turn walking slowly down a misty lantern lane as black feathers drift across the frame',
    ],
    scenes: [
      'rain-drenched traditional Japanese tile rooftops under heavy slate storm clouds with glistening puddles and silver rain streaks',
      'ancient twilight cedar forest filled with drifting obsidian crows beneath an enormous pale crimson-tinted full moon',
      'quiet misty village lane at midnight reflecting faint warm lantern glows across dark wet flagstones',
    ],
    cameraAngles: [
      'dramatic cinematic medium-close film shot emphasizing his tear-trough facial lines and glowing crimson Sharingan in rain',
      'breathtaking wide moonlit silhouette framing against massive luminous moon',
      'atmospheric low-angle shot with drifting crow feathers sweeping past the foreground',
    ],
  },
  {
    name: 'Minato Namikaze',
    visual: 'Minato Namikaze (adult Fourth Hokage, age 24), bright golden-yellow spiky hair with two long straight cheek-length side bangs framing his youthful sharp jawline, clear piercing cerulean-blue eyes, calm heroic build, iconic billowing long white Fourth Hokage haori cloak featuring bold jagged crimson flame tips sweeping along the hem and vertical black calligraphy accents down the back, worn over standard dark green Konoha flak vest and crisp navy shinobi long-sleeve uniform, navy metal leaf forehead protector',
    signatureProps: 'gleaming custom three-pronged Flying Raijin steel kunai gripped in one hand and golden lightning flash streaks',
    moodTags: ['inspirational', 'romantic', 'energetic'],
    expressions: [
      'fierce focused determination mid-battle with sharp blue eyes',
      'warm gentle reassuring smile under golden sunset breeze',
      'calm heroic readiness scanning the sweeping battlefield',
    ],
    poses: [
      'dynamic heroic battlefield entrance gripping his three-pronged kunai as his long white flame-hemmed haori billows dramatically behind him',
      'swift mid-air flash-step landing across jagged battlefield rock trailing crisp golden lightning arcs',
      'composed noble three-quarter stance standing on a high rocky bluff overlooking distant glowing Konoha lanterns',
    ],
    scenes: [
      'dramatic rocky shinobi battlefield ridge swept with rising dust, drifting smoke plumes, glowing amber embers, and golden lightning flashes breaking through storm clouds',
      'high timber-and-stone cliff overlooking the illuminated Hidden Leaf Village valley under deep indigo-and-gold twilight',
      'sun-blasted mountain pass lined with fluttering wind-swept cloth banners and soaring cloud formations',
    ],
    cameraAngles: [
      'epic theatrical low-angle wide action shot with billowing white cloak filling the frame',
      'cinematic dynamic diagonal framing capturing swift golden teleportation trails',
      'warm golden-hour medium-wide portrait overlooking a vast village panorama',
    ],
  },
  {
    name: 'Hinata Hyuga',
    visual: 'Hinata Hyuga (teenage Shippuden kunoichi, age 16), long straight waist-length dark midnight-indigo hair with crisp flat blunt bangs and soft face-framing sidelocks, unmistakable pure pale pearlescent lavender-white Byakugan eyes with no dark pupils, gentle delicate face, wearing her signature loose cream-and-lavender zip-up hooded Shippuden jacket over dark navy shinobi pants, blue Konoha metal forehead protector worn around her neck',
    signatureProps: 'soft translucent pale-blue twin lion chakra glow or drifting moonlit cherry blossoms',
    moodTags: ['romantic', 'peaceful', 'inspirational'],
    expressions: [
      'tender serene smile illuminated by soft silver moonlight',
      'shy affectionate gaze catching drifting white sakura petals',
      'quiet brave determination glowing gently with soft blue chakra light',
    ],
    poses: [
      'graceful standing three-quarter view along a moonlit balcony holding one hand softly toward floating petals',
      'peaceful side-profile sitting by a still reflective village pond beneath a glowing moon',
      'poised Gentle Fist martial stance framed by delicate pale-blue wind rings and flowing long hair',
    ],
    scenes: [
      'peaceful moonlit Hidden Leaf Village traditional courtyard with curved tiled eaves, glowing paper lanterns, drifting sakura petals, and shimmering full moon',
      'tranquil wooden temple veranda overlooking a dark mirror-calm lotus pond and soft mist',
      'gentle twilight hillside meadow above warm glowing village windows and rising fireflies',
    ],
    cameraAngles: [
      'poetic cinematic medium-wide shot with soft silver rim lighting and drifting blossoms',
      'serene wide environmental frame highlighting moonlit architecture and reflections',
      'tender close-medium film frame with warm lantern bokeh behind her dark hair',
    ],
  },
  {
    name: 'Jiraiya',
    visual: 'Jiraiya (adult legendary Toad Sage, age 54), towering muscular weathered shinobi with wild thick waist-length spiky pure-white hair fanning outward like a lion mane, two bold thick vertical crimson-red tear markings running straight down both cheeks from under his eyes, oil-style metal forehead protector bearing distinct sage horn shape, sleeveless deep crimson-red kimono haori coat over tan mesh shirt and green padded jacket, tall wooden geta sandals, massive rolled cream-and-red parchment summoning scroll strapped diagonally across his back',
    signatureProps: 'massive rolled summoning scroll on his back and drifting mountaintop steam',
    moodTags: ['inspirational', 'peaceful', 'romantic'],
    expressions: [
      'boisterous warm charismatic grin showing fearless joy',
      'wise nostalgic reflective gaze overlooking misty golden peaks',
      'commanding heroic sage determination amid swirling mist',
    ],
    poses: [
      'seated casually on a steaming timber ledge writing thoughtfully on a parchment scroll at sunset',
      'standing tall on a mossy cliff peak with massive scroll strapped behind him and wild white hair blowing in mountain wind',
      'dynamic heroic back-turned glance over his shoulder surrounded by warm lantern haze',
    ],
    scenes: [
      'ancient mossy Mount Myoboku mountain ridge surrounded by towering stone waterfalls, giant curling fern leaves, and warm golden cloud sea',
      'steaming traditional wooden hot-spring village street glowing softly with amber dusk lanterns',
      'high wooden temple overlook lined with crimson banners drifting over sunset valleys',
    ],
    cameraAngles: [
      'sweeping grand cinematic establishing shot capturing massive mountain scale',
      'warm eye-level film shot bathed in golden steam and sunset light',
      'heroic low-angle silhouette framing against luminous twilight clouds',
    ],
  },
  {
    name: 'Shikamaru Nara',
    visual: 'Shikamaru Nara (teenage Shippuden strategist, age 16–17), jet-black hair pulled tightly upward into a sharp high spiky pineapple-shaped ponytail, calm half-lidded sharp dark brown eyes, small circular silver stud earrings, wearing dark olive-green Konoha flak vest over fitted black long-sleeve shinobi shirt, green wrist guard bands, Konoha metal leaf headband strapped around his left upper arm',
    signatureProps: 'traditional wooden shogi board or long dramatic drifting evening shadows',
    moodTags: ['peaceful', 'romantic'],
    expressions: [
      'composed knowing half-smirk of relaxed brilliance',
      'quiet peaceful gaze staring up at slow-drifting clouds',
      'sharp calm strategic focus in late afternoon shadow',
    ],
    poses: [
      'lying back relaxed with hands behind his head on a breezy grassy hilltop watching twilight clouds drift past',
      'seated calmly beside a warm lantern-lit wooden veranda studying a wooden shogi board',
      'standing casually on a shadowed Konoha roof ridge with long golden sunset shadow stretching behind him',
    ],
    scenes: [
      'broad rolling grassy hillside above the warm sunset-lit Hidden Leaf Village with sweeping layered cumulus clouds',
      'cozy traditional Nara estate wooden engawa porch overlooking a peaceful glowing maple garden at dusk',
      'quiet misty autumn clearing blanketed with deep crimson and gold leaves under slanting light',
    ],
    cameraAngles: [
      'relaxed cinematic wide film composition emphasizing vast drifting skies',
      'warm medium-wide side shot framed by sliding shoji doors and soft dusk glow',
      'atmospheric high-angle sunset composition with stretched geometric shadows',
    ],
  },
  {
    name: 'Madara Uchiha',
    visual: 'Madara Uchiha (adult legendary Uchiha clan founder), pale austere chiseled face, wild voluminous jet-black waist-length spiky hair sweeping past his shoulders and back, blazing crimson-red ringed Rinnegan or Sharingan eyes, imposing tall warrior silhouette dressed in layered dark crimson lacquered samurai armor chestplate and overlapping shoulder guards over a high-collar dark indigo bodysuit, long flowing black waist sashes, gauntlets',
    signatureProps: 'massive curved dark wooden Uchiha gunbai war fan strapped or held beside him and swirling crimson embers',
    moodTags: ['dark', 'energetic'],
    expressions: [
      'imperious calm aloof stare looking down over a vast battlefield',
      'fierce blazing battle confidence amid roaring firelight',
      'cold ancient majesty framed by storm clouds',
    ],
    poses: [
      'standing towering with arms crossed atop a jagged rocky pinnacle as massive hair and armor sashes whip in stormy wind',
      'dramatic sweeping stance gripping his giant wooden war fan beside glowing embers and drifting smoke',
      'ominous three-quarter silhouette gazing down into a colossal mist-filled valley',
    ],
    scenes: [
      'colossal jagged volcanic canyon ridge illuminated by a gigantic pale blood-tinted twilight moon and rising glowing ash',
      'mist-choked Valley of the End flanked by towering ancient weathered stone shinobi monuments and roaring waterfalls',
      'storm-torn obsidian cliffs under blazing crimson sunset lightning clouds',
    ],
    cameraAngles: [
      'epic theatrical ultra-wide low-angle shot conveying overwhelming legendary scale',
      'dramatic chiaroscuro medium-wide film shot lit from below by ember glow',
      'sweeping backlit silhouette composition framed against giant moon and storm mist',
    ],
  },
  {
    name: 'Obito Uchiha',
    visual: 'Obito Uchiha (adult Shippuden shinobi, age 30–31), short spiky jet-black hair, distinct deep scarred creases across the right side of his pale face, single visible intense crimson Sharingan eye (or holding his iconic fractured white swirling-pattern ceramic war mask in hand), tall high-collar slate-navy armored war robe with bold purple sash waist cloth, black gloves, dark tactical trousers',
    signatureProps: 'cracked white ceramic mask dangling from one gloved hand and swirling twilight smoke/ash',
    moodTags: ['sad', 'dark', 'romantic'],
    expressions: [
      'haunted bittersweet sorrowful gaze looking toward distant fading sunlight',
      'quiet reflective solitude shrouded in cool twilight rain',
      'heavy somber determination beneath storm clouds',
    ],
    poses: [
      'standing alone atop a shattered stone cliff lowering his cracked white mask in one hand as dusk wind whips his robe',
      'poignant side-profile glancing back toward a faint golden horizon fading into dark violet storm',
      'still dramatic frame walking through swirling silver rain and drifting ash petals',
    ],
    scenes: [
      'shattered high mountain precipice split between dying golden-crimson sunset clouds and encroaching midnight storm',
      'rain-swept desolate rocky ravine lined with drifting purple mist and reflective dark puddles',
      'ancient mossy stone bridge fading silently into cold indigo fog at twilight',
    ],
    cameraAngles: [
      'emotional cinematic medium-wide shot focusing on his scarred profile and cracked mask',
      'sweeping dramatic widescreen-feel square shot emphasizing vast emptiness and sky',
      'poignant backlit film frame with drifting silver raindrops and glowing ember specks',
    ],
  },
  {
    name: 'Pain (Nagato)',
    visual: 'Pain (Deva Path / Nagato, adult Shippuden leader), lean austere pale face with intense expressionless composure, short spiky bright burnt-orange-copper hair with damp rain-slicked bangs, unmistakable concentric pale-purple rippled Rinnegan eyes, neat dark metallic bar chakra receiver studs piercing his nose bridge, ears, and lower lip, iconic tall high-collar black Akatsuki cloak patterned with crisp crimson-red clouds outlined in white',
    signatureProps: 'relentless pouring rain sheets, towering gothic steel rain-village towers, and subtle rippling shockwave haze',
    moodTags: ['dark', 'sad'],
    expressions: [
      'cold transcendent solemn stillness looking down calmly through rain',
      'piercing intense otherworldly gaze glowing with concentric purple eyes',
      'distant tragic sorrow softened by wet hair and storm shadow',
    ],
    poses: [
      'floating serenely high in the stormy air above wet steel towers with drenched cloak drifting dramatically downward',
      'standing motionless atop a gargoyle-like steel spire peering down over a sprawling rain-soaked metropolis',
      'dramatic close-medium low-angle rain portrait framed by swirling storm clouds behind his shoulders',
    ],
    scenes: [
      'relentlessly rain-drenched Amegakure futuristic pagoda skyscrapers of weathered iron pipes, glowing cold blue window slits, and towering thunderclouds',
      'massive cold slate-blue thunderstorm sky fractured by distant white lightning over steel catwalks',
      'flooded high steel balcony reflecting misty twilight city lights beneath heavy sheets of silver rain',
    ],
    cameraAngles: [
      'awe-inspiring vertical low-angle film frame making him tower solemnly over the stormy skyline',
      'dramatic high-angle plunge view descending over endless rain-slicked towers',
      'striking cinematic close-medium shot highlighting concentric purple eyes, facial piercings, and glistening raindrops',
    ],
  },
  {
    name: 'Gaara',
    visual: 'Gaara (teenage Fifth Kazekage, age 16–17), short spiky deep crimson-auburn red hair, striking pale jade sea-green eyes ringed with heavy dark sleepless eye-liner shadow and NO eyebrows, small crisp dark crimson scar-like forehead mark above left brow, tall slender regal build wearing deep maroon-crimson Kazekage sleeveless coat and high-collar dark armored vest with pale gray-white cloth shoulder sash crisscrossing his chest',
    signatureProps: 'huge textured beige-sandstone curved sand gourd strapped diagonally across his back and swirling golden sand streams',
    moodTags: ['sad', 'peaceful', 'dark'],
    expressions: [
      'quiet calm regal solitude looking out into desert twilight',
      'unwavering stern resolve glowing with quiet protective strength',
      'soft subtle warmth gazing up at the desert night sky',
    ],
    poses: [
      'standing still with arms calmly folded atop a golden sand dune as sculpted ribbons of desert sand curl gently around him',
      'poised back-turned silhouette displaying his massive curved sand gourd while desert winds sweep his red coat',
      'dignified medium-wide portrait overlooking a glowing sandstone oasis town at dusk',
    ],
    scenes: [
      'vast wind-sculpted Hidden Sand desert canyons and monumental sandstone walls under deep violet-and-gold sunset sky',
      'towering curved Sunagakure stone parapet overlooking illuminated warm amber village lanterns and sweeping dunes',
      'peaceful star-drenched desert night sky shimmering silver over quiet windswept sand ridges',
    ],
    cameraAngles: [
      'grand cinematic wide establishing shot emphasizing vast glowing desert dunes',
      'sculptural medium-wide side shot catching golden rim light across swirling sand',
      'atmospheric low-angle film portrait against towering dusk clouds and warm glowing rock',
    ],
  },
  {
    name: 'Tsunade',
    visual: 'Tsunade (adult Fifth Hokage, age 50s appearing youthful), bright pale honey-blonde hair gathered low into two loose twin ponytails cascading down her back with long cheek-length side bangs framing her face, sharp warm golden-hazel eyes, unmistakable small violet-purple diamond Strength of a Hundred seal mark centered cleanly between her brows, fair regal build wearing sage-green floor-length Hokage haori coat over a crisp pale slate-gray crossover kimono top fastened with a dark wide obi belt, subtle silver-blue crystal pendant necklace',
    signatureProps: 'fluttering pale green haori cloak and soft golden sunset lantern glow over Konoha',
    moodTags: ['romantic', 'inspirational', 'energetic'],
    expressions: [
      'warm fearless regal smile overflowing with quiet confidence',
      'commanding resolute Hokage determination gazing over her village',
      'reflective serene evening calm softened by twilight breeze',
    ],
    poses: [
      'standing poised beside a carved wooden Hokage balcony railing overlooking glowing evening lanterns across the village',
      'dynamic sunlit three-quarter stride with flowing green haori billowing cleanly behind her',
      'graceful close-medium film frame bathed in warm cherry-blossom sunset rays',
    ],
    scenes: [
      'grand high wooden Hokage mansion terrace overlooking thousands of glowing amber village windows at twilight',
      'sun-drenched golden-hour courtyard filled with drifting blossoms and ornate wooden eaves',
      'lofty mountain temple veranda beneath deep sapphire-and-gold dusk clouds',
    ],
    cameraAngles: [
      'majestic cinematic medium-wide shot with expansive village skyline depth',
      'warm sunlit three-quarter film composition with floating petal foreground',
      'heroic slightly low-angle portrait radiating poised leadership',
    ],
  },
  {
    name: 'Orochimaru',
    visual: 'Orochimaru (adult legendary Sannin), tall lean eerie silhouette, stark alabaster-pale skin, straight waist-length glossy jet-black hair swept partially behind shoulders with loose sharp dark strands framing his angular narrow face, piercing golden-yellow slitted serpentine eyes outlined with bold sweeping violet-purple eye markings extending toward his temples, thin dark crimson mouth, wearing pale slate-cream loose shinobi robe tied at the waist with a massive thick twisted purple shimenawa rope belt and dark teal curved comma-bead earrings',
    signatureProps: 'coiling pale mist, ancient shadowed shrine pillars, and faint glowing emerald-violet chakra wisps',
    moodTags: ['dark', 'sad'],
    expressions: [
      'unsettling subtle enigmatic smirk glowing softly in dim shadow',
      'cold calculating serpentine stare reflecting cool candlelight',
      'calm sinister poise emerging slowly through curling fog',
    ],
    poses: [
      'standing tall in dramatic three-quarter stillness beneath towering stone lanterns as purple rope sash trails in damp wind',
      'mysterious emerging side-profile half-lit by pale moonlight inside a cavernous hidden corridor',
      'composed wide stance on a rain-slicked ancient shrine step surrounded by swirling pale mist',
    ],
    scenes: [
      'eerie mist-drenched ancient stone forest shrine illuminated by dim violet-tinted torchlight and tangled cedar roots',
      'subterranean vaulted stone sanctuary lit by eerie glowing jade-and-amber candles reflecting off dark wet stone',
      'moonlit bamboo cliffside shrouded in heavy silver fog beneath dark stormy clouds',
    ],
    cameraAngles: [
      'dramatic chiaroscuro cinematic medium shot emphasizing his pale features and purple eye markings',
      'haunting low-angle wide frame amid towering dark shrine pillars',
      'moody off-center film composition with creeping foreground fog and sharp rim light',
    ],
  },
  {
    name: 'Killer Bee',
    visual: 'Killer Bee (adult Hidden Cloud jinchuriki), strong muscular dark-skinned shinobi, short sharp platinum-blond cornrow braids styled cleanly back with matching neat small blond goatee beard, oval tinted dark-blue wrap sunglasses hiding his eyes, bold white-and-navy padded Hidden Cloud shinobi flak vest over crisp long trailing white woven scarf fluttering around his neck, white Cloud forehead protector headband, athletic arm straps, seven compact dark sword hilts strapped creatively across his back',
    signatureProps: 'seven strapped blade hilts, billowing white scarf, and stylized swirling sumi-ink wave accents',
    moodTags: ['energetic', 'inspirational'],
    expressions: [
      'joyful hyped wide grin radiating fearless musical swagger',
      'cool confident nod vibing smoothly with rhythmic energy',
      'fierce dynamic shout mid-motion framed by ink swirls',
    ],
    poses: [
      'bold dynamic low-angle groove pose throwing one fist forward while white scarf and braids whip through canyon wind',
      'energetic mid-air twist carrying crossed blades framed by dramatic warm sunset lightning',
      'relaxed cool leaning stance holding a small leather-bound lyric notebook beneath glowing cloud skies',
    ],
    scenes: [
      'electrifying soaring Hidden Cloud mountain canyon streaked with blazing tangerine sunset clouds and pale cyan lightning',
      'sweeping mist-ringed granite mountain amphitheater glowing with golden storm rays and dramatic clouds',
      'rain-slicked cliffside mountain walkway bursting with warm amber evening lanterns and wind-swept banners',
    ],
    cameraAngles: [
      'bold kinetic low-angle theatrical shot radiating massive groove energy',
      'sweeping wide mountain-peak composition highlighting towering clouds and lightning',
      'crisp dynamic diagonal film frame capturing flowing white scarf motion',
    ],
  },
  {
    name: 'Neji Hyuga',
    visual: 'Neji Hyuga (teenage Shippuden prodigy jonin, age 17–18), sleek waist-length straight dark chestnut-brown hair swept cleanly back from his pale composed face with two straight sidelocks framing his jawline, unmistakable pure pearlescent lavender-white pupil-less Byakugan eyes, dignified tall slender build wearing crisp pale cream-white loose traditional Hyuga kimono-jacket over dark navy shinobi trousers, hanging navy apron wrap across his waist, black open-toe shinobi sandals',
    signatureProps: 'delicate swirling pale-cyan wind-chakra palm rings and drifting sunlit courtyard leaves',
    moodTags: ['peaceful', 'sad', 'inspirational'],
    expressions: [
      'serene dignified calm eyes reflecting quiet noble resolve',
      'poised focused martial stillness amidst swirling breeze',
      'gentle reflective glance upward toward open sunlit sky',
    ],
    poses: [
      'standing tall in graceful open-palm Gentle Fist martial stance surrounded by swirling pale-blue wind rings',
      'quiet reflective three-quarter pose resting beside a traditional wooden courtyard pillar beneath drifting white feathers',
      'composed back-turned silhouette gazing up toward soaring birds and clear azure sky',
    ],
    scenes: [
      'refined traditional wooden Hyuga clan courtyard framed by raked pale gravel, sweeping maple trees, and soft dawn sunlight',
      'quiet sunlit hilltop bamboo grove echoing with drifting white dandelion seeds and clear sky',
      'misty dawn stone training bridge arching across a shimmering reflective river',
    ],
    cameraAngles: [
      'elegant balanced cinematic medium-wide shot with crisp soft natural backlighting',
      'poetic symmetrical wide architectural frame highlighting tranquil clan grounds',
      'graceful dynamic low-angle martial shot capturing flowing long hair and sleeves',
    ],
  },
  {
    name: 'Rock Lee',
    visual: 'Rock Lee (teenage Shippuden taijutsu specialist, age 17), lean muscular youthful build, glossy jet-black shiny neat rounded bowl-cut hair with sharp geometric highlights, famously huge thick bold rectangular black eyebrows, big earnest wide round shiny dark eyes, wearing full-body vivid emerald-green sleeveless training jumpsuit with crisp white leg-warmer shin bandages wrapped neatly down to dark blue sandals, bright orange wrist-taped forearms, red sash belt',
    signatureProps: 'explosive crisp white wind shockwave rings and flying golden autumn leaves',
    moodTags: ['inspirational', 'energetic'],
    expressions: [
      'passionate shining wide grin bursting with unstoppable determination',
      'intense fierce martial concentration with blazing eyes',
      'warm humble earnest smile gleaming under morning sunrise',
    ],
    poses: [
      'explosive dynamic mid-air spinning high kick bursting crisp white shockwave rings and swirling leaves',
      'disciplined forward martial lunge atop a sunlit training ground kicking up dust arcs',
      'heroic thumbs-up silhouette framed brightly against dramatic sunrise clouds',
    ],
    scenes: [
      'radiant sunrise Konoha forest training clearing lined by monumental cedar trunks and glowing morning mist',
      'winding mountain stone training staircase carpeted with swirling crimson and gold autumn leaves',
      'dramatic sparkling mountain waterfall basin bathed in bright warm spray and sunbeams',
    ],
    cameraAngles: [
      'high-impact kinetic low-angle film action shot capturing explosive leg arc',
      'bright sweeping golden-hour wide shot highlighting energetic trail of leaves',
      'crisp determined medium-wide portrait framed by glowing sunrise rim light',
    ],
  },
  {
    name: 'Might Guy',
    visual: 'Might Guy (adult Shippuden taijutsu master, age 30–31), tall powerfully muscular broad-shouldered shinobi with confident chin, glossy jet-black neatly trimmed shining bowl-cut hair, unmistakable extra-thick bold angular black eyebrows, piercing spirited dark eyes, bright confident smile, wearing vivid emerald-green full-body training jumpsuit beneath his open dark green padded Konoha jonin flak vest, bright orange ribbed leg warmers, crisp white hand wraps, red metal leaf headband belt tied around waist',
    signatureProps: 'radiant crimson-and-gold blazing morning taijutsu aura mist and swirling wind pressure streaks',
    moodTags: ['inspirational', 'energetic'],
    expressions: [
      'sparkling legendary charismatic grin overflowing with blazing youth',
      'fierce roaring heroic battle intensity framed by golden-red wind aura',
      'proud warm encouraging mentor smile glowing at sunrise',
    ],
    poses: [
      'heroic wide stance standing triumphantly against a blazing dawn horizon with wind lifting his green vest',
      'explosive forward martial dash trailing radiant crimson-orange vapor streaks and bursting shockwaves',
      'dynamic confident side-profile overlooking a sweeping golden valley beside rocky cliffside',
    ],
    scenes: [
      'epic sweeping sunrise mountain plateau overlooking endless clouds and golden dawn light beams',
      'dramatic dusty shinobi battlefield canyon swirling with warm embers and fierce gale winds',
      'ancient mossy waterfall training cliff shining with radiant morning rainbows and mist',
    ],
    cameraAngles: [
      'legendary theatrical ultra-low-angle hero shot celebrating towering strength',
      'explosive dynamic action framing streaked with crimson-gold wind blur',
      'warm triumphant wide sunrise shot with layered dramatic clouds',
    ],
  },
  {
    name: 'Kurama',
    visual: 'Kurama (the colossal mythical Nine-Tailed Fox spirit), monumental towering majestic fox beast larger than mountains, rich vivid burnt-orange-to-amber fur with crisp black fur tips around long pointed ears, piercing intense crimson-red slitted beast eyes glowing fiercely, sharp dark snout with fierce noble silhouette, massive black-rimmed claws, and nine enormous sweeping flowing blazing orange tails fanning dramatically outward behind its muscular back',
    signatureProps: 'nine giant flowing tails swirling with warm golden-amber translucent chakra flames',
    moodTags: ['dark', 'energetic', 'inspirational'],
    expressions: [
      'fierce noble primal gaze radiating ancient unstoppable power',
      'calm majestic watchful eyes gleaming silently beneath giant moonlight',
      'intense roaring battle fury lit by glowing ember flames',
    ],
    poses: [
      'monumental seated-and-poised silhouette atop a jagged ridge with nine gigantic flowing tails sweeping upward across a vast glowing moonlit sky',
      'dramatic lunging side profile cutting through storm clouds and golden flame ribbons',
      'majestic looming front-three-quarter head-and-shoulders framing peering intensely through drifting crimson mist',
    ],
    scenes: [
      'colossal stormy midnight mountain range bathed in giant luminous orange-crimson full moon and rising golden embers',
      'ancient flooded shrine gorge illuminated by intense amber chakra reflections rippling across dark water',
      'sweeping dusk cliff silhouette overlooking distant tiny village lanterns beneath towering volcanic clouds',
    ],
    cameraAngles: [
      'breathtaking monumental ultra-wide low-angle theatrical film frame emphasizing colossal beast scale',
      'intense dramatic chiaroscuro close-wide portrait focusing on blazing crimson eyes and sweeping fur',
      'grand backlit silhouette shot showing all nine sweeping tails fanned cleanly across the sky',
    ],
  },
];

const CINEMATIC_SCENARIO_CONCEPTS: Array<{
  scenarioType: ArtworkScenarioType;
  moodTags: ArtworkMoodTag[];
  concept: string;
  environment: string;
  pose: string;
  expression: string;
}> = [
  {
    scenarioType: 'action',
    moodTags: ['energetic', 'inspirational', 'dark'],
    concept: 'high-velocity aerial clash trailing wind shockwaves across canyon spires',
    environment: 'shattered sandstone pillars above rushing valley rapids framed by streaking storm clouds',
    pose: 'mid-air diagonal dash with wind whipping garments and chakra energy arcing backward',
    expression: 'intense focused battle grit lit by swirling energy sparks',
  },
  {
    scenarioType: 'action',
    moodTags: ['energetic', 'dark'],
    concept: 'kinetic rooftop sprint bursting past tiled eaves under storm lightning',
    environment: 'sweeping Hidden Village slate rooftops gleaming after a squall beneath cobalt thunderheads',
    pose: 'low agile forward sprint pushing off damp roof tiles with cape or jacket snapping in gale winds',
    expression: 'razor-sharp determined glare slicing forward through wind',
  },
  {
    scenarioType: 'action',
    moodTags: ['inspirational', 'energetic'],
    concept: 'explosive shockwave landing in a sunlit mountain training crater',
    environment: 'ringed granite training plateau kicking up spiraled autumn leaves and morning dust halos',
    pose: 'anchored landing stance with knee bent, trailing cloak ripples and radiant ground dust rings',
    expression: 'fearless resolute smile gleaming against bright sunrise glow',
  },
  {
    scenarioType: 'emotional',
    moodTags: ['sad', 'romantic'],
    concept: 'quiet rainy solitude beside a lantern-lit memorial wooden bridge',
    environment: 'rain-drenched stone bridge arching over dark mirror river reflecting distant coral paper lanterns',
    pose: 'unhurried solitary pause gripping the wet cedar railing while rain streaks past',
    expression: 'tender nostalgic sorrow softened by cool falling raindrops',
  },
  {
    scenarioType: 'emotional',
    moodTags: ['sad', 'peaceful'],
    concept: 'bittersweet twilight vigil on an empty academy wooden swing',
    environment: 'quiet Konoha courtyard bathed in violet-rose dusk shadows beneath a massive ancient oak',
    pose: 'still seated side-angle leaning slightly forward as twilight breeze stirs falling leaves',
    expression: 'reflective longing gaze watching fading sunlight vanish over rooftops',
  },
  {
    scenarioType: 'emotional',
    moodTags: ['sad', 'dark'],
    concept: 'mist-shrouded walk down a deserted midnight bamboo shrine trail',
    environment: 'tall silver-lit bamboo stalks and moss-covered stone lanterns draped in drifting fog',
    pose: 'slow measured three-quarter stride half-turning back toward cold mist',
    expression: 'calm solemn ache shadowed beneath soft silver moonlight',
  },
  {
    scenarioType: 'peaceful',
    moodTags: ['peaceful', 'romantic'],
    concept: 'serene golden-hour lakeside meditation beside drifting lotus petals',
    environment: 'glass-calm alpine village pond bordered by weeping willows, stone torii, and distant misty peaks',
    pose: 'calm seated silhouette resting effortlessly atop a smooth lakeside boulder',
    expression: 'serene peaceful calm breathing in crisp mountain air',
  },
  {
    scenarioType: 'peaceful',
    moodTags: ['peaceful', 'inspirational'],
    concept: 'tranquil morning walk along an open sakura blossom promenade',
    environment: 'sunlit stone village path dusted in drifting pale pink petals and warm timber eaves',
    pose: 'unhurried relaxed stroll with one hand raised gently toward floating cherry blossoms',
    expression: 'gentle contented warmth brightened by soft morning sunlight',
  },
  {
    scenarioType: 'peaceful',
    moodTags: ['peaceful', 'sad'],
    concept: 'quiet stargazing atop a breezy grassy hill above sleeping village lights',
    environment: 'high emerald hillside under a sprawling silver Milky Way and tiny warm valley window glows',
    pose: 'reclined relaxed posture resting elbows in soft grass facing open night horizon',
    expression: 'calm wonder-filled gaze admiring endless drifting stars',
  },
  {
    scenarioType: 'dramatic',
    moodTags: ['dark', 'inspirational'],
    concept: 'monumental cliffside confrontation silhouetted before an enormous rising moon',
    environment: 'jagged black basalt precipice overlooking mist-filled canyon depths under a colossal pale harvest moon',
    pose: 'commanding motionless stance atop the pinnacle with fabric billowing in upward gale',
    expression: 'awe-inspiring stoic resolve etched in sharp moonlit shadows',
  },
  {
    scenarioType: 'dramatic',
    moodTags: ['dark', 'sad'],
    concept: 'thunderstorm vigil above roaring valley waterfalls at twilight',
    environment: 'colossal weathered stone statues flanking thundering whitewater cascades under indigo lightning sky',
    pose: 'poised elevated stance looking down into mist-churning waterfall gorge',
    expression: 'grave intense focus illuminated by jagged distant storm flash',
  },
  {
    scenarioType: 'dramatic',
    moodTags: ['inspirational', 'energetic'],
    concept: 'breakthrough dawn summit standing above a boundless golden sea of clouds',
    environment: 'high volcanic temple overlook piercing above billowing amber-lit clouds and radiant sun rays',
    pose: 'heroic elevated stance framed boldly against piercing shafts of golden dawn light',
    expression: 'unshakable triumph burning brightly across calm eyes',
  },
  {
    scenarioType: 'interaction',
    moodTags: ['romantic', 'peaceful', 'inspirational'],
    concept: 'warm evening village lantern festival surrounded by distant celebrating silhouettes',
    environment: 'glowing traditional timber market avenue hung with crimson and amber paper lanterns and distant villager silhouettes',
    pose: 'relaxed forward turn pausing amidst drifting lantern glow with gentle welcoming posture',
    expression: 'warm joyful affection sharing the celebratory evening glow',
  },
  {
    scenarioType: 'interaction',
    moodTags: ['inspirational', 'energetic'],
    concept: 'camaraderie sunset patrol with blurred teammate silhouettes trailing along canyon ridge',
    environment: 'sweeping golden canyon trail where distant shadowed squad silhouettes move along the far ridge',
    pose: 'confident three-quarter glance back signaling forward with raised hand',
    expression: 'bright trusting camaraderie smile fueled by shared purpose',
  },
  {
    scenarioType: 'interaction',
    moodTags: ['peaceful', 'dark'],
    concept: 'quiet mentor-shrine dusk exchange beside a loyal summoned spirit silhouette in mist',
    environment: 'mossy hillside Shinto torii gate glowing with warm dusk incense haze and distant misty guardian silhouette',
    pose: 'respectful poised stance resting near carved wooden shrine gate pillars',
    expression: 'humble attentive warmth filled with quiet gratitude',
  },
];

const CINEMATIC_LIGHTING_PROFILES: Array<{
  name: string;
  scenarios: ArtworkScenarioType[];
  descriptor: string;
}> = [
  {
    name: 'Golden-Hour Rim & Volumetric Sunbeams',
    scenarios: ['peaceful', 'dramatic', 'interaction'],
    descriptor: 'warm golden-hour rim lighting slicing diagonally across dust motes and hair edges',
  },
  {
    name: 'Storm Lightning Chiaroscuro',
    scenarios: ['action', 'dramatic'],
    descriptor: 'high-contrast cobalt storm lightning flash carving sharp silver highlights against deep slate shadows',
  },
  {
    name: 'Luminous Full-Moon Silver Backlight',
    scenarios: ['dramatic', 'emotional', 'peaceful'],
    descriptor: 'cool silver-blue celestial moonlight haloing silhouette shoulders and mist curtains',
  },
  {
    name: 'Amber Lantern & Twilight Bokeh Glow',
    scenarios: ['emotional', 'interaction', 'peaceful'],
    descriptor: 'rich amber paper-lantern warmth contrasting softly against deep indigo-plum twilight shadows',
  },
  {
    name: 'Fiery Ember & Crimson Sunset Underglow',
    scenarios: ['action', 'dramatic'],
    descriptor: 'radiant tangerine-crimson sunset underglow illuminated by drifting glowing embers',
  },
  {
    name: 'Rain-Slicked Overcast Specular Reflections',
    scenarios: ['emotional', 'dramatic'],
    descriptor: 'cool silver overcast diffused light glistening across wet stone, raindrops, and fabric folds',
  },
  {
    name: 'Dappled Jade Forest Sun-Shafts',
    scenarios: ['peaceful', 'interaction'],
    descriptor: 'soft emerald-gold canopy sunbeams filtering gently through tall cedar leaves',
  },
  {
    name: 'Rose-Gold Sakura Twilight Gradient',
    scenarios: ['peaceful', 'emotional', 'interaction'],
    descriptor: 'dreamy rose-coral and lavender dusk gradient glowing softly around falling petals',
  },
  {
    name: 'Electric Cyan Chakra Flash Contrast',
    scenarios: ['action', 'dramatic'],
    descriptor: 'crisp cyan-white energy glow casting vibrant cool highlights onto surrounding cliffs',
  },
  {
    name: 'High-Altitude Dawn Break Halo',
    scenarios: ['action', 'dramatic', 'peaceful'],
    descriptor: 'piercing ivory-gold sunrise horizon flare sweeping softly over billowing valley clouds',
  },
];

const CINEMATIC_COMPOSITIONS: Array<{
  name: string;
  scenarios: ArtworkScenarioType[];
  descriptor: string;
}> = [
  {
    name: 'Rule-of-Thirds Cliffside Horizon Vista',
    scenarios: ['dramatic', 'peaceful'],
    descriptor: 'asymmetrical rule-of-thirds placement balancing the character on the right third against vast misty horizon depth',
  },
  {
    name: 'Dynamic Diagonal Action Slash',
    scenarios: ['action'],
    descriptor: 'sweeping 30-degree diagonal kinetic composition cutting sharply across foreground motion trails',
  },
  {
    name: 'Mirror-Pond Symmetrical Reflection',
    scenarios: ['peaceful', 'emotional'],
    descriptor: 'still foreground water mirror framing subtle vertical reflections beneath drifting leaves',
  },
  {
    name: 'Deep Foreground-to-Background Layering',
    scenarios: ['interaction', 'peaceful', 'emotional'],
    descriptor: 'multi-plane film depth with blurred foreground cherry branches or lantern corners leading cleanly to the subject',
  },
  {
    name: 'Monumental Vertical Architecture Sweep',
    scenarios: ['dramatic', 'action'],
    descriptor: 'towering vertical architectural framing emphasizing immense spires, shrines, or cliff monuments',
  },
  {
    name: 'Over-the-Shoulder Expansive Panorama',
    scenarios: ['emotional', 'peaceful', 'dramatic'],
    descriptor: 'cinematic three-quarter back-and-profile perspective opening toward sweeping sky or village lanterns',
  },
  {
    name: 'Tight Negative-Space Silhouette Frame',
    scenarios: ['dramatic', 'emotional'],
    descriptor: 'bold sculptural silhouette framed cleanly inside luminous celestial moonlight negative space',
  },
  {
    name: 'Spiraling Wind & Petal Vortex Focus',
    scenarios: ['action', 'interaction'],
    descriptor: 'centripetal foreground swirl of wind-tossed leaves, sparks, or petals guiding focus straight to the character',
  },
  {
    name: 'Centered Heroic Crest Framing',
    scenarios: ['dramatic', 'action', 'interaction'],
    descriptor: 'balanced theatrical hero center framing flanked by natural rock arches or wooden temple eaves',
  },
  {
    name: 'Intimate Shallow-DOF Film Frame',
    scenarios: ['emotional', 'interaction'],
    descriptor: 'cinematic shallow depth-of-field isolating expressive eyes against creamy twilight bokeh',
  },
];

const CINEMATIC_CAMERA_ANGLES_EXTRA: Array<{
  angle: string;
  scenarios: ArtworkScenarioType[];
}> = [
  { angle: 'sweeping ultra-wide theatrical crane shot descending over dramatic cliffs', scenarios: ['dramatic', 'action'] },
  { angle: 'kinetic low-angle Dutch-tilt action frame bursting with wind speed lines', scenarios: ['action', 'dramatic'] },
  { angle: 'eye-level intimate 50mm anime film still with soft twilight bokeh', scenarios: ['emotional', 'interaction'] },
  { angle: 'high-angle contemplative bird’s-eye slant framing rainy cobblestones below', scenarios: ['emotional', 'dramatic'] },
  { angle: 'poetic wide-lens waterfront reflection shot from low surface height', scenarios: ['peaceful', 'emotional'] },
  { angle: 'medium close-up cinematic three-quarter profile bathed in rim light', scenarios: ['emotional', 'interaction', 'peaceful'] },
  { angle: 'dynamic tracking side-angle moving smoothly alongside flowing hair and clothes', scenarios: ['action', 'interaction'] },
  { angle: 'heroic deep-focus architectural shot framed beneath towering torii gate beams', scenarios: ['dramatic', 'peaceful', 'interaction'] },
];

function computeSceneCompositionSignatureServer(parts: {
  character?: string;
  scenarioType?: string;
  scene?: string;
  pose?: string;
  expression?: string;
  cameraAngle?: string;
  lighting?: string;
  composition?: string;
}): string {
  const norm = (v?: string) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return [
    norm(parts.character),
    norm(parts.scenarioType),
    norm(parts.scene),
    norm(parts.pose),
    norm(parts.expression),
    norm(parts.cameraAngle),
    norm(parts.lighting),
    norm(parts.composition),
  ].join('|');
}

function pickFreshCandidateServer<T>(
  pool: readonly T[],
  getKey: (item: T) => string,
  avoidSet: Set<string>,
  seed: number,
  offset = 0
): T {
  const fresh = pool.filter((item) => !avoidSet.has(getKey(item).trim().toLowerCase()));
  const activePool = fresh.length > 0 ? fresh : pool;
  return activePool[(Math.abs(seed) + offset) % activePool.length];
}

const MOOD_PROFILES: Array<{
  tag: ArtworkMoodTag;
  match: RegExp;
  mood: string;
  atmosphere: string;
  palette: string;
  preferredScenarios: ArtworkScenarioType[];
}> = [
  {
    tag: 'inspirational',
    match: /\b(rise|hope|dream\s*big|victory|believe|courage|dawn|sunrise|champion|never\s*give\s*up|glory|inspire|inspirational|determination|overcome|hero|wings|shine)\b/i,
    mood: 'Sunrise Determination',
    atmosphere: 'uplifting golden sunrise breaking through storm clouds, hopeful wind currents and radiant horizon light',
    palette: 'radiant sunrise gold, warm amber, sky cerulean, crisp ivory highlights',
    preferredScenarios: ['dramatic', 'action', 'interaction', 'peaceful'],
  },
  {
    tag: 'sad',
    match: /\b(sad|heartbreak|broken\s*heart|tears|lonely|loneliness|broken|alone|memory|sorry|goodbye|crying|cried|hurt|missing\s*you|miss\s*you|pain|regret|rain|sorrow|melancholy)\b|(?<!battle\s)(?<!war\s)\bcry\b/i,
    mood: 'Rainy Heartbreak',
    atmosphere: 'emotional rainfall reflections, quiet solitude, windswept cloak and glistening silver droplets',
    palette: 'stormy slate blue, cold silver rain, muted indigo, subtle pale ember accent',
    preferredScenarios: ['emotional', 'dramatic', 'peaceful'],
  },
  {
    tag: 'dark',
    match: /\b(dark|shadow|ghost|drill|revenge|demon|curse|midnight\s*storm|thunder|villain|abyss|mysterious|danger|blood|ash|eclipse|void|rage|angry|sinister|menace)\b/i,
    mood: 'Shadowed Intensity',
    atmosphere: 'mysterious dramatic chiaroscuro rim lighting, swirling embers, heavy mist and towering silhouettes',
    palette: 'obsidian black, crimson ember glow, deep violet mist, steel silver highlights',
    preferredScenarios: ['dramatic', 'action', 'emotional'],
  },
  {
    tag: 'peaceful',
    match: /\b(nasheed|spiritual|prayer|quran|devotion|peace|peaceful|dua|dhikr|sabr|hymn|acoustic|faith|ramadan|calm|serenity|meditat\w*|gentle|nature|sunset|relax\w*|tranquil|breeze)\b/i,
    mood: 'Peaceful Serenity',
    atmosphere: 'calm nature stillness, gentle moonlight or warm sunset rays, drifting golden dust motes and soft breeze',
    palette: 'deep midnight indigo, soft crescent silver, antique warm gold, serene sage green',
    preferredScenarios: ['peaceful', 'interaction', 'emotional'],
  },
  {
    tag: 'romantic',
    match: /\b(love|romance|romantic|affection|chill|r&b|soul|heart|slow|night|midnight|dream|velvet|lofi|sleep|soft|sweet|baby|kiss|forever|yours)\b/i,
    mood: 'Romantic Twilight',
    atmosphere: 'warm affectionate twilight scenery, glowing lantern bokeh, drifting cherry blossoms in soft breeze',
    palette: 'velvet plum, dusky rose-coral, twilight teal, warm amber lantern glow',
    preferredScenarios: ['interaction', 'emotional', 'peaceful'],
  },
  {
    tag: 'energetic',
    match: /\b(afrobeat|afro|amapiano|lagos|party|dance|groove|hype|energy|energetic|power|powerful|vibe|bass|trap|hip\s*hop|drum|festival|fire|fast|run|beat|action|aggressive|battle|fight|war|fury|furious)\b/i,
    mood: 'Electric Action Energy',
    atmosphere: 'powerful dynamic kinetic energy, dramatic action lighting, glowing ink-brush motion trails and explosive wind shockwaves',
    palette: 'electric cyan, sunset tangerine, royal violet, deep obsidian shadows',
    preferredScenarios: ['action', 'interaction', 'dramatic'],
  },
];

const VALID_RESEARCH_STATUSES: CharacterResearchStatus[] = [
  'idle',
  'RESEARCHING',
  'CHARACTER_VERIFIED',
  'GENERATING',
  'UPLOADING',
  'COMPLETED',
  'RESEARCH_FAILED',
  'GENERATION_FAILED',
  'UPLOAD_FAILED',
];

function inferCharacterSourceTrustTierServer(rawUrl: string): {
  domain: string;
  trustTier: CharacterResearchTrustTier;
} {
  try {
    const parsed = new URL(rawUrl);
    const domain = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (
      domain.includes('naruto-official.com') ||
      domain.includes('viz.com') ||
      domain.includes('shonenjump.com') ||
      domain.includes('tv-tokyo.co.jp') ||
      domain.includes('pierrot.jp')
    ) {
      return { domain, trustTier: 'official' };
    }
    if (
      domain.includes('naruto.fandom.com') ||
      domain.includes('myanimelist.net') ||
      domain.includes('anilist.co') ||
      domain.includes('anime-planet.com') ||
      domain.includes('behindthevoiceactors.com')
    ) {
      return { domain, trustTier: 'database' };
    }
    return { domain, trustTier: 'encyclopedia' };
  } catch {
    return { domain: '', trustTier: 'encyclopedia' };
  }
}

function buildVisualCharacterDescriptionFromResearchServer(
  record: Pick<
    CharacterResearchRecord,
    | 'character'
    | 'faceStructure'
    | 'hairstyleAndColor'
    | 'eyes'
    | 'clothingAndAccessories'
    | 'distinctiveMarkings'
    | 'specificDetails'
    | 'visualSummary'
  >
): string {
  const parts: string[] = [];
  if (record.faceStructure) parts.push(`face: ${record.faceStructure}`);
  if (record.hairstyleAndColor) parts.push(`hair: ${record.hairstyleAndColor}`);
  if (record.eyes) parts.push(`eyes: ${record.eyes}`);
  if (record.distinctiveMarkings) parts.push(`markings: ${record.distinctiveMarkings}`);
  if (record.clothingAndAccessories) parts.push(`outfit: ${record.clothingAndAccessories}`);
  if (record.specificDetails) parts.push(`details: ${record.specificDetails}`);
  if (parts.length > 0) {
    return `${record.character} (${parts.join('; ')})`;
  }
  return record.visualSummary ? `${record.character} (${record.visualSummary})` : record.character;
}

function normalizeResearchSourcesServer(rawSources: unknown): CharacterResearchSource[] {
  if (!Array.isArray(rawSources)) return [];
  const seen = new Set<string>();
  const out: CharacterResearchSource[] = [];
  for (const item of rawSources) {
    const url = String((item as any)?.url || '').trim();
    if (!url || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const inferred = inferCharacterSourceTrustTierServer(url);
    const trustTier: CharacterResearchTrustTier =
      (item as any)?.trustTier === 'official' ||
      (item as any)?.trustTier === 'database' ||
      (item as any)?.trustTier === 'encyclopedia'
        ? (item as any).trustTier
        : inferred.trustTier;
    out.push({
      title: String((item as any)?.title || inferred.domain || 'Reference Source').trim().slice(0, 120),
      url: url.slice(0, 320),
      domain: String((item as any)?.domain || inferred.domain || '').trim().slice(0, 100),
      trustTier,
    });
    if (out.length >= 6) break;
  }
  const rank: Record<CharacterResearchTrustTier, number> = {
    official: 0,
    database: 1,
    encyclopedia: 2,
  };
  return out.sort((a, b) => rank[a.trustTier] - rank[b.trustTier]);
}

function encodeArtworkJobMetaServer(meta: ArtworkJobMeta): string {
  const cleanSources = normalizeResearchSourcesServer(meta.researchSources);
  return JSON.stringify({
    v: 2,
    summary: String(meta.summary || '').slice(0, 180),
    character: String(meta.character || '').slice(0, 80),
    style: String(meta.style || 'Naruto Shippuden-inspired anime').slice(0, 80),
    expression: String(meta.expression || '').slice(0, 140),
    pose: String(meta.pose || '').slice(0, 180),
    scene: String(meta.scene || '').slice(0, 180),
    prompt: String(meta.prompt || '').slice(0, 1800),
    reviewStatus: meta.reviewStatus,
    applied: Boolean(meta.applied),
    appliedAt: meta.appliedAt || null,
    reviewedAt: meta.reviewedAt || null,
    reviewNote: meta.reviewNote ? String(meta.reviewNote).slice(0, 240) : null,
    previousCoverUrl: meta.previousCoverUrl || null,
    autoApplied: Boolean(meta.autoApplied),
    ...(meta.analysisSource ? { analysisSource: meta.analysisSource } : {}),
    ...(meta.analysisSummary ? { analysisSummary: String(meta.analysisSummary).slice(0, 220) } : {}),
    ...(meta.researchStatus ? { researchStatus: meta.researchStatus } : {}),
    ...(typeof meta.researchVerified === 'boolean' ? { researchVerified: meta.researchVerified } : {}),
    ...(meta.researchSummary ? { researchSummary: String(meta.researchSummary).slice(0, 1000) } : {}),
    ...(cleanSources.length > 0 ? { researchSources: cleanSources } : {}),
    ...(meta.researchMethod ? { researchMethod: meta.researchMethod } : {}),
    ...(typeof meta.researchCached === 'boolean' ? { researchCached: meta.researchCached } : {}),
    ...(meta.researchedAt ? { researchedAt: String(meta.researchedAt).slice(0, 64) } : {}),
    ...(meta.researchError ? { researchError: String(meta.researchError).slice(0, 400) } : {}),
    ...(meta.scenarioType ? { scenarioType: meta.scenarioType } : {}),
    ...(meta.lighting ? { lighting: String(meta.lighting).slice(0, 200) } : {}),
    ...(meta.composition ? { composition: String(meta.composition).slice(0, 200) } : {}),
    ...(meta.cameraAngle ? { cameraAngle: String(meta.cameraAngle).slice(0, 180) } : {}),
    ...(typeof meta.generationSeed === 'number' && Number.isFinite(meta.generationSeed)
      ? { generationSeed: meta.generationSeed }
      : {}),
    ...(meta.promptSignature ? { promptSignature: String(meta.promptSignature).slice(0, 600) } : {}),
    ...(meta.imageHash ? { imageHash: String(meta.imageHash).slice(0, 80) } : {}),
    ...(meta.bodySignature ? { bodySignature: String(meta.bodySignature).slice(0, 120) } : {}),
    ...(meta.reusedFromJobId ? { reusedFromJobId: String(meta.reusedFromJobId).slice(0, 80) } : {}),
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
        const researchStatus: CharacterResearchStatus | undefined = VALID_RESEARCH_STATUSES.includes(
          parsed.researchStatus
        )
          ? parsed.researchStatus
          : undefined;
        const researchMethod: 'gemini_google_search' | 'reference_web_lookup' | null =
          parsed.researchMethod === 'gemini_google_search' || parsed.researchMethod === 'reference_web_lookup'
            ? parsed.researchMethod
            : null;
        const validScenarios = new Set<ArtworkScenarioType>(['action', 'emotional', 'peaceful', 'dramatic', 'interaction']);
        const scenarioType: ArtworkScenarioType | undefined =
          typeof parsed.scenarioType === 'string' && validScenarios.has(parsed.scenarioType as ArtworkScenarioType)
            ? (parsed.scenarioType as ArtworkScenarioType)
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
          researchStatus,
          researchVerified: typeof parsed.researchVerified === 'boolean' ? parsed.researchVerified : undefined,
          researchSummary: typeof parsed.researchSummary === 'string' ? parsed.researchSummary : null,
          researchSources: normalizeResearchSourcesServer(parsed.researchSources),
          researchMethod,
          researchCached: typeof parsed.researchCached === 'boolean' ? parsed.researchCached : undefined,
          researchedAt: typeof parsed.researchedAt === 'string' ? parsed.researchedAt : null,
          researchError: typeof parsed.researchError === 'string' ? parsed.researchError : null,
          scenarioType,
          lighting: typeof parsed.lighting === 'string' ? parsed.lighting : undefined,
          composition: typeof parsed.composition === 'string' ? parsed.composition : undefined,
          cameraAngle: typeof parsed.cameraAngle === 'string' ? parsed.cameraAngle : undefined,
          generationSeed: typeof parsed.generationSeed === 'number' ? parsed.generationSeed : undefined,
          promptSignature: typeof parsed.promptSignature === 'string' ? parsed.promptSignature : undefined,
          imageHash: typeof parsed.imageHash === 'string' ? parsed.imageHash : undefined,
          bodySignature: typeof parsed.bodySignature === 'string' ? parsed.bodySignature : undefined,
          reusedFromJobId: typeof parsed.reusedFromJobId === 'string' ? parsed.reusedFromJobId : null,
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

const CHARACTER_RESEARCH_CACHE_ID = 'character_research_cache';
const CHARACTER_RESEARCH_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

function findExactNarutoCharacterProfile(nameOrHint: string): NarutoCharacterProfile | undefined {
  const clean = String(nameOrHint || '').trim().toLowerCase();
  if (!clean) return undefined;
  return (
    NARUTO_CHARACTER_PROFILES.find((p) => p.name.toLowerCase() === clean) ||
    NARUTO_CHARACTER_PROFILES.find((p) => p.name.toLowerCase().includes(clean))
  );
}

function getCharacterWikiTitle(profileName: string): string {
  if (profileName === 'Pain (Nagato)') return 'Nagato';
  if (profileName === 'Killer Bee') return 'Killer B';
  return profileName;
}

function extractAppearanceSectionText(fullText: string): string {
  const normalized = String(fullText || '').replace(/\r/g, '');
  if (!normalized.trim()) return '';
  const headingMatch = normalized.match(/==+\s*Appearance\s*==+\s*([\s\S]*?)(?:\n==+|$)/i);
  if (headingMatch?.[1]) {
    return headingMatch[1].replace(/\s+/g, ' ').trim();
  }
  const altMatch = normalized.match(/==+\s*(?:Design|Physical appearance|Character design)\s*==+\s*([\s\S]*?)(?:\n==+|$)/i);
  if (altMatch?.[1]) {
    return altMatch[1].replace(/\s+/g, ' ').trim();
  }
  return normalized.replace(/\s+/g, ' ').trim();
}

function splitSentencesClean(text: string): string[] {
  return String(text || '')
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 18);
}

function pickFactSentences(text: string, pattern: RegExp, maxLen = 220): string {
  const hits = splitSentencesClean(text).filter((s) => pattern.test(s));
  if (hits.length === 0) return '';
  return hits.slice(0, 2).join(' ').slice(0, maxLen).trim();
}

function isAuthenticNarutoCharacterText(characterName: string, text: string): boolean {
  const lower = String(text || '').toLowerCase();
  if (lower.length < 40) return false;
  const wikiTitle = getCharacterWikiTitle(characterName);
  const nameTokens = Array.from(
    new Set(
      `${characterName} ${wikiTitle}`
        .toLowerCase()
        .split(/[\s()]+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 3)
    )
  );
  const hasName = nameTokens.some((tok) => lower.includes(tok));
  const hasUniverseMarker =
    /\b(naruto|shippuden|shinobi|kunoichi|ninja|konoha|konohagakure|hidden leaf|uchiha|hyuga|hyūga|uzumaki|akatsuki|hokage|kazekage|sannin|jinchūriki|jinchuriki|chakra|sharingan|byakugan|rinnegan|rasengan|tailed beast|sunagakure|kumogakure)\b/i.test(
      lower
    );
  return hasName && hasUniverseMarker;
}

function parseJsonObjectFromOutputText(rawText: string): Record<string, any> | null {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;
  const stripped = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const candidates = [stripped];
  const firstBrace = stripped.indexOf('{');
  const lastBrace = stripped.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(stripped.slice(firstBrace, lastBrace + 1));
  }
  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function extractCitationSourcesFromInteraction(interaction: any): CharacterResearchSource[] {
  const collected: CharacterResearchSource[] = [];
  const steps = Array.isArray(interaction?.steps) ? interaction.steps : [];
  for (const step of steps) {
    if (step?.type !== 'model_output' || !Array.isArray(step.content)) continue;
    for (const part of step.content) {
      if (part?.type !== 'text' || !Array.isArray(part.annotations)) continue;
      for (const ann of part.annotations) {
        if (ann?.type === 'url_citation' && ann?.url) {
          const url = String(ann.url).trim();
          const inferred = inferCharacterSourceTrustTierServer(url);
          collected.push({
            title: String(ann.title || inferred.domain || 'Web Source').trim(),
            url,
            domain: inferred.domain,
            trustTier: inferred.trustTier,
          });
        }
      }
    }
  }
  return normalizeResearchSourcesServer(collected);
}

async function readCharacterResearchCache(
  mainAdminClient: SupabaseClient
): Promise<Record<string, CharacterResearchRecord>> {
  try {
    const { data, error } = await mainAdminClient
      .from('ai_artwork_settings')
      .select('cloudflare_last_error')
      .eq('id', CHARACTER_RESEARCH_CACHE_ID)
      .maybeSingle();
    if (error || !data?.cloudflare_last_error) return {};
    const parsed = JSON.parse(String(data.cloudflare_last_error));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function writeCharacterResearchCache(
  mainAdminClient: SupabaseClient,
  cacheMap: Record<string, CharacterResearchRecord>
): Promise<void> {
  try {
    // Keep cache bounded to the 20+ known profiles
    const entries = Object.entries(cacheMap)
      .sort((a, b) => String(b[1]?.researchedAt || '').localeCompare(String(a[1]?.researchedAt || '')))
      .slice(0, 40);
    const bounded = Object.fromEntries(entries);
    await mainAdminClient
      .from('ai_artwork_settings')
      .upsert(
        {
          id: CHARACTER_RESEARCH_CACHE_ID,
          auto_enabled: true,
          cloudflare_last_error: JSON.stringify(bounded),
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'id' }
      );
  } catch {
    // Cache persistence failure should not mask a valid verified research result
  }
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 6500): Promise<any | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'JTECMusicArtworkResearch/1.0 (https://naruto-official.com)',
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function lookupCharacterViaPublicDatabases(
  profile: NarutoCharacterProfile
): Promise<{
  ok: true;
  record: CharacterResearchRecord;
} | {
  ok: false;
  error: string;
}> {
  const wikiTitle = getCharacterWikiTitle(profile.name);
  const encodedTitle = encodeURIComponent(wikiTitle);
  const encodedWikiUnderscore = encodeURIComponent(wikiTitle.replace(/\s+/g, '_'));
  const sources: CharacterResearchSource[] = [];
  const extractedTexts: string[] = [];

  // 1. Narutopedia MediaWiki API (reputable Naruto character database)
  const narutopediaApiUrl = `https://naruto.fandom.com/api.php?action=query&prop=extracts&explaintext=1&redirects=1&format=json&titles=${encodedTitle}`;
  const fandomJson = await fetchJsonWithTimeout(narutopediaApiUrl);
  const pages = fandomJson?.query?.pages;
  if (pages && typeof pages === 'object') {
    const firstPage = Object.values(pages)[0] as any;
    const extract = String(firstPage?.extract || '').trim();
    const resolvedTitle = String(firstPage?.title || wikiTitle).trim();
    if (!firstPage?.missing && extract && isAuthenticNarutoCharacterText(profile.name, extract)) {
      const appearance = extractAppearanceSectionText(extract);
      if (appearance.length >= 30) {
        extractedTexts.push(appearance);
        const pageUrl = `https://naruto.fandom.com/wiki/${encodeURIComponent(resolvedTitle.replace(/\s+/g, '_'))}`;
        sources.push({
          title: `${resolvedTitle} — Narutopedia`,
          url: pageUrl,
          domain: 'naruto.fandom.com',
          trustTier: 'database',
        });
      }
    }
  }

  // 2. English Wikipedia REST summary (encyclopedic cross-reference)
  const wikiRestUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodedWikiUnderscore}`;
  const wikiSummary = await fetchJsonWithTimeout(wikiRestUrl);
  const wikiExtract = String(wikiSummary?.extract || '').trim();
  if (wikiExtract && isAuthenticNarutoCharacterText(profile.name, wikiExtract)) {
    extractedTexts.push(wikiExtract);
    const canonicalUrl =
      String(wikiSummary?.content_urls?.desktop?.page || '').trim() ||
      `https://en.wikipedia.org/wiki/${encodedWikiUnderscore}`;
    sources.push({
      title: `${String(wikiSummary?.title || profile.name).trim()} — Wikipedia`,
      url: canonicalUrl,
      domain: 'en.wikipedia.org',
      trustTier: 'encyclopedia',
    });
  }

  const normalizedSources = normalizeResearchSourcesServer(sources);
  if (normalizedSources.length === 0 || extractedTexts.length === 0) {
    return {
      ok: false,
      error: `No verified reference data returned for "${profile.name}" from Narutopedia or Wikipedia.`,
    };
  }

  const combined = extractedTexts.join(' ');
  const faceStructure = pickFactSentences(
    combined,
    /\b(face|facial|skin|complexion|build|tall|slender|muscular|youthful|teenage|age|chin|jaw|expression|features)\b/i
  );
  const hairstyleAndColor = pickFactSentences(
    combined,
    /\b(hair|spiky|ponytail|braid|bangs|blonde|blond|black|pink|white|silver|red|orange|brown|blue|grey|gray|purple|locked|locks)\b/i
  );
  const eyes = pickFactSentences(
    combined,
    /\b(eye|eyes|iris|pupils|sharingan|mangeky|byakugan|rinnegan|sage|crimson|red|blue|green|purple|pearl|black|lavender|teal)\b/i
  );
  const clothingAndAccessories = pickFactSentences(
    combined,
    /\b(wears|wore|wearing|outfit|jacket|cloak|coat|vest|pants|shirt|robe|kimono|headband|forehead protector|sandal|gloves|wrap|bandages|armor|flak|tracksuit|jumpsuit|scarf|belt|pouch)\b/i
  );
  const distinctiveMarkings = pickFactSentences(
    combined,
    /\b(whisker|mark|marking|markings|scar|scars|tattoo|seal|diamond|kanji|lines|creases|tear-trough|wrinkles|piercing|piercings|rod|rods|horn|horns|fang|fangs|pupil|eyebrow|eyebrows|eyelid|eyelids)\b/i
  );
  const specificDetails = pickFactSentences(
    combined,
    /\b(emblem|symbol|crest|spiral|fan|sword|kunai|scroll|gourd|chakra|bijū|kurama|fox|nine-tails|cloak|tails|aura|lightning|mask|goggles|beads|collar|zipper)\b/i
  );

  const primaryVisualSnippet = splitSentencesClean(combined).slice(0, 3).join(' ').slice(0, 420);
  const visualSummary =
    [faceStructure, hairstyleAndColor, eyes, clothingAndAccessories, distinctiveMarkings]
      .filter(Boolean)
      .join(' ')
      .slice(0, 480) || primaryVisualSnippet;

  if (!visualSummary || visualSummary.length < 24) {
    return {
      ok: false,
      error: `Reference pages for "${profile.name}" did not contain usable visual appearance details.`,
    };
  }

  return {
    ok: true,
    record: {
      character: profile.name,
      verified: true,
      faceStructure: faceStructure || '',
      hairstyleAndColor: hairstyleAndColor || '',
      eyes: eyes || '',
      clothingAndAccessories: clothingAndAccessories || '',
      distinctiveMarkings: distinctiveMarkings || '',
      specificDetails: specificDetails || '',
      visualSummary,
      sources: normalizedSources,
      researchMethod: 'reference_web_lookup',
      researchedAt: new Date().toISOString(),
      cached: false,
    },
  };
}

async function researchNarutoCharacter(
  characterName: string,
  mainAdminClient: SupabaseClient,
  options: { forceRefresh?: boolean } = {}
): Promise<
  | { ok: true; record: CharacterResearchRecord; visualDescription: string }
  | { ok: false; error: string }
> {
  const profile = findExactNarutoCharacterProfile(characterName);
  if (!profile) {
    return {
      ok: false,
      error: `Unknown Naruto character "${characterName}". Refusing to invent visual details or substitute another character.`,
    };
  }

  const cacheKey = profile.name.toLowerCase();
  const cacheMap = await readCharacterResearchCache(mainAdminClient);

  if (!options.forceRefresh) {
    const cached = cacheMap[cacheKey];
    const ageMs = cached?.researchedAt ? Date.now() - Date.parse(String(cached.researchedAt)) : Infinity;
    const hasSources = Array.isArray(cached?.sources) && cached.sources.length > 0;
    if (
      cached &&
      cached.verified === true &&
      cached.character === profile.name &&
      hasSources &&
      Number.isFinite(ageMs) &&
      ageMs >= 0 &&
      ageMs < CHARACTER_RESEARCH_CACHE_TTL_MS
    ) {
      const hydrated: CharacterResearchRecord = {
        ...cached,
        sources: normalizeResearchSourcesServer(cached.sources),
        cached: true,
      };
      return {
        ok: true,
        record: hydrated,
        visualDescription: buildVisualCharacterDescriptionFromResearchServer(hydrated),
      };
    }
  }

  // Primary: Gemini with Google Search grounding when configured
  let geminiError = '';
  try {
    const gemini = await resolveServerGeminiKey(mainAdminClient);
    if (gemini.apiKey) {
      const ai = createServerGeminiClient(gemini.apiKey);
      const interaction = await Promise.race([
        ai.interactions.create({
          model: 'gemini-4-hydrogen',
          system_instruction:
            'You are a strict Naruto character visual reference researcher. Search official Naruto sources (naruto-official.com, viz.com, shonenjump.com, tv-tokyo.co.jp) first, then reputable character databases (naruto.fandom.com, myanimelist.net, anilist.co, en.wikipedia.org). Report ONLY factual visual identity details for the exact requested character in Shippuden era. Never invent details, never mix traits from another character, and return strict JSON only with keys: faceStructure, hairstyleAndColor, eyes, clothingAndAccessories, distinctiveMarkings, specificDetails, visualSummary.',
          input: `Research the official visual appearance of "${profile.name}" from Naruto Shippuden. Return a single JSON object covering faceStructure, hairstyleAndColor, eyes, clothingAndAccessories, distinctiveMarkings, specificDetails, and visualSummary. Omit or leave empty any detail you cannot verify from search results.`,
          tools: [{ type: 'google_search' }],
          store: false,
        }),
        new Promise<null>((_, reject) => setTimeout(() => reject(new Error('Gemini search timeout')), 12000)),
      ]);

      const rawOutput = String((interaction as any)?.output_text || '').trim();
      const parsed = parseJsonObjectFromOutputText(rawOutput);
      const citedSources = extractCitationSourcesFromInteraction(interaction);

      if (parsed && citedSources.length > 0) {
        const record: CharacterResearchRecord = {
          character: profile.name,
          verified: true,
          faceStructure: String(parsed.faceStructure || '').trim().slice(0, 220),
          hairstyleAndColor: String(parsed.hairstyleAndColor || '').trim().slice(0, 220),
          eyes: String(parsed.eyes || '').trim().slice(0, 220),
          clothingAndAccessories: String(parsed.clothingAndAccessories || '').trim().slice(0, 280),
          distinctiveMarkings: String(parsed.distinctiveMarkings || '').trim().slice(0, 220),
          specificDetails: String(parsed.specificDetails || '').trim().slice(0, 220),
          visualSummary: String(parsed.visualSummary || '').trim().slice(0, 480),
          sources: citedSources,
          researchMethod: 'gemini_google_search',
          researchedAt: new Date().toISOString(),
          cached: false,
        };
        const visualDescription = buildVisualCharacterDescriptionFromResearchServer(record);
        if (
          record.faceStructure ||
          record.hairstyleAndColor ||
          record.eyes ||
          record.clothingAndAccessories ||
          record.visualSummary
        ) {
          if (!record.visualSummary) {
            record.visualSummary = visualDescription.slice(0, 480);
          }
          cacheMap[cacheKey] = record;
          await writeCharacterResearchCache(mainAdminClient, cacheMap);
          return { ok: true, record, visualDescription };
        }
        geminiError = `Search returned insufficient visual traits for "${profile.name}".`;
      } else if (!parsed) {
        geminiError = `Search response for "${profile.name}" was not structured JSON.`;
      } else {
        geminiError = `Search returned no verifiable source URLs for "${profile.name}".`;
      }
    }
  } catch (err: any) {
    geminiError = err?.message || 'Gemini Google Search failed.';
  }

  // Secondary: Direct reputable public Naruto database lookup (Narutopedia + Wikipedia)
  const dbLookup = await lookupCharacterViaPublicDatabases(profile);
  if (dbLookup.ok) {
    cacheMap[cacheKey] = dbLookup.record;
    await writeCharacterResearchCache(mainAdminClient, cacheMap);
    return {
      ok: true,
      record: dbLookup.record,
      visualDescription: buildVisualCharacterDescriptionFromResearchServer(dbLookup.record),
    };
  }

  const combinedReason = [geminiError, dbLookup.error].filter(Boolean).join(' | ');
  return {
    ok: false,
    error: combinedReason || `Unable to verify visual references for "${profile.name}".`,
  };
}

function selectNarutoCharacterProfileForSong(input: {
  catalog: string;
  cleanTitle: string;
  cleanArtist: string;
  album?: string;
  genre: string;
  mood?: string;
  lyrics?: string;
  geminiTheme?: string;
  audioSummary?: string;
  audioEnergy?: 'low' | 'medium' | 'high';
  audioBrightness?: 'dark' | 'balanced' | 'bright';
  characterHint?: string;
  excludeCharacters?: string[];
  characterCounts?: Record<string, number>;
  variationSeed?: string | number;
}): {
  profile: (typeof MOOD_PROFILES)[number];
  mood: string;
  hash: number;
  chosenProfile: NarutoCharacterProfile;
} {
  const combined = `${input.cleanTitle} ${input.cleanArtist} ${input.album || ''} ${input.genre} ${input.mood || ''} ${input.geminiTheme || ''} ${input.lyrics || ''} ${input.audioSummary || ''} ${input.catalog}`;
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
  const seedKey = `${input.catalog}:${input.cleanTitle}:${input.cleanArtist}:${input.genre}:${mood}:${input.variationSeed ?? 1}`;
  const hash = stableHashInt(seedKey);

  let chosenProfile: NarutoCharacterProfile | undefined;
  const hintClean = String(input.characterHint || '').trim().toLowerCase();
  if (hintClean && hintClean !== 'auto') {
    chosenProfile = findExactNarutoCharacterProfile(hintClean);
  }
  if (!chosenProfile) {
    const moodMatches = NARUTO_CHARACTER_PROFILES.filter((p) => p.moodTags.includes(profile.tag));
    const basePool = moodMatches.length > 0 ? moodMatches : NARUTO_CHARACTER_PROFILES;
    const excluded = new Set((input.excludeCharacters || []).map((c) => c.trim().toLowerCase()));
    const counts = input.characterCounts || {};
    const getCount = (name: string) => Number(counts[name] ?? counts[name.toLowerCase()] ?? 0);

    const freshMoodPool = basePool.filter((p) => !excluded.has(p.name.toLowerCase()));
    const freshAllPool = NARUTO_CHARACTER_PROFILES.filter((p) => !excluded.has(p.name.toLowerCase()));
    const candidatePool =
      freshMoodPool.length > 0
        ? freshMoodPool
        : freshAllPool.length > 0
        ? freshAllPool
        : basePool;

    let minCount = Infinity;
    for (const p of candidatePool) {
      const c = getCount(p.name);
      if (c < minCount) minCount = c;
    }
    const balancedPool = candidatePool.filter((p) => getCount(p.name) === minCount);
    chosenProfile = balancedPool[hash % balancedPool.length];
  }

  return { profile, mood, hash, chosenProfile };
}

function buildOriginalNinjaPromptFromMetadata(input: {
  catalog: string;
  songId?: string;
  title?: string;
  artist?: string;
  album?: string;
  genre?: string;
  mood?: string;
  lyrics?: string;
  fileName?: string;
  geminiTheme?: string;
  characterHint?: string;
  selectedCharacter?: string;
  researchedCharacterDescription?: string;
  excludeCharacters?: string[];
  characterCounts?: Record<string, number>;
  recentScenes?: string[];
  avoidScenes?: string[];
  avoidPoses?: string[];
  avoidExpressions?: string[];
  avoidCameraAngles?: string[];
  avoidLightings?: string[];
  avoidCompositions?: string[];
  avoidScenarios?: ArtworkScenarioType[];
  avoidPromptSignatures?: string[];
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
  scenarioType: ArtworkScenarioType;
  character: string;
  expression: string;
  pose: string;
  scene: string;
  cameraAngle: string;
  lighting: string;
  composition: string;
  style: string;
  prompt: string;
  promptSummary: string;
  generationSeed: number;
  promptSignature: string;
  analysisSource: ArtworkAnalysisSource;
  analysisSummary: string;
  usedLyrics: boolean;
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

  const cleanLyrics = String(input.lyrics || '').trim().slice(0, 600);
  const usedLyrics = cleanLyrics.length > 0;

  const { profile, mood, hash, chosenProfile } = selectNarutoCharacterProfileForSong({
    catalog: input.catalog,
    cleanTitle,
    cleanArtist,
    album: input.album,
    genre,
    mood: input.mood,
    lyrics: cleanLyrics,
    geminiTheme: input.geminiTheme,
    audioSummary: input.audioSummary,
    audioEnergy: input.audioEnergy,
    audioBrightness: input.audioBrightness,
    characterHint: input.selectedCharacter || input.characterHint,
    excludeCharacters: input.excludeCharacters,
    characterCounts: input.characterCounts,
    variationSeed: `${input.songId || ''}:${input.variationSeed ?? 1}`,
  });

  const generationSeed = (hash % 2147483000) + 1;

  const avoidScenesSet = new Set(
    [...(input.recentScenes || []), ...(input.avoidScenes || [])].map((s) => s.trim().toLowerCase()).filter(Boolean)
  );
  const avoidPosesSet = new Set((input.avoidPoses || []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const avoidExpressionsSet = new Set((input.avoidExpressions || []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const avoidAnglesSet = new Set((input.avoidCameraAngles || []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const avoidLightingsSet = new Set((input.avoidLightings || []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const avoidCompositionsSet = new Set((input.avoidCompositions || []).map((s) => s.trim().toLowerCase()).filter(Boolean));
  const avoidScenariosSet = new Set((input.avoidScenarios || []).map((s) => String(s).trim().toLowerCase()));
  const avoidSignaturesSet = new Set((input.avoidPromptSignatures || []).map((s) => s.trim().toLowerCase()).filter(Boolean));

  const allScenarios: ArtworkScenarioType[] = ['action', 'emotional', 'peaceful', 'dramatic', 'interaction'];
  const preferredScenarios = profile.preferredScenarios.length > 0 ? profile.preferredScenarios : allScenarios;
  const freshPreferredScenarios = preferredScenarios.filter((sc) => !avoidScenariosSet.has(sc));
  const freshAllScenarios = allScenarios.filter((sc) => !avoidScenariosSet.has(sc));
  const scenarioPool =
    freshPreferredScenarios.length > 0
      ? freshPreferredScenarios
      : freshAllScenarios.length > 0
      ? freshAllScenarios
      : preferredScenarios;

  let scenarioType: ArtworkScenarioType = scenarioPool[(hash >>> 2) % scenarioPool.length];
  let expression = chosenProfile.expressions[0];
  let pose = chosenProfile.poses[0];
  let scene = chosenProfile.scenes[0];
  let cameraAngle = chosenProfile.cameraAngles[0];
  let lighting = CINEMATIC_LIGHTING_PROFILES[0].name;
  let composition = CINEMATIC_COMPOSITIONS[0].name;
  let promptSignature = '';

  for (let attemptOffset = 0; attemptOffset < 12; attemptOffset++) {
    scenarioType = scenarioPool[(hash + attemptOffset) % scenarioPool.length];
    const scenarioConcepts = CINEMATIC_SCENARIO_CONCEPTS.filter((c) => c.scenarioType === scenarioType);
    const matchingConceptPool = scenarioConcepts.length > 0 ? scenarioConcepts : CINEMATIC_SCENARIO_CONCEPTS;

    const sceneCandidates = [
      ...chosenProfile.scenes,
      ...matchingConceptPool.map((c) => `${c.concept} in ${c.environment}`),
      ...CINEMATIC_SCENARIO_CONCEPTS.map((c) => `${c.concept} in ${c.environment}`),
    ];
    scene = pickFreshCandidateServer(
      sceneCandidates,
      (s) => s,
      avoidScenesSet,
      (hash >>> 10) + attemptOffset * 3
    );

    const poseCandidates = [
      ...chosenProfile.poses,
      ...matchingConceptPool.map((c) => c.pose),
      ...CINEMATIC_SCENARIO_CONCEPTS.map((c) => c.pose),
    ];
    pose = pickFreshCandidateServer(
      poseCandidates,
      (p) => p,
      avoidPosesSet,
      (hash >>> 7) + attemptOffset * 5
    );

    const expressionCandidates = [
      ...chosenProfile.expressions,
      ...matchingConceptPool.map((c) => c.expression),
      ...CINEMATIC_SCENARIO_CONCEPTS.map((c) => c.expression),
    ];
    expression = pickFreshCandidateServer(
      expressionCandidates,
      (e) => e,
      avoidExpressionsSet,
      (hash >>> 4) + attemptOffset * 7
    );

    const scenarioAngles = CINEMATIC_CAMERA_ANGLES_EXTRA.filter((a) => a.scenarios.includes(scenarioType)).map(
      (a) => a.angle
    );
    const angleCandidates = [
      ...chosenProfile.cameraAngles,
      ...scenarioAngles,
      ...CINEMATIC_CAMERA_ANGLES_EXTRA.map((a) => a.angle),
    ];
    cameraAngle = pickFreshCandidateServer(
      angleCandidates,
      (a) => a,
      avoidAnglesSet,
      (hash >>> 13) + attemptOffset * 11
    );

    const scenarioLights = CINEMATIC_LIGHTING_PROFILES.filter((l) => l.scenarios.includes(scenarioType));
    const lightCandidates = scenarioLights.length > 0
      ? [...scenarioLights, ...CINEMATIC_LIGHTING_PROFILES]
      : [...CINEMATIC_LIGHTING_PROFILES];
    const pickedLight = pickFreshCandidateServer(
      lightCandidates,
      (l) => `${l.name}: ${l.descriptor}`,
      avoidLightingsSet,
      (hash >>> 16) + attemptOffset * 13
    );
    lighting = `${pickedLight.name}: ${pickedLight.descriptor}`;

    const scenarioComps = CINEMATIC_COMPOSITIONS.filter((c) => c.scenarios.includes(scenarioType));
    const compCandidates = scenarioComps.length > 0
      ? [...scenarioComps, ...CINEMATIC_COMPOSITIONS]
      : [...CINEMATIC_COMPOSITIONS];
    const pickedComp = pickFreshCandidateServer(
      compCandidates,
      (c) => `${c.name}: ${c.descriptor}`,
      avoidCompositionsSet,
      (hash >>> 19) + attemptOffset * 17
    );
    composition = `${pickedComp.name}: ${pickedComp.descriptor}`;

    promptSignature = computeSceneCompositionSignatureServer({
      character: chosenProfile.name,
      scenarioType,
      scene,
      pose,
      expression,
      cameraAngle,
      lighting,
      composition,
    });
    if (!avoidSignaturesSet.has(promptSignature)) {
      break;
    }
  }

  const style = 'Naruto Shippuden-inspired anime';

  const hasAudio =
    input.analysisSource === 'metadata_plus_audio_sample' || Boolean(input.audioSummary);
  const analysisSource: ArtworkAnalysisSource = hasAudio
    ? 'metadata_plus_audio_sample'
    : 'metadata';
  const summaryParts: string[] = ['Metadata'];
  if (usedLyrics) summaryParts.push('stored lyrics');
  if (hasAudio && input.audioSummary) summaryParts.push(`bounded audio sample (${input.audioSummary})`);
  const analysisSummary = hasAudio
    ? summaryParts.join(' + ')
    : usedLyrics
    ? 'Metadata + stored lyrics (audio waveform unavailable)'
    : 'Metadata inference only (no lyrics or audio waveform available)';

  const atmosphereParts = [profile.atmosphere];
  if (input.geminiTheme) atmosphereParts.push(input.geminiTheme);
  if (hasAudio && input.audioSummary) atmosphereParts.push(`audio feel: ${input.audioSummary}`);
  const atmosphere = atmosphereParts.join(', ');
  const negativeGuard =
    'no text, no letters, no watermark, no logo, no typography, no signature, no copyrighted logos, no existing album covers, no copied movie screenshots';

  // Use the verified researched character visual identity verbatim when provided.
  // Character research stays stored separately in job meta for transparency and auditability.
  const researchedAnchor = String(input.researchedCharacterDescription || '').trim();
  const characterVisualAnchor = researchedAnchor
    ? `Verified character appearance: ${researchedAnchor}`
    : chosenProfile.visual;

  const prompt = [
    `Original Naruto Shippuden-inspired theatrical anime film still, 1:1 square composition, single main character focus, distinct ${scenarioType} scene for track theme "${cleanTitle}" (${genre}).`,
    `${characterVisualAnchor}.`,
    `Signature detail: ${chosenProfile.signatureProps}.`,
    `Expression: ${expression}.`,
    `Pose & Camera: ${pose}; ${cameraAngle}.`,
    `Environment: ${scene}, richly detailed hand-painted anime background and layered environmental storytelling.`,
    `Lighting & Composition: ${lighting}; ${composition}.`,
    `Mood & Palette (${mood}, ${genre} atmosphere): ${atmosphere}; cinematic color grading in ${profile.palette}, dramatic volumetric lighting and crisp shadows.`,
    `Visual Craft: crisp hand-drawn Shippuden-era cel-shaded linework, expressive dynamic hair and cloth physics, atmospheric depth of field, movie-quality background art.`,
    `Clean artwork constraints: ${negativeGuard}.`,
  ].join(' ');

  return {
    cleanTitle,
    cleanArtist,
    genre,
    mood,
    moodTag: profile.tag,
    scenarioType,
    character: chosenProfile.name,
    expression,
    pose,
    scene,
    cameraAngle,
    lighting,
    composition,
    style,
    prompt,
    promptSummary: `${chosenProfile.name} · ${mood}`,
    generationSeed,
    promptSignature,
    analysisSource,
    analysisSummary,
    usedLyrics,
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

async function computeImageSignaturesServer(bytes: Uint8Array): Promise<{
  imageHash: string;
  bodySignature: string;
}> {
  let imageHash = '';
  try {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    imageHash = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    imageHash = `fnv_${stableHashInt(Array.from(bytes.slice(0, 4096)).join(','))}`;
  }

  // 16-slice structural digest across image payload (skips container header) so distinct
  // compressed PNG/JPEG streams never collide while identical/metadata-varied copies match.
  const bodyStart = Math.min(32, Math.floor(bytes.byteLength * 0.1));
  const bodyLen = Math.max(16, bytes.byteLength - bodyStart);
  const buckets = 16;
  const parts: string[] = [];
  for (let b = 0; b < buckets; b++) {
    const start = bodyStart + Math.floor((b * bodyLen) / buckets);
    const end = bodyStart + Math.floor(((b + 1) * bodyLen) / buckets);
    let h = 0x811c9dc5;
    for (let i = start; i < end; i++) {
      h ^= bytes[i];
      h = Math.imul(h, 0x01000193);
    }
    parts.push(((h >>> 16) & 0xffff).toString(16).padStart(4, '0'));
  }
  return {
    imageHash,
    bodySignature: `${bytes.byteLength}:${parts.join('')}`,
  };
}

function areImageSignaturesNearDuplicate(
  hashA: string | null | undefined,
  bodyA: string | null | undefined,
  hashB: string | null | undefined,
  bodyB: string | null | undefined
): boolean {
  const ha = String(hashA || '').trim();
  const hb = String(hashB || '').trim();
  if (ha && hb && ha === hb) return true;

  const ba = String(bodyA || '').trim();
  const bb = String(bodyB || '').trim();
  if (!ba || !bb) return false;
  if (ba === bb) return true;

  const sigA = ba.split(':')[1] || '';
  const sigB = bb.split(':')[1] || '';
  if (sigA.length === 64 && sigB.length === 64) {
    let matchingSlices = 0;
    for (let i = 0; i < 64; i += 4) {
      if (sigA.slice(i, i + 4) === sigB.slice(i, i + 4)) {
        matchingSlices += 1;
      }
    }
    if (matchingSlices >= 10) return true;
  }
  return false;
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
    songId?: string;
    characterHint?: string;
    selectedCharacter?: string;
    researchedCharacterDescription?: string;
    excludeCharacters?: string[];
    characterCounts?: Record<string, number>;
    recentScenes?: string[];
    avoidScenes?: string[];
    avoidPoses?: string[];
    avoidExpressions?: string[];
    avoidCameraAngles?: string[];
    avoidLightings?: string[];
    avoidCompositions?: string[];
    avoidScenarios?: ArtworkScenarioType[];
    avoidPromptSignatures?: string[];
    variationSeed?: string | number;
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
  scenarioType: ArtworkScenarioType;
  character: string;
  expression: string;
  pose: string;
  scene: string;
  cameraAngle: string;
  lighting: string;
  composition: string;
  style: string;
  prompt: string;
  promptSummary: string;
  generationSeed: number;
  promptSignature: string;
  analysisSource: ArtworkAnalysisSource;
  analysisSummary: string;
  usedLyrics: boolean;
}> {
  const rawTitle = String(song.title || '').trim();
  const rawArtist = String(song.artist || '').trim();
  const rawGenre = String(song.genre || '').trim();
  const rawMood = String(song.mood || '').trim();
  const rawLyrics = String(song.lyrics || song.lyric_text || '').trim().slice(0, 600);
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
            'Extract concise genre, 2-word mood, and 4-word visual atmospheric theme for Naruto Shippuden-inspired anime album cover art. Do not invent lyrics. Return strict JSON only.',
          input: `Catalog: ${catalog}\nTitle: ${rawTitle}\nArtist: ${rawArtist}\nGenre: ${rawGenre}\nFile: ${fileName}\nMusicBrainz Tag: ${mbGenre || 'none'}${rawLyrics ? `\nStored Lyrics Snippet: ${rawLyrics}` : ''}`,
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
    songId: options.songId || String(song.id || ''),
    title: rawTitle,
    artist: rawArtist,
    album: String(song.album || '').trim(),
    genre: geminiGenre || mbGenre || rawGenre,
    mood: geminiMood || rawMood,
    lyrics: rawLyrics,
    fileName,
    geminiTheme,
    characterHint: options.characterHint,
    selectedCharacter: options.selectedCharacter,
    researchedCharacterDescription: options.researchedCharacterDescription,
    excludeCharacters: options.excludeCharacters,
    characterCounts: options.characterCounts,
    recentScenes: options.recentScenes,
    avoidScenes: options.avoidScenes,
    avoidPoses: options.avoidPoses,
    avoidExpressions: options.avoidExpressions,
    avoidCameraAngles: options.avoidCameraAngles,
    avoidLightings: options.avoidLightings,
    avoidCompositions: options.avoidCompositions,
    avoidScenarios: options.avoidScenarios,
    avoidPromptSignatures: options.avoidPromptSignatures,
    variationSeed: options.variationSeed ?? `${song.id || ''}_${Date.now()}`,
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
  remainingPending?: number;
  remainingDueRetryWait?: number;
  hasMoreWork?: boolean;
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
    research_status?: CharacterResearchStatus | null;
    character?: string | null;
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

  // Read recent generated characters, per-character creative history, and image fingerprints
  // so every character rotates evenly AND every song gets a genuinely distinct cinematic scene & image
  const recentCharacters: string[] = [];
  const characterCounts: Record<string, number> = {};
  const recentScenes: string[] = [];
  interface CharAvoidBucket {
    scenes: string[];
    poses: string[];
    expressions: string[];
    cameraAngles: string[];
    lightings: string[];
    compositions: string[];
    scenarios: ArtworkScenarioType[];
    promptSignatures: string[];
  }
  const perCharAvoid: Record<string, CharAvoidBucket> = {};
  const seenImages: Array<{
    jobId: string;
    songId: string;
    imageHash: string;
    bodySignature: string;
    coverUrl: string;
  }> = [];
  const pushUniqueStr = (arr: string[], val: string | null | undefined, cap = 24) => {
    const clean = String(val || '').trim();
    if (clean && !arr.includes(clean) && arr.length < cap) arr.push(clean);
  };
  const ensureCharBucket = (charName: string): CharAvoidBucket => {
    if (!perCharAvoid[charName]) {
      perCharAvoid[charName] = {
        scenes: [],
        poses: [],
        expressions: [],
        cameraAngles: [],
        lightings: [],
        compositions: [],
        scenarios: [],
        promptSignatures: [],
      };
    }
    return perCharAvoid[charName];
  };
  const recordMetaIntoBucket = (bucket: CharAvoidBucket, m: ArtworkJobMeta) => {
    pushUniqueStr(bucket.scenes, m.scene, 24);
    pushUniqueStr(bucket.poses, m.pose, 24);
    pushUniqueStr(bucket.expressions, m.expression, 24);
    pushUniqueStr(bucket.cameraAngles, m.cameraAngle, 24);
    pushUniqueStr(bucket.lightings, m.lighting, 24);
    pushUniqueStr(bucket.compositions, m.composition, 24);
    pushUniqueStr(bucket.promptSignatures, m.promptSignature, 40);
    if (m.scenarioType && !bucket.scenarios.includes(m.scenarioType)) {
      bucket.scenarios.push(m.scenarioType);
    }
  };
  try {
    const { data: recentRows } = await mainAdminClient
      .from('ai_artwork_jobs')
      .select('id, song_id, generated_cover_url, prompt_summary')
      .eq('status', 'completed')
      .order('completed_at', { ascending: false })
      .limit(150);
    for (const r of recentRows || []) {
      const m = parseArtworkJobMetaServer(r?.prompt_summary, 'completed', true);
      if (m.character) {
        characterCounts[m.character] = (characterCounts[m.character] || 0) + 1;
        if (recentCharacters.length < 10 && !recentCharacters.includes(m.character)) {
          recentCharacters.push(m.character);
        }
        recordMetaIntoBucket(ensureCharBucket(m.character), m);
      }
      if (m.scene && recentScenes.length < 10 && !recentScenes.includes(m.scene)) {
        recentScenes.push(m.scene);
      }
      if (!m.reusedFromJobId && (m.imageHash || m.bodySignature)) {
        seenImages.push({
          jobId: String(r?.id || ''),
          songId: String(r?.song_id || ''),
          imageHash: String(m.imageHash || ''),
          bodySignature: String(m.bodySignature || ''),
          coverUrl: String(r?.generated_cover_url || ''),
        });
      }
    }
  } catch {
    // Non-blocking character variety & duplicate check lookup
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
    research_status?: CharacterResearchStatus | null;
    character?: string | null;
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
    let targetCharacterName = '';
    let jobStage: 'researching' | 'generating' | 'uploading' = 'researching';
    let researchRecordRef: CharacterResearchRecord | null = null;
    let researchVisualSummaryRef = '';
    let buildMetaPayload = (overrides: Partial<ArtworkJobMeta>): string =>
      encodeArtworkJobMetaServer({
        v: 2,
        summary: targetCharacterName ? `${targetCharacterName} · Researching` : 'Researching',
        character: targetCharacterName,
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
        previousCoverUrl: null,
        autoApplied: false,
        researchStatus: 'RESEARCHING',
        researchVerified: false,
        researchSummary: null,
        researchSources: [],
        researchMethod: null,
        researchCached: false,
        researchedAt: null,
        researchError: null,
        ...overrides,
      });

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

      // 2. Research the selected Naruto character BEFORE building prompt or generating image
      const priorMeta = parseArtworkJobMetaServer(claimed.prompt_summary, claimed.status, false);
      const excludeForSong = [...recentCharacters];
      const songAvoidBucket: CharAvoidBucket = {
        scenes: [],
        poses: [],
        expressions: [],
        cameraAngles: [],
        lightings: [],
        compositions: [],
        scenarios: [],
        promptSignatures: [],
      };
      // When regenerating an existing song, also avoid characters & scenes previously used for THIS song
      if (claimed.force_regenerate) {
        try {
          const { data: songHistory } = await mainAdminClient
            .from('ai_artwork_jobs')
            .select('prompt_summary')
            .eq('target_project', project)
            .eq('song_id', claimed.song_id)
            .eq('status', 'completed')
            .order('completed_at', { ascending: false })
            .limit(12);
          for (const h of songHistory || []) {
            const hm = parseArtworkJobMetaServer(h?.prompt_summary, 'completed', true);
            if (hm.character && !excludeForSong.includes(hm.character)) {
              excludeForSong.unshift(hm.character);
            }
            recordMetaIntoBucket(songAvoidBucket, hm);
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

      const hadValidExistingCover = coverCheck.hasValidCover;
      const preCleanTitle =
        cleanTrackNoise(String(songRow.title || '').trim()) ||
        cleanTrackNoise(String(songRow.file_name || '').trim()) ||
        'Untitled Track';
      const preSelection = selectNarutoCharacterProfileForSong({
        catalog: project,
        cleanTitle: preCleanTitle,
        cleanArtist: String(songRow.artist || '').trim() || 'Independent Artist',
        album: String(songRow.album || '').trim(),
        genre: String(songRow.genre || '').trim() || 'Music',
        mood: String(songRow.mood || '').trim(),
        lyrics: String(songRow.lyrics || songRow.lyric_text || '').trim().slice(0, 600),
        audioSummary: audioSummaryFromMeta,
        characterHint: priorMeta.character || undefined,
        excludeCharacters: excludeForSong,
        characterCounts,
        variationSeed: `${songRow.id || claimed.song_id}_${Date.now()}`,
      });
      targetCharacterName = preSelection.chosenProfile.name;

      jobStage = 'researching';
      researchRecordRef = null;
      researchVisualSummaryRef = '';
      buildMetaPayload = (overrides: Partial<ArtworkJobMeta>): string =>
        encodeArtworkJobMetaServer({
          v: 2,
          summary: `${targetCharacterName} · Researching`,
          character: targetCharacterName,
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
          previousCoverUrl: hadValidExistingCover ? currentCover : null,
          autoApplied: false,
          analysisSource: priorMeta.analysisSource,
          analysisSummary: priorMeta.analysisSummary,
          researchStatus: 'RESEARCHING',
          researchVerified: false,
          researchSummary: null,
          researchSources: [],
          researchMethod: null,
          researchCached: false,
          researchedAt: null,
          researchError: null,
          ...overrides,
        });

      // Lifecycle Step 1: RESEARCHING
      await mainAdminClient
        .from('ai_artwork_jobs')
        .update({
          status: 'analyzing',
          prompt_summary: buildMetaPayload({ researchStatus: 'RESEARCHING' }),
          updated_at: new Date().toISOString(),
        })
        .eq('id', claimed.id);

      const researchOutcome = await researchNarutoCharacter(targetCharacterName, mainAdminClient);
      if (!researchOutcome.ok) {
        const researchErrMsg = `Character research failed for ${targetCharacterName}: ${researchOutcome.error}`;
        const maxAttempts = Number(claimed.max_attempts) || 5;
        const failedMeta = buildMetaPayload({
          summary: `${targetCharacterName} · Research Failed`,
          researchStatus: 'RESEARCH_FAILED',
          researchVerified: false,
          researchError: researchOutcome.error,
        });
        if (nextAttempts < maxAttempts) {
          const delaySec = Math.min(900, 15 * Math.pow(2, nextAttempts - 1));
          await mainAdminClient
            .from('ai_artwork_jobs')
            .update({
              status: 'retry_wait',
              next_retry_at: new Date(Date.now() + delaySec * 1000).toISOString(),
              prompt_summary: failedMeta,
              error_message: researchErrMsg,
              updated_at: new Date().toISOString(),
            })
            .eq('id', claimed.id);
          retryWait += 1;
          lastError = researchErrMsg;
          lastJob = {
            id: claimed.id,
            song_id: claimed.song_id,
            target_project: project,
            status: 'retry_wait',
            error_message: researchErrMsg,
            generated_cover_path: null,
            generated_cover_url: null,
            review_status: null,
            applied: false,
            staged_for_review: false,
            research_status: 'RESEARCH_FAILED',
            character: targetCharacterName,
          };
        } else {
          await mainAdminClient
            .from('ai_artwork_jobs')
            .update({
              status: 'failed',
              prompt_summary: failedMeta,
              error_message: researchErrMsg,
              updated_at: new Date().toISOString(),
            })
            .eq('id', claimed.id);
          await appendArtworkNotification(
            mainAdminClient,
            {
              type: 'failed',
              title: 'Character research failed',
              message: `${songRow.title || claimed.song_title || 'Track'}: ${researchErrMsg}`,
              jobId: claimed.id,
              songId: claimed.song_id,
              songTitle: claimed.song_title || songRow.title || 'Track',
              targetProject: project,
              coverUrl: null,
            },
            [cf.apiToken, cf.accountId]
          );
          failed += 1;
          lastError = researchErrMsg;
          lastJob = {
            id: claimed.id,
            song_id: claimed.song_id,
            target_project: project,
            status: 'failed',
            error_message: researchErrMsg,
            generated_cover_path: null,
            generated_cover_url: null,
            review_status: null,
            applied: false,
            staged_for_review: false,
            research_status: 'RESEARCH_FAILED',
            character: targetCharacterName,
          };
        }
        continue;
      }

      researchRecordRef = researchOutcome.record;
      researchVisualSummaryRef = researchOutcome.visualDescription;

      // Lifecycle Step 2: CHARACTER_VERIFIED (stored strictly separate from final prompt)
      await mainAdminClient
        .from('ai_artwork_jobs')
        .update({
          status: 'analyzing',
          prompt_summary: buildMetaPayload({
            summary: `${researchRecordRef.character} · Character Verified`,
            character: researchRecordRef.character,
            researchStatus: 'CHARACTER_VERIFIED',
            researchVerified: true,
            researchSummary: researchVisualSummaryRef,
            researchSources: researchRecordRef.sources,
            researchMethod: researchRecordRef.researchMethod,
            researchCached: Boolean(researchRecordRef.cached),
            researchedAt: researchRecordRef.researchedAt,
            researchError: null,
          }),
          updated_at: new Date().toISOString(),
        })
        .eq('id', claimed.id);

      const charBucket = perCharAvoid[researchRecordRef.character];
      const combinedAvoidScenes = Array.from(new Set([...(charBucket?.scenes || []), ...songAvoidBucket.scenes, ...recentScenes]));
      const combinedAvoidPoses = Array.from(new Set([...(charBucket?.poses || []), ...songAvoidBucket.poses]));
      const combinedAvoidExpressions = Array.from(new Set([...(charBucket?.expressions || []), ...songAvoidBucket.expressions]));
      const combinedAvoidCameraAngles = Array.from(new Set([...(charBucket?.cameraAngles || []), ...songAvoidBucket.cameraAngles]));
      const combinedAvoidLightings = Array.from(new Set([...(charBucket?.lightings || []), ...songAvoidBucket.lightings]));
      const combinedAvoidCompositions = Array.from(new Set([...(charBucket?.compositions || []), ...songAvoidBucket.compositions]));
      const combinedAvoidScenarios = Array.from(new Set([...(charBucket?.scenarios || []), ...songAvoidBucket.scenarios])) as ArtworkScenarioType[];
      const combinedAvoidPromptSignatures = Array.from(new Set([...(charBucket?.promptSignatures || []), ...songAvoidBucket.promptSignatures]));

      let analysis = await analyzeSongIdentityForArtwork(songRow, project, mainAdminClient, {
        songId: String(claimed.song_id || songRow.id || ''),
        selectedCharacter: researchRecordRef.character,
        researchedCharacterDescription: researchVisualSummaryRef,
        characterHint: researchRecordRef.character,
        excludeCharacters: excludeForSong,
        characterCounts,
        recentScenes,
        avoidScenes: combinedAvoidScenes,
        avoidPoses: combinedAvoidPoses,
        avoidExpressions: combinedAvoidExpressions,
        avoidCameraAngles: combinedAvoidCameraAngles,
        avoidLightings: combinedAvoidLightings,
        avoidCompositions: combinedAvoidCompositions,
        avoidScenarios: combinedAvoidScenarios,
        avoidPromptSignatures: combinedAvoidPromptSignatures,
        variationSeed: `${claimed.id}_${claimed.song_id}_${nextAttempts}_${Date.now()}`,
        analysisSource: priorMeta.analysisSource,
        audioSummary: audioSummaryFromMeta,
      });

      const makeMetaBuilder =
        (curAnalysis: typeof analysis) =>
        (overrides: Partial<ArtworkJobMeta>): string =>
          encodeArtworkJobMetaServer({
            v: 2,
            summary: curAnalysis.promptSummary,
            character: curAnalysis.character,
            style: curAnalysis.style,
            scenarioType: curAnalysis.scenarioType,
            expression: curAnalysis.expression,
            pose: curAnalysis.pose,
            scene: curAnalysis.scene,
            cameraAngle: curAnalysis.cameraAngle,
            lighting: curAnalysis.lighting,
            composition: curAnalysis.composition,
            generationSeed: curAnalysis.generationSeed,
            promptSignature: curAnalysis.promptSignature,
            prompt: curAnalysis.prompt,
            reviewStatus: 'pending_review',
            applied: false,
            appliedAt: null,
            reviewedAt: null,
            reviewNote: null,
            previousCoverUrl: hadValidExistingCover ? currentCover : null,
            autoApplied: false,
            analysisSource: curAnalysis.analysisSource,
            analysisSummary: curAnalysis.analysisSummary,
            researchStatus: 'GENERATING',
            researchVerified: true,
            researchSummary: researchVisualSummaryRef,
            researchSources: researchRecordRef?.sources || [],
            researchMethod: researchRecordRef?.researchMethod || null,
            researchCached: Boolean(researchRecordRef?.cached),
            researchedAt: researchRecordRef?.researchedAt || null,
            researchError: null,
            imageHash: null,
            bodySignature: null,
            reusedFromJobId: null,
            ...overrides,
          });
      buildMetaPayload = makeMetaBuilder(analysis);

      // Lifecycle Step 3: GENERATING
      jobStage = 'generating';
      await mainAdminClient
        .from('ai_artwork_jobs')
        .update({
          status: 'generating',
          analyzed_genre: analysis.genre,
          analyzed_mood: analysis.mood,
          prompt_summary: buildMetaPayload({
            researchStatus: 'GENERATING',
            reviewStatus: 'pending_review',
            applied: false,
          }),
          updated_at: new Date().toISOString(),
        })
        .eq('id', claimed.id);

      // 3. Call Cloudflare Workers AI FLUX.1 schnell
      let gen = await generateCoverWithCloudflareFlux({
        accountId: cf.accountId,
        apiToken: cf.apiToken,
        prompt: analysis.prompt,
      });

      const handleFluxFailure = async (fluxRes: Extract<Awaited<ReturnType<typeof generateCoverWithCloudflareFlux>>, { ok: false }>): Promise<'throttled' | 'continue'> => {
        if (fluxRes.rateLimited || fluxRes.dailyExhausted) {
          const retryIso = fluxRes.retryAfterIso || new Date(Date.now() + 120_000).toISOString();
          await mainAdminClient
            .from('ai_artwork_settings')
            .upsert(
              {
                id: 'default',
                cloudflare_daily_blocked_until: retryIso,
                cloudflare_last_error: fluxRes.error,
                cloudflare_ratelimit_remaining: fluxRes.remaining,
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
              error_message: fluxRes.error,
              updated_at: new Date().toISOString(),
            })
            .eq('id', claimed.id);

          await appendArtworkNotification(
            mainAdminClient,
            {
              type: 'quota_paused',
              title: fluxRes.dailyExhausted ? 'Daily quota reached — paused' : 'Cloudflare rate limit — waiting',
              message: `${fluxRes.error} Pending jobs remain queued and resume after ${new Date(retryIso).toLocaleString()}.`,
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
          stopReason = fluxRes.error;
          lastError = fluxRes.error;
          lastJob = {
            id: claimed.id,
            song_id: claimed.song_id,
            target_project: project,
            status: 'retry_wait',
            error_message: fluxRes.error,
            generated_cover_path: null,
            generated_cover_url: null,
            review_status: null,
            applied: false,
            staged_for_review: false,
          };
          return 'throttled';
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
              prompt_summary: buildMetaPayload({ researchStatus: 'GENERATION_FAILED' }),
              error_message: fluxRes.error,
              updated_at: new Date().toISOString(),
            })
            .eq('id', claimed.id);
          retryWait += 1;
          lastError = fluxRes.error;
          lastJob = {
            id: claimed.id,
            song_id: claimed.song_id,
            target_project: project,
            status: 'retry_wait',
            error_message: fluxRes.error,
            generated_cover_path: null,
            generated_cover_url: null,
            review_status: null,
            applied: false,
            staged_for_review: false,
            research_status: 'GENERATION_FAILED',
            character: analysis.character,
          };
        } else {
          await mainAdminClient
            .from('ai_artwork_jobs')
            .update({
              status: 'failed',
              prompt_summary: buildMetaPayload({ researchStatus: 'GENERATION_FAILED' }),
              error_message: fluxRes.error,
              updated_at: new Date().toISOString(),
            })
            .eq('id', claimed.id);
          await appendArtworkNotification(
            mainAdminClient,
            {
              type: 'failed',
              title: 'Cover generation failed',
              message: `${songRow.title || claimed.song_title || 'Track'}: ${fluxRes.error}`,
              jobId: claimed.id,
              songId: claimed.song_id,
              songTitle: claimed.song_title || songRow.title || 'Track',
              targetProject: project,
              coverUrl: null,
            },
            [cf.apiToken, cf.accountId]
          );
          failed += 1;
          lastError = fluxRes.error;
          lastJob = {
            id: claimed.id,
            song_id: claimed.song_id,
            target_project: project,
            status: 'failed',
            error_message: fluxRes.error,
            generated_cover_path: null,
            generated_cover_url: null,
            review_status: null,
            applied: false,
            staged_for_review: false,
            research_status: 'GENERATION_FAILED',
            character: analysis.character,
          };
        }
        return 'continue';
      };

      if (!gen.ok) {
        const outcome = await handleFluxFailure(gen);
        if (outcome === 'throttled') break;
        continue;
      }

      // 3b. Binary & near-identical duplicate detection across prior generated covers (never assign/reuse automatically)
      let { imageHash, bodySignature } = await computeImageSignaturesServer(gen.bytes);
      const dupMatch = seenImages.find(
        (s) => s.jobId !== claimed.id && areImageSignaturesNearDuplicate(imageHash, bodySignature, s.imageHash, s.bodySignature)
      );

      if (dupMatch) {
        analysis = await analyzeSongIdentityForArtwork(songRow, project, mainAdminClient, {
          songId: String(claimed.song_id || songRow.id || ''),
          selectedCharacter: researchRecordRef.character,
          researchedCharacterDescription: researchVisualSummaryRef,
          characterHint: researchRecordRef.character,
          excludeCharacters: excludeForSong,
          characterCounts,
          recentScenes: [analysis.scene, ...recentScenes],
          avoidScenes: Array.from(new Set([analysis.scene, ...combinedAvoidScenes])),
          avoidPoses: Array.from(new Set([analysis.pose, ...combinedAvoidPoses])),
          avoidExpressions: Array.from(new Set([analysis.expression, ...combinedAvoidExpressions])),
          avoidCameraAngles: Array.from(new Set([analysis.cameraAngle, ...combinedAvoidCameraAngles])),
          avoidLightings: Array.from(new Set([analysis.lighting, ...combinedAvoidLightings])),
          avoidCompositions: Array.from(new Set([analysis.composition, ...combinedAvoidCompositions])),
          avoidScenarios: Array.from(new Set([analysis.scenarioType, ...combinedAvoidScenarios])) as ArtworkScenarioType[],
          avoidPromptSignatures: Array.from(new Set([analysis.promptSignature, ...combinedAvoidPromptSignatures])),
          variationSeed: `dup_retry_${claimed.id}_${Date.now()}_${Math.random()}`,
          analysisSource: priorMeta.analysisSource,
          audioSummary: audioSummaryFromMeta,
        });
        buildMetaPayload = makeMetaBuilder(analysis);
        await mainAdminClient
          .from('ai_artwork_jobs')
          .update({
            status: 'generating',
            analyzed_genre: analysis.genre,
            analyzed_mood: analysis.mood,
            prompt_summary: buildMetaPayload({
              researchStatus: 'GENERATING',
              reviewStatus: 'pending_review',
              applied: false,
            }),
            updated_at: new Date().toISOString(),
          })
          .eq('id', claimed.id);

        gen = await generateCoverWithCloudflareFlux({
          accountId: cf.accountId,
          apiToken: cf.apiToken,
          prompt: analysis.prompt,
        });
        if (!gen.ok) {
          const outcome = await handleFluxFailure(gen);
          if (outcome === 'throttled') break;
          continue;
        }
        const retrySigs = await computeImageSignaturesServer(gen.bytes);
        imageHash = retrySigs.imageHash;
        bodySignature = retrySigs.bodySignature;

        const stillDup = seenImages.find(
          (s) => s.jobId !== claimed.id && areImageSignaturesNearDuplicate(imageHash, bodySignature, s.imageHash, s.bodySignature)
        );
        if (stillDup) {
          const dupErr = 'Duplicate or near-identical artwork detected across songs; refused to reuse existing image.';
          const maxAttempts = Number(claimed.max_attempts) || 5;
          if (nextAttempts < maxAttempts) {
            const delaySec = Math.min(900, 15 * Math.pow(2, nextAttempts - 1));
            const retryIso = new Date(Date.now() + delaySec * 1000).toISOString();
            await mainAdminClient
              .from('ai_artwork_jobs')
              .update({
                status: 'retry_wait',
                next_retry_at: retryIso,
                prompt_summary: buildMetaPayload({
                  researchStatus: 'GENERATION_FAILED',
                  imageHash,
                  bodySignature,
                }),
                error_message: dupErr,
                updated_at: new Date().toISOString(),
              })
              .eq('id', claimed.id);
            retryWait += 1;
            lastError = dupErr;
            lastJob = {
              id: claimed.id,
              song_id: claimed.song_id,
              target_project: project,
              status: 'retry_wait',
              error_message: dupErr,
              generated_cover_path: null,
              generated_cover_url: null,
              review_status: null,
              applied: false,
              staged_for_review: false,
              research_status: 'GENERATION_FAILED',
              character: analysis.character,
            };
          } else {
            await mainAdminClient
              .from('ai_artwork_jobs')
              .update({
                status: 'failed',
                prompt_summary: buildMetaPayload({
                  researchStatus: 'GENERATION_FAILED',
                  imageHash,
                  bodySignature,
                }),
                error_message: dupErr,
                updated_at: new Date().toISOString(),
              })
              .eq('id', claimed.id);
            await appendArtworkNotification(
              mainAdminClient,
              {
                type: 'failed',
                title: 'Duplicate artwork rejected',
                message: `${songRow.title || claimed.song_title || 'Track'}: ${dupErr}`,
                jobId: claimed.id,
                songId: claimed.song_id,
                songTitle: claimed.song_title || songRow.title || 'Track',
                targetProject: project,
                coverUrl: null,
              },
              [cf.apiToken, cf.accountId]
            );
            failed += 1;
            lastError = dupErr;
            lastJob = {
              id: claimed.id,
              song_id: claimed.song_id,
              target_project: project,
              status: 'failed',
              error_message: dupErr,
              generated_cover_path: null,
              generated_cover_url: null,
              review_status: null,
              applied: false,
              staged_for_review: false,
              research_status: 'GENERATION_FAILED',
              character: analysis.character,
            };
          }
          continue;
        }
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

      // Lifecycle Step 4: UPLOADING
      jobStage = 'uploading';
      await mainAdminClient
        .from('ai_artwork_jobs')
        .update({
          status: 'saving',
          prompt_summary: buildMetaPayload({
            researchStatus: 'UPLOADING',
            imageHash,
            bodySignature,
          }),
          updated_at: new Date().toISOString(),
        })
        .eq('id', claimed.id);

      const safeId = String(claimed.song_id).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
      const coverPath = `covers/ai_${safeId}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.${gen.ext}`;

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
              researchStatus: 'COMPLETED',
              reviewStatus: 'pending_review',
              applied: false,
              autoApplied: false,
              previousCoverUrl: recheckedCoverCheck.validCoverUrl,
              imageHash,
              bodySignature,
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
          research_status: 'COMPLETED',
          character: analysis.character,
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
            researchStatus: 'COMPLETED',
            reviewStatus: 'applied',
            applied: true,
            appliedAt: doneIso,
            autoApplied: true,
            imageHash,
            bodySignature,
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
        research_status: 'COMPLETED',
        character: analysis.character,
      };
    } catch (jobErr: any) {
      const msg = sanitizeSecretMessage(jobErr, cf.apiToken, cf.accountId, cfg.adminKey);
      lastError = msg;
      const failureStageStatus: CharacterResearchStatus =
        jobStage === 'uploading'
          ? 'UPLOAD_FAILED'
          : jobStage === 'generating'
          ? 'GENERATION_FAILED'
          : 'RESEARCH_FAILED';
      const failedMeta = buildMetaPayload({
        researchStatus: failureStageStatus,
        ...(failureStageStatus === 'RESEARCH_FAILED'
          ? { researchVerified: false, researchError: msg }
          : {}),
      });
      const maxAttempts = Number(claimed.max_attempts) || 5;
      if (nextAttempts < maxAttempts) {
        const delaySec = Math.min(900, 15 * Math.pow(2, nextAttempts - 1));
        await mainAdminClient
          .from('ai_artwork_jobs')
          .update({
            status: 'retry_wait',
            next_retry_at: new Date(Date.now() + delaySec * 1000).toISOString(),
            prompt_summary: failedMeta,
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
          research_status: failureStageStatus,
          character: researchRecordRef?.character || targetCharacterName,
        };
      } else {
        await mainAdminClient
          .from('ai_artwork_jobs')
          .update({
            status: 'failed',
            prompt_summary: failedMeta,
            error_message: msg,
            updated_at: new Date().toISOString(),
          })
          .eq('id', claimed.id);
        await appendArtworkNotification(
          mainAdminClient,
          {
            type: 'failed',
            title:
              failureStageStatus === 'UPLOAD_FAILED'
                ? 'Cover upload failed'
                : failureStageStatus === 'RESEARCH_FAILED'
                ? 'Character research failed'
                : 'Cover generation failed',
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
          research_status: failureStageStatus,
          character: researchRecordRef?.character || targetCharacterName,
        };
      }
    }
  }

  // Report exact remaining eligible work so sequential drain clients never stop early or drop jobs
  let remainingPending = 0;
  let remainingDueRetryWait = 0;
  try {
    const checkNowIso = new Date().toISOString();
    let pendQ = mainAdminClient
      .from('ai_artwork_jobs')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'pending');
    let retryQ = mainAdminClient
      .from('ai_artwork_jobs')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'retry_wait')
      .or(`next_retry_at.is.null,next_retry_at.lte.${checkNowIso}`);
    if (targetProjectFilter) {
      pendQ = pendQ.eq('target_project', targetProjectFilter);
      retryQ = retryQ.eq('target_project', targetProjectFilter);
    }
    const [pendRes, retryRes] = await Promise.all([pendQ, retryQ]);
    remainingPending = Number(pendRes?.count) || 0;
    remainingDueRetryWait = Number(retryRes?.count) || 0;
  } catch {
    // Non-blocking remaining-queue count lookup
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
    remainingPending,
    remainingDueRetryWait,
    hasMoreWork: !throttled && remainingPending + remainingDueRetryWait > 0,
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

    const fetchAllStatsRows = async (): Promise<any[]> => {
      const pageSize = 500;
      const rows: any[] = [];
      let scanOffset = 0;
      while (true) {
        let sq = auth.mainAdminClient
          .from('ai_artwork_jobs')
          .select('status, target_project, song_id, generated_cover_path, generated_cover_url, prompt_summary, analyzed_genre, analyzed_mood, completed_at')
          .order('created_at', { ascending: false })
          .range(scanOffset, scanOffset + pageSize - 1);
        if (catalogFilter) sq = sq.eq('target_project', catalogFilter);
        const pageRes = await sq;
        if (pageRes?.error) break;
        const batch = Array.isArray(pageRes?.data) ? pageRes.data : [];
        rows.push(...batch);
        if (batch.length < pageSize) break;
        scanOffset += pageSize;
      }
      return rows;
    };

    const [pendingCount, processingCount, retryWaitCount, completedCount, failedCount, jobsRes, statsRows, notifications] = await Promise.all([
      countStatus(['pending']),
      countStatus(['analyzing', 'generating', 'saving']),
      countStatus(['retry_wait']),
      countStatus(['completed']),
      countStatus(['failed']),
      jobsQuery,
      fetchAllStatsRows(),
      readArtworkNotifications(auth.mainAdminClient),
    ]);

    const dailyStats = computeArtworkDailyStatsServer(statsRows);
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

  if (action === 'artwork-reuse-existing') {
    const sourceJobId = String(body?.sourceJobId || '').trim();
    const targetProject = body?.targetProject as ManagedCatalogTarget;
    const songId = String(body?.songId || '').trim();
    const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 240) : null;

    if (!sourceJobId || !songId || !isManagedCatalogTarget(targetProject)) {
      return jsonResponse(
        400,
        { error: 'Valid sourceJobId, targetProject, and songId are required.' },
        corsHeaders
      );
    }

    const targetCfg = getTargetProjectConfig(targetProject);
    if (!targetCfg.isConfigured) {
      return jsonResponse(
        503,
        { error: `Server credentials missing for ${targetCfg.label}.`, code: 'PROJECT_NOT_CONFIGURED' },
        corsHeaders
      );
    }

    const { data: sourceJob, error: srcErr } = await auth.mainAdminClient
      .from('ai_artwork_jobs')
      .select('*')
      .eq('id', sourceJobId)
      .maybeSingle();

    if (srcErr || !sourceJob) {
      return jsonResponse(404, { error: 'Source artwork item not found.' }, corsHeaders);
    }

    const coverUrl = String(sourceJob.generated_cover_url || '').trim();
    if (sourceJob.status !== 'completed' || !sourceJob.generated_cover_path || !hasValidRealCoverUrl(coverUrl)) {
      return jsonResponse(400, { error: 'Source artwork job does not have a valid completed cover image.' }, corsHeaders);
    }

    if (!coverUrl.startsWith(targetCfg.url)) {
      return jsonResponse(
        400,
        { error: 'Source cover URL origin does not match target catalog project.' },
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
      return jsonResponse(404, { error: songErr?.message || 'Target song not found.' }, corsHeaders);
    }

    const nowIso = new Date().toISOString();
    const prevCover = inspectSongCoverFields(songRow).validCoverUrl;
    const { error: updErr } = await executeAdaptiveDbOp(
      { cover_url: coverUrl, artwork_url: coverUrl, updated_at: nowIso },
      (cand) => targetClient.from(targetCfg.tableName).update(cand).eq('id', songId).select('id').maybeSingle()
    );

    if (updErr) {
      return jsonResponse(400, { error: `Failed to assign reused cover: ${updErr.message}` }, corsHeaders);
    }

    const srcMeta = parseArtworkJobMetaServer(
      sourceJob.prompt_summary,
      String(sourceJob.status || ''),
      true,
      sourceJob.analyzed_genre,
      sourceJob.analyzed_mood
    );

    const reuseMeta = encodeArtworkJobMetaServer({
      ...srcMeta,
      reviewStatus: 'applied',
      applied: true,
      appliedAt: nowIso,
      reviewedAt: nowIso,
      reviewNote: note || `Explicitly reused from job ${sourceJobId}`,
      previousCoverUrl: prevCover,
      autoApplied: false,
      reusedFromJobId: sourceJobId,
    });

    const { data: insertedJob } = await auth.mainAdminClient
      .from('ai_artwork_jobs')
      .insert({
        target_project: targetProject,
        song_id: songId,
        song_title: String(songRow.title || 'Untitled').trim().slice(0, 200),
        song_artist: String(songRow.artist || 'Unknown Artist').trim().slice(0, 200),
        song_genre: String(songRow.genre || 'Music').trim().slice(0, 100),
        file_name: String(songRow.file_name || '').trim().slice(0, 240),
        status: 'completed',
        attempts: 1,
        generated_cover_path: sourceJob.generated_cover_path,
        generated_cover_url: coverUrl,
        analyzed_genre: sourceJob.analyzed_genre || String(songRow.genre || 'Music'),
        analyzed_mood: sourceJob.analyzed_mood || null,
        prompt_summary: reuseMeta,
        force_regenerate: true,
        completed_at: nowIso,
        updated_at: nowIso,
      })
      .select('*')
      .maybeSingle();

    await appendArtworkNotification(auth.mainAdminClient, {
      type: 'applied',
      title: 'Existing cover manually reused',
      message: `Manually assigned existing ${srcMeta.character || 'anime'} cover to "${songRow.title || 'Track'}" in ${targetCfg.label}.`,
      jobId: insertedJob?.id || sourceJobId,
      songId,
      songTitle: songRow.title || 'Track',
      targetProject,
      coverUrl,
    });

    await writeAuditLogBestEffort(auth.mainUserClient, 'ai_artwork_explicit_reuse', {
      project: targetProject,
      song_id: songId,
      source_job_id: sourceJobId,
    });

    const updatedNotifications = await readArtworkNotifications(auth.mainAdminClient);
    const updatedUnread = updatedNotifications.reduce((acc, n) => (n.read ? acc : acc + 1), 0);

    return jsonResponse(
      200,
      {
        ok: true,
        coverUrl,
        item: insertedJob ? enrichJobRow(insertedJob) : null,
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

  if (action === 'research-artwork-character') {
    const character = String(body?.character || '').trim();
    const forceRefresh = Boolean(body?.forceRefresh);
    if (!character) {
      return jsonResponse(400, { ok: false, error: 'Character name is required.' }, corsHeaders);
    }
    const result = await researchNarutoCharacter(character, auth.mainAdminClient, { forceRefresh });
    if (!result.ok) {
      return jsonResponse(
        502,
        {
          ok: false,
          code: 'RESEARCH_FAILED',
          character,
          error: result.error,
        },
        corsHeaders
      );
    }
    return jsonResponse(
      200,
      {
        ok: true,
        research: result.record,
        visualDescription: result.visualDescription,
      },
      corsHeaders
    );
  }

  if (action === 'artwork-research-cache') {
    const cacheMap = await readCharacterResearchCache(auth.mainAdminClient);
    const entries = Object.values(cacheMap).sort((a, b) =>
      String(b?.researchedAt || '').localeCompare(String(a?.researchedAt || ''))
    );
    return jsonResponse(200, { ok: true, entries }, corsHeaders);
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
