import type { SupabaseClient } from '@supabase/supabase-js';
import type { CloudCategoryKey } from './supabase';
import type { CloudSong } from '../types/music';
import { extractAudioMetadata, generateProceduralArtwork } from './id3Parser';
import { buildUniqueStoragePath } from './musicAdminCore';
import {
  computeStableFileHash,
  MusicAdminApiOptions,
  MusicAdminError,
  uploadSongAdmin,
} from './musicAdminApi';

export type BulkItemStatus =
  | 'analyzing'
  | 'pending'
  | 'uploading'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface BulkUploadItem {
  id: string;
  file: File;
  title: string;
  artist: string;
  album: string;
  genre: string;
  duration: number;
  coverFile: File | null;
  previewCoverUrl: string;
  storagePath: string;
  coverPath?: string | null;
  fileHash?: string;
  status: BulkItemStatus;
  progressPercent: number;
  stageText: string;
  errorMsg?: string;
  deduplicated?: boolean;
}

export interface BulkBatchSummary {
  targetCategory: CloudCategoryKey;
  totalTargeted: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  skippedCompleted: number;
  deduplicated: number;
  unauthorized: boolean;
}

export function getDefaultGenreForCategory(category: CloudCategoryKey): string {
  if (category === 'nasheed') return 'Nasheed';
  if (category === 'love_chill') return 'Chill';
  if (category === 'afrobeat') return 'Afrobeat';
  return 'Super Bass';
}

export function createInitialBulkQueueItems(
  files: File[],
  targetCategory: CloudCategoryKey
): BulkUploadItem[] {
  const defaultGenre = getDefaultGenreForCategory(targetCategory);
  return files.map((file, idx) => {
    const fallbackTitle = (file.name || `Track ${idx + 1}`).replace(/\.[^/.]+$/, '').replace(/_/g, ' ');
    const id =
      typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : `bulk_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 8)}`;

    return {
      id,
      file,
      title: fallbackTitle || `Track ${idx + 1}`,
      artist: 'Unknown Artist',
      album: 'Single',
      genre: defaultGenre,
      duration: 0,
      coverFile: null,
      previewCoverUrl: generateProceduralArtwork(fallbackTitle || 'JT', 'Unknown Artist'),
      storagePath: buildUniqueStoragePath('tracks', file.name || `track_${idx}.mp3`),
      status: 'analyzing',
      progressPercent: 0,
      stageText: 'Reading metadata & cover art...',
    };
  });
}

function isLikelyAudioFile(file: File): boolean {
  if (!file || Number(file.size) <= 0) return false;
  if (file.type && file.type.startsWith('audio/')) return true;
  return /\.(mp3|flac|wav|aac|m4a|ogg|opus|webm|aiff|wma)$/i.test(file.name || '');
}

/**
 * Extracts metadata, duration, embedded artwork, and deterministic content hash
 * in small concurrent batches (max 2 files at once) so the UI stays responsive.
 */
