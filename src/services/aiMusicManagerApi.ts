// ==============================================================================
// JTEC MUSIC — SERVER-BACKED AI MUSIC MANAGER, CLOUDFLARE FLUX & ARTWORK QUEUE API
// ==============================================================================
// All provider secrets (Cloudflare Account ID, Cloudflare API Token, and optional
// Gemini API Key) are stored and used strictly server-side inside the privileged
// AAL2 `music-admin` Edge Function (`jtec_main`). Never exposed on the client.

import { SupabaseClient } from '@supabase/supabase-js';
import { CloudSong } from '../types/music';
import { CloudCategoryKey } from './supabase';
import { invokeMusicAdminEdge, listProjectSongsAdmin, MusicAdminApiOptions, MusicAdminError } from './musicAdminApi';
import { MusicBrainzCandidate } from './musicBrainz';
import { isManagedCatalogProject, ManagedCatalogTarget } from './musicAdminCore';
import type {
  ArtworkAnalysisSource,
  ArtworkDailyStats,
  ArtworkJobMeta,
  ArtworkMoodTag,
  ArtworkNotification,
  ArtworkNotificationType,
  ArtworkReviewStatus,
  ArtworkScenarioType,
  CharacterResearchRecord,
  CharacterResearchSource,
  CharacterResearchStatus,
  CharacterResearchTrustTier,
} from './artworkPipelineCore';

export type {
  ArtworkAnalysisSource,
  ArtworkDailyStats,
  ArtworkJobMeta,
  ArtworkMoodTag,
  ArtworkNotification,
  ArtworkNotificationType,
  ArtworkReviewStatus,
  ArtworkScenarioType,
  CharacterResearchRecord,
  CharacterResearchSource,
  CharacterResearchStatus,
  CharacterResearchTrustTier,
};

export interface GeminiKeyStatus {
  configured: boolean;
  source: 'database' | 'env' | 'none';
  hasDatabaseKey: boolean;
  hasEnvKey: boolean;
  keyHint: string | null;
  updatedAt: string | null;
  secretsTableReady: boolean;
}

export interface GeminiConnectionTestResult {
  ok: true;
  model: string;
  source: 'database' | 'env' | 'none';
  keyHint: string | null;
  reply: string;
  latencyMs: number;
}

export interface CloudflareConfigStatus {
  model: string;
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
  queueTablesReady: boolean;
  autoEnabled: boolean;
}

export interface CloudflareConnectionTestResult {
  ok: true;
  model: string;
  modelAvailable: boolean;
  source: 'database' | 'env' | 'none';
  accountIdHint: string | null;
  tokenHint: string | null;
  latencyMs: number;
}

export type ArtworkJobStatus =
  | 'pending'
  | 'analyzing'
  | 'generating'
  | 'saving'
  | 'completed'
  | 'retry_wait'
  | 'failed';

export interface AiArtworkJob {
  id: string;
  target_project: ManagedCatalogTarget;
  song_id: string;
  song_title: string | null;
  song_artist: string | null;
  song_genre: string | null;
  file_name: string | null;
  status: ArtworkJobStatus;
  attempts: number;
  max_attempts: number;
  next_retry_at: string | null;
  error_message: string | null;
  generated_cover_path: string | null;
  generated_cover_url: string | null;
  analyzed_genre: string | null;
  analyzed_mood: string | null;
  prompt_summary: string | null;
  force_regenerate: boolean;
  created_at: string;
  started_at: string | null;
  updated_at: string;
  completed_at: string | null;
  meta?: ArtworkJobMeta;
}

export interface ArtworkQueueStatusResponse {
  ok: true;
  queueTablesReady: boolean;
  autoEnabled: boolean;
  cloudflareConfigured: boolean;
  quota: {
    blockedUntil: string | null;
    lastError: string | null;
    ratelimitRemaining: number | null;
    ratelimitResetAt: string | null;
  };
  counts: {
    pending: number;
    processing: number;
    retry_wait: number;
    completed: number;
    failed: number;
    total: number;
  };
  jobs: AiArtworkJob[];
  totalJobs: number;
  dailyStats?: ArtworkDailyStats;
  unreadNotifications?: number;
  notifications?: ArtworkNotification[];
}

