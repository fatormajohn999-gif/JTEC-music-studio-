import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Capacitor } from '@capacitor/core';
import { audioEngine, JtecAudioPlayerPluginInterface, NativeQueueTrackEvent } from '../audioEngine';
import { sleepTimerStore } from '../../hooks/useSleepTimer';
import { computeVirtualWindow } from '../../utils/virtualWindow';
import { Song } from '../../types/music';

function createSampleSongs(count: number): Song[] {
  const songs: Song[] = [];
  for (let i = 0; i < count; i++) {
    songs.push({
      id: `perf_song_${i}`,
      title: `Track ${i}`,
      artist: `Artist ${i % 12}`,
      album: `Album ${i % 6}`,
      duration: 180 + (i % 60),
      genre: 'Ambient',
      format: 'mp3',
      size: 4_000_000,
      dateAdded: 1_700_000_000_000 + i * 1000,
      hasStoredBlob: false,
      audioUrl: `https://example.test/audio_${i}.mp3`,
      artworkUrl: `data:image/jpeg;base64,${'A'.repeat(256)}`,
      isFavorite: false,
    });
  }
  return songs;
}

function createBridgeWithSkip() {
  const listeners = new Map<string, Array<(data: any) => void>>();
  const calls: Array<{ method: string; args?: any }> = [];

  const plugin: JtecAudioPlayerPluginInterface = {
    async loadSource(opts) {
      calls.push({ method: 'loadSource', args: opts });
    },
    async loadBase64Audio(opts) {
      calls.push({ method: 'loadBase64Audio', args: opts });
    },
    async getCachedTrackUri({ songId }) {
      calls.push({ method: 'getCachedTrackUri', args: { songId } });
      return { uri: null };
    },
    async cacheTrackAudio({ songId }) {
      calls.push({ method: 'cacheTrackAudio', args: { songId } });
      return { uri: `file:///cache/${songId}.mp3` };
    },
    async cacheTrackArtwork({ songId }) {
      calls.push({ method: 'cacheTrackArtwork', args: { songId } });
      return { uri: `file:///cache/${songId}.jpg` };
    },
    async setQueue(opts) {
      calls.push({ method: 'setQueue', args: opts });
    },
    async skipToIndex(opts) {
      calls.push({ method: 'skipToIndex', args: opts });
    },
    async updateQueueItemUri(opts) {
      calls.push({ method: 'updateQueueItemUri', args: opts });
    },
    async updateQueueItemMetadata(opts) {
      calls.push({ method: 'updateQueueItemMetadata', args: opts });
    },
    async updatePlaybackMode(opts) {
      calls.push({ method: 'updatePlaybackMode', args: opts });
    },
    async next() {
      calls.push({ method: 'next' });
    },
    async previous() {
      calls.push({ method: 'previous' });
    },
    async play() {
      calls.push({ method: 'play' });
    },
    async pause() {
      calls.push({ method: 'pause' });
    },
    async seek(opts) {
      calls.push({ method: 'seek', args: opts });
    },
    async setVolume(opts) {
      calls.push({ method: 'setVolume', args: opts });
    },
    async setEffects(opts) {
      calls.push({ method: 'setEffects', args: opts });
    },
    async addListener(eventName, cb) {
      const list = listeners.get(eventName) || [];
      list.push(cb);
      listeners.set(eventName, list);
      return { remove: async () => {} };
    },
  };

  return {
    plugin,
    calls,
    emit(eventName: string, payload: any) {
      for (const cb of listeners.get(eventName) || []) {
        cb(payload);
      }
    },
  };
}

