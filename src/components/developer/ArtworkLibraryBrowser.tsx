import React, { useState, useMemo, useEffect } from 'react';
import {
  Search,
  Sparkles,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  Image as ImageIcon,
  Music,
  X,
  Activity,
  Info,
  Loader2,
  AlertTriangle,
  CheckCircle2,
} from 'lucide-react';
import { CloudSong } from '../../types/music';
import { CloudCategoryKey } from '../../services/supabase';
import {
  inspectSongCoverFields,
  inferTrackIdentity,
  NARUTO_CHARACTER_NAMES,
  ArtworkAnalysisSource,
} from '../../services/artworkPipelineCore';
import {
  analyzeTrackAudioSample,
  BoundedAudioFeatures,
} from '../../services/audioFeatureAnalyzer';

export type LibraryCoverFilter = 'all' | 'missing' | 'fallback' | 'invalid' | 'real';

export interface SongArtworkJobFeedback {
  status: 'queued' | 'generating' | 'completed' | 'retry_wait' | 'failed';
  message: string;
  coverUrl?: string | null;
}

interface ArtworkLibraryBrowserProps {
  songs: CloudSong[];
  activeCategory: CloudCategoryKey;
  catalogLabel: string;
  isLoadingSongs: boolean;
  loadProgress: { loaded: number; total: number | null } | null;
  catalogError?: string | null;
  onRetryLoadCatalog?: () => void;
  queueingSongId: string | null;
  songJobStatusById?: Record<string, SongArtworkJobFeedback>;
  characterHint: string;
  onCharacterHintChange: (hint: string) => void;
  onGenerateOrRegenerate: (
    song: CloudSong,
    options: {
      forceRegenerate: boolean;
      characterHint?: string;
      analysisSource?: ArtworkAnalysisSource;
      analysisSummary?: string;
    }
  ) => Promise<void>;
  onSelectSong?: (song: CloudSong) => void;
}

const LIBRARY_PAGE_SIZE = 24;

function getCoverBadge(status: 'valid' | 'missing' | 'fallback' | 'invalid'): {
  label: string;
  tone: string;
} {
  switch (status) {
    case 'valid':
      return {
        label: 'REAL COVER',
        tone: 'bg-emerald-950/90 border-emerald-500/45 text-emerald-200',
      };
    case 'fallback':
      return {
        label: 'FALLBACK',
        tone: 'bg-amber-950/90 border-amber-500/45 text-amber-200',
      };
    case 'invalid':
      return {
        label: 'INVALID',
        tone: 'bg-rose-950/90 border-rose-500/45 text-rose-200',
      };
    case 'missing':
    default:
      return {
        label: 'MISSING',
        tone: 'bg-slate-900/95 border-slate-600/60 text-slate-200',
      };
  }
}