export interface ArtworkGalleryResponse {
  ok: true;
  items: AiArtworkJob[];
  totalItems: number;
  dailyStats: ArtworkDailyStats;
  unreadNotifications: number;
  notifications: ArtworkNotification[];
}

export interface ArtworkReviewResponse {
  ok: true;
  job: AiArtworkJob;
  decision: 'approve' | 'reject';
  applied: boolean;
  dailyStats?: ArtworkDailyStats;
  unreadNotifications?: number;
  notifications?: ArtworkNotification[];
}

export interface ScanMissingCoversResponse {
  ok: true;
  totalMissing: number;
  totalQueued: number;
  catalogs: Record<
    string,
    {
      scanned: number;
      missingCover: number;
      queued: number;
      alreadyQueued: number;
      error?: string;
    }
  >;
}

export interface ProcessArtworkQueueJobSummary {
  id: string;
  song_id: string;
  target_project: ManagedCatalogTarget;
  status: ArtworkJobStatus;
  error_message: string | null;
  generated_cover_path: string | null;
  generated_cover_url: string | null;
  review_status: ArtworkReviewStatus | null;
  applied: boolean;
  staged_for_review: boolean;
  research_status?: CharacterResearchStatus | null;
  character?: string | null;
}

export interface ProcessArtworkQueueResponse {
  ok: true;
  processed: number;
  completed: number;
  retryWait: number;
  failed: number;
  throttled: boolean;
  blockedUntil: string | null;
  busy?: boolean;
  reason?: string;
  lastError?: string | null;
  lastJob?: ProcessArtworkQueueJobSummary | null;
  remainingPending?: number;
  remainingDueRetryWait?: number;
  hasMoreWork?: boolean;
}

export interface AiMetadataSuggestion {
  title: string;
  artist: string;
  genre: string;
  album: string;
  mood: string;
  reasoning: string;
}

// ------------------------------------------------------------------------------
// Cloudflare Workers AI Configuration (FLUX.1 schnell)
// ------------------------------------------------------------------------------

function mapCloudflareStatus(res: any): CloudflareConfigStatus {
  const configured = Boolean(res.configured);
  const accountIdHint = res.accountIdHint || null;
  const tokenHint = res.tokenHint || null;
  const source: 'database' | 'env' | 'none' = res.source || 'none';

  return {
    model: res.model || '@cf/black-forest-labs/flux-1-schnell',
    configured,
    accountIdConfigured:
      typeof res.accountIdConfigured === 'boolean'
        ? res.accountIdConfigured
        : Boolean(configured || accountIdHint),
    apiTokenConfigured:
      typeof res.apiTokenConfigured === 'boolean'
        ? res.apiTokenConfigured
        : Boolean(configured || tokenHint),
    source,
    accountIdSource: res.accountIdSource || (accountIdHint ? source : 'none'),
    apiTokenSource: res.apiTokenSource || (tokenHint ? source : 'none'),
    hasDatabaseConfig: Boolean(res.hasDatabaseConfig),
    hasDatabaseAccountId:
      typeof res.hasDatabaseAccountId === 'boolean'
        ? res.hasDatabaseAccountId
        : Boolean(res.hasDatabaseConfig),
    hasDatabaseApiToken:
      typeof res.hasDatabaseApiToken === 'boolean'
        ? res.hasDatabaseApiToken
        : Boolean(res.hasDatabaseConfig),
    hasEnvConfig: Boolean(res.hasEnvConfig),
    accountIdHint,
    tokenHint,
    updatedAt: res.updatedAt || null,
    accountIdUpdatedAt: res.accountIdUpdatedAt || res.updatedAt || null,
    apiTokenUpdatedAt: res.apiTokenUpdatedAt || res.updatedAt || null,
    secretsTableReady: res.secretsTableReady !== false,
    queueTablesReady: res.queueTablesReady !== false,
    autoEnabled: res.autoEnabled !== false,
  };
}

export async function getCloudflareConfigStatus(
  adminClient: SupabaseClient | null,
  options: MusicAdminApiOptions = {}
): Promise<CloudflareConfigStatus> {
  const res = await invokeMusicAdminEdge(adminClient, { action: 'cloudflare-status' }, options);
  return mapCloudflareStatus(res);
}

