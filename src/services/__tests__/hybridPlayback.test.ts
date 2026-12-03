import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Capacitor } from '@capacitor/core';
import { audioEngine, JtecAudioPlayerPluginInterface } from '../audioEngine';
import { MediaSessionManager } from '../mediaSession';
import { NotificationPermissionManager } from '../notificationPermission';
import { PartyService } from '../../party/PartyService';
import { AudioEffectsConfig, Song } from '../../types/music';

const PLUGIN_JAVA_PATH = path.resolve(
  process.cwd(),
  'android/app/src/main/java/com/jtecmusic/app/audio/JtecAudioPlayerPlugin.java'
);
const SERVICE_JAVA_PATH = path.resolve(
  process.cwd(),
  'android/app/src/main/java/com/jtecmusic/app/audio/JtecMediaService.java'
);
const DSP_JAVA_PATH = path.resolve(
  process.cwd(),
  'android/app/src/main/java/com/jtecmusic/app/audio/JtecDspAudioProcessor.java'
);
const MANIFEST_XML_PATH = path.resolve(
  process.cwd(),
  'android/app/src/main/AndroidManifest.xml'
);
const MAIN_ACTIVITY_PATH = path.resolve(
  process.cwd(),
  'android/app/src/main/java/com/jtecmusic/app/MainActivity.java'
);
const AUDIO_ENGINE_PATH = path.resolve(process.cwd(), 'src/services/audioEngine.ts');

function installMinimalBrowserMocks() {
  const g = globalThis as Record<string, any>;
  const hadAudio = 'Audio' in g;
  const origAudio = g.Audio;
  const hadStorage = 'localStorage' in g;
  const origStorage = g.localStorage;

  if (!g.Audio) {
    g.Audio = class FakeAudio {
      src = '';
      currentSrc = '';
      crossOrigin: string | null = null;
      preload = 'auto';
      defaultPlaybackRate = 1.0;
      playbackRate = 1.0;
      preservesPitch = true;
      currentTime = 0;
      duration = 120;
      paused = true;
      addEventListener() {}
      removeAttribute() {}
      load() {
        this.currentSrc = this.src;
      }
      async play() {
        this.paused = false;
      }
      pause() {
        this.paused = true;
      }
    };
  }

  if (!g.localStorage) {
    const store = new Map<string, string>();
    g.localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, String(v)),
      removeItem: (k: string) => store.delete(k),
      clear: () => store.clear(),
    };
  }

  return () => {
    if (hadAudio) g.Audio = origAudio;
    else {
      delete g.Audio;
      (audioEngine as any).audioElement = null;
      (audioEngine as any).isInitialized = false;
      (audioEngine as any).currentSource = null;
      (audioEngine as any).isPlaying = false;
    }
    if (hadStorage) g.localStorage = origStorage;
    else delete g.localStorage;
  };
}

function createFakeNativeBridge() {
  const listeners = new Map<string, Array<(data: any) => void>>();
  const cachedUris = new Map<string, string>();
  const calls: Array<{ method: string; args?: any }> = [];
  let currentQueue: any = null;
  let currentMode: any = null;
  let lastEffects: any = null;

  const plugin: JtecAudioPlayerPluginInterface = {
    async loadSource(opts) {
      calls.push({ method: 'loadSource', args: opts });
    },
    async loadBase64Audio(opts) {
      calls.push({ method: 'loadBase64Audio', args: opts });
    },
    async getCachedTrackUri({ songId }) {
      calls.push({ method: 'getCachedTrackUri', args: { songId } });
      return { uri: cachedUris.get(songId) ?? null };
    },
    async cacheTrackAudio({ songId, data }) {
      calls.push({ method: 'cacheTrackAudio', args: { songId, len: data.length } });
      const uri = `file:///data/user/0/com.jtecmusic.app/cache/jtec_audio_cache/${songId}.mp3`;
      cachedUris.set(songId, uri);
      return { uri };
    },
    async cacheTrackArtwork({ songId }) {
      calls.push({ method: 'cacheTrackArtwork', args: { songId } });
      return { uri: `file:///data/user/0/com.jtecmusic.app/cache/jtec_art_cache/${songId}.jpg` };
    },
    async setQueue(opts) {
      calls.push({ method: 'setQueue', args: opts });
      currentQueue = opts;
    },
    async updateQueueItemUri(opts) {
      calls.push({ method: 'updateQueueItemUri', args: opts });
    },
    async updateQueueItemMetadata(opts) {
      calls.push({ method: 'updateQueueItemMetadata', args: opts });
    },
    async updatePlaybackMode(opts) {
      calls.push({ method: 'updatePlaybackMode', args: opts });
      currentMode = opts;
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
      lastEffects = opts;
    },
    async refreshNotification() {
      calls.push({ method: 'refreshNotification' });
    },
    async addListener(eventName, listenerFunc) {
      const list = listeners.get(eventName) || [];
      list.push(listenerFunc);
      listeners.set(eventName, list);
      return {
        remove: async () => {
          listeners.set(
            eventName,
            (listeners.get(eventName) || []).filter((fn) => fn !== listenerFunc)
          );
        },
      };
    },
  };

  return {
    plugin,
    calls,
    get currentQueue() {
      return currentQueue;
    },
    get currentMode() {
      return currentMode;
    },
    get lastEffects() {
      return lastEffects;
    },
    emit(eventName: string, payload: any) {
      for (const fn of [...(listeners.get(eventName) || [])]) {
        fn(payload);
      }
    },
  };
}

function withNativeAndroidEngine<T>(fn: (bridge: ReturnType<typeof createFakeNativeBridge>) => Promise<T> | T): Promise<T> {
  const bridge = createFakeNativeBridge();
  const origIsNative = Capacitor.isNativePlatform;
  const origGetPlatform = Capacitor.getPlatform;
  const origOverride = (audioEngine as any).nativePluginOverride;
  const origListeners = (audioEngine as any).nativeListenersRegistered;
  const origPlaylist = (audioEngine as any).nativePlaylistActive;
  const origUriCache = new Map<string, string>((audioEngine as any).nativeTrackUriCache);
  const origSource = (audioEngine as any).currentSource;
  const origPlaying = audioEngine.isPlaying;

  return (async () => {
    try {
      (Capacitor as any).isNativePlatform = () => true;
      (Capacitor as any).getPlatform = () => 'android';
      (audioEngine as any).nativePluginOverride = bridge.plugin;
      (audioEngine as any).nativeListenersRegistered = false;
      (audioEngine as any).nativeTrackUriCache.clear();
      (audioEngine as any).initNativeListenersIfNeeded();
      return await fn(bridge);
    } finally {
      (Capacitor as any).isNativePlatform = origIsNative;
      (Capacitor as any).getPlatform = origGetPlatform;
      (audioEngine as any).nativePluginOverride = origOverride;
      (audioEngine as any).nativeListenersRegistered = origListeners;
      (audioEngine as any).nativePlaylistActive = origPlaylist;
      (audioEngine as any).nativeTrackUriCache = origUriCache;
      (audioEngine as any).currentSource = origSource;
      audioEngine.isPlaying = origPlaying;
    }
  })();
}

function extractJavaMethodBody(source: string, methodSignature: string): string {
  const startIdx = source.indexOf(methodSignature);
  assert.notEqual(startIdx, -1, `Method signature not found: ${methodSignature}`);
  const braceStart = source.indexOf('{', startIdx);
  assert.notEqual(braceStart, -1, `Opening brace not found for: ${methodSignature}`);

  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) {
        return source.slice(braceStart, i + 1);
      }
    }
  }
  throw new Error(`Closing brace not found for: ${methodSignature}`);
}