test('JTEC Music Performance Optimization & Track Sync Suite', async (t) => {
  await t.test('1. SleepTimerStore isolates 1Hz countdown ticks and deduplicates identical second ticks', () => {
    let emissions = 0;
    const unsub = sleepTimerStore.subscribe(() => {
      emissions += 1;
    });

    try {
      sleepTimerStore.cancel();
      emissions = 0;

      sleepTimerStore.start(2); // 120 seconds
      assert.equal(emissions, 1);
      const started = sleepTimerStore.getSnapshot();
      assert.equal(started.isActive, true);
      assert.equal(started.remainingSeconds, 120);
      assert.ok(started.endTime !== null);

      const t0 = started.endTime! - 119_000;
      sleepTimerStore.tick(t0);
      assert.equal(emissions, 2);
      assert.equal(sleepTimerStore.getSnapshot().remainingSeconds, 119);

      // Same whole second should not cause extra emissions
      sleepTimerStore.tick(t0 + 50);
      assert.equal(emissions, 2);

      sleepTimerStore.cancel();
      assert.equal(sleepTimerStore.getSnapshot().isActive, false);
      assert.equal(sleepTimerStore.getSnapshot().remainingSeconds, 0);
    } finally {
      sleepTimerStore.cancel();
      unsub();
    }
  });

  await t.test('2. computeVirtualWindow bounds large song/queue lists while preserving scroll height invariants', () => {
    const total = 1500;
    const stride = 78;

    const topWin = computeVirtualWindow({
      itemCount: total,
      scrollOffset: 0,
      viewportHeight: 800,
      itemStride: stride,
      overscan: 10,
      virtualizeThreshold: 60,
    });
    assert.equal(topWin.startIndex, 0);
    assert.ok(topWin.visibleCount <= 25, `Expected <= 25 rows at top, got ${topWin.visibleCount}`);
    assert.equal(topWin.paddingTop, 0);
    assert.equal(
      topWin.paddingTop + topWin.visibleCount * stride + topWin.paddingBottom,
      total * stride
    );

    const midWin = computeVirtualWindow({
      itemCount: total,
      scrollOffset: 500 * stride,
      viewportHeight: 800,
      itemStride: stride,
      overscan: 10,
      virtualizeThreshold: 60,
    });
    assert.equal(midWin.startIndex, 490);
    assert.ok(midWin.visibleCount <= 35, `Expected bounded window in middle, got ${midWin.visibleCount}`);
    assert.equal(
      midWin.paddingTop + midWin.visibleCount * stride + midWin.paddingBottom,
      total * stride
    );

    const smallWin = computeVirtualWindow({
      itemCount: 40,
      scrollOffset: 0,
      viewportHeight: 800,
      itemStride: stride,
    });
    assert.equal(smallWin.startIndex, 0);
    assert.equal(smallWin.endIndex, 40);
    assert.equal(smallWin.visibleCount, 40);
    assert.equal(smallWin.paddingTop, 0);
    assert.equal(smallWin.paddingBottom, 0);
  });

  await t.test('3. audioEngine self-heals mismatched songId from timeUpdate and fast-skips same queue without setQueue re-serialization', async () => {
    const origIsNative = Capacitor.isNativePlatform;
    const origGetPlatform = Capacitor.getPlatform;
    const g = globalThis as Record<string, any>;
    const hadStorage = 'localStorage' in g;
    const origStorage = g.localStorage;
    if (!g.localStorage) {
      const store = new Map<string, string>();
      g.localStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, String(v)),
        removeItem: (k: string) => store.delete(k),
        clear: () => store.clear(),
      };
    }

    const bridge = createBridgeWithSkip();
    const trackEvents: NativeQueueTrackEvent[] = [];
    const playStates: boolean[] = [];

    const unsubTrack = audioEngine.onNativeTrackChange((ev) => trackEvents.push(ev));
    const unsubPlay = audioEngine.onPlayStateChange((p) => playStates.push(p));

    try {
      (Capacitor as any).isNativePlatform = () => true;
      (Capacitor as any).getPlatform = () => 'android';
      (audioEngine as any).nativePluginOverride = bridge.plugin;
      (audioEngine as any).nativeListenersRegistered = false;
      (audioEngine as any).nativePlaylistActive = false;
      (audioEngine as any).currentSource = null;
      (audioEngine as any).isPlaying = false;
      (audioEngine as any).initNativeListenersIfNeeded();

      const songs = createSampleSongs(40);
      await audioEngine.syncNativeQueue(songs, {
        activeSongId: songs[0].id,
        activeIndex: 0,
        startPosition: 0,
        autoPlay: false,
      });

      assert.equal(audioEngine.canFastSkipNativeQueue(songs), true);

      // Same queue tap skips via skipToIndex without invoking setQueue again
      const setQueueCountBefore = bridge.calls.filter((c) => c.method === 'setQueue').length;
      const didSkip = await audioEngine.skipToNativeQueueIndex(songs, 5, {
        startPosition: 0,
        autoPlay: false,
        repeatMode: 'all',
        autoplayNext: true,
      });
      assert.equal(didSkip, true);
      const setQueueCountAfter = bridge.calls.filter((c) => c.method === 'setQueue').length;
      const skipCalls = bridge.calls.filter((c) => c.method === 'skipToIndex');
      assert.equal(setQueueCountAfter, setQueueCountBefore);
      assert.equal(skipCalls.length, 1);
      assert.equal(skipCalls[0].args.index, 5);
      assert.equal(skipCalls[0].args.songId, songs[5].id);

      // Modified queue invalidates fast skip cleanly so App.tsx falls back to syncNativeQueue
      const modifiedSongs = [...songs.slice(0, 3)];
      assert.equal(audioEngine.canFastSkipNativeQueue(modifiedSongs), false);
      const fallbackSkip = await audioEngine.skipToNativeQueueIndex(modifiedSongs, 1);
      assert.equal(fallbackSkip, false);

      // Emitting timeUpdate with a newer authoritative native songId & playing state self-heals JS UI
      bridge.emit('timeUpdate', {
        currentTime: 2.5,
        duration: 200,
        songId: songs[7].id,
        index: 7,
        isPlaying: true,
      });

      assert.equal(audioEngine.isPlaying, true);
      assert.equal(playStates.at(-1), true);
      assert.equal(trackEvents.length, 1);
      assert.deepEqual(trackEvents[0], {
        songId: songs[7].id,
        index: 7,
        reason: 'sync',
      });
    } finally {
      unsubTrack();
      unsubPlay();
      (Capacitor as any).isNativePlatform = origIsNative;
      (Capacitor as any).getPlatform = origGetPlatform;
      (audioEngine as any).nativePluginOverride = null;
      (audioEngine as any).nativeListenersRegistered = false;
      (audioEngine as any).nativePlaylistActive = false;
      (audioEngine as any).currentSource = null;
      (audioEngine as any).isPlaying = false;
      (audioEngine as any).isInitialized = false;
      (audioEngine as any).audioElement = null;
      if (!hadStorage) delete g.localStorage;
      else g.localStorage = origStorage;
    }
  });

  await t.test('4. Critical WebView blur removal, lazy tab mounting, and native resume/timeUpdate sync invariants are present', () => {
    const read = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

    const indexCss = read('src/index.css');
    assert.equal(/(-webkit-)?backdrop-filter\s*:/.test(indexCss), false, 'src/index.css must not declare backdrop-filter');

    for (const chromeFile of [
      'src/components/Header.tsx',
      'src/components/Navbar.tsx',
      'src/components/MiniPlayer.tsx',
      'src/party/PartyBanner.tsx',
      'src/components/FullPlayer.tsx',
      'src/components/QueueDrawer.tsx',
      'src/components/AudioEffectsModal.tsx',
    ]) {
      const src = read(chromeFile);
      assert.equal(/backdrop-blur/.test(src), false, `${chromeFile} must not use backdrop-blur classes`);
    }

    const serviceJava = read('android/app/src/main/java/com/jtecmusic/app/audio/JtecMediaService.java');
    assert.equal(serviceJava.includes('public static MediaItem getAuthoritativeActiveMediaItem()'), true);

    const pluginJava = read('android/app/src/main/java/com/jtecmusic/app/audio/JtecAudioPlayerPlugin.java');
    assert.equal(pluginJava.includes('public void skipToIndex(final PluginCall call)'), true);
    assert.equal(pluginJava.includes('ret.put("songId", activeSongId)'), true);
    assert.equal(pluginJava.includes('change.put("reason", "resume")'), true);

    const appTsx = read('src/App.tsx');
    assert.equal(appTsx.includes('useSleepTimer('), false, 'App.tsx must not subscribe directly to 1Hz useSleepTimer');
    assert.equal(appTsx.includes('visitedTabs.has('), true);
    assert.equal(appTsx.includes('skipToNativeQueueIndex('), true);
  });
});
