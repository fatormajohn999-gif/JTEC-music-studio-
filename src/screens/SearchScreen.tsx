import React, { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import { Search, X, Play, Music, Disc, Heart, MoreVertical } from 'lucide-react';
import { Song, Playlist } from '../types/music';
import { computeVirtualWindow } from '../utils/virtualWindow';

// 66px fixed row + 8px gap = 74px stride
const SEARCH_ROW_STRIDE = 74;

interface SearchScreenProps {
  songs: Song[];
  playlists: Playlist[];
  currentSong: Song | null;
  isPlaying: boolean;
  onPlaySong: (song: Song, contextQueue?: Song[]) => void;
  onSelectPlaylist: (playlist: Playlist) => void;
  onOpenSongOptions: (song: Song) => void;
  onToggleFavorite: (song: Song) => void;
  isActive?: boolean;
}

interface SearchSongRowProps {
  song: Song;
  isThisPlaying: boolean;
  onPlayRow: (song: Song) => void;
  onToggleFavorite: (song: Song) => void;
  onOpenSongOptions: (song: Song) => void;
}

const SearchSongRow: React.FC<SearchSongRowProps> = React.memo(({
  song,
  isThisPlaying,
  onPlayRow,
  onToggleFavorite,
  onOpenSongOptions,
}) => {
  return (
    <div
      className={`song-row-perf h-[66px] flex items-center gap-3 p-2.5 rounded-2xl border transition-colors group ${
        isThisPlaying
          ? 'bg-cyan-500/15 border-cyan-400/50'
          : 'bg-slate-900/40 border-white/5 hover:border-white/15'
      }`}
    >
      <div
        onClick={() => onPlayRow(song)}
        className="relative w-11 h-11 rounded-xl overflow-hidden cursor-pointer shrink-0 bg-slate-950"
      >
        <img
          src={song.artworkUrl || './pwa-192x192.png'}
          alt={song.title}
          loading="lazy"
          decoding="async"
          className="w-full h-full object-cover"
        />
        <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity">
          <Play className="w-4 h-4 text-white" />
        </div>
      </div>

      <div
        onClick={() => onPlayRow(song)}
        className="flex-1 min-w-0 cursor-pointer"
      >
        <h5 className="text-xs font-bold text-white truncate group-hover:text-cyan-300">
          {song.title}
        </h5>
        <p className="text-[11px] text-slate-400 truncate">
          {song.artist} • {song.album}
        </p>
      </div>

      <button
        type="button"
        onClick={() => onToggleFavorite(song)}
        aria-label="Toggle favorite"
        className="p-2 text-slate-400 hover:text-pink-500 transition-colors cursor-pointer"
      >
        <Heart className={`w-4 h-4 ${song.isFavorite ? 'fill-pink-500 text-pink-500' : ''}`} />
      </button>

      <button
        type="button"
        onClick={() => onOpenSongOptions(song)}
        aria-label="Track options"
        className="p-2 text-slate-400 hover:text-white transition-colors cursor-pointer"
      >
        <MoreVertical className="w-4 h-4" />
      </button>
    </div>
  );
});

export const SearchScreen: React.FC<SearchScreenProps> = React.memo(({
  songs,
  playlists,
  currentSong,
  isPlaying,
  onPlaySong,
  onSelectPlaylist,
  onOpenSongOptions,
  onToggleFavorite,
  isActive = true,
}) => {
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement | null>(null);
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const [scrollMetrics, setScrollMetrics] = useState<{ scrollOffset: number; viewportHeight: number }>({
    scrollOffset: 0,
    viewportHeight: typeof window !== 'undefined' ? window.innerHeight : 800,
  });

  const clean = query.trim().toLowerCase();

  const matchingSongs = useMemo(() => {
    if (!clean) return [];
    return songs.filter(
      (s) =>
        s.title.toLowerCase().includes(clean) ||
        s.artist.toLowerCase().includes(clean) ||
        (s.album && s.album.toLowerCase().includes(clean))
    );
  }, [songs, clean]);

  const matchingPlaylists = useMemo(() => {
    if (!clean) return [];
    return playlists.filter(
      (pl) =>
        pl.name.toLowerCase().includes(clean) ||
        (pl.description && pl.description.toLowerCase().includes(clean))
    );
  }, [playlists, clean]);

  const matchingSongsRef = useRef(matchingSongs);
  matchingSongsRef.current = matchingSongs;
  const onPlaySongRef = useRef(onPlaySong);
  onPlaySongRef.current = onPlaySong;

  const handlePlayRow = useCallback((song: Song) => {
    onPlaySongRef.current(song, matchingSongsRef.current);
  }, []);

  useEffect(() => {
    if (!isActive || matchingSongs.length <= 60) return;

    const scrollParent = rootRef.current?.closest('main');
    if (!scrollParent) return;

    let rafId = 0;
    const measure = () => {
      rafId = 0;
      const listEl = listContainerRef.current;
      if (!listEl) return;
      const mainRect = scrollParent.getBoundingClientRect();
      const listRect = listEl.getBoundingClientRect();
      const scrollOffset = Math.max(0, mainRect.top - listRect.top);
      const viewportHeight = scrollParent.clientHeight || window.innerHeight || 800;

      setScrollMetrics((prev) => {
        if (
          Math.abs(prev.scrollOffset - scrollOffset) < SEARCH_ROW_STRIDE &&
          Math.abs(prev.viewportHeight - viewportHeight) < 32
        ) {
          return prev;
        }
        return { scrollOffset, viewportHeight };
      });
    };

    const scheduleMeasure = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(measure);
    };

    measure();
    scrollParent.addEventListener('scroll', scheduleMeasure, { passive: true });
    window.addEventListener('resize', scheduleMeasure, { passive: true });

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      scrollParent.removeEventListener('scroll', scheduleMeasure);
      window.removeEventListener('resize', scheduleMeasure);
    };
  }, [isActive, matchingSongs.length]);

  const virtualRange = useMemo(
    () =>
      computeVirtualWindow({
        itemCount: matchingSongs.length,
        scrollOffset: scrollMetrics.scrollOffset,
        viewportHeight: scrollMetrics.viewportHeight,
        itemStride: SEARCH_ROW_STRIDE,
        overscan: 10,
        virtualizeThreshold: 60,
      }),
    [matchingSongs.length, scrollMetrics.scrollOffset, scrollMetrics.viewportHeight]
  );

  const visibleSongs = useMemo(
    () => matchingSongs.slice(virtualRange.startIndex, virtualRange.endIndex),
    [matchingSongs, virtualRange.startIndex, virtualRange.endIndex]
  );

  const activePlayingSongId = isPlaying ? currentSong?.id : null;

  return (
    <div ref={rootRef} className="space-y-5 pb-36 px-4 sm:px-6 pt-3 max-w-3xl mx-auto w-full min-w-0">
      {/* Search Input Bar */}
      <div className="relative">
        <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-400">
          <Search className="w-5 h-5 text-cyan-400" />
        </div>
        <input
          type="text"
          autoFocus
          placeholder="Search songs, artists, albums, playlists..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="w-full pl-11 pr-10 py-3.5 rounded-2xl bg-slate-900/80 border border-cyan-500/30 text-white placeholder-slate-500 text-sm focus:outline-none focus:border-cyan-400 shadow-xl shadow-cyan-500/10"
        />
        {query && (
          <button
            onClick={() => setQuery('')}
            className="absolute inset-y-0 right-0 pr-3.5 flex items-center text-slate-400 hover:text-white"
          >
            <X className="w-5 h-5" />
          </button>
        )}
      </div>

      {/* No Query: Quick Exploration Chips */}
      {!clean && (
        <div className="space-y-4">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Browse By Category
          </h3>
          <div className="grid grid-cols-2 gap-2.5">
            {[
              { label: 'Favorites', query: 'favorite', icon: Heart, color: 'from-pink-500 to-rose-600' },
              { label: 'Synthwave', query: 'synth', icon: Disc, color: 'from-cyan-500 to-blue-600' },
              { label: 'Lo-Fi Chill', query: 'chill', icon: Music, color: 'from-purple-500 to-indigo-600' },
              { label: 'Reverie', query: 'reverie', icon: Disc, color: 'from-fuchsia-600 to-pink-600' },
            ].map((chip) => {
              const Icon = chip.icon;
              return (
                <button
                  key={chip.label}
                  onClick={() => setQuery(chip.query)}
                  className={`p-4 rounded-2xl bg-gradient-to-tr ${chip.color} text-white font-bold text-sm shadow-lg flex items-center justify-between group active:scale-98 transition`}
                >
                  <span>{chip.label}</span>
                  <Icon className="w-5 h-5 opacity-80 group-hover:scale-110 transition" />
                </button>
              );
            })}
          </div>

          <div className="pt-2 text-center text-xs text-slate-500">
            Real-time offline instant indexing across all local audio files.
          </div>
        </div>
      )}

      {/* Results */}
      {clean && (
        <div className="space-y-6">
          {/* Matching Playlists */}
          {matchingPlaylists.length > 0 && (
            <div>
              <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">
                Playlists ({matchingPlaylists.length})
              </h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {matchingPlaylists.map((pl) => (
                  <div
                    key={pl.id}
                    onClick={() => onSelectPlaylist(pl)}
                    className="flex items-center gap-3 p-3 rounded-2xl bg-slate-900/60 border border-white/5 hover:border-cyan-500/30 cursor-pointer transition-colors"
                  >
                    <div className={`w-11 h-11 rounded-xl bg-gradient-to-tr ${pl.coverGradient || 'from-cyan-500 to-purple-600'} flex items-center justify-center text-white shrink-0`}>
                      <Disc className="w-5 h-5" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <h5 className="text-xs font-bold text-white truncate">{pl.name}</h5>
                      <p className="text-[10px] text-slate-400">{pl.songIds.length} tracks</p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Matching Songs */}
          <div>
            <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">
              Songs ({matchingSongs.length})
            </h4>

            {matchingSongs.length === 0 ? (
              <p className="text-center py-8 text-xs text-slate-500">
                No matching songs found for &quot;{query}&quot;
              </p>
            ) : (
              <div
                ref={listContainerRef}
                className="space-y-2"
                style={
                  matchingSongs.length > 60
                    ? {
                        paddingTop: `${virtualRange.paddingTop}px`,
                        paddingBottom: `${virtualRange.paddingBottom}px`,
                      }
                    : undefined
                }
              >
                {visibleSongs.map((song) => (
                  <SearchSongRow
                    key={song.id}
                    song={song}
                    isThisPlaying={activePlayingSongId === song.id}
                    onPlayRow={handlePlayRow}
                    onToggleFavorite={onToggleFavorite}
                    onOpenSongOptions={onOpenSongOptions}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});