export async function saveCloudflareConfig(
  adminClient: SupabaseClient | null,
  accountId: string,
  apiToken: string,
  options: MusicAdminApiOptions = {}
): Promise<CloudflareConfigStatus> {
  const cleanAccount = String(accountId || '').trim();
  const cleanToken = String(apiToken || '').trim();
  if (!cleanAccount) {
    throw new MusicAdminError('missing_cloudflare_account_id', 'Cloudflare Account ID is required.');
  }
  if (cleanAccount.length < 16 || /\s/.test(cleanAccount)) {
    throw new MusicAdminError(
      'request_failed',
      'Enter a valid Cloudflare Account ID (at least 16 characters, no spaces).'
    );
  }
  if (!cleanToken) {
    throw new MusicAdminError('missing_cloudflare_api_token', 'Cloudflare API Token is required.');
  }
  if (cleanToken.length < 20 || /\s/.test(cleanToken)) {
    throw new MusicAdminError(
      'request_failed',
      'Enter a valid Cloudflare Workers AI API Token (at least 20 characters, no spaces).'
    );
  }

  await invokeMusicAdminEdge(
    adminClient,
    {
      action: 'cloudflare-save-config',
      accountId: cleanAccount,
      apiToken: cleanToken,
    },
    options
  );

  // Always re-fetch authoritative server status after save to verify persistence in Supabase
  const verified = await getCloudflareConfigStatus(adminClient, options);
  if (!verified.configured || !verified.accountIdConfigured || !verified.apiTokenConfigured) {
    throw new MusicAdminError(
      'cloudflare_persistence_failed',
      'Server did not confirm saved Cloudflare credentials after persistence check. Verify database migration 005 on jtec_main.'
    );
  }
  return verified;
}

export async function removeCloudflareConfig(
  adminClient: SupabaseClient | null,
  options: MusicAdminApiOptions = {}
): Promise<CloudflareConfigStatus> {
  await invokeMusicAdminEdge(adminClient, { action: 'cloudflare-remove-config' }, options);
  return getCloudflareConfigStatus(adminClient, options);
}

export async function testCloudflareConnection(
  adminClient: SupabaseClient | null,
  options: MusicAdminApiOptions = {}
): Promise<CloudflareConnectionTestResult> {
  return invokeMusicAdminEdge<CloudflareConnectionTestResult>(
    adminClient,
    { action: 'cloudflare-test-connection' },
    options
  );
}

// ------------------------------------------------------------------------------
// Automatic AI Artwork Queue Controls
// ------------------------------------------------------------------------------

export async function getArtworkQueueStatus(
  adminClient: SupabaseClient | null,
  params: {
    limit?: number;
    offset?: number;
    statusFilter?: string;
    catalogFilter?: ManagedCatalogTarget | 'all';
  } = {},
  options: MusicAdminApiOptions = {}
): Promise<ArtworkQueueStatusResponse> {
  let verifiedCatalog: ManagedCatalogTarget | undefined;
  if (params.catalogFilter && params.catalogFilter !== 'all') {
    if (!isManagedCatalogProject(params.catalogFilter)) {
      throw new MusicAdminError(
        'invalid_project',
        `Invalid catalog filter "${String(params.catalogFilter)}". Only love_chill, nasheed, afrobeat, and jtec_main are permitted.`
      );
    }
    verifiedCatalog = params.catalogFilter;
  }

  return invokeMusicAdminEdge<ArtworkQueueStatusResponse>(
    adminClient,
    {
      action: 'artwork-queue-status',
      limit: params.limit ?? 25,
      offset: params.offset ?? 0,
      statusFilter: params.statusFilter && params.statusFilter !== 'all' ? params.statusFilter : undefined,
      catalogFilter: verifiedCatalog,
    },
    options
  );
}

export async function setArtworkAutoEnabled(
  adminClient: SupabaseClient | null,
  autoEnabled: boolean,
  options: MusicAdminApiOptions = {}
): Promise<{ autoEnabled: boolean }> {
  const res = await invokeMusicAdminEdge<{ ok: true; autoEnabled: boolean }>(
    adminClient,
    { action: 'artwork-set-auto-enabled', autoEnabled },
    options
  );
  return { autoEnabled: Boolean(res.autoEnabled) };
}

