import { Song, Playlist, AppSettings, ArtworkPalette, PlaybackSessionState } from '../types/music';

const DB_NAME = 'jtec_music_database';
const DB_VERSION = 1;

let dbPromise: Promise<IDBDatabase> | null = null;

function getDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;

      if (!db.objectStoreNames.contains('songs')) {
        const songStore = db.createObjectStore('songs', { keyPath: 'id' });
        songStore.createIndex('title', 'title', { unique: false });
        songStore.createIndex('artist', 'artist', { unique: false });
        songStore.createIndex('album', 'album', { unique: false });
        songStore.createIndex('dateAdded', 'dateAdded', { unique: false });
      }

      if (!db.objectStoreNames.contains('audio_blobs')) {
        db.createObjectStore('audio_blobs');
      }

      if (!db.objectStoreNames.contains('playlists')) {
        db.createObjectStore('playlists', { keyPath: 'id' });
      }

      if (!db.objectStoreNames.contains('kv_store')) {
        db.createObjectStore('kv_store');
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  return dbPromise;
}

export const StorageService = {
  // SONGS
  async getAllSongs(): Promise<Song[]> {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('songs', 'readonly');
      const store = tx.objectStore('songs');
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  },

  async saveSong(song: Song, audioBlob?: Blob): Promise<void> {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(audioBlob ? ['songs', 'audio_blobs'] : ['songs'], 'readwrite');
      const songStore = tx.objectStore('songs');
      songStore.put(song);

      if (audioBlob) {
        const blobStore = tx.objectStore('audio_blobs');
        blobStore.put(audioBlob, song.id);
      }

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  async saveMultipleSongs(songsWithBlobs: { song: Song; blob?: Blob }[]): Promise<void> {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['songs', 'audio_blobs'], 'readwrite');
      const songStore = tx.objectStore('songs');
      const blobStore = tx.objectStore('audio_blobs');

      for (const item of songsWithBlobs) {
        songStore.put(item.song);
        if (item.blob) {
          blobStore.put(item.blob, item.song.id);
        }
      }

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  async getSongBlob(songId: string): Promise<Blob | null> {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('audio_blobs', 'readonly');
      const store = tx.objectStore('audio_blobs');
      const req = store.get(songId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  },

  async deleteSong(songId: string): Promise<void> {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['songs', 'audio_blobs', 'playlists', 'kv_store'], 'readwrite');
      tx.objectStore('songs').delete(songId);
      tx.objectStore('audio_blobs').delete(songId);

      // Clean from playlists
      const plStore = tx.objectStore('playlists');
      const plReq = plStore.openCursor();
      plReq.onsuccess = (e) => {
        const cursor = (e.target as IDBRequest<IDBCursorWithValue>).result;
        if (cursor) {
          const pl: Playlist = cursor.value;
          if (pl.songIds && pl.songIds.includes(songId)) {
            pl.songIds = pl.songIds.filter((id) => id !== songId);
            cursor.update(pl);
          }
          cursor.continue();
        }
      };

      // Clean from recently_played
      const kvStore = tx.objectStore('kv_store');
      const rpReq = kvStore.get('recently_played');
      rpReq.onsuccess = () => {
        const list: string[] = rpReq.result || [];
        if (list.includes(songId)) {
          kvStore.put(list.filter((id) => id !== songId), 'recently_played');
        }
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  async deleteMultipleSongs(songIds: string[]): Promise<void> {
    if (songIds.length === 0) return;
    const idSet = new Set(songIds);
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['songs', 'audio_blobs', 'playlists', 'kv_store'], 'readwrite');
      const songStore = tx.objectStore('songs');
      const blobStore = tx.objectStore('audio_blobs');
      for (const id of songIds) {
        songStore.delete(id);
        blobStore.delete(id);
      }

      // Clean from playlists
      const plStore = tx.objectStore('playlists');
      const plReq = plStore.openCursor();
      plReq.onsuccess = (e) => {
        const cursor = (e.target as IDBRequest<IDBCursorWithValue>).result;
        if (cursor) {
          const pl: Playlist = cursor.value;
          if (pl.songIds && pl.songIds.some((id) => idSet.has(id))) {
            pl.songIds = pl.songIds.filter((id) => !idSet.has(id));
            cursor.update(pl);
          }
          cursor.continue();
        }
      };

      // Clean from recently_played
      const kvStore = tx.objectStore('kv_store');
      const rpReq = kvStore.get('recently_played');
      rpReq.onsuccess = () => {
        const list: string[] = rpReq.result || [];
        if (list.some((id) => idSet.has(id))) {
          kvStore.put(list.filter((id) => !idSet.has(id)), 'recently_played');
        }
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  /**
   * Removes ONLY the downloaded audio blob from local device storage,
   * keeping the song metadata record intact (status becomes Cloud-only).
   */
  async removeOfflineBlobOnly(songId: string): Promise<void> {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['songs', 'audio_blobs'], 'readwrite');
      tx.objectStore('audio_blobs').delete(songId);
      const songStore = tx.objectStore('songs');
      const getReq = songStore.get(songId);
      getReq.onsuccess = () => {
        const song: Song = getReq.result;
        if (song) {
          song.hasStoredBlob = false;
          songStore.put(song);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  async hasOfflineBlob(songId: string): Promise<boolean> {
    const db = await getDB();
    return new Promise((resolve) => {
      const tx = db.transaction('audio_blobs', 'readonly');
      const store = tx.objectStore('audio_blobs');
      const req = store.getKey(songId);
      req.onsuccess = () => resolve(req.result !== undefined);
      req.onerror = () => resolve(false);
    });
  },

  /**
   * Clears all downloaded audio blobs from local device storage (IndexedDB),
   * marking cloud songs as not stored locally while keeping them in the cloud.
   */
  async clearOfflineDownloadsOnly(): Promise<void> {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['songs', 'audio_blobs'], 'readwrite');
      tx.objectStore('audio_blobs').clear();
      const songStore = tx.objectStore('songs');
      const req = songStore.openCursor();
      req.onsuccess = (e) => {
        const cursor = (e.target as IDBRequest<IDBCursorWithValue>).result;
        if (cursor) {
          const song: Song = cursor.value;
          if (song.isCloud || song.cloudId) {
            song.hasStoredBlob = false;
            cursor.update(song);
          }
          cursor.continue();
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  async toggleFavorite(songId: string, isFavorite: boolean): Promise<void> {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('songs', 'readwrite');
      const store = tx.objectStore('songs');
      const req = store.get(songId);
      req.onsuccess = () => {
        const song: Song = req.result;
        if (song) {
          song.isFavorite = isFavorite;
          store.put(song);
        }
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
  },

  async updateSongCover(songId: string, artworkUrl: string, palette?: ArtworkPalette): Promise<void> {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('songs', 'readwrite');
      const store = tx.objectStore('songs');
      const req = store.get(songId);
      req.onsuccess = () => {
        const song: Song = req.result;
        if (song) {
          song.artworkUrl = artworkUrl || undefined;
          song.palette = palette || undefined;
          store.put(song);
        }
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
  },

  async updateSongPalette(songId: string, palette: ArtworkPalette): Promise<void> {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('songs', 'readwrite');
      const store = tx.objectStore('songs');
      const req = store.get(songId);
      req.onsuccess = () => {
        const song: Song = req.result;
        if (song) {
          song.palette = palette;
          store.put(song);
        }
        resolve();
      };
      req.onerror = () => reject(req.error);
    });
  },

  // PLAYLISTS
  async getAllPlaylists(): Promise<Playlist[]> {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('playlists', 'readonly');
      const store = tx.objectStore('playlists');
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  },

  async savePlaylist(playlist: Playlist): Promise<void> {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('playlists', 'readwrite');
      const store = tx.objectStore('playlists');
      store.put(playlist);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  async deletePlaylist(playlistId: string): Promise<void> {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('playlists', 'readwrite');
      tx.objectStore('playlists').delete(playlistId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },

  // RECENTLY PLAYED
  async getRecentlyPlayed(): Promise<string[]> {
    const db = await getDB();
    return new Promise((resolve) => {
      const tx = db.transaction('kv_store', 'readonly');
      const store = tx.objectStore('kv_store');
      const req = store.get('recently_played');
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
  },

  async addRecentlyPlayed(songId: string): Promise<string[]> {
    const list = await this.getRecentlyPlayed();
    const updated = [songId, ...list.filter(id => id !== songId)].slice(0, 30);
    const db = await getDB();
    return new Promise((resolve) => {
      const tx = db.transaction('kv_store', 'readwrite');
      const store = tx.objectStore('kv_store');
      store.put(updated, 'recently_played');
      tx.oncomplete = () => resolve(updated);
      tx.onerror = () => resolve(updated);
    });
  },

  async saveRecentlyPlayed(ids: string[]): Promise<void> {
    const db = await getDB();
    return new Promise((resolve) => {
      const tx = db.transaction('kv_store', 'readwrite');
      const store = tx.objectStore('kv_store');
      store.put(ids.slice(0, 30), 'recently_played');
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  },

  // SETTINGS
  async getSettings(): Promise<AppSettings> {
    const defaultSettings: AppSettings = {
      performanceMode: 'balanced',
      visualizerMode: 'jt_night',
      reactionStrength: 'medium',
      autoplayNext: true,
      rememberLastSong: true,
      neonGlow: true,
      reducedMotion: false,
      downloadOnWifiOnly: false,
    };
    try {
      const db = await getDB();
      return new Promise((resolve) => {
        const tx = db.transaction('kv_store', 'readonly');
        const store = tx.objectStore('kv_store');
        const req = store.get('app_settings');
        req.onsuccess = () => {
          const res = { ...defaultSettings, ...(req.result || {}) };
          const validModes = ['auto', 'jt_night', 'dark_spectrum', 'cyber_city', 'fire_energy', 'rainy_night', 'deep_ocean', 'off'];
          if (!validModes.includes(res.visualizerMode)) {
            res.visualizerMode = 'dark_spectrum';
          }
          resolve(res);
        };
        req.onerror = () => resolve(defaultSettings);
      });
    } catch {
      return defaultSettings;
    }
  },

  async saveSettings(settings: AppSettings): Promise<void> {
    const db = await getDB();
    return new Promise((resolve) => {
      const tx = db.transaction('kv_store', 'readwrite');
      const store = tx.objectStore('kv_store');
      store.put(settings, 'app_settings');
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  },

  // PLAYBACK SESSION PERSISTENCE (Remember where user stopped)
  async savePlaybackSession(session: PlaybackSessionState): Promise<void> {
    try {
      // Also cache in localStorage for fast synchronous fallback / immediate reads
      try {
        localStorage.setItem('jtec_playback_session', JSON.stringify(session));
      } catch {
        // quota or disabled
      }
      const db = await getDB();
      return new Promise((resolve) => {
        const tx = db.transaction('kv_store', 'readwrite');
        const store = tx.objectStore('kv_store');
        store.put(session, 'playback_session');
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {
      // ignore
    }
  },

  async getPlaybackSession(): Promise<PlaybackSessionState | null> {
    try {
      const db = await getDB();
      const sessionFromDb = await new Promise<PlaybackSessionState | null>((resolve) => {
        const tx = db.transaction('kv_store', 'readonly');
        const store = tx.objectStore('kv_store');
        const req = store.get('playback_session');
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
      if (sessionFromDb) {
        const validModes = ['auto', 'jt_night', 'dark_spectrum', 'cyber_city', 'fire_energy', 'rainy_night', 'deep_ocean', 'off'];
        if (sessionFromDb.visualizerTheme && !validModes.includes(sessionFromDb.visualizerTheme)) {
          sessionFromDb.visualizerTheme = 'dark_spectrum';
        }
        return sessionFromDb;
      }
    } catch {
      // fallback to localStorage
    }

    try {
      const raw = localStorage.getItem('jtec_playback_session');
      if (raw) {
        const parsed = JSON.parse(raw) as PlaybackSessionState;
        const validModes = ['auto', 'jt_night', 'dark_spectrum', 'cyber_city', 'fire_energy', 'rainy_night', 'deep_ocean', 'off'];
        if (parsed.visualizerTheme && !validModes.includes(parsed.visualizerTheme)) {
          parsed.visualizerTheme = 'dark_spectrum';
        }
        return parsed;
      }
    } catch {
      // ignore
    }
    return null;
  },

  async isStoragePersisted(): Promise<boolean> {
    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persisted) {
      try {
        return await navigator.storage.persisted();
      } catch {
        return false;
      }
    }
    return false;
  },

  async requestPersistentStorage(): Promise<boolean> {
    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
      try {
        const isPersisted = await navigator.storage.persisted();
        if (!isPersisted) {
          return await navigator.storage.persist();
        }
        return isPersisted;
      } catch {
        return false;
      }
    }
    return false;
  },

  // STORAGE USAGE
  async getStorageStats(): Promise<{
    songCount: number;
    estimatedBytes: number;
    downloadCount: number;
    downloadBytes: number;
    isPersisted: boolean;
  }> {
    const songs = await this.getAllSongs();
    let totalBytes = 0;
    let downloadBytes = 0;
    let downloadCount = 0;

    for (const song of songs) {
      const bytes = song.size || 0;
      totalBytes += bytes;
      if (song.hasStoredBlob) {
        downloadCount++;
        downloadBytes += bytes;
      }
    }

    let isPersisted = false;
    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persisted) {
      try {
        isPersisted = await navigator.storage.persisted();
      } catch {
        isPersisted = false;
      }
    }

    return {
      songCount: songs.length,
      estimatedBytes: totalBytes,
      downloadCount,
      downloadBytes,
      isPersisted,
    };
  },

  async clearEntireLibrary(): Promise<void> {
    const db = await getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['songs', 'audio_blobs', 'playlists', 'kv_store'], 'readwrite');
      tx.objectStore('songs').clear();
      tx.objectStore('audio_blobs').clear();
      tx.objectStore('playlists').clear();
      tx.objectStore('kv_store').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },
};
