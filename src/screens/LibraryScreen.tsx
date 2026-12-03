import React, { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import { 
  Music, User, Disc, Heart, ArrowUpDown, Play, MoreVertical, Plus, Upload, Cloud, HardDrive, CheckCircle2 
} from 'lucide-react';
import { Song, Playlist } from '../types/music';
import { PersistentSettingsService } from '../services/persistentSettings';
import { computeVirtualWindow } from '../utils/virtualWindow';

type LibraryTab = 'all' | 'cloud' | 'local' | 'artists' | 'albums' | 'playlists' | 'favorites' | 'recent';
type SortField = 'dateAdded' | 'title' | 'artist' | 'album' | 'duration';

// Row height 70px + 8px space-y-2 gap = 78px fixed stride for windowed virtualization
const LIBRARY_ROW_STRIDE = 78;

interface LibraryScreenProps {
  songs: Song[];
  playlists: Playlist[];
  recentlyPlayed: Song[];
  currentSong: Song | null;
  isPlaying: boolean;
  onPlaySong: (song: Song, contextQueue?: Song[]) => void;
  onOpenSongOptions: (song: Song) => void;
  onToggleFavorite: (song: Song) => void;
  onOpenImport: () => void;
  onOpenCloud?: () => void;
  onOpenCreatePlaylist: () => void;
  onSelectPlaylist: (playlist: Playlist) => void;
  isActive?: boolean;
}

function formatDuration(seconds: number): string {
  if (!seconds) return '0:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

interface LibrarySongRowProps {
  song: Song;
  isThisPlaying: boolean;
  onPlayRow: (song: Song) => void;
  onToggleFavorite: (song: Song) => void;
  onOpenSongOptions: (song: Song) => void;
}

const LibrarySongRow: React.FC<LibrarySongRowProps> = React.memo(({
  song,
  isThisPlaying,
  onPlayRow,
  onToggleFavorite,
  onOpenSongOptions,
}) => {
  return (
    <div
      className={`song-row-perf h-[70px] flex items-center gap-3 p-2.5 rounded-2xl border transition-colors group ${
        isThisPlaying
          ? 'bg-cyan-500/15 border-cyan-400/50'
          : 'bg-slate-900/40 border-white/5 hover:border-white/15'
      }`}
    >
      {/* Artwork */}
      <div
        onClick={() => onPlayRow(song)}
        className="relative w-12 h-12 rounded-xl overflow-hidden cursor-pointer shrink-0 bg-slate-950"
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

      {/* Info */}
      <div
        onClick={() => onPlayRow(song)}
        className="flex-1 min-w-0 cursor-pointer"
      >
        <div className="flex items-center gap-2">
          <h4 className="text-xs font-bold text-white truncate group-hover:text-cyan-300">
            {song.title}
          </h4>

          {song.isCloud ? (
            song.hasStoredBlob ? (
              <span className="shrink-0 text-[10px] px-1.5 py-0.2 rounded-md bg-cyan-500/15 border border-cyan-500/30 text-cyan-300 font-semibold font-mono flex items-center gap-0.5" title="Stored in JTEC Cloud & Cached Offline">
                <Cloud className="w-2.5 h-2.5" />
                <span>CLOUD</span>
                <CheckCircle2 className="w-2.5 h-2.5 text-emerald-400 ml-0.5" />
              </span>
            ) : (
              <span className="shrink-0 text-[10px] px-1.5 py-0.2 rounded-md bg-purple-500/15 border border-purple-500/30 text-purple-300 font-semibold font-mono flex items-center gap-0.5" title="Stored in JTEC Cloud (Streamable)">
                <Cloud className="w-2.5 h-2.5" />
                <span>CLOUD</span>
              </span>
            )
          ) : (
            <span className="shrink-0 text-[10px] px-1.5 py-0.2 rounded-md bg-slate-800/80 border border-white/10 text-slate-400 font-semibold font-mono flex items-center gap-0.5" title="Local device storage only">
              <HardDrive className="w-2.5 h-2.5" />
              <span>LOCAL</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 text-[11px] text-slate-400 truncate mt-0.5">
          <span className="truncate">{song.artist}</span>
          <span>•</span>
          <span className="font-mono">{formatDuration(song.duration)}</span>
        </div>
      </div>

      {/* Favorite */}
      <button
        type="button"
        onClick={() => onToggleFavorite(song)}
        aria-label="Toggle favorite"
        className="p-2 text-slate-400 hover:text-pink-500 transition-colors cursor-pointer"
      >
        <Heart className={`w-4 h-4 ${song.isFavorite ? 'fill-pink-500 text-pink-500' : ''}`} />
      </button>

      {/* Options */}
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

export const LibraryScreen: React.FC<LibraryScreenProps> = React.memo(({
  songs,
  playlists,
  recentlyPlayed,
  currentSong,
  isPlaying,
  onPlaySong,
  onOpenSongOptions,
  onToggleFavorite,
  onOpenImport,
  onOpenCloud,
  onOpenCreatePlaylist,
  onSelectPlaylist,
  isActive = true,
}) => {
  const [activeTab, setActiveTab] = useState<LibraryTab>(() => {
    const s = PersistentSettingsService.getSortViewSettingsSync();
    return (s.activeTab as LibraryTab) || 'all';
  });
  const [sortField, setSortField] = useState<SortField>(() => {
    const s = PersistentSettingsService.getSortViewSettingsSync();
    return (s.sortField as SortField) || 'dateAdded';
  });
  const [sortAsc, setSortAsc] = useState<boolean>(() => {
    const s = PersistentSettingsService.getSortViewSettingsSync();
    return typeof s.sortAsc === 'boolean' ? s.sortAsc : false;
  });
  const [selectedArtist, setSelectedArtist] = useState<string | null>(null);
  const [selectedAlbum, setSelectedAlbum] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const listContainerRef = useRef<HTMLDivElement | null>(null);
  const [scrollMetrics, setScrollMetrics] = useState<{ scrollOffset: number; viewportHeight: number }>({
    scrollOffset: 0,
    viewportHeight: typeof window !== 'undefined' ? window.innerHeight : 800,
  });

  // Single-pass aggregation of valid songs, counts, favorites, artists, and albums
  const libraryData = useMemo(() => {
    const validSongs: Song[] = [];
    const cloudSongs: Song[] = [];
    const localSongs: Song[] = [];
    const favoriteSongs: Song[] = [];
    const artistsMap = new Map<string, Song[]>();
    const albumsMap = new Map<string, { songs: Song[]; artist: string; artworkUrl?: string }>();

    for (let i = 0; i < songs.length; i++) {
      const s = songs[i];
      if (!s.hasStoredBlob) continue;
      validSongs.push(s);
      if (s.isCloud) {
        cloudSongs.push(s);
      } else {
        localSongs.push(s);
      }
      if (s.isFavorite) {
        favoriteSongs.push(s);
      }

      const artistList = artistsMap.get(s.artist);
      if (artistList) {
        artistList.push(s);
      } else {
        artistsMap.set(s.artist, [s]);
      }

      const alb = s.album || 'Unknown Album';
      const existingAlb = albumsMap.get(alb);
      if (existingAlb) {
        existingAlb.songs.push(s);
      } else {
        albumsMap.set(alb, { songs: [s], artist: s.artist, artworkUrl: s.artworkUrl });
      }
    }

    return {
      validSongs,
      cloudSongs,
      localSongs,
      favoriteSongs,
      artistsMap,
      albumsMap,
    };
  }, [songs]);

  const recentValidSongs = useMemo(
    () => recentlyPlayed.filter((s) => s.hasStoredBlob),
    [recentlyPlayed]
  );

  // Filtered & Sorted Songs
  const displayedSongs = useMemo(() => {
    let source: Song[] = [];

    if (activeTab === 'all') {
      source = libraryData.validSongs;
    } else if (activeTab === 'cloud') {
      source = libraryData.cloudSongs;
    } else if (activeTab === 'local') {
      source = libraryData.localSongs;
    } else if (activeTab === 'favorites') {
      source = libraryData.favoriteSongs;
    } else if (activeTab === 'recent') {
      source = recentValidSongs;
    } else if (activeTab === 'artists' && selectedArtist) {
      source = libraryData.artistsMap.get(selectedArtist) || [];
    } else if (activeTab === 'albums' && selectedAlbum) {
      source = libraryData.albumsMap.get(selectedAlbum)?.songs || [];
    }

    if (source.length === 0) return [];
    const copy = [...source];

    if (sortField === 'title' || sortField === 'artist' || sortField === 'album') {
      const keyed = copy.map((song) => ({
        song,
        key:
          sortField === 'title'
            ? song.title
            : sortField === 'artist'
            ? song.artist
            : song.album || '',
      }));
      keyed.sort((a, b) => {
        const cmp = a.key.localeCompare(b.key);
        return sortAsc ? cmp : -cmp;
      });
      return keyed.map((k) => k.song);
    }

    return copy.sort((a, b) => {
      const cmp =
        sortField === 'duration' ? a.duration - b.duration : a.dateAdded - b.dateAdded;
      return sortAsc ? cmp : -cmp;
    });
  }, [
    libraryData,
    activeTab,
    sortField,
    sortAsc,
    selectedArtist,
    selectedAlbum,
    recentValidSongs,
  ]);

  const displayedSongsRef = useRef(displayedSongs);
  displayedSongsRef.current = displayedSongs;
  const onPlaySongRef = useRef(onPlaySong);
  onPlaySongRef.current = onPlaySong;

  const handlePlayRow = useCallback((song: Song) => {
    onPlaySongRef.current(song, displayedSongsRef.current);
  }, []);

  const isSongListVisible =
    activeTab === 'all' ||
    activeTab === 'cloud' ||
    activeTab === 'local' ||
    activeTab === 'favorites' ||
    activeTab === 'recent' ||
    Boolean(selectedArtist) ||
    Boolean(selectedAlbum);

  // Measure main scroll container passively (rAF-coalesced) when active & list > 60
  useEffect(() => {
    if (!isActive || !isSongListVisible || displayedSongs.length <= 60) return;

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
          Math.abs(prev.scrollOffset - scrollOffset) < LIBRARY_ROW_STRIDE &&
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
  }, [isActive, isSongListVisible, displayedSongs.length]);

  const virtualRange = useMemo(
    () =>
      computeVirtualWindow({
        itemCount: displayedSongs.length,
        scrollOffset: scrollMetrics.scrollOffset,
        viewportHeight: scrollMetrics.viewportHeight,
        itemStride: LIBRARY_ROW_STRIDE,
        overscan: 10,
        virtualizeThreshold: 60,
      }),
    [displayedSongs.length, scrollMetrics.scrollOffset, scrollMetrics.viewportHeight]
  );

  const visibleSongs = useMemo(
    () => displayedSongs.slice(virtualRange.startIndex, virtualRange.endIndex),
    [displayedSongs, virtualRange.startIndex, virtualRange.endIndex]
  );

  const toggleSort = (field: SortField) => {
    if (sortField === field) {
      const nextAsc = !sortAsc;
      setSortAsc(nextAsc);
      PersistentSettingsService.saveSortViewSettings({ sortField: field, sortAsc: nextAsc });
    } else {
      setSortField(field);
      setSortAsc(true);
      PersistentSettingsService.saveSortViewSettings({ sortField: field, sortAsc: true });
    }
  };

  const activePlayingSongId = isPlaying ? currentSong?.id : null;

  return (
    <div ref={rootRef} className="space-y-4 pb-36 px-4 sm:px-6 pt-3 max-w-3xl mx-auto w-full min-w-0">
      {/* Category Tabs */}
      <div className="flex gap-2 overflow-x-auto pb-2 no-scrollbar">
        {[
          { id: 'all', label: 'All Songs', count: libraryData.validSongs.length },
          { id: 'cloud', label: 'Downloaded', count: libraryData.cloudSongs.length },
          { id: 'local', label: 'Imported', count: libraryData.localSongs.length },
          { id: 'artists', label: 'Artists', count: libraryData.artistsMap.size },
          { id: 'albums', label: 'Albums', count: libraryData.albumsMap.size },
          { id: 'playlists', label: 'Playlists', count: playlists.length },
          { id: 'favorites', label: 'Favorites', count: libraryData.favoriteSongs.length },
          { id: 'recent', label: 'Recently Played', count: recentValidSongs.length },
        ].map((tab) => (
          <button
            key={tab.id}
            onClick={() => {
              const nextTab = tab.id as LibraryTab;
              setActiveTab(nextTab);
              setSelectedArtist(null);
              setSelectedAlbum(null);
              PersistentSettingsService.saveSortViewSettings({ activeTab: nextTab });
            }}
            className={`px-3.5 py-2 rounded-xl text-xs font-semibold whitespace-nowrap transition active:scale-95 ${
              activeTab === tab.id
                ? 'bg-gradient-to-r from-cyan-500 to-purple-600 text-white shadow-lg shadow-cyan-500/20'
                : 'bg-slate-900/60 border border-white/5 text-slate-300 hover:text-white hover:border-white/20'
            }`}
          >
            {tab.label} ({tab.count})
          </button>
        ))}
      </div>

      {/* Action / Sorting Bar (For Song list views) */}
      {isSongListVisible && (
        <div className="flex items-center justify-between gap-2 p-2.5 rounded-2xl bg-slate-900/40 border border-white/5 text-xs">
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar text-slate-400">
            <span className="flex items-center gap-1 text-[11px] font-semibold text-slate-500 mr-1">
              <ArrowUpDown className="w-3.5 h-3.5" /> Sort:
            </span>
            {(['dateAdded', 'title', 'artist', 'duration'] as SortField[]).map((f) => (
              <button
                key={f}
                onClick={() => toggleSort(f)}
                className={`px-2 py-1 rounded-lg capitalize transition ${
                  sortField === f
                    ? 'bg-cyan-500/20 text-cyan-300 font-bold border border-cyan-500/30'
                    : 'hover:text-slate-200'
                }`}
              >
                {f === 'dateAdded' ? 'Recent' : f} {sortField === f ? (sortAsc ? '↑' : '↓') : ''}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={onOpenImport}
              className="flex items-center gap-1 px-3 py-1.5 rounded-xl bg-cyan-500/15 border border-cyan-500/30 text-cyan-300 hover:bg-cyan-500/25 transition font-semibold text-xs cursor-pointer"
              title="Add local audio files"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>+ Import Audio</span>
            </button>
          </div>
        </div>
      )}

      {/* Back button if drilled down into Artist / Album */}
      {(selectedArtist || selectedAlbum) && (
        <button
          onClick={() => {
            setSelectedArtist(null);
            setSelectedAlbum(null);
          }}
          className="text-xs text-cyan-400 hover:underline flex items-center gap-1"
        >
          ← Back to all {selectedArtist ? 'artists' : 'albums'}
        </button>
      )}

      {/* ARTISTS GRID */}
      {activeTab === 'artists' && !selectedArtist && (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
          {Array.from(libraryData.artistsMap.entries()).map(([artist, artistSongs]) => (
            <div
              key={artist}
              onClick={() => setSelectedArtist(artist)}
              className="p-4 rounded-2xl bg-slate-900/50 border border-white/5 hover:border-cyan-500/30 cursor-pointer text-center space-y-2 group transition-colors"
            >
              <div className="w-16 h-16 mx-auto rounded-full bg-gradient-to-tr from-cyan-500/30 to-purple-600/30 border border-cyan-500/40 flex items-center justify-center text-cyan-300 shadow-md group-hover:scale-105 transition-transform">
                <User className="w-8 h-8" />
              </div>
              <div>
                <h4 className="text-xs font-bold text-white truncate group-hover:text-cyan-300">
                  {artist}
                </h4>
                <p className="text-[11px] text-slate-400">{artistSongs.length} songs</p>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ALBUMS GRID */}
      {activeTab === 'albums' && !selectedAlbum && (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {Array.from(libraryData.albumsMap.entries()).map(([album, data]) => (
            <div
              key={album}
              onClick={() => setSelectedAlbum(album)}
              className="p-3 rounded-2xl bg-slate-900/50 border border-white/5 hover:border-cyan-500/30 cursor-pointer transition-colors group space-y-2"
            >
              <div className="relative aspect-square rounded-xl overflow-hidden bg-slate-950">
                <img
                  src={data.artworkUrl || './pwa-192x192.png'}
                  alt={album}
                  loading="lazy"
                  decoding="async"
                  className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                />
              </div>
              <div>
                <h4 className="text-xs font-bold text-white truncate group-hover:text-cyan-300">
                  {album}
                </h4>
                <p className="text-[11px] text-slate-400 truncate">{data.artist}</p>
                <p className="text-[10px] text-slate-500">{data.songs.length} tracks</p>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* PLAYLISTS VIEW */}
      {activeTab === 'playlists' && (
        <div className="space-y-3">
          <button
            onClick={onOpenCreatePlaylist}
            className="w-full p-4 rounded-2xl border-2 border-dashed border-cyan-500/30 bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-300 flex items-center justify-center gap-2 font-semibold text-xs transition"
          >
            <Plus className="w-4 h-4" />
            <span>Create New Playlist</span>
          </button>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {playlists.map((pl) => (
              <div
                key={pl.id}
                onClick={() => onSelectPlaylist(pl)}
                className="flex items-center gap-3 p-3 rounded-2xl bg-slate-900/60 border border-white/5 hover:border-cyan-500/30 cursor-pointer transition-colors"
              >
                <div className={`w-12 h-12 rounded-xl bg-gradient-to-tr ${pl.coverGradient || 'from-cyan-500 to-purple-600'} flex items-center justify-center text-white shadow-md shrink-0`}>
                  <Disc className="w-6 h-6" />
                </div>
                <div className="flex-1 min-w-0">
                  <h4 className="text-xs font-bold text-white truncate">{pl.name}</h4>
                  <p className="text-[11px] text-slate-400">{pl.songIds.length} tracks</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* SONGS LIST (Window-virtualized above 60 tracks + memoized rows + lazy async artwork) */}
      {isSongListVisible && (
        <div
          ref={listContainerRef}
          className="space-y-2"
          style={
            displayedSongs.length > 60
              ? {
                  paddingTop: `${virtualRange.paddingTop}px`,
                  paddingBottom: `${virtualRange.paddingBottom}px`,
                }
              : undefined
          }
        >
          {displayedSongs.length === 0 ? (
            <div className="text-center py-12 space-y-3 text-slate-400">
              <Music className="w-10 h-10 mx-auto text-slate-600" />
              <p className="text-sm font-semibold">
                {activeTab === 'cloud' 
                  ? 'No downloaded songs yet. Visit the Cloud tab to stream and download tracks for offline listening.' 
                  : activeTab === 'local' 
                  ? 'No imported audio files in local library.' 
                  : 'No songs in your local library.'}
              </p>
              <div className="flex items-center justify-center gap-2 pt-1">
                {onOpenCloud && (
                  <button
                    onClick={onOpenCloud}
                    className="px-4 py-2 rounded-xl bg-gradient-to-r from-cyan-500 to-blue-600 hover:from-cyan-400 hover:to-blue-500 text-white text-xs font-bold shadow-md shadow-cyan-500/20 flex items-center gap-1.5 transition cursor-pointer"
                  >
                    <Cloud className="w-3.5 h-3.5" />
                    <span>Discover Cloud Music</span>
                  </button>
                )}
                <button
                  onClick={onOpenImport}
                  className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-white/10 text-slate-300 text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>Import Audio</span>
                </button>
              </div>
            </div>
          ) : (
            visibleSongs.map((song) => (
              <LibrarySongRow
                key={song.id}
                song={song}
                isThisPlaying={activePlayingSongId === song.id}
                onPlayRow={handlePlayRow}
                onToggleFavorite={onToggleFavorite}
                onOpenSongOptions={onOpenSongOptions}
              />
            ))
          )}
        </div>
      )}
    </div>
  );
});
