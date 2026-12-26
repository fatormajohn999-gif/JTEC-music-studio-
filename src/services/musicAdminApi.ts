import { createClient, SupabaseClient } from '@supabase/supabase-js';
import {
  Upload as TusUpload,
  type UploadOptions as TusUploadOptions,
  type PreviousUpload as TusPreviousUpload,
} from 'tus-js-client';
import {
  SupabaseService,
  CloudCategoryKey,
  CLOUD_CATEGORIES,
  BUCKET_MUSIC,
  BUCKET_ARTWORK,
  getMaskedHost,
  sanitizeSecretText,
} from './supabase';
import {
  verifyAdminAuthorization,
  touchAdminActivity,
  recordAdminAuditEvent,
} from './adminAuth';
import {
  isAllowedMusicProject,
  isManagedCatalogProject,
  ManagedCatalogTarget,
  ManagedMusicCategory,
  SUPABASE_TUS_CHUNK_SIZE,
  SUPABASE_TUS_RETRY_DELAYS,
  shouldUseResumableUpload,
  isExpiredOrInvalidUploadSignatureError,
  buildSafeStoragePath,
  buildUniqueStoragePath,
  deriveDirectStorageTusEndpoint,
  verifySupabaseUploadProjectMatch,
  isDeterministicContentHash,
  buildSongInsertPayload,
  buildAudioUpdatePayload,
  buildCoverUpdatePayload,
  executeAdaptiveMutation,
  extractStoragePathFromPublicUrl,
  isMissingCreatedAtError,
  normalizeCloudSongRow,
} from './musicAdminCore';
import { CloudSong } from '../types/music';
import { hasValidRealCoverUrl } from './artworkPipelineCore';

export type MusicAdminErrorCode =
  | 'unauthorized'
  | 'edge_unavailable'
  | 'edge_outdated'
  | 'project_unconfigured'
  | 'invalid_project'
  | 'gemini_not_configured'
  | 'cloudflare_not_configured'
  | 'missing_cloudflare_account_id'
  | 'missing_cloudflare_api_token'
  | 'cloudflare_invalid_credentials'
  | 'cloudflare_insufficient_permissions'
  | 'cloudflare_invalid_account'
  | 'cloudflare_rate_limited'
  | 'cloudflare_daily_quota_exhausted'
  | 'cloudflare_network_unavailable'
  | 'cloudflare_persistence_failed'
  | 'queue_tables_missing'
  | 'secrets_table_missing'
  | 'request_failed'
  | 'cancelled';

export class MusicAdminError extends Error {
  readonly code: MusicAdminErrorCode;
  readonly status?: number;

  constructor(code: MusicAdminErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'MusicAdminError';
    this.code = code;
    this.status = status;
  }
}

export interface ProjectStorageStatsResult {
  categoryKey: CloudCategoryKey;
  projectName: string;
  isConfigured: boolean;
  musicFilesCount: number;
  musicBytes: number;
  artworkFilesCount: number;
  artworkBytes: number;
  totalBytes: number;
  recentUploads: { title: string; artist: string; date: string; size: number }[];
  error?: string;
}

export interface ServerProjectStatus {
  configured: boolean;
  label: string;
  musicBucket: string;
  artworkBucket: string;
  tableName: string;
  hasUrl?: boolean;
  hasAdminKey?: boolean;
  missingEnvHints?: string[];
  dbReachable?: boolean;
  musicBucketReady?: boolean;
  artworkBucketReady?: boolean;
  diagnosticsError?: string | null;
}

export interface AdminCatalogListResult {
  songs: CloudSong[];
  totalCount?: number | null;
  storageAudioCount: number | null;
  storageAuditError: string | null;
  source: 'server' | 'direct_admin' | 'direct_public';
}

export interface TusUploadLike {
  start(): void;
  abort(shouldTerminate?: boolean): Promise<void>;
  findPreviousUploads(): Promise<TusPreviousUpload[]>;
  resumeFromPreviousUpload(previousUpload: TusPreviousUpload): void;
}

export interface MusicAdminApiOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  tusUploadFactory?: (file: File | Blob, options: TusUploadOptions) => TusUploadLike;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new MusicAdminError('cancelled', 'Upload cancelled by user.');
  }
}

/**
 * Computes a deterministic content fingerprint for duplicate prevention and resumable retries.
 * Hashes full content for <= 25 MB files and deterministic head/mid/tail slices + size for larger files.
 */
export async function computeStableFileHash(file: Blob | File): Promise<string> {
  const size = Number(file.size) || 0;
  const maxFullHashBytes = 25 * 1024 * 1024;
  let bytes: Uint8Array;

  if (size <= maxFullHashBytes) {
    bytes = new Uint8Array(await file.arrayBuffer());
  } else {
    const sampleSize = 1024 * 1024; // 1 MB head + middle + tail
    const head = new Uint8Array(await file.slice(0, sampleSize).arrayBuffer());
    const midOffset = Math.max(0, Math.floor(size / 2) - Math.floor(sampleSize / 2));
    const mid = new Uint8Array(await file.slice(midOffset, midOffset + sampleSize).arrayBuffer());
    const tailOffset = Math.max(0, size - sampleSize);
    const tail = new Uint8Array(await file.slice(tailOffset, size).arrayBuffer());
    const sizeBytes = new TextEncoder().encode(`|len:${size}`);
    bytes = new Uint8Array(head.length + mid.length + tail.length + sizeBytes.length);
    bytes.set(head, 0);
    bytes.set(mid, head.length);
    bytes.set(tail, head.length + mid.length);
    bytes.set(sizeBytes, head.length + mid.length + tail.length);
  }

  try {
    if (globalThis.crypto?.subtle?.digest) {
      const digestInput = new Uint8Array(bytes.byteLength);
      digestInput.set(bytes);
      const digest = await globalThis.crypto.subtle.digest('SHA-256', digestInput.buffer);
      const hex = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      return `sha256_${hex}`;
    }
  } catch {
    // Fall through to deterministic FNV-1a fingerprint if WebCrypto is unavailable
  }

  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= bytes[i] ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `sha256_${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}_${size}`;
}

async function uploadFileResumableTus(params: {
  file: File | Blob;
  tusEndpoint: string;
  apikey: string;
  bucketName: string;
  objectName: string;
  contentType: string;
  signature?: string;
  authorization?: string;
  upsert?: boolean;
  forceFresh?: boolean;
  signal?: AbortSignal;
  onByteProgress?: (uploaded: number, total: number, percent: number) => void;
  options?: MusicAdminApiOptions;
}): Promise<void> {
  throwIfAborted(params.signal);

  const headers: Record<string, string> = {
    apikey: params.apikey,
    'x-upsert': params.upsert === false ? 'false' : 'true',
  };
  if (params.signature) {
    headers['x-signature'] = params.signature;
  }
  if (params.authorization) {
    headers['authorization'] = params.authorization;
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let uploadInstance: TusUploadLike;

    const finishError = (err: MusicAdminError) => {
      if (settled) return;
      settled = true;
      if (params.signal) {
        params.signal.removeEventListener('abort', onAbort);
      }
      reject(err);
    };

    const finishSuccess = () => {
      if (settled) return;
      settled = true;
      if (params.signal) {
        params.signal.removeEventListener('abort', onAbort);
      }
      resolve();
    };

    const tusOptions: TusUploadOptions = {
      endpoint: params.tusEndpoint,
      retryDelays: [...SUPABASE_TUS_RETRY_DELAYS],
      headers,
      uploadDataDuringCreation: true,
      removeFingerprintOnSuccess: true,
      chunkSize: SUPABASE_TUS_CHUNK_SIZE,
      metadata: {
        bucketName: params.bucketName,
        objectName: params.objectName,
        contentType: params.contentType || 'audio/mpeg',
        cacheControl: '3600',
      },
      onError: (err) => {
        if (params.signal?.aborted) {
          finishError(new MusicAdminError('cancelled', 'Upload cancelled by user.'));
          return;
        }
        const rawMsg = err instanceof Error ? err.message : String(err || 'Resumable upload failed.');
        finishError(
          new MusicAdminError(
            'request_failed',
            sanitizeSecretText(`Resumable audio upload failed: ${rawMsg}`, [params.apikey, params.signature || '', params.authorization || ''])
          )
        );
      },
      onProgress: (bytesUploaded, bytesTotal) => {
        const total = bytesTotal > 0 ? bytesTotal : params.file.size;
        const percent = total > 0 ? Math.min(100, Math.round((bytesUploaded / total) * 100)) : 0;
        params.onByteProgress?.(bytesUploaded, total, percent);
      },
      onSuccess: () => {
        params.onByteProgress?.(params.file.size, params.file.size, 100);
        finishSuccess();
      },
    };

    uploadInstance = params.options?.tusUploadFactory
      ? params.options.tusUploadFactory(params.file, tusOptions)
      : new TusUpload(params.file, tusOptions);

    const onAbort = () => {
      // Abort transport without terminating server upload state so retry resumes smoothly
      void Promise.resolve(uploadInstance.abort(false)).catch(() => {});
      finishError(new MusicAdminError('cancelled', 'Upload cancelled by user.'));
    };

    if (params.signal) {
      params.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (params.forceFresh) {
      uploadInstance.start();
    } else {
      Promise.resolve(uploadInstance.findPreviousUploads())
        .then((previousUploads) => {
          if (settled) return;
          if (params.signal?.aborted) {
            onAbort();
            return;
          }
          if (Array.isArray(previousUploads) && previousUploads.length > 0) {
            uploadInstance.resumeFromPreviousUpload(previousUploads[0]);
          }
          uploadInstance.start();
        })
        .catch(() => {
          if (settled) return;
          if (params.signal?.aborted) {
            onAbort();
            return;
          }
          uploadInstance.start();
        });
    }
  });
}