export async function scanMissingCoversForQueue(
  adminClient: SupabaseClient | null,
  targetProject: ManagedCatalogTarget | 'all' = 'all',
  options: MusicAdminApiOptions = {}
): Promise<ScanMissingCoversResponse> {
  if (targetProject !== 'all' && !isManagedCatalogProject(targetProject)) {
    throw new MusicAdminError(
      'invalid_project',
      `Invalid target catalog "${String(targetProject)}". Only love_chill, nasheed, afrobeat, jtec_main, or all are permitted.`
    );
  }
  return invokeMusicAdminEdge<ScanMissingCoversResponse>(
    adminClient,
    { action: 'scan-missing-covers', targetProject },
    options
  );
}

export async function processArtworkQueueBatch(
  adminClient: SupabaseClient | null,
  params: {
    batchSize?: number;
    targetProject?: ManagedCatalogTarget;
    jobId?: string;
    forceRunRetryWait?: boolean;
  } = {},
  options: MusicAdminApiOptions = {}
): Promise<ProcessArtworkQueueResponse> {
  if (params.targetProject !== undefined && !isManagedCatalogProject(params.targetProject)) {
    throw new MusicAdminError(
      'invalid_project',
      `Invalid target catalog "${String(params.targetProject)}". Only love_chill, nasheed, afrobeat, and jtec_main are permitted.`
    );
  }
  const cleanJobId = params.jobId ? String(params.jobId).trim() : '';
  return invokeMusicAdminEdge<ProcessArtworkQueueResponse>(
    adminClient,
    {
      action: 'process-artwork-queue',
      batchSize: params.batchSize ?? 2,
      targetProject: params.targetProject,
      ...(cleanJobId ? { jobId: cleanJobId } : {}),
      ...(params.forceRunRetryWait ? { forceRunRetryWait: true } : {}),
    },
    options
  );
}

export async function retryFailedArtworkJobs(
  adminClient: SupabaseClient | null,
  params: { includeRetryWait?: boolean; targetProject?: ManagedCatalogTarget } = {},
  options: MusicAdminApiOptions = {}
): Promise<{ resetCount: number }> {
  if (params.targetProject !== undefined && !isManagedCatalogProject(params.targetProject)) {
    throw new MusicAdminError(
      'invalid_project',
      `Invalid target catalog "${String(params.targetProject)}".`
    );
  }
  const res = await invokeMusicAdminEdge<{ ok: true; resetCount: number }>(
    adminClient,
    {
      action: 'artwork-retry-failed',
      includeRetryWait: params.includeRetryWait ?? true,
      targetProject: params.targetProject,
    },
    options
  );
  return { resetCount: Number(res.resetCount) || 0 };
}

export interface PaginatedCatalogResult {
  songs: CloudSong[];
  totalCount: number;
  pagesFetched: number;
  source: 'server' | 'direct_admin' | 'direct_public';
}

/**
 * Loads EVERY song in the selected catalog using safe server-side pagination
 * (never capped at 80 or 1,000 tracks) while respecting abort signals.
 */