// Reference TS verifier mirroring JtecDspAudioProcessor.java filter & limiter formulas
function evaluateShelfBiquadRms(
  type: 'lowshelf' | 'highshelf',
  freqHz: number,
  gainSlider: number,
  testToneHz: number,
  sampleRate = 48000
): number {
  const dbGain = (gainSlider / 50) * 12;
  const a = Math.pow(10, dbGain / 40);
  const w0 = (2 * Math.PI * freqHz) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const q = 0.70710678;
  const alpha = sinW0 / (2 * q);
  const twoSqrtAAlpha = 2 * Math.sqrt(a) * alpha;

  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
  if (type === 'lowshelf') {
    b0 = a * (a + 1 - (a - 1) * cosW0 + twoSqrtAAlpha);
    b1 = 2 * a * (a - 1 - (a + 1) * cosW0);
    b2 = a * (a + 1 - (a - 1) * cosW0 - twoSqrtAAlpha);
    a0 = a + 1 + (a - 1) * cosW0 + twoSqrtAAlpha;
    a1 = -2 * (a - 1 + (a + 1) * cosW0);
    a2 = a + 1 + (a - 1) * cosW0 - twoSqrtAAlpha;
  } else {
    b0 = a * (a + 1 + (a - 1) * cosW0 + twoSqrtAAlpha);
    b1 = -2 * a * (a - 1 + (a + 1) * cosW0);
    b2 = a * (a + 1 + (a - 1) * cosW0 - twoSqrtAAlpha);
    a0 = a + 1 - (a - 1) * cosW0 + twoSqrtAAlpha;
    a1 = 2 * (a - 1 - (a + 1) * cosW0);
    a2 = a + 1 - (a - 1) * cosW0 - twoSqrtAAlpha;
  }

  const nb0 = b0 / a0, nb1 = b1 / a0, nb2 = b2 / a0, na1 = a1 / a0, na2 = a2 / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  const totalSamples = Math.floor(sampleRate * 0.25);
  const measureFrom = Math.floor(sampleRate * 0.15);
  let sumSq = 0;
  let count = 0;

  for (let n = 0; n < totalSamples; n++) {
    const x = 0.5 * Math.sin((2 * Math.PI * testToneHz * n) / sampleRate);
    const y = nb0 * x + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    if (n >= measureFrom) {
      sumSq += y * y;
      count++;
    }
  }
  return Math.sqrt(sumSq / Math.max(1, count));
}

function softClipLimiter(sample: number): number {
  const abs = Math.abs(sample);
  if (abs <= 0.88) return sample;
  const over = abs - 0.88;
  const limited = 0.88 + (0.119 * over) / (0.119 + over);
  return sample < 0 ? -limited : limited;
}