interface SignedUploadTicket {
  ok: true;
  signedUrl: string;
  token: string;
  path: string;
  bucket: string;
  publicUrl: string;
  tusEndpoint?: string;
}

/**
 * Uploads an audio file using:
 * - Supabase signed standard upload (`uploadToSignedUrl`) for files <= 6 MB
 * - Supabase TUS resumable upload (6 MB chunks, `x-signature` only) for files > 6 MB
 * Never sends an Authorization Bearer JWT alongside signed upload authentication.
 * If a signed upload fails due to an expired or invalid signature, requests ONE fresh signed ticket and retries.
 */
async function uploadAudioWithSignedTicket(params: {
  adminClient: SupabaseClient;
  category: ManagedCatalogTarget;
  cfg: { url: string; anonKey: string; bucket: string };
  file: File;
  objectPath: string;
  signal?: AbortSignal;
  onProgress?: (statusText: string) => void;
  onByteProgress?: (uploaded: number, total: number, percent: number) => void;
  options: MusicAdminApiOptions;
}): Promise<{ ticket: SignedUploadTicket; strategy: 'signed_standard' | 'tus_resumable' }> {
  const useResumable = shouldUseResumableUpload(params.file.size);
  const strategy: 'signed_standard' | 'tus_resumable' = useResumable ? 'tus_resumable' : 'signed_standard';

  const requestTicket = async (): Promise<SignedUploadTicket> => {
    const ticket = await invokeMusicAdminEdge<SignedUploadTicket>(
      params.adminClient,
      {
        action: 'create-upload-url',
        targetProject: params.category,
        bucket: 'music',
        path: params.objectPath,
        upsert: true,
      },
      params.options
    );
    const tusEndpoint = ticket.tusEndpoint || deriveDirectStorageTusEndpoint(params.cfg.url);
    const match = verifySupabaseUploadProjectMatch({
      configUrl: params.cfg.url,
      anonKey: params.cfg.anonKey,
      tusEndpoint,
      signedUrl: ticket.signedUrl,
      publicUrl: ticket.publicUrl,
    });
    if (!match.ok) {
      throw new MusicAdminError(
        'request_failed',
        match.reason || 'Supabase project mismatch for audio upload.'
      );
    }
    return { ...ticket, tusEndpoint };
  };

  let ticket = await requestTicket();
  const maxAttempts = 2;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    throwIfAborted(params.signal);
    const bucketName = ticket.bucket || params.cfg.bucket || BUCKET_MUSIC;

    try {
      if (useResumable) {
        params.onProgress?.(
          attempt > 1
            ? 'Refreshing upload signature and retrying (6 MB TUS)...'
            : 'Uploading audio (resumable 6 MB chunks)...'
        );
        await uploadFileResumableTus({
          file: params.file,
          tusEndpoint: ticket.tusEndpoint || deriveDirectStorageTusEndpoint(params.cfg.url),
          apikey: params.cfg.anonKey,
          bucketName,
          objectName: ticket.path,
          contentType: params.file.type || 'audio/mpeg',
          signature: ticket.token,
          upsert: true,
          forceFresh: attempt > 1,
          signal: params.signal,
          onByteProgress: params.onByteProgress,
          options: params.options,
        });
      } else {
        params.onProgress?.(
          attempt > 1
            ? 'Refreshing signed upload URL and retrying...'
            : 'Uploading audio (signed standard upload)...'
        );
        params.onByteProgress?.(0, params.file.size, 10);
        const targetPublicClient = makeUnauthenticatedClient(params.category);
        const { error: stdErr } = await targetPublicClient.storage
          .from(bucketName)
          .uploadToSignedUrl(ticket.path, ticket.token, params.file, {
            contentType: params.file.type || 'audio/mpeg',
            upsert: true,
          });
        if (stdErr) {
          throw new MusicAdminError(
            'request_failed',
            sanitizeSecretText(`Signed audio upload failed: ${stdErr.message}`, [
              params.cfg.anonKey,
              ticket.token,
            ])
          );
        }
        params.onByteProgress?.(params.file.size, params.file.size, 100);
      }

      return { ticket, strategy };
    } catch (err) {
      if (err instanceof MusicAdminError && err.code === 'cancelled') {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err || '');
      if (attempt < maxAttempts && isExpiredOrInvalidUploadSignatureError(msg)) {
        ticket = await requestTicket();
        continue;
      }
      throw err;
    }
  }

  return { ticket, strategy };
}

function makeUnauthenticatedClient(category: ManagedCatalogTarget): SupabaseClient {
  const cfg = SupabaseService.getCategoryConfig(category);
  if (!cfg.isConfigured || !cfg.url || !cfg.anonKey) {
    throw new MusicAdminError('project_unconfigured', `${category} project URL or anon key is not configured.`);
  }
  return (
    SupabaseService.getClientForCategory(category) ||
    createClient(cfg.url, cfg.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    })
  );
}

/**
 * Ensures we have a valid, active, AAL2-verified JTEC Main owner session.
 * Reuses the persisted and refreshable session; never demands a fresh TOTP code per operation.
 */
async function requireOwnerAal2AccessToken(adminClient: SupabaseClient | null): Promise<{
  accessToken: string;
  client: SupabaseClient;
}> {
  if (!adminClient) {
    throw new MusicAdminError('unauthorized', 'Developer admin client is not configured.');
  }

  const authRes = await verifyAdminAuthorization(adminClient, { checkInactivity: true });
  if (authRes.stage !== 'authorized' || !authRes.session?.access_token) {
    if (authRes.enforcementMode === 'unavailable') {
      throw new MusicAdminError(
        'request_failed',
        authRes.reason || 'Authentication server is temporarily unreachable. Your session was kept intact.'
      );
    }
    throw new MusicAdminError(
      'unauthorized',
      authRes.reason || 'Admin session expired or missing TOTP verification (AAL2).'
    );
  }

  touchAdminActivity();
  return { accessToken: authRes.session.access_token, client: adminClient };
}