export async function loadAllCatalogSongsPaginated(
  adminClient: SupabaseClient | null,
  category: CloudCategoryKey,
  options: {
    pageSize?: number;
    maxPages?: number;
    signal?: AbortSignal;
    onProgress?: (loaded: number, total: number | null) => void;
    listFn?: typeof listProjectSongsAdmin;
  } = {}
): Promise<PaginatedCatalogResult> {
  if (!isManagedCatalogProject(category)) {
    throw new MusicAdminError(
      'invalid_project',
      `Invalid catalog "${String(category)}". Only love_chill, nasheed, afrobeat, and jtec_main are permitted.`
    );
  }

  const pageSize = Math.min(Math.max(Math.floor(options.pageSize ?? 200), 20), 250);
  const maxPages = Math.min(Math.max(Math.floor(options.maxPages ?? 50), 1), 200);
  const listFn = options.listFn ?? listProjectSongsAdmin;

  const seenIds = new Set<string>();
  const allSongs: CloudSong[] = [];
  let offset = 0;
  let pagesFetched = 0;
  let reportedTotal: number | null = null;
  let source: PaginatedCatalogResult['source'] = 'server';

  while (pagesFetched < maxPages) {
    if (options.signal?.aborted) {
      throw new MusicAdminError('cancelled', 'Catalog loading cancelled.');
    }

    const res = await listFn(adminClient, category, {
      includeStorageAudit: false,
      limit: pageSize,
      offset,
      signal: options.signal,
    });
    source = res.source;
    pagesFetched += 1;

    if (typeof res.totalCount === 'number' && res.totalCount >= 0) {
      reportedTotal = res.totalCount;
    }

    const batch = Array.isArray(res.songs) ? res.songs : [];
    let added = 0;
    for (const song of batch) {
      const id = String(song?.id || '');
      if (id && !seenIds.has(id)) {
        seenIds.add(id);
        allSongs.push(song);
        added += 1;
      }
    }

    options.onProgress?.(allSongs.length, reportedTotal);

    if (batch.length === 0) break;
    // If direct fallback returned the entire catalog in one response, don't loop infinitely
    if (source !== 'server') break;
    if (batch.length < pageSize) break;
    if (reportedTotal !== null && allSongs.length >= reportedTotal) break;
    if (added === 0) break;

    offset += batch.length;
  }

  return {
    songs: allSongs,
    totalCount: reportedTotal !== null ? Math.max(reportedTotal, allSongs.length) : allSongs.length,
    pagesFetched,
    source,
  };
}

export async function enqueueSongArtworkJob(
  adminClient: SupabaseClient | null,
  params: {
    targetProject: ManagedCatalogTarget;
    songId: string;
    forceRegenerate?: boolean;
    characterHint?: string;
    analysisSource?: ArtworkAnalysisSource;
    analysisSummary?: string;
  },
  options: MusicAdminApiOptions = {}
): Promise<{ queued: boolean; skipped?: boolean; reason?: string; job?: AiArtworkJob | null }> {
  if (!isManagedCatalogProject(params.targetProject)) {
    throw new MusicAdminError(
      'invalid_project',
      `Invalid target catalog "${String(params.targetProject)}". Only love_chill, nasheed, afrobeat, and jtec_main are permitted.`
    );
  }
  const cleanHint = params.characterHint && params.characterHint !== 'auto'
    ? String(params.characterHint).trim()
    : undefined;
  const cleanSummary = params.analysisSummary ? String(params.analysisSummary).trim().slice(0, 220) : undefined;
  return invokeMusicAdminEdge(
    adminClient,
    {
      action: 'enqueue-artwork-job',
      targetProject: params.targetProject,
      songId: params.songId,
      forceRegenerate: Boolean(params.forceRegenerate),
      ...(cleanHint ? { characterHint: cleanHint } : {}),
      ...(params.analysisSource ? { analysisSource: params.analysisSource } : {}),
      ...(cleanSummary ? { analysisSummary: cleanSummary } : {}),
    },
    options
  );
}

export async function getArtworkGallery(
  adminClient: SupabaseClient | null,
  params: {
    limit?: number;
    offset?: number;
    reviewFilter?: ArtworkReviewStatus | 'all';
    catalogFilter?: ManagedCatalogTarget | 'all';
  } = {},
  options: MusicAdminApiOptions = {}
): Promise<ArtworkGalleryResponse> {
  let verifiedCatalog: ManagedCatalogTarget | undefined;
  if (params.catalogFilter && params.catalogFilter !== 'all') {
    if (!isManagedCatalogProject(params.catalogFilter)) {
      throw new MusicAdminError(
        'invalid_project',
        `Invalid catalog filter "${String(params.catalogFilter)}". Only love_chill, nasheed, afrobeat, and jtec_main are permitted.`
      );
    }
    verifiedCatalog = params.catalogFilter;
  }

  return invokeMusicAdminEdge<ArtworkGalleryResponse>(
    adminClient,
    {
      action: 'artwork-gallery',
      limit: params.limit ?? 30,
      offset: params.offset ?? 0,
      reviewFilter: params.reviewFilter && params.reviewFilter !== 'all' ? params.reviewFilter : undefined,
      catalogFilter: verifiedCatalog,
    },
    options
  );
}

