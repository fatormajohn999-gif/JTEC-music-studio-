import { CloudSong } from '../types/music';
import { inspectSongCoverFields } from './artworkPipelineCore';

export type ManagedMusicCategory = 'jtec_main' | 'nasheed' | 'love_chill';

export const ALLOWED_MANAGED_MUSIC_PROJECTS: readonly ManagedMusicCategory[] = [
  'jtec_main',
  'nasheed',
  'love_chill',
] as const;

export function isAllowedMusicProject(value: unknown): value is ManagedMusicCategory {
  return (
    typeof value === 'string' &&
    (value === 'jtec_main' || value === 'nasheed' || value === 'love_chill')
  );
}

export type ManagedCatalogTarget = ManagedMusicCategory | 'afrobeat';

export function isManagedCatalogProject(value: unknown): value is ManagedCatalogTarget {
  return isAllowedMusicProject(value) || value === 'afrobeat';
}

export function assertManagedCatalogTarget(value: unknown): ManagedCatalogTarget {
  if (isManagedCatalogProject(value)) {
    return value;
  }
  throw new Error(
    `Invalid catalog identifier "${String(value ?? '')}". Only jtec_main, nasheed, love_chill, and afrobeat are permitted.`
  );
}

export const SIGNED_STANDARD_UPLOAD_MAX_BYTES = 6 * 1024 * 1024; // Files <= 6 MB use signed standard upload; > 6 MB use TUS resumable
export const SUPABASE_TUS_CHUNK_SIZE = 6 * 1024 * 1024; // Required 6 MB chunk size for Supabase Storage TUS
export const SUPABASE_TUS_RETRY_DELAYS = [0, 3000, 5000, 10000, 20000] as const;

export function shouldUseResumableUpload(fileSizeBytes: number): boolean {
  return Number(fileSizeBytes) > SIGNED_STANDARD_UPLOAD_MAX_BYTES;
}

export function isExpiredOrInvalidUploadSignatureError(errorMessage: string | null | undefined): boolean {
  const lower = String(errorMessage || '').toLowerCase();
  if (!lower) return false;
  return (
    lower.includes('signature') ||
    lower.includes('expired') ||
    lower.includes('invalid jwt') ||
    lower.includes('invalid token') ||
    lower.includes('unauthorized') ||
    lower.includes('response code: 401') ||
    lower.includes('response code: 403') ||
    /\b(401|403)\b/.test(lower)
  );
}

let uniquePathCounter = 0;

export function sanitizeStorageFileName(fileName: string, fallback = 'file'): string {
  const base = String(fileName || fallback)
    .split(/[\\/]/)
    .pop() || fallback;
  const cleaned = base.replace(/[^a-zA-Z0-9_.-]/g, '_').replace(/^\.+/, '');
  return cleaned || fallback;
}

export function buildSafeStoragePath(prefix: 'tracks' | 'covers', rawName: string): string {
  const safeName = sanitizeStorageFileName(rawName, prefix === 'tracks' ? 'track.mp3' : 'cover.jpg');
  const candidate = `${prefix}/${safeName}`;
  if (candidate.includes('..')) {
    throw new Error('Invalid storage path.');
  }
  return candidate;
}

export function buildUniqueStoragePath(
  prefix: 'tracks' | 'covers',
  rawName: string,
  uniqueToken?: string
): string {
  const safeName = sanitizeStorageFileName(rawName, prefix === 'tracks' ? 'track.mp3' : 'cover.jpg');
  uniquePathCounter = (uniquePathCounter + 1) % 100000;
  const entropy =
    uniqueToken?.replace(/[^a-zA-Z0-9_-]/g, '') ||
    (typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : `${Math.random().toString(36).slice(2, 8)}${uniquePathCounter.toString(36)}`);
  const stamp = `${Date.now()}_${entropy}`;
  const candidate = `${prefix}/${stamp}_${safeName}`;
  if (candidate.includes('..')) {
    throw new Error('Invalid storage path.');
  }
  return candidate;
}

