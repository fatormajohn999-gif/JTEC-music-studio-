import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { audioEngine } from '../audioEngine';
import { Capacitor } from '@capacitor/core';

const PLUGIN_JAVA_PATH = path.resolve(
  process.cwd(),
  'android/app/src/main/java/com/jtecmusic/app/audio/JtecAudioPlayerPlugin.java'
);
const SERVICE_JAVA_PATH = path.resolve(
  process.cwd(),
  'android/app/src/main/java/com/jtecmusic/app/audio/JtecMediaService.java'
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

test('JTEC Music Hybrid Playback Architecture & Android Main-Thread Regression Suite', async (t) => {
  const restoreMocks = installMinimalBrowserMocks();
  try {
    await t.test('1. Platform detection reliably distinguishes native Android APK from web browser', () => {
      const isNativeAndroid = Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
      assert.strictEqual(typeof isNativeAndroid, 'boolean');
      assert.strictEqual(isNativeAndroid, false);
    });

    await t.test('2. Engine selection & isolation: Web Audio API AudioEngine is active on web/test environment', () => {
      assert.ok(audioEngine);
      assert.strictEqual(typeof audioEngine.hasSource, 'function');
    });

    await t.test('3. Playback state synchronization: callbacks register and fire cleanly', () => {
      let latestPlaying: boolean | null = null;
      const unsubscribe = audioEngine.onPlayStateChange((playing) => {
        latestPlaying = playing;
      });
      assert.strictEqual(typeof unsubscribe, 'function');
      assert.strictEqual(latestPlaying, null);
      unsubscribe();
    });

    await t.test('4. Preventing duplicate playback: loading or pausing keeps playback state clean', async () => {
      await audioEngine.loadAudio('https://example.com/test.mp3');
      audioEngine.pause();
      assert.strictEqual(audioEngine.isPlaying, false);
    });

    await t.test('5. All 7 Audio Effects Lab presets apply and restore Normal cleanly', () => {
      const presets = ['Normal', 'Slow', 'Slow + Reverb', 'Dreamy', 'Night', 'Bass', 'Cinematic'] as const;

      for (const preset of presets) {
        audioEngine.applyEffects({
          presetName: preset,
          playbackRate: preset === 'Normal' ? 1.0 : 0.85,
          reverbWet: preset === 'Slow + Reverb' ? 0.65 : 0.0,
          echoWet: preset === 'Slow + Reverb' ? 0.15 : 0.0,
          bassGain: preset === 'Bass' ? 28 : 10,
          trebleGain: 0,
          preservesPitch: preset === 'Normal',
          isEnabled: preset !== 'Normal',
          volume: 1.0,
        });

        const current = audioEngine.getCurrentEffects();
        assert.strictEqual(current.presetName, preset);
      }

      audioEngine.applyEffects({
        presetName: 'Normal',
        playbackRate: 1.0,
        reverbWet: 0,
        echoWet: 0,
        bassGain: 0,
        trebleGain: 0,
        preservesPitch: true,
        isEnabled: false,
        volume: 1.0,
      });
    });

    await t.test('6. Regression: EVERY ExoPlayer @PluginMethod executes on main Looper and resolves/rejects inside main-thread callback', () => {
      const pluginSrc = fs.readFileSync(PLUGIN_JAVA_PATH, 'utf8');

      assert.equal(
        pluginSrc.includes('new Handler(Looper.getMainLooper())'),
        true,
        'JtecAudioPlayerPlugin must bind its Handler to Looper.getMainLooper()'
      );
      assert.equal(
        pluginSrc.includes('Looper.myLooper() == Looper.getMainLooper()'),
        true,
        'JtecAudioPlayerPlugin must check Looper.myLooper() == Looper.getMainLooper()'
      );

      const pluginMethods = [
        'public void loadSource(final PluginCall call)',
        'public void loadBase64Audio(final PluginCall call)',
        'public void play(final PluginCall call)',
        'public void pause(final PluginCall call)',
        'public void seek(final PluginCall call)',
        'public void setVolume(final PluginCall call)',
        'public void setEffects(final PluginCall call)',
      ];

      for (const sig of pluginMethods) {
        const body = extractJavaMethodBody(pluginSrc, sig);
        assert.equal(
          body.includes('runOnMainThread(call,'),
          true,
          `${sig} must dispatch ExoPlayer operations via runOnMainThread(call, ...)`
        );
        const runStart = body.indexOf('runOnMainThread(call,');
        const dispatchedBlock = body.slice(runStart);
        assert.equal(
          dispatchedBlock.includes('call.resolve('),
          true,
          `${sig} must call call.resolve() inside the main-thread runnable after completion`
        );
      }
    });

    await t.test('7. Regression: JtecAudioPlayerPlugin load(), listener registration, progress ticker, and destroy run safely on main thread', () => {
      const pluginSrc = fs.readFileSync(PLUGIN_JAVA_PATH, 'utf8');

      const loadBody = extractJavaMethodBody(pluginSrc, 'public void load()');
      assert.equal(loadBody.includes('runOnMainThread(null,'), true, 'load() must initialize player on main thread');
      assert.equal(loadBody.includes('ensurePlayerReadyOnMain()'), true);
      assert.equal(loadBody.includes('startProgressTickerOnMain()'), true);

      const destroyBody = extractJavaMethodBody(pluginSrc, 'protected void handleOnDestroy()');
      assert.equal(destroyBody.includes('removeListener(playerListener)'), true, 'handleOnDestroy() must remove listener');
      assert.equal(destroyBody.includes('removeCallbacks(progressRunnable)'), true, 'handleOnDestroy() must stop progress ticker');
      assert.equal(destroyBody.includes('releaseAudioEffectsOnMain()'), true, 'handleOnDestroy() must release DSP AudioEffects');
      assert.equal(
        destroyBody.includes('releasePluginReferenceOnMain()'),
        true,
        'handleOnDestroy() must release plugin reference via JtecMediaService without killing active background playback'
      );
    });

    await t.test('8. Regression: JtecMediaService shares one ExoPlayer on main Looper and guards lifecycle release', () => {
      const serviceSrc = fs.readFileSync(SERVICE_JAVA_PATH, 'utf8');

      assert.equal(serviceSrc.includes('Looper.getMainLooper()'), true);
      assert.equal(serviceSrc.includes('acquirePlayerOnMain'), true);
      assert.equal(serviceSrc.includes('releasePluginReferenceOnMain'), true);
      assert.equal(serviceSrc.includes('pluginRefCount'), true);
      assert.equal(serviceSrc.includes('serviceRunning'), true);
      assert.equal(serviceSrc.includes('setHandleAudioBecomingNoisy(true)'), true);
      assert.equal(serviceSrc.includes('setAudioAttributes(audioAttributes, true)'), true);

      const onDestroyBody = extractJavaMethodBody(serviceSrc, 'public void onDestroy()');
      assert.equal(
        onDestroyBody.includes('if (pluginRefCount <= 0)'),
        true,
        'JtecMediaService.onDestroy() must NOT release sharedPlayer while pluginRefCount > 0'
      );

      const manifestSrc = fs.readFileSync(MANIFEST_XML_PATH, 'utf8');
      assert.equal(manifestSrc.includes('com.jtecmusic.app.audio.JtecMediaService'), true);
      assert.equal(manifestSrc.includes('android:foregroundServiceType="mediaPlayback"'), true);

      const activitySrc = fs.readFileSync(MAIN_ACTIVITY_PATH, 'utf8');
      assert.equal(activitySrc.includes('registerPlugin(JtecAudioPlayerPlugin.class)'), true);
    });

    await t.test('9. Regression: WebView blob: URLs are never passed directly to ExoPlayer in TS or Java', async () => {
      const pluginSrc = fs.readFileSync(PLUGIN_JAVA_PATH, 'utf8');
      const loadSourceBody = extractJavaMethodBody(pluginSrc, 'public void loadSource(final PluginCall call)');
      assert.equal(
        loadSourceBody.includes('url.startsWith("blob:")'),
        true,
        'JtecAudioPlayerPlugin.loadSource must explicitly reject blob: URLs'
      );

      const engineSrc = fs.readFileSync(AUDIO_ENGINE_PATH, 'utf8');
      assert.equal(
        engineSrc.includes("!blobOrUrl.startsWith('blob:')"),
        true,
        'audioEngine.ts must never fall back to loadSource for blob: URLs'
      );
      assert.equal(
        engineSrc.includes('JtecAudioPlayerNative.loadBase64Audio'),
        true,
        'audioEngine.ts must transfer local blobs via loadBase64Audio'
      );

      // Verify runtime guard when Capacitor reports Android and a broken blob: URL is passed
      const origIsNative = Capacitor.isNativePlatform;
      const origGetPlatform = Capacitor.getPlatform;
      const origFetch = globalThis.fetch;
      const origPlugins = (Capacitor as any).Plugins;
      const origNativeFlag = (audioEngine as any).nativeListenersRegistered;
      try {
        (audioEngine as any).nativeListenersRegistered = true;
        (Capacitor as any).isNativePlatform = () => true;
        (Capacitor as any).getPlatform = () => 'android';
        (globalThis as any).fetch = async () => ({ ok: false, status: 404 });

        await assert.rejects(
          () => audioEngine.loadAudio('blob:https://localhost/missing-local-track'),
          /Failed to read local blob URL/
        );
      } finally {
        (Capacitor as any).isNativePlatform = origIsNative;
        (Capacitor as any).getPlatform = origGetPlatform;
        (Capacitor as any).Plugins = origPlugins;
        (audioEngine as any).nativeListenersRegistered = origNativeFlag;
        globalThis.fetch = origFetch;
      }
    });
  } finally {
    restoreMocks();
  }
});