test('JTEC Music Hybrid Playback Architecture, Queue Sync & DSP Regression Suite', async (t) => {
  const restoreMocks = installMinimalBrowserMocks();
  const origSuiteIsNative = Capacitor.isNativePlatform;
  const origSuiteGetPlatform = Capacitor.getPlatform;
  const resetSingletons = async () => {
    await PartyService.leaveRoom(false);
    PartyService.clearErrorMessage();
    await MediaSessionManager.publishNowPlaying(null, { playing: false });
    await MediaSessionManager.clearPartyMediaSession();
  };

  try {
    await resetSingletons();

    await t.test('1. Platform detection & browser Web Audio isolation work cleanly on web', () => {
      const isNativeAndroid = Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
      assert.strictEqual(isNativeAndroid, false);
      assert.strictEqual(audioEngine.isAndroidNative(), false);
      assert.strictEqual(audioEngine.isUsingNativePlaylist(), false);
    });

    await t.test('2. Native queue synchronization maps full playlist metadata & artwork cleanly and never passes blob: URIs', async () => {
      await withNativeAndroidEngine(async (bridge) => {
        const queueSongs: Song[] = [
          {
            id: 'local_1',
            title: 'My_Track (Official Audio) 12345678',
            artist: 'Unknown Artist',
            album: '',
            duration: 195,
            hasStoredBlob: true,
            audioUrl: 'blob:https://localhost/do-not-pass-directly',
            artworkUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
            isFavorite: true,
          },
          {
            id: 'cloud_2',
            title: 'Cloud Anthem',
            artist: 'JTEC Studio',
            album: 'Singles',
            duration: 210,
            hasStoredBlob: false,
            isCloud: true,
            audioUrl: 'https://cdn.jtecmusic.app/tracks/cloud_2.mp3',
            artworkUrl: 'https://cdn.jtecmusic.app/art/cloud_2.jpg',
            isFavorite: false,
          },
          {
            id: 'local_3',
            title: 'Offline Encore',
            artist: 'Artist 3',
            album: 'Night Album',
            duration: 180,
            hasStoredBlob: true,
            artworkUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
            isFavorite: false,
          },
        ];

        const localBlob = new Blob([new Uint8Array([0x49, 0x44, 0x33, 0x03])], { type: 'audio/mpeg' });
        const cachedUri = await audioEngine.cacheLocalTrackForNative('local_1', localBlob);
        assert.ok(cachedUri && cachedUri.startsWith('file://'));

        // Calling cacheLocalTrackForNative again hits JS URI cache without re-reading Blob
        const cachedUriAgain = await audioEngine.cacheLocalTrackForNative('local_1', localBlob);
        assert.strictEqual(cachedUriAgain, cachedUri);
        assert.strictEqual(bridge.calls.filter((c) => c.method === 'cacheTrackAudio').length, 1);

        await audioEngine.syncNativeQueue(queueSongs, {
          activeSongId: 'local_1',
          activeIndex: 0,
          startPosition: 12,
          autoPlay: false,
          preservePlaying: false,
          repeatMode: 'all',
          autoplayNext: true,
          resolvedUris: { local_1: cachedUri! },
        });

        assert.strictEqual(audioEngine.isUsingNativePlaylist(), true);
        assert.ok(bridge.currentQueue);
        assert.strictEqual(bridge.currentQueue.items.length, 3);

        const [item0, item1, item2] = bridge.currentQueue.items;
        assert.strictEqual(item0.uri, cachedUri);
        assert.strictEqual(item0.title, 'My Track');
        assert.strictEqual(item0.artist, 'JTEC MUSIC');
        assert.strictEqual(item0.album, 'JTEC MUSIC');
        assert.ok(item0.artworkDataUrl?.startsWith('data:image/jpeg;base64,'));

        assert.strictEqual(item1.uri, 'https://cdn.jtecmusic.app/tracks/cloud_2.mp3');
        assert.strictEqual(item1.artworkUrl, 'https://cdn.jtecmusic.app/art/cloud_2.jpg');

        // Uncached local track passes empty string (mapped to jtec-pending:// natively) and strips SVG covers
        assert.strictEqual(item2.uri, '');
        assert.strictEqual(item2.artworkDataUrl, undefined);
        assert.strictEqual(item2.artworkUrl, undefined);

        // Rejects blob: passed to updateNativeQueueItemUri
        await assert.rejects(
          () => audioEngine.updateNativeQueueItemUri('local_3', 'blob:https://localhost/bad'),
          /WebView blob URLs cannot be passed directly to ExoPlayer/
        );
      });
    });

    await t.test('3. Auto-next, repeat/shuffle/autoplayNext sync, trackChange, queueEnded, and no duplicate ended firing', async () => {
      await withNativeAndroidEngine(async (bridge) => {
        const trackChanges: Array<{ songId: string; index: number; reason: string }> = [];
        const queueEnds: Array<{ reason?: string }> = [];
        const neededSources: string[] = [];
        let legacyEndedCount = 0;

        const u1 = audioEngine.onNativeTrackChange((e) => trackChanges.push(e));
        const u2 = audioEngine.onNativeQueueEnded((e) => queueEnds.push(e));
        const u3 = audioEngine.onNativeSourceNeeded((id) => neededSources.push(id));
        const u4 = audioEngine.onEnded(() => {
          legacyEndedCount++;
        });

        try {
          const songs: Song[] = [
            { id: 's1', title: 'One', artist: 'A', duration: 100, hasStoredBlob: false, audioUrl: 'https://x.test/1.mp3', isFavorite: false },
            { id: 's2', title: 'Two', artist: 'B', duration: 120, hasStoredBlob: false, audioUrl: 'https://x.test/2.mp3', isFavorite: false },
          ];
          await audioEngine.syncNativeQueue(songs, { activeSongId: 's1', repeatMode: 'off', autoplayNext: true });
          await audioEngine.play();

          // Native auto-next transition
          bridge.emit('trackChange', { songId: 's2', index: 1, reason: 'auto' });
          assert.deepStrictEqual(trackChanges, [{ songId: 's2', index: 1, reason: 'auto' }]);

          // Suppressed duplicate legacy ended while native playlist owns queue
          bridge.emit('ended', {});
          assert.strictEqual(legacyEndedCount, 0);

          // Native queue completion under repeatMode 'off'
          bridge.emit('queueEnded', { reason: 'completed' });
          assert.deepStrictEqual(queueEnds, [{ reason: 'completed' }]);
          assert.strictEqual(audioEngine.isPlaying, false);

          // Pending local track hydration request
          bridge.emit('trackSourceNeeded', { songId: 'local_missing_1' });
          assert.deepStrictEqual(neededSources, ['local_missing_1']);

          // Playback mode sync & non-interrupting queue reorder (shuffle / play next)
          await audioEngine.updateNativePlaybackMode('one', false);
          assert.deepStrictEqual(bridge.currentMode, { repeatMode: 'one', autoplayNext: false });

          await audioEngine.syncNativeQueue([songs[1], songs[0]], {
            activeSongId: 's2',
            preservePlaying: true,
            repeatMode: 'one',
            autoplayNext: false,
          });
          assert.strictEqual(bridge.currentQueue.preservePlaying, true);
          assert.strictEqual(bridge.currentQueue.activeSongId, 's2');
        } finally {
          u1();
          u2();
          u3();
          u4();
        }
      });
    });

    await t.test('4. Competing @jofr MediaSession OS notifications are skipped on normal native Android while Party isolation & Widget stay intact', async () => {
      await resetSingletons();
      const origIsNative = Capacitor.isNativePlatform;
      const origGetPlatform = Capacitor.getPlatform;
      const pluginJava = fs.readFileSync(PLUGIN_JAVA_PATH, 'utf8');
      const mediaSessionTs = fs.readFileSync(
        path.resolve(process.cwd(), 'src/services/mediaSession.ts'),
        'utf8'
      );

      // Verify mediaSession.ts explicitly checks isNativeAndroid() alongside partyMediaSessionActive
      assert.equal(mediaSessionTs.includes('if (partyMediaSessionActive || isNativeAndroid())'), true);
      assert.equal(mediaSessionTs.includes("await MediaSession.setPlaybackState({ playbackState: 'none' })"), true);

      try {
        (Capacitor as any).isNativePlatform = () => true;
        (Capacitor as any).getPlatform = () => 'android';

        // Should complete cleanly without trying to invoke unimplemented @jofr native MediaSessionService
        await MediaSessionManager.publishNowPlaying(
          {
            id: 'norm_1',
            title: 'Normal Native Track',
            artist: 'JTEC',
            duration: 180,
            hasStoredBlob: false,
            audioUrl: 'https://x.test/norm.mp3',
            isFavorite: false,
          },
          { playing: true, position: 10, duration: 180, playbackRate: 1.0 }
        );
        await MediaSessionManager.updatePlaybackState('paused');
        await MediaSessionManager.updatePositionState(15, 180, 1.0, true);
        assert.strictEqual(MediaSessionManager.isPartyMediaSessionActive(), false);

        // Concurrent Party publish interrupted by clearPartyMediaSession() must stay false
        const publishPromise = MediaSessionManager.publishPartyNowPlaying({
          roomCode: 'RACE01',
          track: { id: 'p_race', title: 'Party Race', artist: 'Host', duration: 120 },
          playing: true,
        });
        await MediaSessionManager.clearPartyMediaSession();
        await publishPromise;
        assert.strictEqual(MediaSessionManager.isPartyMediaSessionActive(), false);
      } finally {
        (Capacitor as any).isNativePlatform = origIsNative;
        (Capacitor as any).getPlatform = origGetPlatform;
        await resetSingletons();
      }

      // Ensure native plugin defines artwork file cache so Media3 never hits UnsupportedOperationException on data: URIs
      assert.equal(pluginJava.includes('materializeArtworkUri('), true);
      assert.equal(pluginJava.includes('writeDataImageToCache('), true);
    });

    await t.test('5. All 7 Audio Effects Lab presets + custom settings transmit cleanly on native Android and preserve speed/pitch/DSP parity', async () => {
      const EXACT_PRESETS: Array<{ name: AudioEffectsConfig['presetName']; cfg: Omit<AudioEffectsConfig, 'presetName' | 'volume'> }> = [
        { name: 'Normal', cfg: { playbackRate: 1.0, reverbWet: 0.0, echoWet: 0.0, bassGain: 0, trebleGain: 0, preservesPitch: true, isEnabled: false } },
        { name: 'Slow', cfg: { playbackRate: 0.85, reverbWet: 0.0, echoWet: 0.0, bassGain: 5, trebleGain: 0, preservesPitch: false, isEnabled: true } },
        { name: 'Slow + Reverb', cfg: { playbackRate: 0.85, reverbWet: 0.65, echoWet: 0.15, bassGain: 15, trebleGain: -8, preservesPitch: false, isEnabled: true } },
        { name: 'Dreamy', cfg: { playbackRate: 0.88, reverbWet: 0.75, echoWet: 0.25, bassGain: 8, trebleGain: 12, preservesPitch: false, isEnabled: true } },
        { name: 'Night', cfg: { playbackRate: 0.78, reverbWet: 0.70, echoWet: 0.20, bassGain: 18, trebleGain: -12, preservesPitch: false, isEnabled: true } },
        { name: 'Bass', cfg: { playbackRate: 1.0, reverbWet: 0.0, echoWet: 0.0, bassGain: 28, trebleGain: 0, preservesPitch: true, isEnabled: true } },
        { name: 'Cinematic', cfg: { playbackRate: 0.90, reverbWet: 0.70, echoWet: 0.25, bassGain: 20, trebleGain: 10, preservesPitch: false, isEnabled: true } },
      ];

      await withNativeAndroidEngine(async (bridge) => {
        for (const p of EXACT_PRESETS) {
          audioEngine.applyEffects({ presetName: p.name, ...p.cfg, volume: 0.9 });
          await Promise.resolve();
          assert.strictEqual(bridge.lastEffects.playbackRate, p.cfg.playbackRate);
          assert.strictEqual(bridge.lastEffects.preservesPitch, p.cfg.preservesPitch);
          assert.strictEqual(bridge.lastEffects.reverbWet, p.cfg.reverbWet);
          assert.strictEqual(bridge.lastEffects.echoWet, p.cfg.echoWet);
          assert.strictEqual(bridge.lastEffects.bassGain, p.cfg.bassGain);
          assert.strictEqual(bridge.lastEffects.trebleGain, p.cfg.trebleGain);
        }

        // Custom slider change updates immediately without reloading queue/track
        const loadCallsBefore = bridge.calls.filter((c) => c.method === 'setQueue' || c.method === 'loadSource').length;
        audioEngine.applyEffects({
          presetName: 'Custom',
          playbackRate: 0.92,
          reverbWet: 0.42,
          echoWet: 0.31,
          bassGain: 14,
          trebleGain: -5,
          preservesPitch: false,
          isEnabled: true,
          volume: 0.85,
        });
        await Promise.resolve();
        const loadCallsAfter = bridge.calls.filter((c) => c.method === 'setQueue' || c.method === 'loadSource').length;
        assert.strictEqual(loadCallsAfter, loadCallsBefore, 'Changing DSP effects must never restart or reload track');
        assert.strictEqual(bridge.lastEffects.echoWet, 0.31);
        assert.strictEqual(bridge.lastEffects.bassGain, 14);
        assert.strictEqual(bridge.lastEffects.trebleGain, -5);

        // Party neutral override disables effects temporarily then restores saved preset cleanly
        audioEngine.setPartyNeutralOverride(true);
        await Promise.resolve();
        assert.strictEqual(bridge.lastEffects.playbackRate, 1.0);
        assert.strictEqual(bridge.lastEffects.reverbWet, 0);
        assert.strictEqual(bridge.lastEffects.bassGain, 0);

        audioEngine.setPartyNeutralOverride(false);
        await Promise.resolve();
        assert.strictEqual(bridge.lastEffects.playbackRate, 0.92);
        assert.strictEqual(bridge.lastEffects.reverbWet, 0.42);
      });
    });

    await t.test('6. DSP biquad filter response & soft-knee anti-clipping math match Web Audio configuration', () => {
      const bassTone = 70;
      const trebleTone = 8000;

      // Bass Boost (+28 => +6.72 dB at 120 Hz lowshelf) significantly boosts 70 Hz while leaving 8 kHz ~unity
      const unityBass = evaluateShelfBiquadRms('lowshelf', 120, 0, bassTone);
      const boostedBass = evaluateShelfBiquadRms('lowshelf', 120, 28, bassTone);
      const unaffectedTreble = evaluateShelfBiquadRms('lowshelf', 120, 28, trebleTone);
      assert.ok(boostedBass / unityBass > 1.8, 'Bass shelf +28 must boost 70 Hz substantially');
      assert.ok(Math.abs(unaffectedTreble / unityBass - 1.0) < 0.05, 'Low shelf must leave 8 kHz near unity');

      // Treble Boost (+12 in Dreamy) amplifies 8 kHz; Treble Cut (-12 in Night) attenuates 8 kHz
      const unityTreble = evaluateShelfBiquadRms('highshelf', 4500, 0, trebleTone);
      const dreamyTreble = evaluateShelfBiquadRms('highshelf', 4500, 12, trebleTone);
      const nightTreble = evaluateShelfBiquadRms('highshelf', 4500, -12, trebleTone);
      assert.ok(dreamyTreble / unityTreble > 1.25, 'Dreamy treble +12 must brighten 8 kHz');
      assert.ok(nightTreble / unityTreble < 0.8, 'Night treble -12 must warm/attenuate 8 kHz');

      // Soft-knee limiter keeps extreme summed peaks strictly < 1.0 and preserves linear samples <= 0.88
      assert.strictEqual(softClipLimiter(0.5), 0.5);
      assert.strictEqual(softClipLimiter(-0.88), -0.88);
      const peakOut = softClipLimiter(3.5);
      assert.ok(peakOut > 0.95 && peakOut < 0.9999, `Limiter output (${peakOut}) must stay strictly below full scale`);
    });

    await t.test('7. Android Media3 DSP processor, ForwardingPlayer queue controls, background lifecycle, and main-thread safety invariants', () => {
      const dspSrc = fs.readFileSync(DSP_JAVA_PATH, 'utf8');
      assert.equal(dspSrc.includes('extends BaseAudioProcessor'), true);
      assert.equal(dspSrc.includes('@SuppressLint("UnsafeOptInUsageError")'), true);
      assert.equal(dspSrc.includes('BASS_FREQ_HZ = 120.0f'), true);
      assert.equal(dspSrc.includes('TREBLE_FREQ_HZ = 4500.0f'), true);
      assert.equal(dspSrc.includes('ECHO_DELAY_SECONDS = 0.32f'), true);
      assert.equal(dspSrc.includes('ECHO_FEEDBACK = 0.35f'), true);
      assert.equal(dspSrc.includes('softClipLimiter'), true);

      const serviceSrc = fs.readFileSync(SERVICE_JAVA_PATH, 'utf8');
      assert.equal(serviceSrc.includes('new DefaultRenderersFactory('), true);
      assert.equal(serviceSrc.includes('DefaultAudioSink.Builder('), true);
      assert.equal(serviceSrc.includes('.setEnableAudioTrackPlaybackParams('), true);
      assert.equal(serviceSrc.includes('setEnableAudioOutputPlaybackParameters'), false);
      assert.equal(serviceSrc.includes('.setAudioProcessors(new AudioProcessor[]{dsp})'), true);
      assert.equal(serviceSrc.includes('C.WAKE_MODE_NETWORK'), true);
      assert.equal(serviceSrc.includes('setHandleAudioBecomingNoisy(true)'), true);
      assert.equal(serviceSrc.includes('setAudioAttributes(audioAttributes, true)'), true);
      assert.equal(serviceSrc.includes('class JtecSessionPlayer extends ForwardingPlayer'), true);
      assert.equal(serviceSrc.includes('performSkipNext()'), true);
      assert.equal(serviceSrc.includes('performSkipPrevious()'), true);
      assert.equal(serviceSrc.includes('PREVIOUS_RESTART_THRESHOLD_MS = 3000L'), true);
      assert.equal(serviceSrc.includes('setSessionActivity(sessionActivity)'), true);
      assert.equal(serviceSrc.includes('MediaSession.Callback()'), true);
      assert.equal(serviceSrc.includes('DefaultMediaNotificationProvider.Builder(this)'), true);
      assert.equal(serviceSrc.includes('addSession(sharedSession)'), true);
      assert.equal(serviceSrc.includes('onTaskRemoved('), true);

      const onDestroyBody = extractJavaMethodBody(serviceSrc, 'public void onDestroy()');
      assert.equal(onDestroyBody.includes('if (pluginRefCount <= 0)'), true);
      assert.equal(onDestroyBody.includes('removeSession(sharedSession)'), true);

      const pluginSrc = fs.readFileSync(PLUGIN_JAVA_PATH, 'utf8');
      assert.equal(pluginSrc.includes('new Handler(Looper.getMainLooper())'), true);
      assert.equal(pluginSrc.includes('ContextCompat.startForegroundService(appCtx, intent)'), true);
      assert.equal(pluginSrc.includes('appCtx.startService(intent)'), true);
      assert.equal(pluginSrc.includes('getDspProcessorOnMain(getContext())'), true);
      assert.equal(pluginSrc.includes('EnvironmentalReverb'), false, 'Flaky EnvironmentalReverb must not be used');

      const pluginMethods = [
        'public void setQueue(final PluginCall call)',
        'public void updateQueueItemUri(final PluginCall call)',
        'public void updatePlaybackMode(final PluginCall call)',
        'public void next(final PluginCall call)',
        'public void previous(final PluginCall call)',
        'public void loadSource(final PluginCall call)',
        'public void loadBase64Audio(final PluginCall call)',
        'public void play(final PluginCall call)',
        'public void pause(final PluginCall call)',
        'public void seek(final PluginCall call)',
        'public void setVolume(final PluginCall call)',
        'public void setEffects(final PluginCall call)',
      ];
      for (const sig of pluginMethods) {
        const sourceToCheck = sig === 'public void loadSource(final PluginCall call)'
          ? extractJavaMethodBody(pluginSrc, 'private void applyLoadedSourceOnMain(')
          : extractJavaMethodBody(pluginSrc, sig);
        assert.equal(sourceToCheck.includes('runOnMainThread(call,'), true, `${sig} must run via runOnMainThread`);
      }

      const manifestSrc = fs.readFileSync(MANIFEST_XML_PATH, 'utf8');
      assert.equal(manifestSrc.includes('com.jtecmusic.app.audio.JtecMediaService'), true);
      assert.equal(manifestSrc.includes('androidx.media3.session.MediaButtonReceiver'), true);
      assert.equal(manifestSrc.includes('android.intent.action.MEDIA_BUTTON'), true);
      assert.equal(manifestSrc.includes('android:foregroundServiceType="mediaPlayback"'), true);
      assert.equal(manifestSrc.includes('android.permission.POST_NOTIFICATIONS'), true);
      assert.equal(manifestSrc.includes('android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK'), true);

      const activitySrc = fs.readFileSync(MAIN_ACTIVITY_PATH, 'utf8');
      assert.equal(activitySrc.includes('registerPlugin(JtecAudioPlayerPlugin.class)'), true);

      const engineSrc = fs.readFileSync(AUDIO_ENGINE_PATH, 'utf8');
      assert.equal(engineSrc.includes("!blobOrUrl.startsWith('blob:')"), true);
      assert.equal(engineSrc.includes("!artCandidate.startsWith('blob:')"), true);
    });

    await t.test('8. Native stability & Media3 notification invariants: lock-free DSP, bounded artwork, zero manual NotificationCompat overwrite', () => {
      const dspSrc = fs.readFileSync(DSP_JAVA_PATH, 'utf8');
      assert.equal(dspSrc.includes('pcmScratch'), true);
      assert.equal(dspSrc.includes('pcmByteScratch'), true);
      assert.equal(dspSrc.includes('volatile DspParams pendingParams'), true);
      assert.equal(dspSrc.includes('synchronized'), false, 'Real-time DSP processor must remain lock-free');
      assert.equal(dspSrc.includes('asShortBuffer'), false, 'Audio thread must avoid per-buffer ShortBuffer wrapper allocations');
      assert.equal(dspSrc.includes('if (allocatedSampleRate == sr'), true);

      const serviceSrc = fs.readFileSync(SERVICE_JAVA_PATH, 'utf8');
      assert.equal(serviceSrc.includes('MEDIA_CHANNEL_ID = "jtec_media_playback"'), true);
      assert.equal(serviceSrc.includes('MEDIA_NOTIFICATION_ID = 1001'), true);
      assert.equal(serviceSrc.includes('NotificationCompat'), false, 'Media3 MediaNotificationProvider must not be overwritten with NotificationCompat');
      assert.equal(serviceSrc.includes('promoteToForegroundSafely'), false, 'Manual placeholder notification must not overwrite Media3 notification');
      assert.equal(serviceSrc.includes('Notification.VISIBILITY_PUBLIC'), true);
      assert.equal(serviceSrc.includes('setSmallIcon(R.drawable.ic_widget_play)'), true);
      assert.equal(serviceSrc.includes('pendingSourceHydration'), true);

      const onStartBody = extractJavaMethodBody(serviceSrc, 'public int onStartCommand(');
      assert.equal(onStartBody.includes('onUpdateNotification(sharedSession'), true);

      const sessionPlayBody = extractJavaMethodBody(serviceSrc, 'public void play()');
      assert.equal(sessionPlayBody.includes('Player.STATE_ENDED'), true);
      assert.equal(sessionPlayBody.includes('notifyTrackSourceNeededFromService'), true);

      const onTaskBody = extractJavaMethodBody(serviceSrc, 'public void onTaskRemoved(');
      assert.equal(onTaskBody.includes('getMediaItemCount() > 0'), true);

      const skipNextBody = extractJavaMethodBody(serviceSrc, 'private void performSkipNext()');
      assert.equal(skipNextBody.includes('isPendingItem(targetItem)'), true);

      const pluginSrc = fs.readFileSync(PLUGIN_JAVA_PATH, 'utf8');
      assert.equal(pluginSrc.includes('Executors.newFixedThreadPool(2)'), true);
      assert.equal(pluginSrc.includes('writeBoundedArtworkJpeg('), true);
      assert.equal(pluginSrc.includes('writeBase64PayloadToFile('), true);
      assert.equal(pluginSrc.includes('stopProgressTickerOnMain()'), true);
      assert.equal(pluginSrc.includes('setIsPlayable(true)'), true);
      assert.equal(pluginSrc.includes('MediaMetadata.MEDIA_TYPE_MUSIC'), true);

      // Track switching must not call activePlayer.stop() and tear down active Media3 notification
      for (const sig of [
        'public void setQueue(final PluginCall call)',
        'private void applyLoadedSourceOnMain(',
        'public void loadBase64Audio(final PluginCall call)',
      ]) {
        const body = extractJavaMethodBody(pluginSrc, sig);
        assert.equal(body.includes('activePlayer.stop()'), false, `${sig} must not call activePlayer.stop()`);
      }

      // Pending track checks must precede foreground service startup in play/next/previous
      for (const sig of [
        'public void play(final PluginCall call)',
        'public void next(final PluginCall call)',
        'public void previous(final PluginCall call)',
      ]) {
        const body = extractJavaMethodBody(pluginSrc, sig);
        const pendingPos = body.indexOf('isPendingMediaItem(');
        const startSvcPos = body.indexOf('ensureMediaServiceStartedOnMain(');
        assert.ok(pendingPos !== -1 && startSvcPos !== -1 && pendingPos < startSvcPos, `${sig} must check pending before starting service`);
      }
    });

    await t.test('9. TypeScript optimizations: artwork payload deduplication, notification denial status & zero-per-tick handler re-registration', async () => {
      await withNativeAndroidEngine(async (bridge) => {
        const artA = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/';
        const artB = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/';
        const fallbackArt = 'data:image/jpeg;base64,/9j/4AAQSkZJRgFALLBACK==';
        const songs: Song[] = [
          { id: 'dedup_1', title: 'Track 1', artist: 'A', duration: 100, hasStoredBlob: false, audioUrl: 'https://x.test/1.mp3', artworkUrl: artA, isFavorite: false },
        ];

        await audioEngine.syncNativeQueue(songs, {
          activeSongId: 'dedup_1',
          fallbackArtworkDataUrl: fallbackArt,
        });
        assert.strictEqual(bridge.currentQueue.items[0].artworkDataUrl, artA);
        assert.strictEqual(bridge.currentQueue.fallbackArtworkDataUrl, fallbackArt);

        // Second sync with same song artwork & fallback omits redundant inline Base64 payloads
        await audioEngine.syncNativeQueue(songs, {
          activeSongId: 'dedup_1',
          fallbackArtworkDataUrl: fallbackArt,
        });
        assert.strictEqual(bridge.currentQueue.items[0].artworkDataUrl, undefined);
        assert.strictEqual(bridge.currentQueue.fallbackArtworkDataUrl, undefined);

        // Changing a song's cover art re-transmits the updated payload
        await audioEngine.syncNativeQueue([{ ...songs[0], artworkUrl: artB }], {
          activeSongId: 'dedup_1',
          fallbackArtworkDataUrl: fallbackArt,
        });
        assert.strictEqual(bridge.currentQueue.items[0].artworkDataUrl, artB);
        assert.strictEqual(bridge.currentQueue.fallbackArtworkDataUrl, undefined);
      });

      // Verify Android 13+ notification denial returns 'denied' cleanly and provides explanation
      const origIsNative = Capacitor.isNativePlatform;
      let currentDisplay = 'prompt';
      try {
        localStorage.removeItem('jtec_notification_permission_asked');
        (Capacitor as any).isNativePlatform = () => true;
        NotificationPermissionManager.setPluginOverrideForTesting({
          checkPermissions: async () => ({ display: currentDisplay }),
          requestPermissions: async () => ({ display: 'denied' }),
        });

        const firstResult = await NotificationPermissionManager.checkAndRequestOnFirstPlay();
        assert.strictEqual(firstResult, 'denied');

        currentDisplay = 'denied';
        const subsequentResult = await NotificationPermissionManager.checkAndRequestOnFirstPlay();
        assert.strictEqual(subsequentResult, 'denied');
        assert.ok(NotificationPermissionManager.getDeniedExplanationMessage().includes('Notifications'));
      } finally {
        localStorage.removeItem('jtec_notification_permission_asked');
        NotificationPermissionManager.setPluginOverrideForTesting(null);
        (Capacitor as any).isNativePlatform = origIsNative;
      }

      // Verify App.tsx handler effects no longer re-run on every currentTime / effects.playbackRate change
      const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
      const registerBlockStart = appSrc.indexOf('MediaSessionManager.registerActionHandlers({');
      assert.notEqual(registerBlockStart, -1);
      const registerBlockEnd = appSrc.indexOf('}, [', registerBlockStart);
      assert.notEqual(registerBlockEnd, -1);
      const registerDepsLine = appSrc.slice(registerBlockEnd, appSrc.indexOf('\n', registerBlockEnd));
      assert.equal(registerDepsLine.includes('[]'), true, 'registerActionHandlers useEffect must use [] deps');
      assert.equal(registerDepsLine.includes('currentTime'), false, 'registerActionHandlers must never re-run on currentTime ticks');

      const audioEffectStart = appSrc.indexOf('const unsubTime = audioEngine.onTimeUpdate(');
      assert.notEqual(audioEffectStart, -1);
      const audioEffectEnd = appSrc.indexOf('}, [', audioEffectStart);
      const audioDepsLine = appSrc.slice(audioEffectEnd, appSrc.indexOf('\n', audioEffectEnd));
      assert.equal(audioDepsLine.includes('effects.playbackRate'), false, 'audioEngine listeners must not teardown on playbackRate slider changes');
    });

    await t.test('10. Play-tap crash prevention: FGS bootstrap, service-before-play ordering, listener/DSP guards, and deferred permission prompt', () => {
      const serviceSrc = fs.readFileSync(SERVICE_JAVA_PATH, 'utf8');
      assert.equal(serviceSrc.includes('EXTRA_STARTED_IN_FOREGROUND'), true);
      assert.equal(serviceSrc.includes('ensureStartForegroundCalledIfNeeded(intent)'), true);
      assert.equal(serviceSrc.includes('public void onUpdateNotification('), true);
      assert.equal(serviceSrc.includes('ForegroundServiceStartNotAllowedException'), true);
      assert.equal(serviceSrc.includes('buildSafeBootstrapNotification()'), true);
      assert.equal(serviceSrc.includes('removeSession(sharedSession)'), true);
      assert.equal(serviceSrc.includes('builder.remove(COMMAND_SEEK_TO_NEXT)'), true);

      const pluginSrc = fs.readFileSync(PLUGIN_JAVA_PATH, 'utf8');
      assert.equal(pluginSrc.includes('JtecMediaService.EXTRA_STARTED_IN_FOREGROUND'), true);
      for (const sig of [
        'public void play(final PluginCall call)',
        'public void next(final PluginCall call)',
        'public void previous(final PluginCall call)',
        'public void setQueue(final PluginCall call)',
        'public void updateQueueItemUri(final PluginCall call)',
      ]) {
        const body = extractJavaMethodBody(pluginSrc, sig);
        const startSvcPos = body.indexOf('ensureMediaServiceStartedOnMain(');
        const playPos = body.indexOf('activePlayer.play()');
        assert.ok(startSvcPos !== -1 && playPos !== -1 && startSvcPos < playPos, `${sig} must start JtecMediaService before activePlayer.play()`);
      }

      const applyEffectsBody = extractJavaMethodBody(pluginSrc, 'private void applyStoredEffectsOnMain(ExoPlayer activePlayer)');
      assert.equal(applyEffectsBody.includes('throw new IllegalStateException("Native JtecDspAudioProcessor is not initialized")'), false);

      const dspSrc = fs.readFileSync(DSP_JAVA_PATH, 'utf8');
      const queueInputBody = extractJavaMethodBody(dspSrc, 'public void queueInput(ByteBuffer inputBuffer)');
      const framesGuardIdx = queueInputBody.indexOf('if (frames <= 0)');
      assert.notEqual(framesGuardIdx, -1);
      const framesGuardBlock = queueInputBody.slice(framesGuardIdx, framesGuardIdx + 160);
      assert.equal(framesGuardBlock.includes('replaceOutputBuffer(remaining)'), true, 'Partial trailing frames must drain via replaceOutputBuffer');

      const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
      const playSongStart = appSrc.indexOf('const playSong = async');
      const handleToggleStart = appSrc.indexOf('const handleTogglePlay = async');
      assert.ok(playSongStart !== -1 && handleToggleStart !== -1);
      const playSongSlice = appSrc.slice(playSongStart, handleToggleStart);
      const nativePlayPos = playSongSlice.indexOf('await audioEngine.play()');
      const permPos = playSongSlice.indexOf('checkNotificationPermissionOnPlay()');
      assert.ok(nativePlayPos !== -1 && permPos > nativePlayPos, 'playSong must trigger audioEngine.play() before checkNotificationPermissionOnPlay()');
    });

    await t.test('11. ServiceCallback decoupling (no missing notifySkipFromServiceOnMain), windowed auto-next, and repeat/autoplay end-of-track handling', () => {
      const serviceSrc = fs.readFileSync(SERVICE_JAVA_PATH, 'utf8');
      const pluginSrc = fs.readFileSync(PLUGIN_JAVA_PATH, 'utf8');

      // Ensure removed broken static callback is gone and ServiceCallback interface is implemented cleanly
      assert.equal(serviceSrc.includes('notifySkipFromServiceOnMain'), false, 'JtecMediaService must not call missing static notifySkipFromServiceOnMain');
      assert.equal(pluginSrc.includes('notifySkipFromServiceOnMain'), false);
      assert.equal(serviceSrc.includes('public interface ServiceCallback'), true);
      assert.equal(serviceSrc.includes('void onTrackChangedFromService('), true);
      assert.equal(serviceSrc.includes('void onTrackSourceNeededFromService('), true);
      assert.equal(serviceSrc.includes('void onQueueEndedFromService('), true);
      assert.equal(serviceSrc.includes('public static void setServiceCallback('), true);
      assert.equal(pluginSrc.includes('JtecMediaService.setServiceCallback(serviceCallback)'), true);

      // Authoritative managedQueue + windowed loading avoids pre-buffering jtec-pending:// into ExoPlayer while another track plays
      assert.equal(serviceSrc.includes('computeContiguousResolvedEnd('), true);
      assert.equal(serviceSrc.includes('allItemsResolved()'), true);
      assert.equal(serviceSrc.includes('loadQueueWindowAtIndexOnMain('), true);
      assert.equal(serviceSrc.includes('skipToQueueIndexOnMain('), true);
      assert.equal(serviceSrc.includes('handlingEndOfTrack'), true, 'Re-entrant STATE_ENDED guard must prevent double skips');

      const endedHandlerBody = extractJavaMethodBody(serviceSrc, 'private static void handlePlaybackEndedOnMain(');
      assert.equal(endedHandlerBody.includes('configuredAutoplayNext'), true);
      assert.equal(endedHandlerBody.includes('Player.REPEAT_MODE_ALL'), true);
      assert.equal(endedHandlerBody.includes('skipToQueueIndexOnMain(activePlayer, nextQueueIdx, 0L, true, "auto")'), true);
      assert.equal(endedHandlerBody.includes('activePlayer.setPlayWhenReady(false)'), true);
      assert.equal(endedHandlerBody.includes('configuredAutoplayNext ? "completed" : "autoplay_off"'), true);

      // Disk cache fallback & native launcher artwork fallback
      assert.equal(pluginSrc.includes('findCachedAudioFile(ctx, songId)'), true);
      assert.equal(pluginSrc.includes('ensureNativeFallbackArtUri('), true);
    });

    await t.test('12. Android 13+ notification refresh on grant & trackSourceNeeded autoPlay flag propagation', async () => {
      await withNativeAndroidEngine(async (bridge) => {
        const neededEvents: Array<{ songId: string; autoPlay?: boolean }> = [];
        const unsub = audioEngine.onNativeSourceNeeded((songId, autoPlay) => {
          neededEvents.push({ songId, autoPlay });
        });

        try {
          bridge.emit('trackSourceNeeded', { songId: 'song_precache', autoPlay: false });
          bridge.emit('trackSourceNeeded', { songId: 'song_autonext', autoPlay: true });

          assert.deepStrictEqual(neededEvents, [
            { songId: 'song_precache', autoPlay: false },
            { songId: 'song_autonext', autoPlay: true },
          ]);

          await audioEngine.refreshNativeNotification();
          assert.strictEqual(bridge.calls.filter((c) => c.method === 'refreshNotification').length, 1);
        } finally {
          unsub();
        }
      });

      const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
      const sourceNeededStart = appSrc.indexOf('audioEngine.onNativeSourceNeeded(');
      assert.notEqual(sourceNeededStart, -1);
      const sourceNeededSlice = appSrc.slice(sourceNeededStart, sourceNeededStart + 900);
      assert.equal(sourceNeededSlice.includes('updateNativeQueueItemUri(songId, uri, shouldAutoPlay)'), true);
      assert.equal(appSrc.includes('audioEngine.refreshNativeNotification()'), true);

      const settingsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/screens/SettingsScreen.tsx'), 'utf8');
      assert.equal(settingsSrc.includes('audioEngine.refreshNativeNotification()'), true);
    });

    await t.test('13. Root-cause Media3 1.3.1 notification delivery, ForwardingPlayer commands, deduplicated auto-next & manifest MediaButtonReceiver isolation', () => {
      const serviceSrc = fs.readFileSync(SERVICE_JAVA_PATH, 'utf8');
      const pluginSrc = fs.readFileSync(PLUGIN_JAVA_PATH, 'utf8');
      const manifestSrc = fs.readFileSync(MANIFEST_XML_PATH, 'utf8');
      const mediaSessionSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/services/mediaSession.ts'), 'utf8');

      // 1. Media3 1.3.1 API compatibility (must NOT reference 1.4+/1.7+ APIs or compile-time support MediaSessionCompat.Token)
      assert.equal(serviceSrc.includes('.getPlatformToken('), false, 'Media3 1.3.1 must not directly invoke 1.4+ getPlatformToken()');
      assert.equal(serviceSrc.includes('.getSessionCompatToken('), false, 'App compileClasspath omits MediaSessionCompat.Token; do not invoke getSessionCompatToken() directly');
      assert.equal(serviceSrc.includes('MediaSessionCompat.Token'), false, 'JtecMediaService must have zero compile-time references to MediaSessionCompat.Token');
      assert.equal(serviceSrc.includes('SHOW_NOTIFICATION_FOR_IDLE_PLAYER_ALWAYS'), false, 'Media3 1.3.1 does not define SHOW_NOTIFICATION_FOR_IDLE_PLAYER_ALWAYS');
      assert.equal(serviceSrc.includes('setShowNotificationForIdlePlayer'), false);
      assert.equal(
        serviceSrc.includes('if (realState == Player.STATE_IDLE && isPendingHydrationActive())'),
        true,
        'JtecSessionPlayer must expose STATE_BUFFERING during pending track hydration so Media3 1.3.1 notification stays active'
      );
      assert.equal(
        serviceSrc.includes('listener.onAvailableCommandsChanged(JtecSessionPlayer.this.getAvailableCommands())'),
        true,
        'JtecSessionPlayer must wrap Player.Listener so MediaSession & DefaultMediaNotificationProvider always receive Prev/Next commands'
      );
      assert.equal(serviceSrc.includes('dispatchAvailableCommandsChanged()'), true);

      // 2. Real DefaultMediaNotificationProvider diagnostics, bounded retries & non-bare bootstrap fallback
      assert.equal(serviceSrc.includes('[MediaNotification] DefaultMediaNotificationProvider.createNotification SUCCESS'), true);
      assert.equal(serviceSrc.includes('NOTIFICATION_RETRY_DELAYS_MS'), true);
      const bootstrapBody = extractJavaMethodBody(serviceSrc, 'private Notification buildSafeBootstrapNotification()');
      assert.equal(bootstrapBody.includes('ACTION_BOOTSTRAP_PREVIOUS'), true);
      assert.equal(bootstrapBody.includes('ACTION_BOOTSTRAP_PLAY_PAUSE'), true);
      assert.equal(bootstrapBody.includes('ACTION_BOOTSTRAP_NEXT'), true);
      assert.equal(bootstrapBody.includes('resolvePlatformSessionTokenCompat(sharedSession)'), true);
      assert.equal(bootstrapBody.includes('setShowActionsInCompactView(0, 1, 2)'), true);
      const tokenCompatBody = extractJavaMethodBody(serviceSrc, 'private android.media.session.MediaSession.Token resolvePlatformSessionTokenCompat(');
      assert.equal(tokenCompatBody.includes('MediaSession.class.getMethod("getPlatformToken")'), true);
      assert.equal(tokenCompatBody.includes('MediaSession.class.getMethod("getSessionCompatToken")'), true);
      assert.equal(tokenCompatBody.includes('compatToken.getClass().getMethod("getToken")'), true);

      // 3. Deduplicated pending trackSourceNeeded & auto-next trace invariants
      assert.equal(serviceSrc.includes('suppressPendingRequestForSongId'), true);
      const loadWindowBody = extractJavaMethodBody(serviceSrc, 'private static void loadQueueWindowAtIndexOnMain(');
      assert.equal(loadWindowBody.includes('suppressPendingRequestForSongId = targetItem.mediaId'), true);
      const endedBody = extractJavaMethodBody(serviceSrc, 'private static void handlePlaybackEndedOnMain(');
      assert.equal(endedBody.includes('[AutoNextTrace] handlePlaybackEndedOnMain'), true);
      assert.equal(endedBody.includes('configuredRepeatMode == Player.REPEAT_MODE_ONE'), true);
      assert.equal(pluginSrc.includes('[AutoNextTrace] updateQueueItemUri'), true);

      // 4. Competing @jofr legacy MediaButtonReceiver removed from merged APK manifest & @jofr action handlers scoped out of normal Android
      assert.equal(manifestSrc.includes('xmlns:tools="http://schemas.android.com/tools"'), true);
      assert.equal(manifestSrc.includes('android:name="androidx.media.session.MediaButtonReceiver"'), true);
      assert.equal(manifestSrc.includes('tools:node="remove"'), true);
      assert.equal(mediaSessionSrc.includes('if (!isNativeAndroid()) {\n      await ensurePluginActionHandlersRegistered();'), true);
    });

    await t.test('14. Authoritative notification metadata, artwork updates, and anti-stale notification guards', async () => {
      await withNativeAndroidEngine(async (bridge) => {
        const songA: Song = {
          id: 'song_a',
          title: 'Track A Clean',
          artist: 'Artist A',
          album: 'Album A',
          artworkUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2w==',
          duration: 180,
          dateAdded: 1,
          isCloud: true,
          audioUrl: 'https://cdn.example.com/audio/a.mp3',
        };
        const songB: Song = {
          id: 'song_b',
          title: 'Track B Clean',
          artist: 'Artist B',
          album: 'Album B',
          artworkUrl: 'https://cdn.example.com/covers/b.jpg',
          duration: 200,
          dateAdded: 2,
          isCloud: true,
          audioUrl: 'https://cdn.example.com/audio/b.mp3',
        };

        await audioEngine.syncNativeQueue([songA, songB], { activeSongId: 'song_a', autoPlay: true });
        await audioEngine.updateNativeQueueItemMetadata({ ...songA, artworkUrl: undefined, coverUrl: undefined }, true);
        await audioEngine.ensureNativeTrackArtworkSynced({ ...songB, artworkUrl: 'data:image/png;base64,iVBORw0KGgo=' });

        const metaCalls = bridge.calls.filter((c) => c.method === 'updateQueueItemMetadata');
        assert.equal(metaCalls.length, 2);
        assert.equal(metaCalls[0].args.songId, 'song_a');
        assert.equal(metaCalls[0].args.clearArtwork, true);
        assert.equal(metaCalls[1].args.songId, 'song_b');
        assert.equal(metaCalls[1].args.artworkDataUrl, 'data:image/png;base64,iVBORw0KGgo=');
      });

      const serviceSrc = fs.readFileSync(SERVICE_JAVA_PATH, 'utf8');
      const pluginSrc = fs.readFileSync(PLUGIN_JAVA_PATH, 'utf8');

      // 1. Track A -> Track B & auto-next always expose authoritative managedQueue metadata instead of embedded audio ID3 tags
      const authMetaBody = extractJavaMethodBody(serviceSrc, 'private static MediaItem getAuthoritativeCurrentMediaItem()');
      assert.equal(authMetaBody.includes('managedQueue'), true);
      assert.equal(serviceSrc.includes('public MediaItem getCurrentMediaItem()'), true);
      assert.equal(serviceSrc.includes('public MediaMetadata getMediaMetadata()'), true);
      assert.equal(serviceSrc.includes('public MediaMetadata getPlaylistMetadata()'), true);
      assert.equal(serviceSrc.includes('dispatchMediaMetadataChanged()'), true);

      // Dynamic Proxy Listener forwards authoritative metadata & implements equals/hashCode for Media3 ListenerSet
      const addListenerBody = extractJavaMethodBody(serviceSrc, 'public void addListener(@NonNull final Listener listener)');
      assert.equal(addListenerBody.includes('"equals".equals(name)'), true);
      assert.equal(addListenerBody.includes('"hashCode".equals(name)'), true);
      assert.equal(addListenerBody.includes('"onMediaMetadataChanged".equals(name)'), true);
      assert.equal(addListenerBody.includes('"onMediaItemTransition".equals(name)'), true);
      assert.equal(addListenerBody.includes('getAuthoritativeCurrentMediaItem()'), true);

      // 2. Notification Pause actually cancels pending autoplay & pauses ExoPlayer; Notification Play clears pending hydration & resumes
      const sessionPauseBody = extractJavaMethodBody(serviceSrc, 'public void pause()');
      assert.equal(sessionPauseBody.includes('cancelPendingAutoPlayOnMain()'), true);
      assert.equal(sessionPauseBody.includes('super.pause()'), true);
      const cancelPendingBody = extractJavaMethodBody(serviceSrc, 'public static void cancelPendingAutoPlayOnMain()');
      assert.equal(cancelPendingBody.includes('waitingPendingAutoPlay = false'), true);
      assert.equal(cancelPendingBody.includes('pendingSourceHydration = false'), true);
      const sessionPlayBody = extractJavaMethodBody(serviceSrc, 'public void play()');
      assert.equal(sessionPlayBody.includes('pendingSourceHydration = false'), true);
      assert.equal(sessionPlayBody.includes('super.play()'), true);

      // 3. Notification Next, Previous, and automatic next-track synchronize managedQueue + metadata + artwork prewarm
      assert.equal(serviceSrc.includes('prewarmQueueWindowArtworkOnMain('), true);
      const skipBody = extractJavaMethodBody(serviceSrc, 'public static void skipToQueueIndexOnMain(');
      assert.equal(skipBody.includes('dispatchMediaMetadataChanged()'), true);
      assert.equal(skipBody.includes('prewarmQueueWindowArtworkOnMain(safeIdx)'), true);

      // 4. Repeated track changes drop stale async notification updates & coalesce main-thread posts
      assert.equal(serviceSrc.includes('NOTIFICATION_GENERATION'), true);
      assert.equal(serviceSrc.includes('isNotificationContextCurrent(capturedGen, capturedSongId, capturedArtUri)'), true);
      assert.equal(serviceSrc.includes('COALESCED_NOTIFICATION_RUNNABLE'), true);
      assert.equal(serviceSrc.includes('ARTWORK_LRU_CACHE'), true);
      assert.equal(serviceSrc.includes('attachLargeIconIfSupported('), true);

      // 5. Remote cloud cover download caches offline art and updates live metadata without touching active audio stream
      assert.equal(pluginSrc.includes('cacheRemoteArtworkAsync('), true);
      assert.equal(pluginSrc.includes('public void updateQueueItemMetadata(final PluginCall call)'), true);
      assert.equal(serviceSrc.includes('public static void updateManagedQueueItemMetadataOnMain('), true);
    });

    await t.test('15. Progress ticker isolation (no root App.tsx state churn, background tick pause, O(N) disk scan eliminated)', () => {
      const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
      const fullPlayerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/FullPlayer.tsx'), 'utf8');
      const pluginSrc = fs.readFileSync(PLUGIN_JAVA_PATH, 'utf8');

      // App.tsx must not hold React state for currentTime/duration ticks or pass ticking props into FullPlayer
      assert.equal(appSrc.includes('setCurrentTime('), false, 'App.tsx must not call setCurrentTime on playback ticks');
      assert.equal(appSrc.includes('setDuration('), false, 'App.tsx must not call setDuration on playback ticks');
      assert.equal(appSrc.includes('currentTime={currentTime}'), false);
      assert.equal(appSrc.includes('duration={duration}'), false);

      // FullPlayer isolates live progress subscription inside memoized FullPlayerProgressSection gated by isOpen
      assert.equal(fullPlayerSrc.includes('const FullPlayerProgressSection'), true);
      assert.equal(fullPlayerSrc.includes('React.memo'), true);
      const progressSectionIdx = fullPlayerSrc.indexOf('const FullPlayerProgressSection');
      const progressSlice = fullPlayerSrc.slice(progressSectionIdx, progressSectionIdx + 1600);
      assert.equal(progressSlice.includes('if (!isOpen) return;'), true);
      assert.equal(progressSlice.includes('audioEngine.onTimeUpdate('), true);

      // Native plugin pauses 500ms handler loop while backgrounded and pre-indexes audio cache before setQueue loop
      assert.equal(pluginSrc.includes('protected void handleOnPause()'), true);
      assert.equal(pluginSrc.includes('protected void handleOnResume()'), true);
      assert.equal(pluginSrc.includes('appInBackground = true'), true);
      assert.equal(pluginSrc.includes('stopProgressTickerOnMain()'), true);
      assert.equal(pluginSrc.includes('buildCachedAudioFileMap(ctx)'), true);
    });
  } finally {
    (Capacitor as any).isNativePlatform = origSuiteIsNative;
    (Capacitor as any).getPlatform = origSuiteGetPlatform;
    await resetSingletons();
    restoreMocks();
  }
});