export async function reviewArtworkJob(
  adminClient: SupabaseClient | null,
  params: {
    jobId: string;
    decision: 'approve' | 'reject';
    note?: string;
  },
  options: MusicAdminApiOptions = {}
): Promise<ArtworkReviewResponse> {
  const cleanJobId = String(params.jobId || '').trim();
  if (!cleanJobId) {
    throw new MusicAdminError('request_failed', 'Missing artwork job ID for review.');
  }
  const res = await invokeMusicAdminEdge<any>(
    adminClient,
    {
      action: 'artwork-review',
      jobId: cleanJobId,
      decision: params.decision,
      note: params.note ? String(params.note).trim().slice(0, 240) : undefined,
    },
    options
  );
  const job: AiArtworkJob = res.job || res.item;
  return {
    ok: true,
    job,
    decision: params.decision,
    applied: Boolean(job?.meta?.applied ?? (params.decision === 'approve')),
    dailyStats: res.dailyStats,
    unreadNotifications: res.unreadNotifications,
    notifications: res.notifications,
  };
}

export async function reuseExistingArtworkForSong(
  adminClient: SupabaseClient | null,
  params: {
    sourceJobId: string;
    targetProject: ManagedCatalogTarget;
    songId: string;
    note?: string;
  },
  options: MusicAdminApiOptions = {}
): Promise<{
  ok: true;
  coverUrl: string;
  item: AiArtworkJob | null;
  unreadNotifications?: number;
  notifications?: ArtworkNotification[];
}> {
  if (!isManagedCatalogProject(params.targetProject)) {
    throw new MusicAdminError(
      'invalid_project',
      `Invalid target catalog "${String(params.targetProject)}".`
    );
  }
  const sourceJobId = String(params.sourceJobId || '').trim();
  const songId = String(params.songId || '').trim();
  if (!sourceJobId || !songId) {
    throw new MusicAdminError('request_failed', 'Source artwork job ID and target song ID are required.');
  }
  return invokeMusicAdminEdge(
    adminClient,
    {
      action: 'artwork-reuse-existing',
      sourceJobId,
      targetProject: params.targetProject,
      songId,
      note: params.note ? String(params.note).trim().slice(0, 240) : undefined,
    },
    options
  );
}

export async function markArtworkNotificationsRead(
  adminClient: SupabaseClient | null,
  params: { notificationId?: string; markAll?: boolean } = {},
  options: MusicAdminApiOptions = {}
): Promise<{ ok: true; unreadNotifications: number; notifications: ArtworkNotification[] }> {
  return invokeMusicAdminEdge(
    adminClient,
    {
      action: 'artwork-notifications-mark-read',
      notificationId: params.notificationId || undefined,
      markAll: Boolean(params.markAll),
    },
    options
  );
}

// ------------------------------------------------------------------------------
// Optional Gemini Text Analysis Settings & Metadata Assistant
// ------------------------------------------------------------------------------

export async function getGeminiKeyStatus(
  adminClient: SupabaseClient | null,
  options: MusicAdminApiOptions = {}
): Promise<GeminiKeyStatus> {
  const res = await invokeMusicAdminEdge<{
    ok: true;
    configured: boolean;
    source: 'database' | 'env' | 'none';
    hasDatabaseKey: boolean;
    hasEnvKey: boolean;
    keyHint: string | null;
    updatedAt: string | null;
    secretsTableReady: boolean;
  }>(adminClient, { action: 'gemini-status' }, options);

  return {
    configured: Boolean(res.configured),
    source: res.source || 'none',
    hasDatabaseKey: Boolean(res.hasDatabaseKey),
    hasEnvKey: Boolean(res.hasEnvKey),
    keyHint: res.keyHint || null,
    updatedAt: res.updatedAt || null,
    secretsTableReady: res.secretsTableReady !== false,
  };
}