export async function analyzeBulkUploadItems(
  items: BulkUploadItem[],
  targetCategory: CloudCategoryKey,
  onItemUpdate: (id: string, patch: Partial<BulkUploadItem>) => void,
  deps: {
    extractMetadata?: typeof extractAudioMetadata;
    computeHash?: typeof computeStableFileHash;
    isAborted?: () => boolean;
  } = {}
): Promise<void> {
  const extractFn = deps.extractMetadata ?? extractAudioMetadata;
  const hashFn = deps.computeHash ?? computeStableFileHash;
  const defaultGenre = getDefaultGenreForCategory(targetCategory);
  const concurrency = 2;

  for (let i = 0; i < items.length; i += concurrency) {
    if (deps.isAborted?.()) break;
    const chunk = items.slice(i, i + concurrency);

    await Promise.all(
      chunk.map(async (item) => {
        if (deps.isAborted?.()) return;

        if (!isLikelyAudioFile(item.file)) {
          onItemUpdate(item.id, {
            status: 'failed',
            progressPercent: 0,
            stageText: 'Invalid or empty audio file',
            errorMsg: 'File must be a non-empty supported audio track (MP3, FLAC, WAV, AAC, M4A, OGG).',
          });
          return;
        }

        try {
          const [meta, fileHash] = await Promise.all([
            extractFn(item.file),
            hashFn(item.file).catch(() => undefined),
          ]);

          if (deps.isAborted?.()) return;

          const resolvedTitle =
            (meta.title || '').trim() ||
            item.file.name.replace(/\.[^/.]+$/, '').replace(/_/g, ' ');
          const resolvedArtist = (meta.artist || '').trim() || 'Unknown Artist';
          const resolvedAlbum = (meta.album || '').trim() || 'Single';
          const resolvedGenre = (meta.genre || '').trim() || defaultGenre;

          onItemUpdate(item.id, {
            title: resolvedTitle,
            artist: resolvedArtist,
            album: resolvedAlbum,
            genre: resolvedGenre,
            duration: Number(meta.duration) || 0,
            previewCoverUrl:
              meta.artworkUrl || generateProceduralArtwork(resolvedTitle, resolvedArtist),
            fileHash,
            status: 'pending',
            progressPercent: 0,
            stageText: 'Ready to upload',
            errorMsg: undefined,
          });
        } catch {
          if (deps.isAborted?.()) return;
          const fileHash = await hashFn(item.file).catch(() => undefined);
          onItemUpdate(item.id, {
            fileHash,
            status: 'pending',
            progressPercent: 0,
            stageText: 'Ready (manual metadata)',
            errorMsg: undefined,
          });
        }
      })
    );
  }
}

/**
 * Uploads queued songs strictly sequentially (1 at a time) locked to `targetCategory`.
 * - Completed items are skipped so retrying failed uploads never re-uploads succeeded tracks.
 * - Preserves deterministic `storagePath` and `fileHash` per item so interrupted TUS transfers
 *   resume cleanly without creating duplicate database rows.
 * - One track's failure never blocks subsequent items in the queue unless authorization fails.
 */
