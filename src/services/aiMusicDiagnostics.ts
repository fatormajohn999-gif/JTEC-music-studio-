// ==============================================================================
// JTEC MUSIC — CATALOG DUPLICATE SCANNER & MUSIC QUALITY CHECKER
// ==============================================================================
// Strictly read-only catalog diagnostics scoped to one selected catalog at a time.
// Never deletes any song or storage object automatically.

import { CloudSong } from '../types/music';
import { isDeterministicContentHash } from './musicAdminCore';

export type DuplicateMatchReason = 'sha256_exact' | 'metadata_match' | 'file_match';

export interface DuplicateGroup {
  id: string;
  reason: DuplicateMatchReason;
  reasonLabel: string;
  confidence: 'high' | 'medium';
  details: string;
  tracks: CloudSong[];
}

export interface DuplicateScanReport {
  scannedAt: string;
  totalTracks: number;
  duplicateGroupCount: number;
  affectedTracksCount: number;
  exactHashGroupCount: number;
  metadataGroupCount: number;
  fileMatchGroupCount: number;
  groups: DuplicateGroup[];
}

export type QualityIssueCategory =
  | 'missing_cover'
  | 'missing_metadata'
  | 'inaccessible_audio'
  | 'invalid_format';

export type QualitySeverity = 'error' | 'warning';

export interface QualityIssue {
  category: QualityIssueCategory;
  severity: QualitySeverity;
  code: string;
  message: string;
}

export interface QualityAuditTrackResult {
  song: CloudSong;
  issues: QualityIssue[];
  audioReachable?: boolean | null;
  audioHttpStatus?: number | null;
  audioCheckError?: string | null;
}

export interface QualityAuditReport {
  auditedAt: string;
  totalTracks: number;
  healthyTracks: number;
  tracksWithIssuesCount: number;
  totalIssuesCount: number;
  checkedReachability: boolean;
  countsByCategory: Record<QualityIssueCategory, number>;
  items: QualityAuditTrackResult[];
}

export interface QualityAuditOptions {
  checkAudioReachability?: boolean;
  concurrency?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (completed: number, total: number) => void;
}

const VALID_AUDIO_EXTENSIONS = new Set([
  'mp3',
  'm4a',
  'aac',
  'wav',
  'flac',
  'ogg',
  'opus',
  'webm',
  'alac',
  'aiff',
]);

const PLACEHOLDER_TITLES = new Set(['', 'untitled', 'track', 'audio', 'song', 'unknown']);
const PLACEHOLDER_ARTISTS = new Set(['', 'unknown', 'unknown artist', 'various artists']);
const PLACEHOLDER_GENRES = new Set(['', 'music', 'unknown', 'other', 'general']);

function normalizeTextForComparison(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/\.(mp3|m4a|wav|flac|ogg|opus|aac|webm)$/i, '')
    .replace(/\[(official\s*(music\s*)?(video|audio|visualizer)?|lyrics?|hd|hq|320kbps|128kbps)\]/gi, ' ')
    .replace(/\((official\s*(music\s*)?(video|audio|visualizer)?|lyrics?|audio)\)/gi, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeFileNameForComparison(fileName: string): string {
  return String(fileName || '')
    .split(/[\\/]/)
    .pop()!
    .replace(/^\d{10,16}_[a-z0-9]{4,12}_/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9.]/g, '')
    .trim();
}

function computeTokenDiceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const tokensA = new Set(a.split(' ').filter(Boolean));
  const tokensB = new Set(b.split(' ').filter(Boolean));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let overlap = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) overlap += 1;
  }
  return (2 * overlap) / (tokensA.size + tokensB.size);
}

/**
 * Scans a single catalog's tracks using deterministic SHA-256 hashes and metadata/filename comparison.
 * Read-only: never deletes or mutates anything automatically.
 */