export async function saveGeminiKey(
  adminClient: SupabaseClient | null,
  apiKey: string,
  options: MusicAdminApiOptions = {}
): Promise<GeminiKeyStatus> {
  const trimmed = String(apiKey || '').trim();
  if (!trimmed || trimmed.length < 20 || /\s/.test(trimmed)) {
    throw new Error('Enter a valid Gemini API key (at least 20 characters, no spaces).');
  }

  const res = await invokeMusicAdminEdge<{
    ok: true;
    configured: boolean;
    source: 'database' | 'env' | 'none';
    hasDatabaseKey: boolean;
    hasEnvKey: boolean;
    keyHint: string | null;
    updatedAt: string | null;
    secretsTableReady: boolean;
  }>(adminClient, { action: 'gemini-save-key', apiKey: trimmed }, options);

  return {
    configured: Boolean(res.configured),
    source: res.source || 'none',
    hasDatabaseKey: Boolean(res.hasDatabaseKey),
    hasEnvKey: Boolean(res.hasEnvKey),
    keyHint: res.keyHint || null,
    updatedAt: res.updatedAt || null,
    secretsTableReady: res.secretsTableReady !== false,
  };
}

export async function removeGeminiKey(
  adminClient: SupabaseClient | null,
  options: MusicAdminApiOptions = {}
): Promise<GeminiKeyStatus> {
  const res = await invokeMusicAdminEdge<{
    ok: true;
    configured: boolean;
    source: 'database' | 'env' | 'none';
    hasDatabaseKey: boolean;
    hasEnvKey: boolean;
    keyHint: string | null;
    updatedAt: string | null;
    secretsTableReady: boolean;
  }>(adminClient, { action: 'gemini-remove-key' }, options);

  return {
    configured: Boolean(res.configured),
    source: res.source || 'none',
    hasDatabaseKey: Boolean(res.hasDatabaseKey),
    hasEnvKey: Boolean(res.hasEnvKey),
    keyHint: res.keyHint || null,
    updatedAt: res.updatedAt || null,
    secretsTableReady: res.secretsTableReady !== false,
  };
}

export async function testGeminiConnection(
  adminClient: SupabaseClient | null,
  options: MusicAdminApiOptions = {}
): Promise<GeminiConnectionTestResult> {
  return invokeMusicAdminEdge<GeminiConnectionTestResult>(
    adminClient,
    { action: 'gemini-test-connection' },
    options
  );
}

export async function suggestSongMetadataWithAi(
  adminClient: SupabaseClient | null,
  params: {
    catalog: CloudCategoryKey;
    song: CloudSong;
    musicBrainzMatch?: MusicBrainzCandidate | null;
  },
  options: MusicAdminApiOptions = {}
): Promise<{ model: string; suggestion: AiMetadataSuggestion }> {
  const res = await invokeMusicAdminEdge<{
    ok: true;
    model: string;
    suggestion: AiMetadataSuggestion;
  }>(
    adminClient,
    {
      action: 'ai-suggest-metadata',
      catalog: params.catalog,
      song: {
        id: params.song.id,
        title: params.song.title,
        artist: params.song.artist,
        album: params.song.album || '',
        genre: params.song.genre || '',
        mood: params.song.mood || '',
        file_name: params.song.file_name,
        duration: params.song.duration,
      },
      musicBrainzMatch: params.musicBrainzMatch
        ? {
            title: params.musicBrainzMatch.title,
            artist: params.musicBrainzMatch.artist,
            album: params.musicBrainzMatch.album,
            suggestedGenre: params.musicBrainzMatch.suggestedGenre,
            releaseDate: params.musicBrainzMatch.releaseDate,
            score: params.musicBrainzMatch.score,
          }
        : null,
    },
    options
  );

  return { model: res.model, suggestion: res.suggestion };
}

export async function researchArtworkCharacter(
  adminClient: SupabaseClient | null,
  params: { character: string; forceRefresh?: boolean },
  options: MusicAdminApiOptions = {}
): Promise<{
  ok: true;
  research: CharacterResearchRecord;
  visualDescription: string;
}> {
  return invokeMusicAdminEdge(
    adminClient,
    {
      action: 'research-artwork-character',
      character: params.character,
      forceRefresh: Boolean(params.forceRefresh),
    },
    options
  );
}

export async function getArtworkResearchCache(
  adminClient: SupabaseClient | null,
  options: MusicAdminApiOptions = {}
): Promise<{
  ok: true;
  entries: CharacterResearchRecord[];
}> {
  return invokeMusicAdminEdge(
    adminClient,
    { action: 'artwork-research-cache' },
    options
  );
}