export async function invokeMusicAdminEdge<T = any>(
  adminClient: SupabaseClient | null,
  body: Record<string, unknown>,
  options: MusicAdminApiOptions = {}
): Promise<T> {
  const { accessToken } = await requireOwnerAal2AccessToken(adminClient);
  const mainCfg = SupabaseService.getCategoryConfig('jtec_main');
  if (!mainCfg.isConfigured || !mainCfg.url || !mainCfg.anonKey) {
    throw new MusicAdminError(
      'edge_unavailable',
      'JTEC Main Supabase URL/Key is not configured.'
    );
  }

  const endpoint = `${mainCfg.url}/functions/v1/music-admin`;
  const fetchFn = options.fetchImpl ?? fetch;

  let response: Response;
  try {
    response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': mainCfg.anonKey,
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify(body),
      signal: options.signal,
    });
  } catch (err: any) {
    if (err?.name === 'AbortError' || options.signal?.aborted) {
      throw new MusicAdminError('cancelled', 'Request cancelled.');
    }
    throw new MusicAdminError(
      'edge_unavailable',
      sanitizeSecretText(err?.message || 'Could not reach server authorization endpoint.', [mainCfg.anonKey])
    );
  }

  let payload: any = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (response.status === 404 && !payload?.code) {
    throw new MusicAdminError(
      'edge_unavailable',
      'Server authorization function (music-admin) is not deployed on jtec_main yet.',
      404
    );
  }

  const actionName = String(body?.action || '').trim();
  const isGlobalEdgeAction =
    actionName === 'status' ||
    actionName === 'storage-stats' ||
    actionName.startsWith('cloudflare-') ||
    actionName.startsWith('gemini-') ||
    actionName === 'ai-suggest-metadata' ||
    actionName === 'artwork-set-auto-enabled' ||
    actionName === 'artwork-queue-status' ||
    actionName === 'process-artwork-queue' ||
    actionName === 'artwork-retry-failed' ||
    (actionName === 'scan-missing-covers' && body?.targetProject === 'all');

  if (response.status === 401 || response.status === 403) {
    const errCode = String(payload?.code || '').toUpperCase();
    if (errCode === 'INVALID_PROJECT') {
      if (isGlobalEdgeAction) {
        throw new MusicAdminError(
          'edge_outdated',
          `The deployed music-admin Edge Function on jtec_main does not support "${actionName}" yet (returned INVALID_PROJECT). Redeploy supabase/functions/music-admin.`,
          response.status
        );
      }
      throw new MusicAdminError(
        'invalid_project',
        payload?.error || 'Invalid or protected target catalog.',
        response.status
      );
    }
    if (
      errCode === 'UNAUTHORIZED' ||
      errCode === 'MFA_AAL2_REQUIRED' ||
      errCode === 'OWNER_REQUIRED' ||
      errCode === 'AAL2_VERIFICATION_FAILED' ||
      errCode === 'MFA_FACTOR_REQUIRED' ||
      errCode === 'FORBIDDEN'
    ) {
      throw new MusicAdminError(
        'unauthorized',
        payload?.error || 'Server rejected owner AAL2 authorization.',
        response.status
      );
    }
  }

  const errCodeUpper = String(payload?.code || '').toUpperCase();

  if (errCodeUpper === 'UNKNOWN_ACTION') {
    throw new MusicAdminError(
      'edge_outdated',
      payload?.error || `The deployed music-admin Edge Function does not recognize "${actionName}". Redeploy supabase/functions/music-admin.`,
      response.status
    );
  }

  if (response.status === 503 && errCodeUpper === 'PROJECT_NOT_CONFIGURED') {
    throw new MusicAdminError(
      'project_unconfigured',
      payload?.error || 'Target project credentials are not configured on the server.',
      503
    );
  }

  if (errCodeUpper === 'GEMINI_NOT_CONFIGURED') {
    throw new MusicAdminError(
      'gemini_not_configured',
      payload?.error || 'Gemini API key is not configured on the server.',
      response.status
    );
  }

  if (errCodeUpper === 'CLOUDFLARE_NOT_CONFIGURED') {
    throw new MusicAdminError(
      'cloudflare_not_configured',
      payload?.error || 'Cloudflare Workers AI credentials are not configured on the server.',
      response.status
    );
  }

  if (errCodeUpper === 'MISSING_CLOUDFLARE_ACCOUNT_ID') {
    throw new MusicAdminError(
      'missing_cloudflare_account_id',
      payload?.error || 'Cloudflare Account ID is missing.',
      response.status
    );
  }

  if (errCodeUpper === 'MISSING_CLOUDFLARE_API_TOKEN') {
    throw new MusicAdminError(
      'missing_cloudflare_api_token',
      payload?.error || 'Cloudflare API Token is missing.',
      response.status
    );
  }

  if (errCodeUpper === 'CLOUDFLARE_INVALID_CREDENTIALS') {
    throw new MusicAdminError(
      'cloudflare_invalid_credentials',
      payload?.error || 'Invalid Cloudflare credentials.',
      response.status
    );
  }

  if (errCodeUpper === 'CLOUDFLARE_INSUFFICIENT_PERMISSIONS') {
    throw new MusicAdminError(
      'cloudflare_insufficient_permissions',
      payload?.error || 'Insufficient Cloudflare API Token permissions.',
      response.status
    );
  }

  if (errCodeUpper === 'CLOUDFLARE_INVALID_ACCOUNT') {
    throw new MusicAdminError(
      'cloudflare_invalid_account',
      payload?.error || 'Invalid Cloudflare Account ID.',
      response.status
    );
  }

  if (errCodeUpper === 'CLOUDFLARE_RATE_LIMITED') {
    throw new MusicAdminError(
      'cloudflare_rate_limited',
      payload?.error || 'Cloudflare rate limit active.',
      response.status
    );
  }

  if (errCodeUpper === 'CLOUDFLARE_DAILY_QUOTA_EXHAUSTED') {
    throw new MusicAdminError(
      'cloudflare_daily_quota_exhausted',
      payload?.error || 'Cloudflare Workers AI daily free quota exhausted.',
      response.status
    );
  }

  if (errCodeUpper === 'CLOUDFLARE_NETWORK_UNAVAILABLE') {
    throw new MusicAdminError(
      'cloudflare_network_unavailable',
      payload?.error || 'Network unavailable while reaching Cloudflare Workers AI.',
      response.status
    );
  }

  if (errCodeUpper === 'CLOUDFLARE_PERSISTENCE_FAILED') {
    throw new MusicAdminError(
      'cloudflare_persistence_failed',
      payload?.error || 'Saved credentials could not be verified on server.',
      response.status
    );
  }

  if (errCodeUpper === 'QUEUE_TABLE_MISSING') {
    throw new MusicAdminError(
      'queue_tables_missing',
      payload?.error || 'AI artwork queue tables are missing. Run supabase/migrations/005_ai_artwork_pipeline.sql first.',
      response.status
    );
  }

  if (errCodeUpper === 'SECRETS_TABLE_MISSING') {
    throw new MusicAdminError(
      'secrets_table_missing',
      payload?.error || 'Server secrets table is missing on JTEC Main. Run supabase/migrations/004_ai_music_manager_secrets.sql and 005_ai_artwork_pipeline.sql first.',
      response.status
    );
  }

  if (!response.ok || !payload?.ok) {
    throw new MusicAdminError(
      'request_failed',
      sanitizeSecretText(payload?.error || `Server request failed (HTTP ${response.status}).`, [mainCfg.anonKey]),
      response.status
    );
  }

  return payload as T;
}

async function cleanupOrphanedEdgeUploadBestEffort(
  adminClient: SupabaseClient,
  category: ManagedCatalogTarget,
  paths: { audioPath?: string | null; coverPath?: string | null },
  options: MusicAdminApiOptions = {}
): Promise<void> {
  if (!paths.audioPath && !paths.coverPath) return;
  try {
    await invokeMusicAdminEdge(
      adminClient,
      {
        action: 'cleanup-upload',
        targetProject: category,
        audioPath: paths.audioPath || undefined,
        coverPath: paths.coverPath || undefined,
      },
      options
    );
  } catch {
    // Non-blocking orphan cleanup
  }
}