export async function runBulkUploadBatch(params: {
  adminClient: SupabaseClient | null;
  targetCategory: CloudCategoryKey;
  items: BulkUploadItem[];
  signal: AbortSignal;
  onItemUpdate: (id: string, patch: Partial<BulkUploadItem>) => void;
  uploadFn?: typeof uploadSongAdmin;
  apiOptions?: MusicAdminApiOptions;
}): Promise<BulkBatchSummary> {
  const lockedCategory = params.targetCategory;
  const uploadImpl = params.uploadFn ?? uploadSongAdmin;

  let totalTargeted = 0;
  let succeeded = 0;
  let failed = 0;
  let cancelled = 0;
  let skippedCompleted = 0;
  let deduplicated = 0;
  let unauthorized = false;

  const runnableIndexes: number[] = [];
  for (let i = 0; i < params.items.length; i++) {
    const item = params.items[i];
    if (item.status === 'completed') {
      skippedCompleted += 1;
      continue;
    }
    if (item.status === 'analyzing') {
      // Wait-free safety: treat un-analyzed item with empty file as failed, otherwise runnable
      if (!isLikelyAudioFile(item.file)) {
        params.onItemUpdate(item.id, {
          status: 'failed',
          stageText: 'Invalid or empty audio file',
          errorMsg: 'File must be a non-empty supported audio track.',
        });
        totalTargeted += 1;
        failed += 1;
        continue;
      }
    }
    totalTargeted += 1;
    runnableIndexes.push(i);
  }

  for (let pos = 0; pos < runnableIndexes.length; pos++) {
    const item = params.items[runnableIndexes[pos]];

    if (params.signal.aborted) {
      for (let rem = pos; rem < runnableIndexes.length; rem++) {
        const remItem = params.items[runnableIndexes[rem]];
        params.onItemUpdate(remItem.id, {
          status: 'cancelled',
          stageText: 'Batch cancelled',
          errorMsg: 'Upload cancelled before completion. Click Retry Failed to resume.',
        });
        cancelled += 1;
      }
      break;
    }

    if (!item.title.trim()) {
      params.onItemUpdate(item.id, {
        status: 'failed',
        progressPercent: 0,
        stageText: 'Missing title',
        errorMsg: 'Song title is required before uploading.',
      });
      failed += 1;
      continue;
    }

    let wasDeduplicated = false;
    params.onItemUpdate(item.id, {
      status: 'uploading',
      progressPercent: Math.max(0, Math.min(99, item.progressPercent || 0)),
      stageText: 'Starting upload...',
      errorMsg: undefined,
    });

    try {
      await uploadImpl(
        params.adminClient,
        lockedCategory,
        {
          audioFile: item.file,
          coverFile: item.coverFile,
          previewCoverDataUrl: item.previewCoverUrl,
          title: item.title.trim(),
          artist: item.artist.trim() || 'Unknown Artist',
          album: item.album.trim() || 'Single',
          genre: item.genre.trim() || getDefaultGenreForCategory(lockedCategory),
          duration: item.duration || 0,
          fixedAudioPath: item.storagePath,
          fixedCoverPath: item.coverPath ?? undefined,
          fileHash: item.fileHash,
        },
        (stageText) => {
          params.onItemUpdate(item.id, { stageText });
        },
        {
          ...(params.apiOptions || {}),
          signal: params.signal,
          onResolvedPaths: (resolved) => {
            params.onItemUpdate(item.id, {
              storagePath: resolved.audioPath,
              coverPath: resolved.coverPath,
              fileHash: resolved.fileHash,
            });
          },
          onByteProgress: (_uploaded, _total, percent) => {
            params.onItemUpdate(item.id, {
              progressPercent: Math.min(95, Math.max(5, Math.round(percent * 0.95))),
            });
          },
          onDeduplicated: (_existingSong: CloudSong) => {
            wasDeduplicated = true;
          },
        }
      );

      if (wasDeduplicated) deduplicated += 1;
      succeeded += 1;
      params.onItemUpdate(item.id, {
        status: 'completed',
        progressPercent: 100,
        deduplicated: wasDeduplicated,
        stageText: wasDeduplicated ? 'Already uploaded (deduplicated)' : 'Uploaded & saved',
        errorMsg: undefined,
      });
    } catch (err) {
      if (err instanceof MusicAdminError && err.code === 'cancelled') {
        params.onItemUpdate(item.id, {
          status: 'cancelled',
          stageText: 'Cancelled (resumable)',
          errorMsg: 'Interrupted by user. Click Retry Failed to resume.',
        });
        cancelled += 1;
        // Mark any remaining unstarted runnable items as cancelled too
        for (let rem = pos + 1; rem < runnableIndexes.length; rem++) {
          const remItem = params.items[runnableIndexes[rem]];
          params.onItemUpdate(remItem.id, {
            status: 'cancelled',
            stageText: 'Batch cancelled',
            errorMsg: 'Upload cancelled before completion. Click Retry Failed to resume.',
          });
          cancelled += 1;
        }
        break;
      }

      if (err instanceof MusicAdminError && err.code === 'unauthorized') {
        unauthorized = true;
        params.onItemUpdate(item.id, {
          status: 'failed',
          stageText: 'Owner session authorization required',
          errorMsg: err.message,
        });
        failed += 1;
        break;
      }

      const message = err instanceof Error ? err.message : 'Upload failed.';
      params.onItemUpdate(item.id, {
        status: 'failed',
        stageText: 'Upload failed',
        errorMsg: message,
      });
      failed += 1;
    }
  }

  return {
    targetCategory: lockedCategory,
    totalTargeted,
    succeeded,
    failed,
    cancelled,
    skippedCompleted,
    deduplicated,
    unauthorized,
  };
}