export function deriveDirectStorageTusEndpoint(supabaseUrl: string): string {
  const trimmed = String(supabaseUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('Supabase URL is required for resumable upload.');
  }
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

/**
 * Extracts the project ref from a standard Supabase URL (`https://<ref>.supabase.co`
 * or `https://<ref>.storage.supabase.co`). Returns null for custom domains or invalid URLs.
 */
export function extractSupabaseProjectRef(rawUrl: string | null | undefined): string | null {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    const host = parsed.hostname.toLowerCase();
    if (host.endsWith('.storage.supabase.co')) {
      const ref = host.slice(0, -'.storage.supabase.co'.length);
      return ref || null;
    }
    if (host.endsWith('.supabase.co')) {
      const ref = host.slice(0, -'.supabase.co'.length);
      return ref || null;
    }
    return null;
  } catch {
    return null;
  }
}

function decodeJwtPayloadSafe(token: string | null | undefined): Record<string, unknown> | null {
  const clean = String(token || '').trim();
  const parts = clean.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const jsonStr =
      typeof globalThis.atob === 'function'
        ? globalThis.atob(padded)
        : typeof Buffer !== 'undefined'
        ? Buffer.from(padded, 'base64').toString('utf8')
        : '';
    if (!jsonStr) return null;
    const parsed = JSON.parse(jsonStr);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Verifies that the frontend Supabase URL, anon key (when JWT includes `ref`),
 * and server-issued signed upload ticket URLs all target the same Supabase project.
 * Skips project-ref comparison safely for custom domains or opaque non-JWT keys.
 */
export function verifySupabaseUploadProjectMatch(params: {
  configUrl: string;
  anonKey?: string;
  tusEndpoint?: string;
  signedUrl?: string;
  publicUrl?: string;
}): { ok: boolean; reason?: string; projectRef?: string | null } {
  const configRef = extractSupabaseProjectRef(params.configUrl);
  if (!configRef) {
    return { ok: true, projectRef: null };
  }

  const keyPayload = decodeJwtPayloadSafe(params.anonKey);
  const keyRef = typeof keyPayload?.ref === 'string' ? keyPayload.ref.trim().toLowerCase() : '';
  if (keyRef && keyRef !== configRef) {
    return {
      ok: false,
      projectRef: configRef,
      reason: `Supabase credential mismatch: anon key project "${keyRef}" does not match configured URL project "${configRef}".`,
    };
  }

  const ticketUrls: Array<[string, string | undefined]> = [
    ['signed upload endpoint', params.tusEndpoint],
    ['signed upload URL', params.signedUrl],
    ['public asset URL', params.publicUrl],
  ];

  for (const [label, candidateUrl] of ticketUrls) {
    if (!candidateUrl) continue;
    const candidateRef = extractSupabaseProjectRef(candidateUrl);
    if (candidateRef && candidateRef !== configRef) {
      return {
        ok: false,
        projectRef: configRef,
        reason: `Supabase upload token mismatch: ${label} targets project "${candidateRef}", but frontend is configured for "${configRef}".`,
      };
    }
  }

  return { ok: true, projectRef: configRef };
}

export function isDeterministicContentHash(rawHash: string): boolean {
  const h = String(rawHash || '').trim();
  if (!h) return false;
  if (/^sha256_\d{10,16}$/i.test(h)) return false;
  return h.length >= 16;
}

export function validateStorageObjectPath(rawPath: string, expectedBucket: 'music' | 'artwork'): string {
  const trimmed = String(rawPath || '').trim().replace(/^\/+/, '');
  if (!trimmed || trimmed.includes('..') || trimmed.includes('\\')) {
    throw new Error('Invalid storage object path.');
  }
  if (expectedBucket === 'artwork' && !trimmed.startsWith('covers/')) {
    throw new Error('Artwork uploads must target the covers/ folder.');
  }
  if (expectedBucket === 'music' && !trimmed.startsWith('tracks/')) {
    // Allow legacy non-tracks/ root paths only when reading/deleting, reject traversal
    if (trimmed.startsWith('/')) {
      throw new Error('Invalid music storage path.');
    }
  }
  return trimmed;
}

/**
 * Extracts a bucket-relative object path from a Supabase public Storage URL.
 * Returns null for data URLs, external URLs, or empty values.
 */
export function extractStoragePathFromPublicUrl(url: string | null | undefined, bucketName: string): string | null {
  const raw = String(url || '').trim();
  if (!raw || raw.startsWith('data:')) return null;

  try {
    const parsed = new URL(raw);
    const markers = [
      `/storage/v1/object/public/${bucketName}/`,
      `/storage/v1/object/sign/${bucketName}/`,
      `/storage/v1/object/${bucketName}/`,
    ];
    for (const marker of markers) {
      const idx = parsed.pathname.indexOf(marker);
      if (idx >= 0) {
        const rel = decodeURIComponent(parsed.pathname.slice(idx + marker.length)).replace(/^\/+/, '');
        if (rel && !rel.includes('..')) return rel;
      }
    }
  } catch {
    return null;
  }

  return null;
}

export function extractMissingColumnFromPgrstError(error: { message?: string; details?: string; code?: string } | null | undefined): string | null {
  if (!error) return null;
  const text = `${error.message || ''} ${error.details || ''}`;
  // PostgREST PGRST204: "Could not find the 'storage_path' column of 'songs' in the schema cache"
  const pgrstMatch = text.match(/Could not find the '([a-zA-Z0-9_]+)' column/i);
  if (pgrstMatch?.[1]) return pgrstMatch[1];

  // PostgreSQL 42703: column "storage_path" of relation "songs" does not exist
  const pgMatch = text.match(/column\s+"?([a-zA-Z0-9_]+)"?(?:\s+of\s+relation\s+"?[a-zA-Z0-9_]+"?)?\s+does not exist/i);
  if (pgMatch?.[1]) return pgMatch[1];

  return null;
}

export function isMissingCreatedAtError(error: { message?: string; code?: string } | null | undefined): boolean {
  if (!error) return false;
  const code = String(error.code || '').toUpperCase();
  const msg = String(error.message || '').toLowerCase();
  return (code === '42703' || msg.includes('does not exist')) && msg.includes('created_at');
}

export interface SongInsertFields {
  title: string;
  artist: string;
  album: string;
  genre: string;
  duration: number;
  file_name: string;
  file_path: string;
  storage_path: string;
  file_size: number;
  file_type: string;
  audio_url: string;
  public_url: string;
  cover_url: string;
  artwork_url: string;
  file_hash: string;
}

export function buildSongInsertPayload(input: {
  title: string;
  artist?: string;
  album?: string;
  genre?: string;
  duration?: number;
  fileName: string;
  filePath: string;
  fileSize: number;
  fileType?: string;
  audioUrl: string;
  coverUrl?: string;
  fileHash?: string;
}): SongInsertFields {
  const cover = (input.coverUrl || '').trim();
  const path = (input.filePath || '').trim();
  const audio = (input.audioUrl || '').trim();

  return {
    title: input.title.trim(),
    artist: (input.artist || '').trim() || 'Unknown Artist',
    album: (input.album || '').trim() || 'Single',
    genre: (input.genre || '').trim() || 'Music',
    duration: Number(input.duration) || 0,
    file_name: input.fileName || 'track.mp3',
    file_path: path,
    storage_path: path,
    file_size: Number(input.fileSize) || 0,
    file_type: (input.fileType || '').trim() || 'audio/mpeg',
    audio_url: audio,
    public_url: audio,
    cover_url: cover,
    artwork_url: cover,
    file_hash: (input.fileHash || '').trim() || `sha256_${Date.now()}`,
  };
}

export function buildAudioUpdatePayload(input: {
  filePath: string;
  audioUrl: string;
  fileName: string;
  fileSize: number;
  fileType?: string;
  duration?: number;
}): Record<string, unknown> {
  return {
    file_path: input.filePath,
    storage_path: input.filePath,
    audio_url: input.audioUrl,
    public_url: input.audioUrl,
    file_name: input.fileName,
    file_size: Number(input.fileSize) || 0,
    file_type: (input.fileType || '').trim() || 'audio/mpeg',
    duration: Number(input.duration) || 0,
    updated_at: new Date().toISOString(),
  };
}

export function buildCoverUpdatePayload(coverUrl: string): Record<string, unknown> {
  return {
    cover_url: coverUrl,
    artwork_url: coverUrl,
    updated_at: new Date().toISOString(),
  };
}

/**
 * Strips unknown columns when an older `songs` schema lacks optional dual columns
 * (e.g., `storage_path`, `public_url`, `artwork_url`, `file_type`, `updated_at`),
 * retrying up to 8 times without losing the operation.
 */
export async function executeAdaptiveMutation<T extends { error: any }>(
  payload: Record<string, unknown>,
  runMutation: (candidatePayload: Record<string, unknown>) => Promise<T>
): Promise<T> {
  const working: Record<string, unknown> = { ...payload };
  for (let attempt = 0; attempt < 8; attempt++) {
    const result = await runMutation(working);
    if (!result.error) {
      return result;
    }
    const missingCol = extractMissingColumnFromPgrstError(result.error);
    if (missingCol && Object.prototype.hasOwnProperty.call(working, missingCol)) {
      delete working[missingCol];
      continue;
    }
    return result;
  }
  return runMutation(working);
}

export function normalizeCloudSongRow(
  row: Record<string, any>,
  resolvePublicUrl?: (filePath: string) => string
): CloudSong {
  const storagePath = typeof row.storage_path === 'string' ? row.storage_path.trim() : '';
  const legacyPath = typeof row.file_path === 'string' ? row.file_path.trim() : '';
  const filePath = storagePath || legacyPath;

  const publicUrlCol = typeof row.public_url === 'string' ? row.public_url.trim() : '';
  const legacyAudioUrl = typeof row.audio_url === 'string' ? row.audio_url.trim() : '';
  let audioUrl = publicUrlCol || legacyAudioUrl;

  if (!audioUrl && filePath && resolvePublicUrl) {
    audioUrl = resolvePublicUrl(filePath);
  }

  const artworkUrlCol = typeof row.artwork_url === 'string' ? row.artwork_url.trim() : '';
  const legacyCoverUrl = typeof row.cover_url === 'string' ? row.cover_url.trim() : '';
  const coverCheck = inspectSongCoverFields({
    artwork_url: artworkUrlCol,
    cover_url: legacyCoverUrl,
  });
  const coverUrl = coverCheck.validCoverUrl || artworkUrlCol || legacyCoverUrl;

  return {
    id: String(row.id),
    title: (typeof row.title === 'string' && row.title.trim()) ? row.title : 'Untitled',
    artist: (typeof row.artist === 'string' && row.artist.trim()) ? row.artist : 'Unknown Artist',
    album: (typeof row.album === 'string' && row.album.trim()) ? row.album : 'Single',
    genre: (typeof row.genre === 'string' && row.genre.trim()) ? row.genre : 'Music',
    mood: (typeof row.mood === 'string' && row.mood.trim()) ? row.mood.trim() : undefined,
    duration: Number(row.duration) || 0,
    file_name: (typeof row.file_name === 'string' && row.file_name.trim()) ? row.file_name : 'track.mp3',
    file_path: filePath,
    file_size: Number(row.file_size) || 0,
    file_type: (typeof row.file_type === 'string' && row.file_type.trim()) ? row.file_type.trim() : undefined,
    audio_url: audioUrl,
    cover_url: coverUrl,
    artwork_url: artworkUrlCol || undefined,
    file_hash: typeof row.file_hash === 'string' ? row.file_hash : '',
    created_at: row.created_at || row.updated_at || new Date(0).toISOString(),
  };
}