async function findDirectExistingSongByPathOrHash(
  client: SupabaseClient,
  tableName: string,
  filePath: string,
  fileHash: string
): Promise<Record<string, any> | null> {
  try {
    if (filePath) {
      const byFilePath = await client
        .from(tableName)
        .select('*')
        .eq('file_path', filePath)
        .limit(1)
        .maybeSingle();
      if (!byFilePath.error && byFilePath.data) return byFilePath.data;

      const byStoragePath = await client
        .from(tableName)
        .select('*')
        .eq('storage_path', filePath)
        .limit(1)
        .maybeSingle();
      if (!byStoragePath.error && byStoragePath.data) return byStoragePath.data;
    }

    if (isDeterministicContentHash(fileHash)) {
      const byHash = await client
        .from(tableName)
        .select('*')
        .eq('file_hash', fileHash)
        .limit(1)
        .maybeSingle();
      if (!byHash.error && byHash.data) return byHash.data;
    }
  } catch {
    // Table probe may fail on stripped test mocks; continue to insert
  }

  return null;
}

/**
 * Recursively measures storage objects and bytes in a Supabase storage bucket
 * with full pagination (1000 items/page) and explicit error reporting.
 */
export async function measureBucketStorageRecursive(
  client: SupabaseClient,
  bucketName: string,
  folderPath = ''
): Promise<{ count: number; bytes: number; error?: string }> {
  let fileCount = 0;
  let totalBytes = 0;
  const limit = 1000;
  const foldersToExplore: string[] = [folderPath];
  const visitedFolders = new Set<string>();

  try {
    while (foldersToExplore.length > 0) {
      const currentFolder = foldersToExplore.pop()!;
      if (visitedFolders.has(currentFolder)) continue;
      visitedFolders.add(currentFolder);

      let offset = 0;
      let hasMore = true;

      while (hasMore) {
        const { data, error } = await client.storage
          .from(bucketName)
          .list(currentFolder, {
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
          const size = item.metadata?.size || (item as any).size || 0;
          if (!item.id && !item.metadata) {
            const subFolder = currentFolder ? `${currentFolder}/${item.name}` : item.name;
            if (!visitedFolders.has(subFolder)) {
              foldersToExplore.push(subFolder);
            }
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
    return { count: fileCount, bytes: totalBytes, error: err?.message || 'Unknown storage measurement error' };
  }
}

function dataUrlToBlob(dataUrl: string): Blob {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) {
    throw new Error('Invalid image data URL.');
  }
  const meta = dataUrl.slice(0, commaIdx);
  const b64 = dataUrl.slice(commaIdx + 1);
  const mimeMatch = meta.match(/data:([^;]+);base64/i);
  const mimeType = mimeMatch?.[1] || 'image/jpeg';
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

async function listAllSongsWithClient(
  client: SupabaseClient,
  tableName: string,
  bucketName: string
): Promise<CloudSong[]> {
  const pageSize = 1000;
  const allRows: any[] = [];
  let offset = 0;
  let orderByCreatedAt = true;

  while (true) {
    const baseQuery = client.from(tableName).select('*');
    const orderedQuery = orderByCreatedAt
      ? baseQuery.order('created_at', { ascending: false })
      : baseQuery;
    const { data, error } = await orderedQuery.range(offset, offset + pageSize - 1);

    if (error) {
      if (orderByCreatedAt && offset === 0 && isMissingCreatedAtError(error)) {
        orderByCreatedAt = false;
        continue;
      }
      throw new Error(error.message);
    }

    const batch = data || [];
    allRows.push(...batch);
    if (batch.length < pageSize) break;
    offset += pageSize;
  }

  if (!orderByCreatedAt) {
    allRows.sort((a, b) => {
      const ta = Date.parse(a?.created_at || a?.updated_at || '') || 0;
      const tb = Date.parse(b?.created_at || b?.updated_at || '') || 0;
      return tb - ta;
    });
  }

  return allRows.map((row) =>
    normalizeCloudSongRow(row, (filePath) => {
      const { data: pub } = client.storage.from(bucketName).getPublicUrl(filePath);
      return pub?.publicUrl || '';
    })
  );
}

/**
 * Checks whether the server-side `music-admin` Edge Function is deployed and which
 * music projects have server credentials configured. Never triggers logout on 404/503.
 */
export async function checkMusicAdminServerStatus(
  adminClient: SupabaseClient | null,
  options: MusicAdminApiOptions = {}
): Promise<{
  available: boolean;
  version?: string;
  projects: Partial<Record<ManagedMusicCategory, ServerProjectStatus>>;
  message?: string;
}> {
  try {
    const res = await invokeMusicAdminEdge<{
      ok: true;
      version?: string;
      projects: Record<ManagedMusicCategory, ServerProjectStatus>;
    }>(adminClient, { action: 'status' }, options);
    return { available: true, version: res.version, projects: res.projects };
  } catch (err) {
    if (err instanceof MusicAdminError && err.code === 'unauthorized') {
      throw err;
    }
    return {
      available: false,
      projects: {},
      message: err instanceof Error ? err.message : 'Server endpoint unavailable.',
    };
  }
}

function isDirectAdminBackendCategory(category: CloudCategoryKey): boolean {
  if (category === 'jtec_main') return true;
  if (category === 'love_chill') {
    const mainCfg = SupabaseService.getCategoryConfig('jtec_main');
    const loveCfg = SupabaseService.getCategoryConfig('love_chill');
    return Boolean(loveCfg.isConfigured && mainCfg.isConfigured && loveCfg.url === mainCfg.url);
  }
  return false;
}

export interface ListCatalogSongsOptions extends MusicAdminApiOptions {
  includeStorageAudit?: boolean;
  limit?: number;
  offset?: number;
  search?: string;
}

/**
 * Lists songs in a music category for the Music Manager.
 * Performance repaired for mobile/low-memory devices: skips expensive recursive bucket
 * storage crawls by default unless `options.includeStorageAudit === true`, and supports pagination.
 */
export async function listProjectSongsAdmin(
  adminClient: SupabaseClient | null,
  category: CloudCategoryKey,
  options: ListCatalogSongsOptions = {}
): Promise<AdminCatalogListResult> {
  if (!isManagedCatalogProject(category)) {
    throw new MusicAdminError('request_failed', 'Unsupported music project.');
  }

  const cfg = SupabaseService.getCategoryConfig(category);
  const includeStorageAudit = options.includeStorageAudit === true;

  // Afrobeat uses an independent backend; try Edge Function first, fall back to direct public read
  try {
    const res = await invokeMusicAdminEdge<{
      ok: true;
      rows: any[];
      totalCount?: number | null;
      projectUrl?: string;
      musicBucket?: string;
      artworkBucket?: string;
      storageAudioCount: number | null;
      storageAuditError: string | null;
    }>(
      adminClient,
      {
        action: 'list-songs',
        targetProject: category,
        includeStorageAudit,
        limit: options.limit,
        offset: options.offset,
        search: options.search,
      },
      options
    );

    const serverUrl = String(res.projectUrl || '').trim().replace(/\/+$/, '');
    const resolvedUrl = serverUrl || cfg.url;
    const resolvedBucket = String(res.musicBucket || cfg.bucket || BUCKET_MUSIC).trim();

    if (cfg.url && serverUrl) {
      const projectMatch = verifySupabaseUploadProjectMatch({
        configUrl: cfg.url,
        anonKey: cfg.anonKey,
        publicUrl: serverUrl,
      });
      if (!projectMatch.ok) {
        throw new MusicAdminError(
          'request_failed',
          `${category.toUpperCase()} project mismatch: ${projectMatch.reason}`
        );
      }
    }

    const songs = (res.rows || []).map((row) =>
      normalizeCloudSongRow(row, (filePath) => {
        if (!resolvedUrl) return '';
        return `${resolvedUrl}/storage/v1/object/public/${resolvedBucket}/${filePath}`;
      })
    );

    return {
      songs,
      totalCount: typeof res.totalCount === 'number' ? res.totalCount : songs.length,
      storageAudioCount: typeof res.storageAudioCount === 'number' ? res.storageAudioCount : null,
      storageAuditError: res.storageAuditError || null,
      source: 'server',
    };
  } catch (err) {
    if (err instanceof MusicAdminError && (err.code === 'unauthorized' || err.code === 'cancelled')) {
      throw err;
    }

    if (
      category === 'nasheed' &&
      err instanceof MusicAdminError &&
      /project mismatch/i.test(err.message)
    ) {
      throw err;
    }

    if (category === 'afrobeat') {
      if (!cfg.isConfigured) {
        return {
          songs: [],
          totalCount: 0,
          storageAudioCount: null,
          storageAuditError: 'Afrobeat backend is not configured yet (VITE_AFROBEAT_SUPABASE_URL).',
          source: 'direct_public',
        };
      }
      const songs = await SupabaseService.fetchSongsForCategory('afrobeat');
      const pubClient = includeStorageAudit ? SupabaseService.getClientForCategory('afrobeat') : null;
      const bucketAudit = pubClient
        ? await measureBucketStorageRecursive(pubClient, cfg.bucket || BUCKET_MUSIC)
        : null;

      return {
        songs,
        totalCount: songs.length,
        storageAudioCount: bucketAudit ? (bucketAudit.error ? null : bucketAudit.count) : null,
        storageAuditError: bucketAudit?.error || null,
        source: 'direct_public',
      };
    }

    // Explicit Nasheed diagnostics: never fall back to JTEC Main and never display an empty catalog on missing credentials
    if (category === 'nasheed' && !cfg.isConfigured) {
      const missingFrontend: string[] = [];
      if (!cfg.url) missingFrontend.push('VITE_SUPABASE_NASHEED_URL');
      if (!cfg.anonKey) missingFrontend.push('VITE_SUPABASE_NASHEED_ANON_KEY');
      const serverHint =
        err instanceof MusicAdminError && err.code === 'project_unconfigured'
          ? ` Server also missing: MUSIC_ADMIN_NASHEED_URL, MUSIC_ADMIN_NASHEED_KEY.`
          : err instanceof Error
          ? ` (${err.message})`
          : '';
      throw new MusicAdminError(
        'project_unconfigured',
        `NASHEED catalog is not configured. Missing frontend env variable(s): ${missingFrontend.join(', ')}.${serverHint} NASHEED never falls back to JTEC Main.`
      );
    }

    // Fallback when `music-admin` Edge Function is not deployed or target project server secret is absent
    if (isDirectAdminBackendCategory(category) && adminClient) {
      const { client } = await requireOwnerAal2AccessToken(adminClient);
      const songs = await listAllSongsWithClient(
        client,
        cfg.tableName || 'songs',
        cfg.bucket || BUCKET_MUSIC
      );
      const bucketAudit = includeStorageAudit
        ? await measureBucketStorageRecursive(client, cfg.bucket || BUCKET_MUSIC)
        : null;
      return {
        songs,
        totalCount: songs.length,
        storageAudioCount: bucketAudit ? (bucketAudit.error ? null : bucketAudit.count) : null,
        storageAuditError: bucketAudit?.error || null,
        source: 'direct_admin',
      };
    }

    const songs = await SupabaseService.fetchSongsForCategory(category);
    const pubClient = includeStorageAudit ? SupabaseService.getClientForCategory(category) : null;
    const bucketAudit = pubClient
      ? await measureBucketStorageRecursive(pubClient, cfg.bucket || BUCKET_MUSIC)
      : null;

    return {
      songs,
      totalCount: songs.length,
      storageAudioCount: bucketAudit ? (bucketAudit.error ? null : bucketAudit.count) : null,
      storageAuditError: bucketAudit?.error || null,
      source: 'direct_public',
    };
  }
}

/**
 * Fetches recursive measured storage statistics across all 3 projects.
 * Uses server-side `music-admin` when deployed; falls back to `adminClient` (`jtec_main`)
 * and public read clients without ever converting errors to zero.
 */
export async function fetchAllStorageStatsAdmin(
  adminClient: SupabaseClient | null,
  options: MusicAdminApiOptions = {}
): Promise<{
  stats: Record<CloudCategoryKey, ProjectStorageStatsResult>;
  source: 'server' | 'direct_fallback';
  warning?: string;
}> {
  try {
    const res = await invokeMusicAdminEdge<{
      ok: true;
      stats: Record<CloudCategoryKey, ProjectStorageStatsResult>;
    }>(adminClient, { action: 'storage-stats' }, options);

    return { stats: res.stats, source: 'server' };
  } catch (err) {
    if (err instanceof MusicAdminError && err.code === 'unauthorized') {
      throw err;
    }

    const warning =
      err instanceof Error
        ? err.message
        : 'Privileged storage endpoint unavailable; showing direct bucket measurements.';

    const categories: CloudCategoryKey[] = ['jtec_main', 'nasheed', 'love_chill', 'afrobeat'];
    const result = {} as Record<CloudCategoryKey, ProjectStorageStatsResult>;

    for (const catKey of categories) {
      const cfg = SupabaseService.getCategoryConfig(catKey);
      const meta = CLOUD_CATEGORIES.find((c) => c.key === catKey);
      const projectName = meta?.title || (catKey === 'jtec_main' ? 'Love & Chill (Main)' : catKey.toUpperCase());

      if (!cfg.isConfigured) {
        result[catKey] = {
          categoryKey: catKey,
          projectName,
          isConfigured: false,
          musicFilesCount: 0,
          musicBytes: 0,
          artworkFilesCount: 0,
          artworkBytes: 0,
          totalBytes: 0,
          recentUploads: [],
          error: 'Project unconfigured (missing VITE URL/Key)',
        };
        continue;
      }

      try {
        const client =
          isDirectAdminBackendCategory(catKey) && adminClient
            ? adminClient
            : SupabaseService.getClientForCategory(catKey);
        if (!client) throw new Error('Client unavailable');

        const musicRes = await measureBucketStorageRecursive(client, cfg.bucket || BUCKET_MUSIC);
        if (musicRes.error) {
          throw new Error(`Music bucket error: ${musicRes.error}`);
        }

        const artworkRes = await measureBucketStorageRecursive(client, BUCKET_ARTWORK);
        if (artworkRes.error) {
          throw new Error(`Artwork bucket error: ${artworkRes.error}`);
        }

        const { data: songRows, error: dbErr } = await client
          .from(cfg.tableName || 'songs')
          .select('title, artist, created_at, file_size')
          .order('created_at', { ascending: false })
          .limit(5);

        if (dbErr) {
          throw new Error(`Database query failed: ${dbErr.message}`);
        }

        result[catKey] = {
          categoryKey: catKey,
          projectName,
          isConfigured: true,
          musicFilesCount: musicRes.count,
          musicBytes: musicRes.bytes,
          artworkFilesCount: artworkRes.count,
          artworkBytes: artworkRes.bytes,
          totalBytes: musicRes.bytes + artworkRes.bytes,
          recentUploads: (songRows || []).map((r: any) => ({
            title: r.title || 'Untitled',
            artist: r.artist || 'Unknown',
            date: r.created_at ? new Date(r.created_at).toLocaleDateString() : 'Recent',
            size: Number(r.file_size) || 0,
          })),
        };
      } catch (catErr: any) {
        result[catKey] = {
          categoryKey: catKey,
          projectName,
          isConfigured: true,
          musicFilesCount: 0,
          musicBytes: 0,
          artworkFilesCount: 0,
          artworkBytes: 0,
          totalBytes: 0,
          recentUploads: [],
          error: sanitizeSecretText(catErr?.message || 'Failed to measure storage', [cfg.anonKey]),
        };
      }
    }

    return { stats: result, source: 'direct_fallback', warning };
  }
}

/**
 * Uploads a new track (audio + custom or embedded cover artwork) into the target project.
 * - Uses official Supabase 6 MB TUS resumable uploads to `<ref>.storage.supabase.co`.
 * - Reuses the owner's persisted JTEC Main AAL2 session (never asks for TOTP again).
 * - Uses `music-admin` Edge Function for `nasheed` and `love_chill` (and `jtec_main` when deployed).
 * - Falls back to `adminClient` ONLY for `jtec_main` if `music-admin` is not deployed yet.
 * - Propagates artwork/DB failures cleanly and removes orphaned storage objects.
 */
export async function uploadSongAdmin(
  adminClient: SupabaseClient | null,
  category: CloudCategoryKey,
  params: {
    audioFile: File;
    coverFile: File | null;
    previewCoverDataUrl?: string;
    title: string;
    artist: string;
    album: string;
    genre: string;
    duration: number;
    fixedAudioPath?: string;
    fixedCoverPath?: string | null;
    fileHash?: string;
  },
  onProgress?: (statusText: string) => void,
  options: MusicAdminApiOptions & {
    signal?: AbortSignal;
    onByteProgress?: (uploaded: number, total: number, percent: number) => void;
    onResolvedPaths?: (resolved: { audioPath: string; coverPath: string | null; fileHash: string }) => void;
    onDeduplicated?: (existingSong: CloudSong) => void;
  } = {}
): Promise<CloudSong | null> {
  if (!isManagedCatalogProject(category)) {
    throw new MusicAdminError('request_failed', 'Protected or invalid music target project.');
  }

  throwIfAborted(options.signal);

  const { accessToken, client: verifiedAdminClient } = await requireOwnerAal2AccessToken(adminClient);
  const cfg = SupabaseService.getCategoryConfig(category);
  if (!cfg.isConfigured || !cfg.url || !cfg.anonKey) {
    throw new MusicAdminError('project_unconfigured', `${category} project URL or anon key is not configured.`);
  }

  const audioPath = params.fixedAudioPath || buildUniqueStoragePath('tracks', params.audioFile.name);
  const fileHash = params.fileHash || (await computeStableFileHash(params.audioFile));
  throwIfAborted(options.signal);

  // Prepare cover blob if custom file chosen OR embedded ID3 bitmap extracted (not inline SVG placeholder)
  let coverUploadBody: Blob | File | null = params.coverFile;
  let coverExt = 'jpg';
  if (!coverUploadBody && params.previewCoverDataUrl && params.previewCoverDataUrl.startsWith('data:image/')) {
    if (!params.previewCoverDataUrl.startsWith('data:image/svg+xml')) {
      try {
        coverUploadBody = dataUrlToBlob(params.previewCoverDataUrl);
        if (coverUploadBody.type === 'image/png') coverExt = 'png';
        else if (coverUploadBody.type === 'image/webp') coverExt = 'webp';
      } catch {
        coverUploadBody = null;
      }
    }
  } else if (coverUploadBody instanceof File) {
    const extMatch = coverUploadBody.name.toLowerCase().match(/\.(png|webp|jpg|jpeg)$/);
    if (extMatch) coverExt = extMatch[1] === 'jpeg' ? 'jpg' : extMatch[1];
  }

  const coverPath = coverUploadBody
    ? (params.fixedCoverPath || buildUniqueStoragePath('covers', `cover.${coverExt}`))
    : null;

  options.onResolvedPaths?.({ audioPath, coverPath, fileHash });

  // Try server-side Edge Function first
  try {
    onProgress?.('Authorizing server upload...');
    const { ticket: audioTicket } = await uploadAudioWithSignedTicket({
      adminClient: verifiedAdminClient,
      category,
      cfg: { url: cfg.url, anonKey: cfg.anonKey, bucket: cfg.bucket || BUCKET_MUSIC },
      file: params.audioFile,
      objectPath: audioPath,
      signal: options.signal,
      onProgress,
      onByteProgress: options.onByteProgress,
      options,
    });

    let finalCoverUrl = hasValidRealCoverUrl(params.previewCoverDataUrl)
      ? params.previewCoverDataUrl!
      : '';
    let uploadedCoverPath: string | null = null;

    if (coverUploadBody && coverPath) {
      throwIfAborted(options.signal);
      onProgress?.('Uploading cover artwork...');
      let coverTicket: {
        ok: true;
        signedUrl: string;
        token: string;
        path: string;
        bucket: string;
        publicUrl: string;
      };
      try {
        coverTicket = await invokeMusicAdminEdge(
          verifiedAdminClient,
          {
            action: 'create-upload-url',
            targetProject: category,
            bucket: 'artwork',
            path: coverPath,
            upsert: true,
          },
          options
        );
      } catch (coverTicketErr) {
        if (!(coverTicketErr instanceof MusicAdminError && coverTicketErr.code === 'cancelled')) {
          await cleanupOrphanedEdgeUploadBestEffort(
            verifiedAdminClient,
            category,
            { audioPath: audioTicket.path },
            options
          );
        }
        throw coverTicketErr;
      }

      const coverProjectMatch = verifySupabaseUploadProjectMatch({
        configUrl: cfg.url,
        anonKey: cfg.anonKey,
        signedUrl: coverTicket.signedUrl,
        publicUrl: coverTicket.publicUrl,
      });
      if (!coverProjectMatch.ok) {
        await cleanupOrphanedEdgeUploadBestEffort(
          verifiedAdminClient,
          category,
          { audioPath: audioTicket.path },
          options
        );
        throw new MusicAdminError('request_failed', coverProjectMatch.reason || 'Supabase project mismatch for cover upload.');
      }

      const targetPublicClient = makeUnauthenticatedClient(category);
      const { error: coverPutErr } = await targetPublicClient.storage
        .from(coverTicket.bucket || BUCKET_ARTWORK)
        .uploadToSignedUrl(coverTicket.path, coverTicket.token, coverUploadBody, {
          contentType: coverUploadBody.type || 'image/jpeg',
          upsert: true,
        });

      if (coverPutErr || !coverTicket.publicUrl) {
        await cleanupOrphanedEdgeUploadBestEffort(
          verifiedAdminClient,
          category,
          { audioPath: audioTicket.path },
          options
        );
        throw new MusicAdminError(
          'request_failed',
          `Cover artwork upload failed: ${coverPutErr?.message || 'Missing public artwork URL.'}`
        );
      }

      finalCoverUrl = coverTicket.publicUrl;
      uploadedCoverPath = coverTicket.path;
    }

    throwIfAborted(options.signal);
    onProgress?.('Saving song record to database...');
    const insertPayload = buildSongInsertPayload({
      title: params.title,
      artist: params.artist,
      album: params.album,
      genre: params.genre,
      duration: params.duration,
      fileName: params.audioFile.name,
      filePath: audioTicket.path,
      fileSize: params.audioFile.size,
      fileType: params.audioFile.type || 'audio/mpeg',
      audioUrl: audioTicket.publicUrl,
      coverUrl: finalCoverUrl,
      fileHash,
    });

    let inserted: { ok: true; row?: Record<string, any>; deduplicated?: boolean };
    try {
      inserted = await invokeMusicAdminEdge<{ ok: true; row?: Record<string, any>; deduplicated?: boolean }>(
        verifiedAdminClient,
        {
          action: 'insert-song',
          targetProject: category,
          song: insertPayload,
          uploadedCoverPath,
        },
        options
      );
    } catch (insertErr) {
      // Safe server-verified orphan cleanup (server checks table references before removing)
      await cleanupOrphanedEdgeUploadBestEffort(
        verifiedAdminClient,
        category,
        { audioPath: audioTicket.path, coverPath: uploadedCoverPath },
        { fetchImpl: options.fetchImpl }
      );
      throw insertErr;
    }

    const normalized = inserted.row ? normalizeCloudSongRow(inserted.row) : null;
    if (inserted.deduplicated && normalized) {
      options.onDeduplicated?.(normalized);
    }
    return normalized;
  } catch (err) {
    if (!(err instanceof MusicAdminError && err.code === 'edge_unavailable' && isDirectAdminBackendCategory(category))) {
      throw err;
    }

    // Safe direct fallback ONLY for `jtec_main` using verified JTEC Main AAL2 `adminClient`
    let uploadedCoverPath: string | null = null;
    const musicBucket = cfg.bucket || BUCKET_MUSIC;
    const tusEndpoint = deriveDirectStorageTusEndpoint(cfg.url);

    onProgress?.('Uploading audio to JTEC Main (resumable 6 MB chunks)...');
    await uploadFileResumableTus({
      file: params.audioFile,
      tusEndpoint,
      apikey: cfg.anonKey,
      bucketName: musicBucket,
      objectName: audioPath,
      contentType: params.audioFile.type || 'audio/mpeg',
      authorization: `Bearer ${accessToken}`,
      upsert: true,
      signal: options.signal,
      onByteProgress: options.onByteProgress,
      options,
    });

    const { data: audioPub } = verifiedAdminClient.storage.from(musicBucket).getPublicUrl(audioPath);
    const audioPublicUrl = audioPub?.publicUrl || '';

    let artworkPublicUrl = hasValidRealCoverUrl(params.previewCoverDataUrl)
      ? params.previewCoverDataUrl!
      : '';
    if (coverUploadBody && coverPath) {
      throwIfAborted(options.signal);
      onProgress?.('Uploading cover artwork...');
      const { error: coverErr } = await verifiedAdminClient.storage
        .from(BUCKET_ARTWORK)
        .upload(coverPath, coverUploadBody, {
          contentType: coverUploadBody.type || 'image/jpeg',
          cacheControl: '3600',
          upsert: true,
        });

      if (coverErr) {
        const existingBeforeCleanup = await findDirectExistingSongByPathOrHash(
          verifiedAdminClient,
          cfg.tableName || 'songs',
          audioPath,
          fileHash
        );
        if (!existingBeforeCleanup) {
          await verifiedAdminClient.storage.from(musicBucket).remove([audioPath]).catch(() => {});
        }
        throw new MusicAdminError('request_failed', `Cover artwork upload failed: ${coverErr.message}`);
      }

      uploadedCoverPath = coverPath;
      const { data: coverPub } = verifiedAdminClient.storage.from(BUCKET_ARTWORK).getPublicUrl(coverPath);
      if (coverPub?.publicUrl) artworkPublicUrl = coverPub.publicUrl;
    }

    throwIfAborted(options.signal);
    onProgress?.('Checking & saving song record to database...');

    const existingRow = await findDirectExistingSongByPathOrHash(
      verifiedAdminClient,
      cfg.tableName || 'songs',
      audioPath,
      fileHash
    );
    if (existingRow) {
      const existingPath = String(existingRow.storage_path || existingRow.file_path || '').trim();
      if (existingPath && existingPath !== audioPath) {
        await verifiedAdminClient.storage.from(musicBucket).remove([audioPath]).catch(() => {});
        if (uploadedCoverPath) {
          await verifiedAdminClient.storage.from(BUCKET_ARTWORK).remove([uploadedCoverPath]).catch(() => {});
        }
      }
      const normalized = normalizeCloudSongRow(existingRow);
      options.onDeduplicated?.(normalized);
      return normalized;
    }

    const payload = buildSongInsertPayload({
      title: params.title,
      artist: params.artist,
      album: params.album,
      genre: params.genre,
      duration: params.duration,
      fileName: params.audioFile.name,
      filePath: audioPath,
      fileSize: params.audioFile.size,
      fileType: params.audioFile.type || 'audio/mpeg',
      audioUrl: audioPublicUrl,
      coverUrl: artworkPublicUrl,
      fileHash,
    });

    const insertRes = await executeAdaptiveMutation(
      payload as unknown as Record<string, unknown>,
      async (cand) => {
        const q = verifiedAdminClient.from(cfg.tableName || 'songs').insert(cand) as any;
        if (q && typeof q.select === 'function') {
          return await q.select('*').maybeSingle();
        }
        return await q;
      }
    );

    if (insertRes.error) {
      await verifiedAdminClient.storage.from(musicBucket).remove([audioPath]).catch(() => {});
      if (uploadedCoverPath) {
        await verifiedAdminClient.storage.from(BUCKET_ARTWORK).remove([uploadedCoverPath]).catch(() => {});
      }
      throw new MusicAdminError('request_failed', `Database insert failed: ${insertRes.error.message}`);
    }

    await recordAdminAuditEvent(verifiedAdminClient, 'song_uploaded', {
      project: category,
      title: params.title.trim(),
      file_path: audioPath,
    });

    const insertedData = (insertRes as { data?: Record<string, any> | null }).data;
    return insertedData ? normalizeCloudSongRow(insertedData) : null;
  }
}

export async function updateSongMetadataAdmin(
  adminClient: SupabaseClient | null,
  category: CloudCategoryKey,
  songId: string,
  metadata: { title: string; artist: string; album: string; genre: string; mood?: string },
  options: MusicAdminApiOptions = {}
): Promise<void> {
  if (!isManagedCatalogProject(category)) {
    throw new MusicAdminError('request_failed', 'Protected or invalid music target project.');
  }

  const { client: verifiedAdminClient } = await requireOwnerAal2AccessToken(adminClient);
  const cfg = SupabaseService.getCategoryConfig(category);

  try {
    await invokeMusicAdminEdge(
      verifiedAdminClient,
      {
        action: 'update-song',
        targetProject: category,
        songId,
        metadata,
      },
      options
    );
  } catch (err) {
    if (!(err instanceof MusicAdminError && err.code === 'edge_unavailable' && isDirectAdminBackendCategory(category))) {
      throw err;
    }

    const payload: Record<string, unknown> = {
      title: metadata.title.trim(),
      artist: metadata.artist.trim() || 'Unknown Artist',
      album: metadata.album.trim() || 'Single',
      genre: metadata.genre.trim() || 'Music',
      updated_at: new Date().toISOString(),
    };
    if (typeof metadata.mood === 'string') {
      payload.mood = metadata.mood.trim();
    }

    const { error } = await executeAdaptiveMutation(payload, async (cand) =>
      await verifiedAdminClient.from(cfg.tableName || 'songs').update(cand).eq('id', songId)
    );
    if (error) {
      throw new MusicAdminError('request_failed', error.message);
    }

    await recordAdminAuditEvent(verifiedAdminClient, 'song_edited', {
      project: category,
      song_id: songId,
      title: payload.title,
    });
  }
}

export async function replaceSongAudioAdmin(
  adminClient: SupabaseClient | null,
  category: CloudCategoryKey,
  song: CloudSong,
  file: File,
  duration: number,
  options: MusicAdminApiOptions = {}
): Promise<void> {
  if (!isAllowedMusicProject(category)) {
    throw new MusicAdminError('request_failed', 'Protected or invalid music target project.');
  }

  const { accessToken, client: verifiedAdminClient } = await requireOwnerAal2AccessToken(adminClient);
  const cfg = SupabaseService.getCategoryConfig(category);
  if (!cfg.isConfigured || !cfg.url || !cfg.anonKey) {
    throw new MusicAdminError('project_unconfigured', `${category} project URL or anon key is not configured.`);
  }
  const newPath = buildUniqueStoragePath('tracks', file.name);

  try {
    const { ticket } = await uploadAudioWithSignedTicket({
      adminClient: verifiedAdminClient,
      category,
      cfg: { url: cfg.url, anonKey: cfg.anonKey, bucket: cfg.bucket || BUCKET_MUSIC },
      file,
      objectPath: newPath,
      signal: options.signal,
      options,
    });

    try {
      await invokeMusicAdminEdge(
        verifiedAdminClient,
        {
          action: 'replace-song-audio',
          targetProject: category,
          songId: song.id,
          newPath: ticket.path,
          publicUrl: ticket.publicUrl,
          oldPath: song.file_path || '',
          fileName: file.name,
          fileSize: file.size,
          fileType: file.type || 'audio/mpeg',
          duration: duration || song.duration,
        },
        options
      );
    } catch (replaceErr) {
      await cleanupOrphanedEdgeUploadBestEffort(
        verifiedAdminClient,
        category,
        { audioPath: ticket.path },
        { fetchImpl: options.fetchImpl }
      );
      throw replaceErr;
    }
  } catch (err) {
    if (!(err instanceof MusicAdminError && err.code === 'edge_unavailable' && isDirectAdminBackendCategory(category))) {
      throw err;
    }

    const musicBucket = cfg.bucket || BUCKET_MUSIC;
    await uploadFileResumableTus({
      file,
      tusEndpoint: deriveDirectStorageTusEndpoint(cfg.url),
      apikey: cfg.anonKey,
      bucketName: musicBucket,
      objectName: newPath,
      contentType: file.type || 'audio/mpeg',
      authorization: `Bearer ${accessToken}`,
      upsert: true,
      options,
    });

    const { data: urlData } = verifiedAdminClient.storage.from(musicBucket).getPublicUrl(newPath);

    const payload = buildAudioUpdatePayload({
      filePath: newPath,
      audioUrl: urlData?.publicUrl || '',
      fileName: file.name,
      fileSize: file.size,
      fileType: file.type || 'audio/mpeg',
      duration: duration || song.duration,
    });

    const { error: dbErr } = await executeAdaptiveMutation(payload, async (cand) =>
      await verifiedAdminClient.from(cfg.tableName || 'songs').update(cand).eq('id', song.id)
    );

    if (dbErr) {
      await verifiedAdminClient.storage.from(musicBucket).remove([newPath]).catch(() => {});
      throw new MusicAdminError('request_failed', dbErr.message);
    }

    if (song.file_path && song.file_path !== newPath) {
      await verifiedAdminClient.storage.from(musicBucket).remove([song.file_path]).catch(() => {});
    }

    await recordAdminAuditEvent(verifiedAdminClient, 'song_replaced', {
      project: category,
      song_id: song.id,
      audio_changed: true,
      file_path: newPath,
    });
  }
}

export async function replaceSongCoverAdmin(
  adminClient: SupabaseClient | null,
  category: CloudCategoryKey,
  song: CloudSong,
  jpegDataUrl: string,
  options: MusicAdminApiOptions = {}
): Promise<void> {
  if (!isManagedCatalogProject(category)) {
    throw new MusicAdminError('request_failed', 'Protected or invalid music target project.');
  }

  const { client: verifiedAdminClient } = await requireOwnerAal2AccessToken(adminClient);
  const cfg = SupabaseService.getCategoryConfig(category);
  if (!cfg.isConfigured || !cfg.url || !cfg.anonKey) {
    throw new MusicAdminError('project_unconfigured', `${category} project URL or anon key is not configured.`);
  }
  const timestamp = Date.now();
  const coverPath = buildSafeStoragePath('covers', `${timestamp}_${song.id}.jpg`);
  const blob = dataUrlToBlob(jpegDataUrl);

  try {
    const ticket = await invokeMusicAdminEdge<{
      ok: true;
      signedUrl: string;
      token: string;
      path: string;
      bucket: string;
      publicUrl: string;
    }>(
      verifiedAdminClient,
      {
        action: 'create-upload-url',
        targetProject: category,
        bucket: 'artwork',
        path: coverPath,
      },
      options
    );

    const coverReplaceMatch = verifySupabaseUploadProjectMatch({
      configUrl: cfg.url,
      anonKey: cfg.anonKey,
      signedUrl: ticket.signedUrl,
      publicUrl: ticket.publicUrl,
    });
    if (!coverReplaceMatch.ok) {
      throw new MusicAdminError('request_failed', coverReplaceMatch.reason || 'Supabase project mismatch for cover replacement.');
    }

    const targetPublicClient = makeUnauthenticatedClient(category);
    const { error: putErr } = await targetPublicClient.storage
      .from(ticket.bucket || BUCKET_ARTWORK)
      .uploadToSignedUrl(ticket.path, ticket.token, blob, {
        contentType: 'image/jpeg',
        upsert: true,
      });

    if (putErr) {
      throw new MusicAdminError('request_failed', `Cover upload failed: ${putErr.message}`);
    }

    await invokeMusicAdminEdge(
      verifiedAdminClient,
      {
        action: 'replace-song-cover',
        targetProject: category,
        songId: song.id,
        newCoverUrl: ticket.publicUrl || jpegDataUrl,
        oldCoverUrl: song.cover_url || '',
      },
      options
    );
  } catch (err) {
    if (!(err instanceof MusicAdminError && err.code === 'edge_unavailable' && isDirectAdminBackendCategory(category))) {
      throw err;
    }

    const { error: uploadErr } = await verifiedAdminClient.storage
      .from(BUCKET_ARTWORK)
      .upload(coverPath, blob, { contentType: 'image/jpeg', upsert: true });

    if (uploadErr) {
      throw new MusicAdminError('request_failed', `Cover upload failed: ${uploadErr.message}`);
    }

    const { data: urlData } = verifiedAdminClient.storage.from(BUCKET_ARTWORK).getPublicUrl(coverPath);
    const newCoverUrl = urlData?.publicUrl || jpegDataUrl;

    const payload = buildCoverUpdatePayload(newCoverUrl);
    const { error: dbErr } = await executeAdaptiveMutation(payload, async (cand) =>
      await verifiedAdminClient.from(cfg.tableName || 'songs').update(cand).eq('id', song.id)
    );

    if (dbErr) {
      await verifiedAdminClient.storage.from(BUCKET_ARTWORK).remove([coverPath]).catch(() => {});
      throw new MusicAdminError('request_failed', dbErr.message);
    }

    const oldArtworkPath = extractStoragePathFromPublicUrl(song.cover_url, BUCKET_ARTWORK);
    if (oldArtworkPath && oldArtworkPath !== coverPath) {
      await verifiedAdminClient.storage.from(BUCKET_ARTWORK).remove([oldArtworkPath]).catch(() => {});
    }

    await recordAdminAuditEvent(verifiedAdminClient, 'song_replaced', {
      project: category,
      song_id: song.id,
      cover_changed: true,
    });
  }
}

export async function deleteSongAdmin(
  adminClient: SupabaseClient | null,
  category: CloudCategoryKey,
  song: CloudSong,
  options: MusicAdminApiOptions = {}
): Promise<void> {
  if (!isAllowedMusicProject(category)) {
    throw new MusicAdminError('request_failed', 'Protected or invalid music target project.');
  }

  const { client: verifiedAdminClient } = await requireOwnerAal2AccessToken(adminClient);
  const cfg = SupabaseService.getCategoryConfig(category);

  try {
    await invokeMusicAdminEdge(
      verifiedAdminClient,
      {
        action: 'delete-song',
        targetProject: category,
        songId: song.id,
        filePath: song.file_path || '',
        coverUrl: song.cover_url || '',
      },
      options
    );
  } catch (err) {
    if (!(err instanceof MusicAdminError && err.code === 'edge_unavailable' && isDirectAdminBackendCategory(category))) {
      throw err;
    }

    const { error: dbErr } = await verifiedAdminClient
      .from(cfg.tableName || 'songs')
      .delete()
      .eq('id', song.id);

    if (dbErr) {
      throw new MusicAdminError('request_failed', dbErr.message);
    }

    if (song.file_path) {
      await verifiedAdminClient.storage
        .from(cfg.bucket || BUCKET_MUSIC)
        .remove([song.file_path])
        .catch(() => {});
    }

    const coverPath = extractStoragePathFromPublicUrl(song.cover_url, BUCKET_ARTWORK);
    if (coverPath) {
      await verifiedAdminClient.storage.from(BUCKET_ARTWORK).remove([coverPath]).catch(() => {});
    }

    await recordAdminAuditEvent(verifiedAdminClient, 'song_deleted', {
      project: category,
      song_id: song.id,
      file_path: song.file_path || null,
    });
  }
}

export function getMaskedCategoryHost(category: CloudCategoryKey): string {
  const cfg = SupabaseService.getCategoryConfig(category);
  return getMaskedHost(cfg.url);
}