export function scanCatalogDuplicates(songs: CloudSong[]): DuplicateScanReport {
  const list = Array.isArray(songs) ? songs : [];
  const groups: DuplicateGroup[] = [];
  const pairedKeys = new Set<string>();

  const registerGroup = (
    reason: DuplicateMatchReason,
    reasonLabel: string,
    confidence: 'high' | 'medium',
    details: string,
    tracks: CloudSong[]
  ) => {
    if (tracks.length < 2) return;
    const sorted = [...tracks].sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const pairKey = `${reason}::${sorted.map((t) => t.id).join('|')}`;
    if (pairedKeys.has(pairKey)) return;
    pairedKeys.add(pairKey);
    groups.push({
      id: `${reason}_${groups.length + 1}`,
      reason,
      reasonLabel,
      confidence,
      details,
      tracks: sorted,
    });
  };

  // 1. Exact SHA-256 file hash matches (ignores synthetic timestamp hashes)
  const hashBuckets = new Map<string, CloudSong[]>();
  for (const song of list) {
    const hash = String(song.file_hash || '').trim().toLowerCase();
    if (!isDeterministicContentHash(hash)) continue;
    const existing = hashBuckets.get(hash) || [];
    existing.push(song);
    hashBuckets.set(hash, existing);
  }
  for (const [hash, matched] of hashBuckets.entries()) {
    if (matched.length >= 2) {
      registerGroup(
        'sha256_exact',
        'Exact SHA-256 Hash',
        'high',
        `${matched.length} records share identical SHA-256 fingerprint (${hash.slice(0, 18)}...).`,
        matched
      );
    }
  }

  // Track pairs already confirmed via SHA-256 so metadata pass won't create noisy duplicate cards for the exact same group
  const exactPairIds = new Set<string>();
  for (const g of groups) {
    for (let i = 0; i < g.tracks.length; i++) {
      for (let j = i + 1; j < g.tracks.length; j++) {
        exactPairIds.add(`${g.tracks[i].id}::${g.tracks[j].id}`);
      }
    }
  }

  // 2. Normalized Title + Artist metadata comparison
  const normalizedMeta = list.map((song) => ({
    song,
    titleNorm: normalizeTextForComparison(song.title),
    artistNorm: normalizeTextForComparison(song.artist),
    fileNorm: normalizeFileNameForComparison(song.file_name || song.file_path || ''),
  }));

  const metaVisited = new Set<string>();
  for (let i = 0; i < normalizedMeta.length; i++) {
    const a = normalizedMeta[i];
    if (!a.titleNorm || PLACEHOLDER_TITLES.has(a.titleNorm)) continue;
    if (metaVisited.has(a.song.id)) continue;

    const cluster: CloudSong[] = [a.song];
    for (let j = i + 1; j < normalizedMeta.length; j++) {
      const b = normalizedMeta[j];
      if (!b.titleNorm || PLACEHOLDER_TITLES.has(b.titleNorm)) continue;

      const sortedKey = [a.song.id, b.song.id].sort().join('::');
      if (exactPairIds.has(sortedKey)) continue;

      const titleSim = computeTokenDiceSimilarity(a.titleNorm, b.titleNorm);
      if (titleSim < 0.85) continue;

      const artistKnownA = !PLACEHOLDER_ARTISTS.has(a.artistNorm);
      const artistKnownB = !PLACEHOLDER_ARTISTS.has(b.artistNorm);
      const artistSim = artistKnownA && artistKnownB
        ? computeTokenDiceSimilarity(a.artistNorm, b.artistNorm)
        : 0;

      const durA = Number(a.song.duration) || 0;
      const durB = Number(b.song.duration) || 0;
      const durationClose = durA > 0 && durB > 0 && Math.abs(durA - durB) <= 4;

      const isArtistMatched = artistKnownA && artistKnownB && artistSim >= 0.75;
      const isUnknownArtistSameTitleDuration = (!artistKnownA || !artistKnownB) && titleSim === 1 && durationClose;

      if (isArtistMatched || isUnknownArtistSameTitleDuration) {
        cluster.push(b.song);
        metaVisited.add(b.song.id);
      }
    }

    if (cluster.length >= 2) {
      metaVisited.add(a.song.id);
      registerGroup(
        'metadata_match',
        'Title & Artist Match',
        isDeterministicContentHash(a.song.file_hash || '') ? 'medium' : 'high',
        `Matching normalized title/artist metadata ("${a.song.title}" — ${a.song.artist}).`,
        cluster
      );
    }
  }

  // 3. Normalized filename + file size comparison (catches re-uploads with differing tags)
  const fileBuckets = new Map<string, CloudSong[]>();
  for (const item of normalizedMeta) {
    const size = Number(item.song.file_size) || 0;
    if (!item.fileNorm || item.fileNorm === 'track.mp3' || size <= 0) continue;
    const key = `${item.fileNorm}::${size}`;
    const arr = fileBuckets.get(key) || [];
    arr.push(item.song);
    fileBuckets.set(key, arr);
  }
  for (const [, matched] of fileBuckets.entries()) {
    if (matched.length < 2) continue;
    const sorted = [...matched].sort((x, y) => String(x.id).localeCompare(String(y.id)));
    const allCoveredByExact = sorted.every((t, idx) =>
      idx === 0 || exactPairIds.has(`${sorted[0].id}::${t.id}`)
    );
    if (allCoveredByExact) continue;

    registerGroup(
      'file_match',
      'Filename & Size Match',
      'medium',
      `${matched.length} tracks share the same cleaned filename and exact byte size (${matched[0].file_name}).`,
      sorted
    );
  }

  const affectedIds = new Set<string>();
  let exactHashGroupCount = 0;
  let metadataGroupCount = 0;
  let fileMatchGroupCount = 0;
  for (const g of groups) {
    for (const t of g.tracks) affectedIds.add(t.id);
    if (g.reason === 'sha256_exact') exactHashGroupCount += 1;
    else if (g.reason === 'metadata_match') metadataGroupCount += 1;
    else fileMatchGroupCount += 1;
  }

  return {
    scannedAt: new Date().toISOString(),
    totalTracks: list.length,
    duplicateGroupCount: groups.length,
    affectedTracksCount: affectedIds.size,
    exactHashGroupCount,
    metadataGroupCount,
    fileMatchGroupCount,
    groups,
  };
}