function formatDuration(seconds: number | undefined): string {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export const ArtworkLibraryBrowser: React.FC<ArtworkLibraryBrowserProps> = ({
  songs,
  activeCategory,
  catalogLabel,
  isLoadingSongs,
  loadProgress,
  catalogError,
  onRetryLoadCatalog,
  queueingSongId,
  songJobStatusById,
  characterHint,
  onCharacterHintChange,
  onGenerateOrRegenerate,
  onSelectSong,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [coverFilter, setCoverFilter] = useState<LibraryCoverFilter>('all');
  const [page, setPage] = useState(0);
  const [detailSong, setDetailSong] = useState<CloudSong | null>(null);
  const [audioFeaturesBySong, setAudioFeaturesBySong] = useState<Record<string, BoundedAudioFeatures>>({});
  const [isAnalyzingAudio, setIsAnalyzingAudio] = useState(false);

  // Reset pagination when catalog, filter, or search changes
  useEffect(() => {
    setPage(0);
  }, [activeCategory, coverFilter, searchQuery]);

  // Close detail modal if active catalog switches
  useEffect(() => {
    setDetailSong(null);
  }, [activeCategory]);

  const enrichedSongs = useMemo(
    () =>
      songs.map((song) => ({
        song,
        cover: inspectSongCoverFields(song),
      })),
    [songs]
  );

  const filterCounts = useMemo(() => {
    let missing = 0;
    let fallback = 0;
    let invalid = 0;
    let real = 0;
    for (const item of enrichedSongs) {
      if (item.cover.status === 'valid') real += 1;
      else if (item.cover.status === 'fallback') fallback += 1;
      else if (item.cover.status === 'invalid') invalid += 1;
      else missing += 1;
    }
    return { all: enrichedSongs.length, missing, fallback, invalid, real };
  }, [enrichedSongs]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return enrichedSongs.filter(({ song, cover }) => {
      if (coverFilter === 'missing' && cover.status !== 'missing') return false;
      if (coverFilter === 'fallback' && cover.status !== 'fallback') return false;
      if (coverFilter === 'invalid' && cover.status !== 'invalid') return false;
      if (coverFilter === 'real' && cover.status !== 'valid') return false;

      if (!q) return true;
      return (
        String(song.title || '').toLowerCase().includes(q) ||
        String(song.artist || '').toLowerCase().includes(q) ||
        String(song.file_name || '').toLowerCase().includes(q) ||
        String(song.genre || '').toLowerCase().includes(q) ||
        String(song.album || '').toLowerCase().includes(q)
      );
    });
  }, [enrichedSongs, coverFilter, searchQuery]);

  const totalPages = Math.max(1, Math.ceil(filteredItems.length / LIBRARY_PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageItems = useMemo(
    () => filteredItems.slice(safePage * LIBRARY_PAGE_SIZE, (safePage + 1) * LIBRARY_PAGE_SIZE),
    [filteredItems, safePage]
  );

  const detailAudioFeatures = detailSong ? audioFeaturesBySong[detailSong.id] : undefined;
  const detailCoverCheck = useMemo(
    () => (detailSong ? inspectSongCoverFields(detailSong) : null),
    [detailSong]
  );
  const detailIdentity = useMemo(() => {
    if (!detailSong) return null;
    const af = detailAudioFeatures?.available ? detailAudioFeatures : undefined;
    return inferTrackIdentity({
      catalog: activeCategory,
      title: detailSong.title,
      artist: detailSong.artist,
      album: detailSong.album,
      genre: detailSong.genre,
      mood: detailSong.mood,
      fileName: detailSong.file_name,
      characterHint: characterHint !== 'auto' ? characterHint : undefined,
      analysisSource: af ? 'metadata_plus_audio_sample' : 'metadata',
      audioSummary: af?.summary,
      audioEnergy: af?.energyLevel,
      audioBrightness: af?.brightnessLevel,
    });
  }, [detailSong, activeCategory, characterHint, detailAudioFeatures]);

  const handleOpenDetail = (song: CloudSong) => {
    setDetailSong(song);
    onSelectSong?.(song);
  };

  const handleAnalyzeAudio = async (song: CloudSong) => {
    setIsAnalyzingAudio(true);
    try {
      const result = await analyzeTrackAudioSample(song.audio_url);
      setAudioFeaturesBySong((prev) => ({ ...prev, [song.id]: result }));
    } finally {
      setIsAnalyzingAudio(false);
    }
  };

  const handleTriggerGeneration = async (song: CloudSong, useDetailContext = false) => {
    const coverCheck = inspectSongCoverFields(song);
    const af = useDetailContext ? audioFeaturesBySong[song.id] : undefined;
    const analysisSource: ArtworkAnalysisSource =
      af?.available ? 'metadata_plus_audio_sample' : 'metadata';
    const analysisSummary = af?.available
      ? `Metadata + bounded audio sample (${af.summary})`
      : 'Metadata inference only (audio waveform unavailable)';

    await onGenerateOrRegenerate(song, {
      forceRegenerate: coverCheck.hasValidCover,
      characterHint: characterHint !== 'auto' ? characterHint : undefined,
      analysisSource,
      analysisSummary,
    });
  };

  return (
    <div className="p-3.5 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 space-y-4 min-w-0">
      {/* Header & Summary */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-bold text-white truncate">
            Music Library &amp; Artwork Browser ({catalogLabel})
          </h3>
          <p className="text-xs text-slate-400">
            Browse every song in this catalog. Regenerating an existing cover stages a fresh candidate in Gallery without touching the current cover until approved.
          </p>
        </div>
        <span className="text-xs font-mono tabular-nums text-slate-400 shrink-0">
          {isLoadingSongs && loadProgress
            ? `Loading ${loadProgress.loaded}${loadProgress.total ? ` / ${loadProgress.total}` : ''}...`
            : `${filteredItems.length} of ${songs.length} songs`}
        </span>
      </div>

      {/* Search + Character Direction */}
      <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5">
        <div className="md:col-span-7 relative min-w-0">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search by title, artist, genre, or filename..."
            aria-label="Search library songs"
            className="w-full min-h-[40px] pl-9 pr-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400"
          />
        </div>
        <div className="md:col-span-5 min-w-0">
          <select
            value={characterHint}
            onChange={(e) => onCharacterHintChange(e.target.value)}
            aria-label="Naruto character style direction"
            className="w-full min-h-[40px] px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-cyan-400"
          >
            <option value="auto">Character: Auto (varied by mood)</option>
            {NARUTO_CHARACTER_NAMES.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Status Filter Pills */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'all', label: `All (${filterCounts.all})` },
              { id: 'missing', label: `Missing (${filterCounts.missing})` },
              { id: 'fallback', label: `Fallback (${filterCounts.fallback})` },
              { id: 'invalid', label: `Invalid (${filterCounts.invalid})` },
              { id: 'real', label: `Has Cover (${filterCounts.real})` },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setCoverFilter(f.id)}
              className={`min-h-[34px] px-2.5 py-1 rounded-lg border text-xs font-medium cursor-pointer transition ${
                coverFilter === f.id
                  ? 'bg-slate-800 border-cyan-400/75 text-cyan-200'
                  : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        <span className="text-xs font-mono tabular-nums text-slate-400">
          Page {safePage + 1} / {totalPages}
        </span>
      </div>

      {/* Loading / Empty / Responsive Song Card Grid */}
      {isLoadingSongs && songs.length === 0 ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3" aria-label="Loading songs">
          {Array.from({ length: 8 }).map((_, idx) => (
            <div
              key={idx}
              className="rounded-xl bg-slate-950 border border-slate-800 overflow-hidden animate-pulse"
            >
              <div className="aspect-square w-full bg-slate-900" />
              <div className="p-2.5 space-y-2">
                <div className="h-3 bg-slate-800 rounded w-4/5" />
                <div className="h-2.5 bg-slate-800 rounded w-3/5" />
                <div className="h-8 bg-slate-900 rounded w-full mt-2" />
              </div>
            </div>
          ))}
        </div>
      ) : catalogError && songs.length === 0 ? (
        <div
          role="alert"
          className="p-6 text-center rounded-xl bg-rose-950/35 border border-rose-500/40 text-xs text-rose-100 space-y-3"
        >
          <AlertTriangle className="w-7 h-7 text-rose-400 mx-auto" />
          <p className="font-semibold text-sm text-white">
            Unable to load {catalogLabel} catalog
          </p>
          <p className="text-rose-200/90 max-w-xl mx-auto break-words">
            {catalogError}
          </p>
          {onRetryLoadCatalog && (
            <button
              type="button"
              onClick={onRetryLoadCatalog}
              className="min-h-[38px] px-4 py-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/50 text-xs font-semibold text-rose-100 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Retry Loading {catalogLabel}</span>
            </button>
          )}
        </div>
      ) : pageItems.length === 0 ? (
        <div className="p-8 text-center rounded-lg bg-slate-950 border border-dashed border-slate-800 text-xs text-slate-400 space-y-1.5">
          <Music className="w-7 h-7 text-slate-600 mx-auto" />
          <p className="font-semibold text-slate-200">
            {songs.length === 0 ? `No songs found in ${catalogLabel}` : 'No matching songs'}
          </p>
          <p>
            {songs.length === 0
              ? 'Check catalog configuration or reload to load tracks.'
              : 'Try clearing your search text or selecting a different cover status filter.'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
          {pageItems.map(({ song, cover }) => {
            const badge = getCoverBadge(cover.status);
            const displayUrl = cover.validCoverUrl || cover.rawArtworkUrl || cover.rawCoverUrl || null;
            const jobStatus = songJobStatusById?.[song.id];
            const isQueueing = queueingSongId === song.id || jobStatus?.status === 'generating';
            const jobTone =
              jobStatus?.status === 'completed'
                ? 'bg-emerald-950/75 border-emerald-500/40 text-emerald-200'
                : jobStatus?.status === 'failed'
                ? 'bg-rose-950/75 border-rose-500/40 text-rose-200'
                : jobStatus?.status === 'retry_wait'
                ? 'bg-amber-950/75 border-amber-500/40 text-amber-200'
                : 'bg-cyan-950/75 border-cyan-500/40 text-cyan-200';

            return (
              <div
                key={song.id}
                className="rounded-xl bg-slate-950 border border-slate-800 hover:border-cyan-500/60 overflow-hidden flex flex-col min-w-0 transition"
              >
                <button
                  type="button"
                  onClick={() => handleOpenDetail(song)}
                  className="group relative aspect-square w-full bg-slate-900 overflow-hidden text-left cursor-pointer"
                  aria-label={`Inspect ${song.title || 'Untitled'}`}
                >
                  {displayUrl ? (
                    <img
                      src={displayUrl}
                      alt={song.title || 'Song cover'}
                      loading="lazy"
                      decoding="async"
                      className={`w-full h-full object-cover transition duration-200 group-hover:scale-[1.03] ${
                        cover.status === 'valid' ? '' : 'opacity-65 grayscale-[25%]'
                      }`}
                    />
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center gap-1 text-slate-600">
                      <ImageIcon className="w-7 h-7" />
                      <span className="text-[10px] font-mono">No Cover</span>
                    </div>
                  )}
                  <span
                    className={`absolute top-2 left-2 px-1.5 py-0.5 rounded border text-[9px] font-mono font-bold uppercase ${badge.tone}`}
                  >
                    {badge.label}
                  </span>
                </button>

                <div className="p-2.5 flex-1 flex flex-col justify-between gap-2 min-w-0">
                  <button
                    type="button"
                    onClick={() => handleOpenDetail(song)}
                    className="text-left min-w-0 space-y-0.5 cursor-pointer"
                  >
                    <p className="text-xs font-semibold text-white truncate">
                      {song.title || 'Untitled'}
                    </p>
                    <p className="text-[11px] text-slate-400 truncate">
                      {song.artist || 'Unknown Artist'}
                    </p>
                    {song.genre && (
                      <p className="text-[10px] font-mono text-cyan-300/85 truncate">
                        {song.genre}
                      </p>
                    )}
                  </button>

                  {jobStatus && (
                    <p
                      className={`px-2 py-1 rounded border text-[10px] leading-snug break-words ${jobTone}`}
                    >
                      {jobStatus.message}
                    </p>
                  )}

                  <button
                    type="button"
                    onClick={() => void handleTriggerGeneration(song, false)}
                    disabled={isQueueing}
                    className={`w-full min-h-[34px] px-2.5 py-1.5 rounded-lg text-[11px] font-bold flex items-center justify-center gap-1.5 cursor-pointer transition disabled:opacity-50 ${
                      cover.hasValidCover
                        ? 'bg-slate-900 hover:bg-slate-800 border border-cyan-500/40 text-cyan-200'
                        : 'bg-cyan-500 hover:bg-cyan-400 text-slate-950'
                    }`}
                  >
                    {isQueueing ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                    ) : cover.hasValidCover || jobStatus?.status === 'failed' || jobStatus?.status === 'retry_wait' ? (
                      <RotateCcw className="w-3.5 h-3.5 shrink-0" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5 shrink-0" />
                    )}
                    <span className="truncate">
                      {isQueueing
                        ? jobStatus?.status === 'generating'
                          ? 'Generating...'
                          : 'Processing...'
                        : jobStatus?.status === 'failed' || jobStatus?.status === 'retry_wait'
                        ? 'Retry Cover'
                        : cover.hasValidCover
                        ? 'Regenerate Cover'
                        : 'Generate Cover'}
                    </span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Pagination Bar */}
      {totalPages > 1 && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800">
          <span className="text-[11px] font-mono text-slate-400 tabular-nums">
            Showing {safePage * LIBRARY_PAGE_SIZE + 1}–
            {Math.min((safePage + 1) * LIBRARY_PAGE_SIZE, filteredItems.length)} of {filteredItems.length}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              disabled={safePage === 0}
              className="min-h-[36px] px-3 py-1 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300 disabled:opacity-40 flex items-center gap-1 cursor-pointer"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
              <span>Prev</span>
            </button>
            <button
              type="button"
              onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
              disabled={safePage >= totalPages - 1}
              className="min-h-[36px] px-3 py-1 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300 disabled:opacity-40 flex items-center gap-1 cursor-pointer"
            >
              <span>Next</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Song Details & Artwork Generation Modal */}
      {detailSong && detailCoverCheck && detailIdentity && (() => {
        const badge = getCoverBadge(detailCoverCheck.status);
        const displayUrl =
          detailCoverCheck.validCoverUrl ||
          detailCoverCheck.rawArtworkUrl ||
          detailCoverCheck.rawCoverUrl ||
          null;
        const detailJobStatus = songJobStatusById?.[detailSong.id];
        const isQueueing = queueingSongId === detailSong.id || detailJobStatus?.status === 'generating';

        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Song Artwork Details"
            className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
          >
            <div className="w-full sm:max-w-xl max-h-[92vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl bg-slate-900 border border-slate-700 p-4 sm:p-5 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="text-sm sm:text-base font-bold text-white truncate">
                      {detailSong.title || 'Untitled'}
                    </h4>
                    <span className={`px-2 py-0.5 rounded border text-[10px] font-mono font-bold uppercase ${badge.tone}`}>
                      {badge.label}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 truncate mt-0.5">
                    {detailSong.artist || 'Unknown Artist'} · {catalogLabel}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setDetailSong(null)}
                  aria-label="Close song details"
                  className="p-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-300 hover:text-white cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-3.5">
                <div className="sm:col-span-5">
                  <div className="aspect-square w-full rounded-xl overflow-hidden bg-slate-950 border border-slate-800 flex items-center justify-center">
                    {displayUrl ? (
                      <img
                        src={displayUrl}
                        alt={detailSong.title || 'Current cover'}
                        className={`w-full h-full object-cover ${
                          detailCoverCheck.status === 'valid' ? '' : 'opacity-65'
                        }`}
                      />
                    ) : (
                      <ImageIcon className="w-9 h-9 text-slate-600" />
                    )}
                  </div>
                </div>
                <div className="sm:col-span-7 space-y-2 text-xs min-w-0">
                  <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-1.5">
                    <p className="text-slate-300"><span className="text-slate-500">Album:</span> {detailSong.album || '—'}</p>
                    <p className="text-slate-300"><span className="text-slate-500">Genre:</span> {detailSong.genre || '—'}</p>
                    <p className="text-slate-300"><span className="text-slate-500">Duration:</span> {formatDuration(detailSong.duration)}</p>
                    <p className="text-slate-300 break-all"><span className="text-slate-500">File:</span> <span className="font-mono text-[11px]">{detailSong.file_name || '—'}</span></p>
                    {detailCoverCheck.reason && (
                      <p className="text-amber-300 text-[11px] pt-1 border-t border-slate-800">
                        {detailCoverCheck.reason}
                      </p>
                    )}
                  </div>

                  {/* Honest Audio Sample Analysis */}
                  <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold text-slate-200 flex items-center gap-1.5">
                        <Activity className="w-3.5 h-3.5 text-cyan-400" />
                        Audio Feature Sample
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleAnalyzeAudio(detailSong)}
                        disabled={isAnalyzingAudio || !detailSong.audio_url}
                        className="px-2.5 py-1 rounded-md bg-slate-900 hover:bg-slate-800 border border-slate-700 text-[11px] text-cyan-200 font-medium cursor-pointer disabled:opacity-45"
                      >
                        {isAnalyzingAudio ? 'Sampling...' : detailAudioFeatures ? 'Re-sample' : 'Sample ≤256 KB'}
                      </button>
                    </div>
                    {!detailAudioFeatures ? (
                      <p className="text-[11px] text-slate-400 leading-snug">
                        Not sampled yet. Artwork will use metadata, mood keywords, and MusicBrainz unless you run a bounded sample.
                      </p>
                    ) : detailAudioFeatures.available ? (
                      <p className="text-[11px] text-emerald-300 flex items-start gap-1.5 leading-snug">
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>{detailAudioFeatures.summary}</span>
                      </p>
                    ) : (
                      <p className="text-[11px] text-amber-300 flex items-start gap-1.5 leading-snug">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>{detailAudioFeatures.reason || 'Audio analysis unavailable; using metadata inference.'}</span>
                      </p>
                    )}
                  </div>
                </div>
              </div>

              {/* Inferred Visual Direction Preview */}
              <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-1.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-mono uppercase text-slate-400">Planned Visual Direction</span>
                  <span className="text-[10px] font-mono text-cyan-300">
                    {detailIdentity.moodTag.toUpperCase()} · {detailIdentity.analysisSource === 'metadata_plus_audio_sample' ? 'Audio + Metadata' : 'Metadata Only'}
                  </span>
                </div>
                <p className="text-slate-200">
                  <span className="text-slate-400">Character:</span> {detailIdentity.character}
                </p>
                <p className="text-slate-200">
                  <span className="text-slate-400">Mood:</span> {detailIdentity.mood}
                </p>
                <p className="text-slate-300">
                  <span className="text-slate-400">Palette:</span> {detailIdentity.palette}
                </p>
                <p className="text-slate-300">
                  <span className="text-slate-400">Scene:</span> {detailIdentity.setting}
                </p>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="detail-character-hint" className="text-xs font-medium text-slate-300 block">
                  Character Direction
                </label>
                <select
                  id="detail-character-hint"
                  value={characterHint}
                  onChange={(e) => onCharacterHintChange(e.target.value)}
                  className="w-full min-h-[40px] px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-cyan-400"
                >
                  <option value="auto">Auto (varied by mood, avoids previous cover character)</option>
                  {NARUTO_CHARACTER_NAMES.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
              </div>

              {detailCoverCheck.hasValidCover && (
                <p className="text-[11px] text-amber-200/90 flex items-start gap-1.5">
                  <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-400" />
                  <span>
                    This song already has a real cover. Regenerating creates a separate candidate in the Gallery — the existing cover stays completely untouched until you explicitly approve the replacement.
                  </span>
                </p>
              )}

              {detailJobStatus && (
                <div
                  className={`p-2.5 rounded-lg border text-xs break-words ${
                    detailJobStatus.status === 'completed'
                      ? 'bg-emerald-950/50 border-emerald-500/40 text-emerald-200'
                      : detailJobStatus.status === 'failed'
                      ? 'bg-rose-950/50 border-rose-500/40 text-rose-200'
                      : detailJobStatus.status === 'retry_wait'
                      ? 'bg-amber-950/50 border-amber-500/40 text-amber-200'
                      : 'bg-cyan-950/50 border-cyan-500/40 text-cyan-200'
                  }`}
                >
                  {detailJobStatus.message}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setDetailSong(null)}
                  className="min-h-[40px] px-4 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-semibold text-slate-300 hover:text-white cursor-pointer"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={() => void handleTriggerGeneration(detailSong, true)}
                  disabled={isQueueing}
                  className="min-h-[40px] px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {isQueueing ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : detailCoverCheck.hasValidCover || detailJobStatus?.status === 'failed' || detailJobStatus?.status === 'retry_wait' ? (
                    <RotateCcw className="w-3.5 h-3.5" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {isQueueing
                      ? detailJobStatus?.status === 'generating'
                        ? 'Generating...'
                        : 'Processing...'
                      : detailJobStatus?.status === 'failed' || detailJobStatus?.status === 'retry_wait'
                      ? 'Retry Cover'
                      : detailCoverCheck.hasValidCover
                      ? 'Regenerate Cover (Safe)'
                      : 'Generate Cover'}
                  </span>
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};