function extractExtension(rawPathOrUrl: string): string {
  const clean = String(rawPathOrUrl || '').split(/[?#]/)[0].trim();
  const lastDot = clean.lastIndexOf('.');
  if (lastDot < 0) return '';
  return clean.slice(lastDot + 1).toLowerCase();
}

function hasMessyFilenameTitle(title: string): boolean {
  const t = String(title || '').trim();
  if (!t) return false;
  return (
    /\.(mp3|m4a|wav|flac|ogg|aac)$/i.test(t) ||
    /(320kbps|128kbps|192kbps|256kbps|www\.|\.com|\.ng)/i.test(t) ||
    (t.includes('_') && !t.includes(' '))
  );
}

async function probeAudioUrlReachability(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  outerSignal?: AbortSignal
): Promise<{ reachable: boolean; status: number | null; error: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onOuterAbort = () => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) {
      clearTimeout(timer);
      return { reachable: false, status: null, error: 'Check cancelled' };
    }
    outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }

  try {
    let res = await fetchFn(url, {
      method: 'HEAD',
      signal: controller.signal,
    });

    if (res.status === 405 || res.status === 501) {
      res = await fetchFn(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
        signal: controller.signal,
      });
    }

    if (res.ok || res.status === 206) {
      const ct = res.headers.get('content-type') || '';
      if (ct && /text\/html/i.test(ct)) {
        return {
          reachable: false,
          status: res.status,
          error: `Expected audio response, received ${ct}`,
        };
      }
      return { reachable: true, status: res.status, error: null };
    }

    return {
      reachable: false,
      status: res.status,
      error: `Audio endpoint returned HTTP ${res.status}`,
    };
  } catch (err: any) {
    const message =
      err?.name === 'AbortError'
        ? `Timed out after ${Math.round(timeoutMs / 1000)}s`
        : err?.message || 'Network or CORS error reaching audio URL';
    return { reachable: false, status: null, error: message };
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Checks a catalog for missing covers, missing/messy metadata, invalid audio formats,
 * and (optionally) live HTTP reachability of each audio URL.
 */
export async function auditCatalogQuality(
  songs: CloudSong[],
  options: QualityAuditOptions = {}
): Promise<QualityAuditReport> {
  const list = Array.isArray(songs) ? songs : [];
  const checkReachability = Boolean(options.checkAudioReachability);
  const concurrency = Math.min(Math.max(Number(options.concurrency) || 4, 1), 8);
  const timeoutMs = Math.min(Math.max(Number(options.timeoutMs) || 8000, 1500), 20000);
  const fetchFn = options.fetchImpl ?? fetch;

  const results: QualityAuditTrackResult[] = list.map((song) => {
    const issues: QualityIssue[] = [];

    // 1. Missing or placeholder cover artwork
    const coverUrl = String(song.cover_url || '').trim();
    if (!coverUrl) {
      issues.push({
        category: 'missing_cover',
        severity: 'warning',
        code: 'NO_COVER_URL',
        message: 'No cover artwork URL stored.',
      });
    } else if (coverUrl.startsWith('data:image/svg+xml')) {
      issues.push({
        category: 'missing_cover',
        severity: 'warning',
        code: 'GENERATED_PLACEHOLDER_COVER',
        message: 'Uses procedural SVG placeholder instead of real artwork.',
      });
    } else if (!/^https?:\/\//i.test(coverUrl) && !/^data:image\//i.test(coverUrl)) {
      issues.push({
        category: 'missing_cover',
        severity: 'error',
        code: 'INVALID_COVER_URL',
        message: 'Cover URL is neither HTTP(S) nor a valid image data URI.',
      });
    }

    // 2. Missing / generic / messy metadata
    const cleanTitle = String(song.title || '').trim();
    const cleanArtist = String(song.artist || '').trim();
    const cleanGenre = String(song.genre || '').trim();
    if (PLACEHOLDER_TITLES.has(cleanTitle.toLowerCase())) {
      issues.push({
        category: 'missing_metadata',
        severity: 'error',
        code: 'MISSING_TITLE',
        message: 'Track title is missing or placeholder ("Untitled").',
      });
    } else if (hasMessyFilenameTitle(cleanTitle)) {
      issues.push({
        category: 'missing_metadata',
        severity: 'warning',
        code: 'MESSY_TITLE',
        message: 'Track title looks like an uncleaned filename or contains bitrate/domain tags.',
      });
    }

    if (PLACEHOLDER_ARTISTS.has(cleanArtist.toLowerCase())) {
      issues.push({
        category: 'missing_metadata',
        severity: 'warning',
        code: 'MISSING_ARTIST',
        message: 'Artist is missing or set to "Unknown Artist".',
      });
    }

    if (PLACEHOLDER_GENRES.has(cleanGenre.toLowerCase())) {
      issues.push({
        category: 'missing_metadata',
        severity: 'warning',
        code: 'GENERIC_GENRE',
        message: 'Genre is missing or generic ("Music").',
      });
    }

    if (!Number.isFinite(Number(song.duration)) || Number(song.duration) <= 0) {
      issues.push({
        category: 'missing_metadata',
        severity: 'warning',
        code: 'MISSING_DURATION',
        message: 'Track duration is 0 or missing.',
      });
    }

    // 3. Audio URL syntax & format validation
    const audioUrl = String(song.audio_url || '').trim();
    let audioUrlValid = false;
    if (!audioUrl) {
      issues.push({
        category: 'inaccessible_audio',
        severity: 'error',
        code: 'MISSING_AUDIO_URL',
        message: 'Audio URL is empty.',
      });
    } else {
      try {
        const parsed = new URL(audioUrl);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
          throw new Error('Unsupported URL protocol');
        }
        audioUrlValid = true;
      } catch {
        issues.push({
          category: 'inaccessible_audio',
          severity: 'error',
          code: 'MALFORMED_AUDIO_URL',
          message: 'Audio URL is malformed or uses an unsupported scheme.',
        });
      }
    }

    const extFromName = extractExtension(song.file_name);
    const extFromPath = extractExtension(song.file_path || song.storage_path || '');
    const extFromUrl = audioUrlValid ? extractExtension(audioUrl) : '';
    const effectiveExt = extFromName || extFromPath || extFromUrl;
    const mime = String(song.file_type || '').trim().toLowerCase();

    if (effectiveExt && !VALID_AUDIO_EXTENSIONS.has(effectiveExt)) {
      issues.push({
        category: 'invalid_format',
        severity: 'error',
        code: 'UNSUPPORTED_EXTENSION',
        message: `Unsupported audio file extension ".${effectiveExt}".`,
      });
    } else if (!effectiveExt && (!mime || !mime.startsWith('audio/'))) {
      issues.push({
        category: 'invalid_format',
        severity: 'warning',
        code: 'UNKNOWN_FORMAT',
        message: 'No recognizable audio extension or MIME type detected.',
      });
    }

    if (mime && !mime.startsWith('audio/') && mime !== 'application/ogg') {
      issues.push({
        category: 'invalid_format',
        severity: 'error',
        code: 'INVALID_MIME_TYPE',
        message: `Invalid file MIME type "${mime}" (expected audio/*).`,
      });
    }

    if (typeof song.file_size === 'number' && song.file_size > 0 && song.file_size < 4096) {
      issues.push({
        category: 'invalid_format',
        severity: 'warning',
        code: 'TINY_AUDIO_FILE',
        message: `File size is suspiciously small (${song.file_size} bytes).`,
      });
    }

    return {
      song,
      issues,
      audioReachable: audioUrlValid ? (checkReachability ? null : null) : false,
      audioHttpStatus: null,
      audioCheckError: audioUrlValid ? null : 'Invalid audio URL',
    };
  });

  if (checkReachability && results.length > 0) {
    let nextIndex = 0;
    let completed = 0;

    const worker = async () => {
      while (nextIndex < results.length) {
        if (options.signal?.aborted) break;
        const idx = nextIndex;
        nextIndex += 1;
        const item = results[idx];
        const url = String(item.song.audio_url || '').trim();

        if (item.audioReachable !== false && url) {
          const probe = await probeAudioUrlReachability(url, fetchFn, timeoutMs, options.signal);
          item.audioReachable = probe.reachable;
          item.audioHttpStatus = probe.status;
          item.audioCheckError = probe.error;
          if (!probe.reachable) {
            item.issues.push({
              category: 'inaccessible_audio',
              severity: 'error',
              code: probe.status ? `AUDIO_HTTP_${probe.status}` : 'AUDIO_UNREACHABLE',
              message: probe.error || 'Audio URL could not be reached.',
            });
          }
        }

        completed += 1;
        options.onProgress?.(completed, results.length);
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, results.length) }, () => worker());
    await Promise.all(workers);
  }

  const countsByCategory: Record<QualityIssueCategory, number> = {
    missing_cover: 0,
    missing_metadata: 0,
    inaccessible_audio: 0,
    invalid_format: 0,
  };

  let tracksWithIssuesCount = 0;
  let totalIssuesCount = 0;
  for (const item of results) {
    if (item.issues.length > 0) {
      tracksWithIssuesCount += 1;
    }
    const seenCategoriesForTrack = new Set<QualityIssueCategory>();
    for (const issue of item.issues) {
      totalIssuesCount += 1;
      if (!seenCategoriesForTrack.has(issue.category)) {
        seenCategoriesForTrack.add(issue.category);
        countsByCategory[issue.category] += 1;
      }
    }
  }

  return {
    auditedAt: new Date().toISOString(),
    totalTracks: list.length,
    healthyTracks: list.length - tracksWithIssuesCount,
    tracksWithIssuesCount,
    totalIssuesCount,
    checkedReachability: checkReachability,
    countsByCategory,
    items: results,
  };
}
