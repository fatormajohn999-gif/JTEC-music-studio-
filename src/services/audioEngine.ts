import { AudioEffectsConfig, AudioBands, Song, RepeatMode } from '../types/music';
import { PersistentSettingsService } from './persistentSettings';
import { AppLogger } from './appLogger';
import { Capacitor, registerPlugin, PluginListenerHandle } from '@capacitor/core';
import { cleanDisplayTitle, cleanDisplayArtist, cleanDisplayAlbum } from './trackMetadata';

export interface NativeQueueItemPayload {
  songId: string;
  uri: string;
  title: string;
  artist: string;
  album: string;
  artworkUrl?: string;
  artworkDataUrl?: string;
  clearArtwork?: boolean;
  duration?: number;
}

export interface NativeQueueTrackEvent {
  songId: string;
  index: number;
  reason: string;
}

export interface NativeQueueEndedEvent {
  reason?: string;
}

export interface JtecAudioPlayerPluginInterface {
  loadSource(options: {
    url: string;
    songId?: string;
    title?: string;
    artist?: string;
    album?: string;
    artworkUrl?: string;
  }): Promise<void>;
  loadBase64Audio(options: {
    data: string;
    songId?: string;
    title?: string;
    artist?: string;
    album?: string;
    artworkUrl?: string;
  }): Promise<void>;
  getCachedTrackUri(options: { songId: string }): Promise<{ uri: string | null }>;
  cacheTrackAudio(options: { songId: string; data: string }): Promise<{ uri: string }>;
  cacheTrackArtwork(options: { songId: string; dataUrl: string }): Promise<{ uri: string }>;
  setQueue(options: {
    items: NativeQueueItemPayload[];
    activeSongId?: string;
    activeIndex?: number;
    startPosition?: number;
    autoPlay?: boolean;
    preservePlaying?: boolean;
    repeatMode?: RepeatMode;
    autoplayNext?: boolean;
    fallbackArtworkDataUrl?: string;
  }): Promise<void>;
  updateQueueItemUri(options: { songId: string; uri: string; autoPlay?: boolean }): Promise<void>;
  updateQueueItemMetadata?(options: {
    songId: string;
    title?: string;
    artist?: string;
    album?: string;
    artworkUrl?: string;
    artworkDataUrl?: string;
    clearArtwork?: boolean;
  }): Promise<void>;
  updatePlaybackMode(options: { repeatMode?: RepeatMode; autoplayNext?: boolean }): Promise<void>;
  skipToIndex?(options: {
    index: number;
    songId?: string;
    startPosition?: number;
    autoPlay?: boolean;
    repeatMode?: RepeatMode;
    autoplayNext?: boolean;
  }): Promise<void>;
  next(): Promise<void>;
  previous(): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(options: { time: number }): Promise<void>;
  setVolume(options: { volume: number }): Promise<void>;
  setEffects(options: {
    playbackRate: number;
    preservesPitch: boolean;
    reverbWet?: number;
    echoWet?: number;
    bassGain?: number;
    trebleGain?: number;
  }): Promise<void>;
  refreshNotification?(): Promise<void>;
  addListener(eventName: string, listenerFunc: (data: any) => void): Promise<PluginListenerHandle>;
}

const JtecAudioPlayerNative = registerPlugin<JtecAudioPlayerPluginInterface>('JtecAudioPlayer');

async function readAudioBlobAsDataUrl(blob: Blob): Promise<string> {
  if (typeof FileReader !== 'undefined') {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error || new Error('Failed to read audio blob'));
      reader.readAsDataURL(blob);
    });
  }
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const chunks: string[] = [];
  const CHUNK_SIZE = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length));
    chunks.push(String.fromCharCode.apply(null, slice as unknown as number[]));
  }
  const mime = blob.type || 'audio/mpeg';
  return `data:${mime};base64,${btoa(chunks.join(''))}`;
}

class AudioEngine {
  private audioCtx: AudioContext | null = null;
  private audioElement: HTMLAudioElement | null = null;
  private sourceNode: MediaElementAudioSourceNode | null = null;

  // Audio Nodes Graph
  private inputGain: GainNode | null = null;
  private bassFilter: BiquadFilterNode | null = null;
  private trebleFilter: BiquadFilterNode | null = null;
  private dryGain: GainNode | null = null;

  // Reverb Chain
  private reverbInputGain: GainNode | null = null;
  private convolver: ConvolverNode | null = null;
  private reverbWetGain: GainNode | null = null;

  // Echo Chain
  private echoInputGain: GainNode | null = null;
  private delayNode: DelayNode | null = null;
  private delayFeedback: GainNode | null = null;
  private echoWetGain: GainNode | null = null;

  // Master & Visualization Nodes
  private masterGain: GainNode | null = null;
  private analyserNode: AnalyserNode | null = null;

  // Visualizer data buffers
  private timeDataBuffer: Uint8Array | null = null;
  private freqDataBuffer: Uint8Array | null = null;

  private isInitialized = false;
  private currentObjectUrl: string | null = null;
  private currentSource: string | Blob | null = null;
  private hasRetriedWithoutCors = false;
  private currentEffectsConfig: AudioEffectsConfig = PersistentSettingsService.getAudioEffectsSync();
  private isPartyModeActive = false;
  private partyDriftSpeed = 1.0;

  // Track playback state
  public isPlaying = false;
  public currentTime = 0;
  public duration = 0;

  // Listeners
  private timeUpdateCallbacks: Set<(current: number, duration: number) => void> = new Set();
  private playStateCallbacks: Set<(isPlaying: boolean) => void> = new Set();
  private endedCallbacks: Set<() => void> = new Set();
  private errorCallbacks: Set<(error: string) => void> = new Set();
  private nativeTrackChangeCallbacks: Set<(event: NativeQueueTrackEvent) => void> = new Set();
  private nativeQueueEndedCallbacks: Set<(event: NativeQueueEndedEvent) => void> = new Set();
  private nativeSourceNeededCallbacks: Set<(songId: string, autoPlay?: boolean) => void> = new Set();

  private nativeListenersRegistered = false;
  private nativePlaylistActive = false;
  private nativeTrackUriCache = new Map<string, string>();
  private inFlightTrackCache = new Map<string, Promise<string | null>>();
  private nativeSentArtCache = new WeakMap<
    JtecAudioPlayerPluginInterface,
    { fallbackSig: string; artSigs: Map<string, string> }
  >();
  private nativeQueueStateCache = new WeakMap<
    JtecAudioPlayerPluginInterface,
    { songIds: string[] }
  >();
  private nativePluginOverride: JtecAudioPlayerPluginInterface | null = null;

  constructor() {
    this.initNativeListenersIfNeeded();
  }

  private getNativePlugin(): JtecAudioPlayerPluginInterface {
    return this.nativePluginOverride || JtecAudioPlayerNative;
  }

  private reportNativeWarning(action: string, err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.toLowerCase().includes('not implemented on web')) {
      return;
    }
    console.warn(`[AudioEngine] Native ${action} warning:`, msg);
    AppLogger.warning('AudioEngine', `native_${action}_failed`, msg);
  }

  private initNativeListenersIfNeeded() {
    if (this.nativeListenersRegistered) return;
    if (typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
      try {
        const plugin = this.getNativePlugin();

        plugin.addListener('timeUpdate', (data: {
          currentTime?: number;
          duration?: number;
          songId?: string;
          index?: number;
          isPlaying?: boolean;
        }) => {
          if (typeof data.currentTime === 'number') this.currentTime = data.currentTime;
          if (typeof data.duration === 'number') this.duration = data.duration;
          if (typeof data.isPlaying === 'boolean' && data.isPlaying !== this.isPlaying) {
            this.isPlaying = data.isPlaying;
            this.playStateCallbacks.forEach((cb) => cb(this.isPlaying));
          }
          if (
            this.nativePlaylistActive &&
            typeof data.songId === 'string' &&
            data.songId.length > 0 &&
            data.songId !== this.currentSource
          ) {
            this.currentSource = data.songId;
            const event: NativeQueueTrackEvent = {
              songId: data.songId,
              index: typeof data.index === 'number' ? data.index : -1,
              reason: 'sync',
            };
            this.nativeTrackChangeCallbacks.forEach((cb) => cb(event));
          }
          this.timeUpdateCallbacks.forEach((cb) => cb(this.currentTime, this.duration));
        }).catch((e) => this.reportNativeWarning('listener_timeUpdate', e));

        plugin.addListener('playStateChange', (data: { isPlaying?: boolean }) => {
          if (typeof data.isPlaying === 'boolean') {
            this.isPlaying = data.isPlaying;
            this.playStateCallbacks.forEach((cb) => cb(this.isPlaying));
          }
        }).catch((e) => this.reportNativeWarning('listener_playStateChange', e));

        plugin.addListener('trackChange', (data: { songId?: string; index?: number; reason?: string }) => {
          if (typeof data?.songId === 'string' && data.songId.length > 0) {
            this.currentSource = data.songId;
            const event: NativeQueueTrackEvent = {
              songId: data.songId,
              index: typeof data.index === 'number' ? data.index : -1,
              reason: typeof data.reason === 'string' ? data.reason : 'auto',
            };
            this.nativeTrackChangeCallbacks.forEach((cb) => cb(event));
          }
        }).catch((e) => this.reportNativeWarning('listener_trackChange', e));

        plugin.addListener('queueEnded', (data: { reason?: string }) => {
          this.isPlaying = false;
          this.playStateCallbacks.forEach((cb) => cb(false));
          const event: NativeQueueEndedEvent = {
            reason: typeof data?.reason === 'string' ? data.reason : 'completed',
          };
          this.nativeQueueEndedCallbacks.forEach((cb) => cb(event));
        }).catch((e) => this.reportNativeWarning('listener_queueEnded', e));

        plugin.addListener('trackSourceNeeded', (data: { songId?: string; autoPlay?: boolean }) => {
          if (typeof data?.songId === 'string' && data.songId.length > 0) {
            const shouldAutoPlay = typeof data.autoPlay === 'boolean' ? data.autoPlay : undefined;
            this.nativeSourceNeededCallbacks.forEach((cb) => cb(data.songId!, shouldAutoPlay));
          }
        }).catch((e) => this.reportNativeWarning('listener_trackSourceNeeded', e));

        plugin.addListener('ended', () => {
          if (this.nativePlaylistActive) {
            return;
          }
          this.isPlaying = false;
          this.playStateCallbacks.forEach((cb) => cb(false));
          this.endedCallbacks.forEach((cb) => cb());
        }).catch((e) => this.reportNativeWarning('listener_ended', e));

        plugin.addListener('error', (data: { message?: string }) => {
          this.isPlaying = false;
          this.playStateCallbacks.forEach((cb) => cb(false));
          const err = data.message || "JTEC MUSIC couldn't play this track on native Android.";
          this.errorCallbacks.forEach((cb) => cb(err));
        }).catch((e) => this.reportNativeWarning('listener_error', e));

        this.nativeListenersRegistered = true;
      } catch (e) {
        console.warn('Failed to initialize native Android audio plugin listeners:', e);
      }
    }
  }

  private isNativeAndroid(): boolean {
    return typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  }

  public isAndroidNative(): boolean {
    return this.isNativeAndroid();
  }

  public isUsingNativePlaylist(): boolean {
    return this.isNativeAndroid() && this.nativePlaylistActive;
  }

  public hasSource(): boolean {
    if (this.isNativeAndroid()) {
      return Boolean(this.currentSource);
    }
    if (!this.audioElement) return false;
    const src = this.audioElement.currentSrc || this.audioElement.src;
    const locHref = typeof window !== 'undefined' && window.location ? window.location.href : '';
    return Boolean(
      src &&
      src !== locHref &&
      src !== 'about:blank' &&
      !src.endsWith('/') &&
      !src.endsWith('#')
    );
  }

  public enforcePlaybackRateAndPitch = () => {
    if (this.isNativeAndroid()) {
      const speed = Math.max(0.5, Math.min(1.5, this.isPartyModeActive ? this.partyDriftSpeed : (this.currentEffectsConfig.playbackRate || 1.0)));
      const isSlowAesthetic =
        this.currentEffectsConfig.presetName === 'Slow + Reverb' ||
        this.currentEffectsConfig.presetName === 'Slow' ||
        this.currentEffectsConfig.presetName === 'Dreamy' ||
        this.currentEffectsConfig.presetName === 'Night' ||
        this.currentEffectsConfig.presetName === 'Cinematic' ||
        (speed < 0.98 && this.currentEffectsConfig.presetName !== 'Normal');
      const preservesPitch = typeof this.currentEffectsConfig.preservesPitch === 'boolean'
        ? this.currentEffectsConfig.preservesPitch
        : !isSlowAesthetic;

      this.getNativePlugin().setEffects({
        playbackRate: speed,
        preservesPitch: this.isPartyModeActive ? true : preservesPitch,
        reverbWet: this.currentEffectsConfig.reverbWet || 0,
        echoWet: this.currentEffectsConfig.echoWet || 0,
        bassGain: this.currentEffectsConfig.bassGain || 0,
        trebleGain: this.currentEffectsConfig.trebleGain || 0,
      }).catch((e) => this.reportNativeWarning('setEffects', e));
      return;
    }

    if (!this.audioElement) return;

    if (this.isPartyModeActive) {
      this.audioElement.defaultPlaybackRate = 1.0;
      this.audioElement.playbackRate = this.partyDriftSpeed;
      try {
        (this.audioElement as unknown as { preservesPitch?: boolean }).preservesPitch = true;
        (this.audioElement as unknown as { mozPreservesPitch?: boolean }).mozPreservesPitch = true;
        (this.audioElement as unknown as { webkitPreservesPitch?: boolean }).webkitPreservesPitch = true;
      } catch {}
      return;
    }

    const speed = Math.max(0.5, Math.min(1.5, this.currentEffectsConfig.playbackRate || 1.0));
    this.audioElement.defaultPlaybackRate = speed;
    this.audioElement.playbackRate = speed;

    const isSlowAesthetic =
      this.currentEffectsConfig.presetName === 'Slow + Reverb' ||
      this.currentEffectsConfig.presetName === 'Slow' ||
      this.currentEffectsConfig.presetName === 'Dreamy' ||
      this.currentEffectsConfig.presetName === 'Night' ||
      this.currentEffectsConfig.presetName === 'Cinematic' ||
      (speed < 0.98 && this.currentEffectsConfig.presetName !== 'Normal');

    const preservesPitch = typeof this.currentEffectsConfig.preservesPitch === 'boolean'
      ? this.currentEffectsConfig.preservesPitch
      : !isSlowAesthetic;

    try {
      (this.audioElement as unknown as { preservesPitch?: boolean }).preservesPitch = preservesPitch;
      (this.audioElement as unknown as { mozPreservesPitch?: boolean }).mozPreservesPitch = preservesPitch;
      (this.audioElement as unknown as { webkitPreservesPitch?: boolean }).webkitPreservesPitch = preservesPitch;
    } catch {}
  };

  public init() {
    this.initNativeListenersIfNeeded();
    if (this.isNativeAndroid()) {
      this.isInitialized = true;
      return;
    }
    if (this.isInitialized && this.audioElement) return;
    if (this.isInitialized && !this.audioElement) {
      this.isInitialized = false;
    }
    if (this.isInitialized) return;

    this.audioElement = new Audio();
    this.audioElement.preload = 'auto';

    const notifyTimeAndDuration = () => {
      if (this.audioElement) {
        this.currentTime = this.audioElement.currentTime || 0;
        const dur = this.audioElement.duration;
        this.duration = isFinite(dur) && dur > 0 ? dur : 0;
        this.timeUpdateCallbacks.forEach((cb) => cb(this.currentTime, this.duration));
      }
    };

    this.audioElement.addEventListener('loadstart', this.enforcePlaybackRateAndPitch);
    this.audioElement.addEventListener('loadedmetadata', () => {
      this.enforcePlaybackRateAndPitch();
      notifyTimeAndDuration();
    });
    this.audioElement.addEventListener('loadeddata', this.enforcePlaybackRateAndPitch);
    this.audioElement.addEventListener('canplay', this.enforcePlaybackRateAndPitch);

    this.audioElement.addEventListener('timeupdate', notifyTimeAndDuration);
    this.audioElement.addEventListener('durationchange', notifyTimeAndDuration);

    this.audioElement.addEventListener('play', () => {
      this.enforcePlaybackRateAndPitch();
      this.isPlaying = true;
      this.playStateCallbacks.forEach((cb) => cb(true));
    });

    this.audioElement.addEventListener('pause', () => {
      this.isPlaying = false;
      this.playStateCallbacks.forEach((cb) => cb(false));
    });

    this.audioElement.addEventListener('ended', () => {
      this.isPlaying = false;
      this.playStateCallbacks.forEach((cb) => cb(false));
      this.endedCallbacks.forEach((cb) => cb());
    });

    this.audioElement.addEventListener('error', () => {
      const mediaError = this.audioElement?.error;
      if (mediaError?.code === 1) return;
      if (!this.hasSource()) return;

      if (
        this.audioElement?.crossOrigin &&
        typeof this.currentSource === 'string' &&
        !this.hasRetriedWithoutCors
      ) {
        this.hasRetriedWithoutCors = true;
        this.audioElement.crossOrigin = null;
        this.audioElement.removeAttribute('crossorigin');
        this.audioElement.src = this.currentSource;
        this.audioElement.load();
        return;
      }

      const currentSrc = this.audioElement?.currentSrc || this.audioElement?.src;
      console.warn('Audio element playback warning:', {
        code: mediaError?.code,
        message: mediaError?.message,
        src: currentSrc ? currentSrc.substring(0, 100) : 'none',
      });
      AppLogger.error('AudioEngine', 'audio_element_error', mediaError?.message || 'Audio playback failed', {
        code: mediaError?.code ?? 'unknown',
        sourceType: currentSrc?.startsWith('blob:') ? 'local_blob' : currentSrc ? 'remote_url' : 'none',
      });
      this.isPlaying = false;
      this.playStateCallbacks.forEach((cb) => cb(false));
      this.errorCallbacks.forEach((cb) =>
        cb("JTEC MUSIC couldn't play this track. The audio format may not be supported or the file is unavailable.")
      );
    });

    this.isInitialized = true;
  }

  private setupWebAudioNodes() {
    if (this.isNativeAndroid()) return;
    if (!this.audioElement) return;
    if (this.audioCtx && this.sourceNode) return;

    try {
      const win = typeof window !== 'undefined' ? window : ({} as any);
      const AudioContextClass = win.AudioContext || win.webkitAudioContext;
      if (!AudioContextClass) return;
      this.audioCtx = new AudioContextClass();

      this.sourceNode = this.audioCtx.createMediaElementSource(this.audioElement);
      this.inputGain = this.audioCtx.createGain();
      this.inputGain.gain.value = 1.0;

      this.analyserNode = this.audioCtx.createAnalyser();
      this.analyserNode.fftSize = 256;
      this.analyserNode.smoothingTimeConstant = 0.8;
      this.timeDataBuffer = new Uint8Array(this.analyserNode.fftSize);
      this.freqDataBuffer = new Uint8Array(this.analyserNode.frequencyBinCount);

      this.bassFilter = this.audioCtx.createBiquadFilter();
      this.bassFilter.type = 'lowshelf';
      this.bassFilter.frequency.value = 120;
      this.bassFilter.gain.value = 0;

      this.trebleFilter = this.audioCtx.createBiquadFilter();
      this.trebleFilter.type = 'highshelf';
      this.trebleFilter.frequency.value = 4500;
      this.trebleFilter.gain.value = 0;

      this.dryGain = this.audioCtx.createGain();
      this.dryGain.gain.value = 1.0;

      this.reverbInputGain = this.audioCtx.createGain();
      this.reverbInputGain.gain.value = 0.0;
      this.convolver = this.audioCtx.createConvolver();
      this.convolver.buffer = this.createWarmImpulseResponse(this.audioCtx, 2.2, 3.2);
      this.reverbWetGain = this.audioCtx.createGain();
      this.reverbWetGain.gain.value = 0.0;

      this.echoInputGain = this.audioCtx.createGain();
      this.echoInputGain.gain.value = 0.0;
      this.delayNode = this.audioCtx.createDelay(1.5);
      this.delayNode.delayTime.value = 0.32;
      this.delayFeedback = this.audioCtx.createGain();
      this.delayFeedback.gain.value = 0.0;
      this.echoWetGain = this.audioCtx.createGain();
      this.echoWetGain.gain.value = 0.0;

      this.masterGain = this.audioCtx.createGain();
      this.masterGain.gain.value = 1.0;

      this.sourceNode.connect(this.analyserNode);
      this.sourceNode.connect(this.inputGain);
      this.inputGain.connect(this.bassFilter);
      this.bassFilter.connect(this.trebleFilter);

      this.trebleFilter.connect(this.dryGain);
      this.dryGain.connect(this.masterGain);

      this.trebleFilter.connect(this.reverbInputGain);
      this.reverbInputGain.connect(this.convolver);
      this.convolver.connect(this.reverbWetGain);
      this.reverbWetGain.connect(this.masterGain);

      this.trebleFilter.connect(this.echoInputGain);
      this.echoInputGain.connect(this.delayNode);
      this.delayNode.connect(this.delayFeedback);
      this.delayFeedback.connect(this.delayNode);
      this.delayNode.connect(this.echoWetGain);
      this.echoWetGain.connect(this.masterGain);

      this.masterGain.connect(this.audioCtx.destination);
    } catch (e) {
      console.warn('Web Audio API setup warning:', e);
      AppLogger.warning('AudioEngine', 'webaudio_setup_failed', 'Web Audio API setup failed', {
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  private createWarmImpulseResponse(ctx: AudioContext, duration: number, decay: number): AudioBuffer {
    const sampleRate = ctx.sampleRate;
    const length = Math.floor(sampleRate * duration);
    const impulse = ctx.createBuffer(2, length, sampleRate);
    const left = impulse.getChannelData(0);
    const right = impulse.getChannelData(1);

    let leftFilter = 0;
    let rightFilter = 0;
    const filterCoef = 0.16;

    for (let i = 0; i < length; i++) {
      const progress = i / length;
      const envelope = Math.exp(-decay * progress);
      const noiseL = (Math.random() * 2 - 1) * envelope;
      const noiseR = (Math.random() * 2 - 1) * envelope;

      leftFilter += filterCoef * (noiseL - leftFilter);
      rightFilter += filterCoef * (noiseR - rightFilter);

      left[i] = leftFilter;
      right[i] = rightFilter;
    }

    return impulse;
  }

  public async resumeContext() {
    if (this.isNativeAndroid()) return;
    if (this.audioCtx && (this.audioCtx.state === 'suspended' || (this.audioCtx.state as string) === 'interrupted')) {
      try {
        await this.audioCtx.resume();
      } catch (err) {
        console.warn('Could not resume audio context', err);
      }
    }
  }

  public async loadAudio(blobOrUrl: Blob | string, initialPosition?: number): Promise<void> {
    if (!blobOrUrl) return;
    if (blobOrUrl instanceof Blob && blobOrUrl.size === 0) {
      console.warn('Cannot load empty audio blob (0 bytes)');
      return;
    }
    if (typeof blobOrUrl === 'string' && (!blobOrUrl.trim() || blobOrUrl === 'about:blank')) {
      return;
    }

    this.init();
    this.currentSource = blobOrUrl;

    if (this.isNativeAndroid()) {
      this.nativePlaylistActive = false;
      this.nativeQueueStateCache.delete(this.getNativePlugin());
      let base64Data = '';
      if (blobOrUrl instanceof Blob) {
        base64Data = await readAudioBlobAsDataUrl(blobOrUrl);
      } else if (typeof blobOrUrl === 'string' && blobOrUrl.startsWith('blob:')) {
        const res = await fetch(blobOrUrl);
        if (!res.ok) {
          throw new Error(`Failed to read local blob URL (${res.status})`);
        }
        const blob = await res.blob();
        base64Data = await readAudioBlobAsDataUrl(blob);
      }

      const plugin = this.getNativePlugin();
      if (base64Data) {
        await plugin.loadBase64Audio({ data: base64Data });
      } else if (typeof blobOrUrl === 'string' && !blobOrUrl.startsWith('blob:')) {
        await plugin.loadSource({ url: blobOrUrl });
      } else {
        throw new Error('WebView blob URLs cannot be passed directly to ExoPlayer');
      }

      if (typeof initialPosition === 'number' && initialPosition > 0) {
        await plugin.seek({ time: initialPosition });
      }
      this.applyEffects(this.currentEffectsConfig);
      return;
    }

    this.setupWebAudioNodes();
    await this.resumeContext();

    if (!this.audioElement) return;
    this.hasRetriedWithoutCors = false;

    const oldUrl = this.currentObjectUrl;

    if (blobOrUrl instanceof Blob) {
      this.currentObjectUrl = URL.createObjectURL(blobOrUrl);
      this.audioElement.crossOrigin = null;
      this.audioElement.removeAttribute('crossorigin');
      this.audioElement.src = this.currentObjectUrl;
    } else {
      this.currentObjectUrl = null;
      const origin = typeof window !== 'undefined' && window.location ? window.location.origin : '';
      if (typeof blobOrUrl === 'string' && blobOrUrl.startsWith('http') && (!origin || !blobOrUrl.startsWith(origin))) {
        this.audioElement.crossOrigin = 'anonymous';
      } else {
        this.audioElement.crossOrigin = null;
        this.audioElement.removeAttribute('crossorigin');
      }
      this.audioElement.src = blobOrUrl;
    }

    if (oldUrl) {
      try {
        URL.revokeObjectURL(oldUrl);
      } catch {}
    }

    this.enforcePlaybackRateAndPitch();
    this.audioElement.load();
    this.enforcePlaybackRateAndPitch();
    this.applyEffects(this.currentEffectsConfig);

    if (typeof initialPosition === 'number' && initialPosition > 0) {
      const applyPos = () => {
        if (this.audioElement) {
          this.audioElement.currentTime = initialPosition;
          this.currentTime = initialPosition;
        }
      };
      this.audioElement.addEventListener('loadedmetadata', applyPos, { once: true });
    }
  }

  public async cacheLocalTrackForNative(songId: string, blob: Blob): Promise<string | null> {
    if (!this.isNativeAndroid() || !songId || !blob || blob.size === 0) {
      return null;
    }
    this.init();
    const cachedMem = this.nativeTrackUriCache.get(songId);
    if (cachedMem) {
      return cachedMem;
    }
    const existingPromise = this.inFlightTrackCache.get(songId);
    if (existingPromise) {
      return existingPromise;
    }

    const work = (async (): Promise<string | null> => {
      const plugin = this.getNativePlugin();
      try {
        const existing = await plugin.getCachedTrackUri({ songId });
        if (existing?.uri) {
          this.nativeTrackUriCache.set(songId, existing.uri);
          return existing.uri;
        }
      } catch (e) {
        this.reportNativeWarning('getCachedTrackUri', e);
      }

      const dataUrl = await readAudioBlobAsDataUrl(blob);
      const res = await plugin.cacheTrackAudio({ songId, data: dataUrl });
      if (res?.uri) {
        this.nativeTrackUriCache.set(songId, res.uri);
        return res.uri;
      }
      return null;
    })();

    this.inFlightTrackCache.set(songId, work);
    try {
      return await work;
    } finally {
      this.inFlightTrackCache.delete(songId);
    }
  }

  public async getCachedNativeUri(songId: string): Promise<string | null> {
    if (!this.isNativeAndroid() || !songId) return null;
    const mem = this.nativeTrackUriCache.get(songId);
    if (mem) return mem;
    try {
      const res = await this.getNativePlugin().getCachedTrackUri({ songId });
      if (res?.uri) {
        this.nativeTrackUriCache.set(songId, res.uri);
        return res.uri;
      }
    } catch (e) {
      this.reportNativeWarning('getCachedTrackUri', e);
    }
    return null;
  }

  public async syncNativeQueue(
    songs: Song[],
    options: {
      activeSongId?: string;
      activeIndex?: number;
      startPosition?: number;
      autoPlay?: boolean;
      preservePlaying?: boolean;
      repeatMode?: RepeatMode;
      autoplayNext?: boolean;
      fallbackArtworkDataUrl?: string;
      resolvedUris?: Record<string, string>;
    } = {}
  ): Promise<void> {
    if (!this.isNativeAndroid() || songs.length === 0) return;
    this.init();

    const plugin = this.getNativePlugin();
    let artCache = this.nativeSentArtCache.get(plugin);
    if (!artCache) {
      artCache = { fallbackSig: '', artSigs: new Map() };
      this.nativeSentArtCache.set(plugin, artCache);
    }

    const pendingArtUpdates: Array<{ songId: string; sig: string }> = [];
    const targetCenterIdx =
      typeof options.activeIndex === 'number' && options.activeIndex >= 0
        ? options.activeIndex
        : options.activeSongId
          ? Math.max(0, songs.findIndex((s) => s.id === options.activeSongId))
          : 0;
    const useInlineArtWindow = songs.length > 40;

    const items: NativeQueueItemPayload[] = songs.map((song, idx) => {
      const explicitUri = options.resolvedUris?.[song.id] || this.nativeTrackUriCache.get(song.id) || '';
      let uri = explicitUri;
      if (!uri && !song.hasStoredBlob && song.audioUrl && !song.audioUrl.startsWith('blob:')) {
        uri = song.audioUrl;
      }

      const artCandidate =
        (song.artworkUrl && !song.artworkUrl.startsWith('data:image/svg') ? song.artworkUrl : '') ||
        song.coverUrl ||
        '';

      let artFields: { artworkDataUrl?: string; artworkUrl?: string; clearArtwork?: boolean } = {};
      if (artCandidate.startsWith('data:image/')) {
        const withinInlineWindow =
          !useInlineArtWindow ||
          Math.abs(idx - targetCenterIdx) <= 20 ||
          idx === 0 ||
          idx === songs.length - 1;
        if (withinInlineWindow) {
          const sig = `${artCandidate.length}:${artCandidate.slice(0, 48)}:${artCandidate.slice(-24)}`;
          if (artCache.artSigs.get(song.id) !== sig) {
            artFields = { artworkDataUrl: artCandidate };
            pendingArtUpdates.push({ songId: song.id, sig });
          }
        }
      } else if (
        artCandidate &&
        !artCandidate.startsWith('blob:') &&
        (artCandidate.startsWith('http://') ||
          artCandidate.startsWith('https://') ||
          artCandidate.startsWith('file://') ||
          artCandidate.startsWith('content://'))
      ) {
        artFields = { artworkUrl: artCandidate };
      } else if (!artCandidate && artCache.artSigs.delete(song.id)) {
        artFields = { clearArtwork: true };
      }

      return {
        songId: song.id,
        uri,
        title: cleanDisplayTitle(song.title),
        artist: cleanDisplayArtist(song.artist),
        album: cleanDisplayAlbum(song.album),
        ...artFields,
        duration: typeof song.duration === 'number' && isFinite(song.duration) ? song.duration : 0,
      };
    });

    let fallbackArtworkToSend = options.fallbackArtworkDataUrl;
    let nextFallbackSig = '';
    if (fallbackArtworkToSend && fallbackArtworkToSend.startsWith('data:image/')) {
      nextFallbackSig = `${fallbackArtworkToSend.length}:${fallbackArtworkToSend.slice(0, 32)}`;
      if (artCache.fallbackSig === nextFallbackSig) {
        fallbackArtworkToSend = undefined;
      }
    }

    if (!options.preservePlaying && options.activeSongId) {
      this.currentSource = options.activeSongId;
    } else if (!this.currentSource && options.activeSongId) {
      this.currentSource = options.activeSongId;
    }

    this.nativePlaylistActive = true;
    await plugin.setQueue({
      items,
      activeSongId: options.activeSongId,
      activeIndex: options.activeIndex,
      startPosition: options.startPosition,
      autoPlay: options.autoPlay,
      preservePlaying: options.preservePlaying,
      repeatMode: options.repeatMode,
      autoplayNext: options.autoplayNext,
      fallbackArtworkDataUrl: fallbackArtworkToSend,
    });

    this.nativeQueueStateCache.set(plugin, {
      songIds: songs.map((s) => s.id),
    });

    if (fallbackArtworkToSend && nextFallbackSig) {
      artCache.fallbackSig = nextFallbackSig;
    }
    for (const entry of pendingArtUpdates) {
      if (artCache.artSigs.has(entry.songId)) {
        artCache.artSigs.delete(entry.songId);
      }
      artCache.artSigs.set(entry.songId, entry.sig);
      if (artCache.artSigs.size > 32) {
        const oldestKey = artCache.artSigs.keys().next().value;
        if (oldestKey !== undefined) {
          artCache.artSigs.delete(oldestKey);
        }
      }
    }
  }

  public canFastSkipNativeQueue(songs: Song[]): boolean {
    if (!this.isNativeAndroid() || !this.nativePlaylistActive || songs.length === 0) {
      return false;
    }
    const plugin = this.getNativePlugin();
    if (typeof plugin.skipToIndex !== 'function') {
      return false;
    }
    const cached = this.nativeQueueStateCache.get(plugin);
    if (!cached || cached.songIds.length !== songs.length) {
      return false;
    }
    for (let i = 0; i < songs.length; i++) {
      if (cached.songIds[i] !== songs[i].id) {
        return false;
      }
    }
    return true;
  }

  public async skipToNativeQueueIndex(
    songs: Song[],
    activeIndex: number,
    options: {
      startPosition?: number;
      autoPlay?: boolean;
      repeatMode?: RepeatMode;
      autoplayNext?: boolean;
      resolvedActiveUri?: string;
    } = {}
  ): Promise<boolean> {
    if (!this.canFastSkipNativeQueue(songs) || activeIndex < 0 || activeIndex >= songs.length) {
      return false;
    }
    const plugin = this.getNativePlugin();
    const targetSong = songs[activeIndex];
    try {
      if (
        options.resolvedActiveUri &&
        !options.resolvedActiveUri.startsWith('blob:') &&
        this.nativeTrackUriCache.get(targetSong.id) !== options.resolvedActiveUri &&
        targetSong.audioUrl !== options.resolvedActiveUri
      ) {
        await this.updateNativeQueueItemUri(targetSong.id, options.resolvedActiveUri, false);
      }
      await plugin.skipToIndex!({
        index: activeIndex,
        songId: targetSong.id,
        startPosition: options.startPosition ?? 0,
        autoPlay: options.autoPlay ?? false,
        repeatMode: options.repeatMode,
        autoplayNext: options.autoplayNext,
      });
      this.currentSource = targetSong.id;
      return true;
    } catch (e) {
      this.reportNativeWarning('skipToIndex', e);
      return false;
    }
  }

  public async updateNativeQueueItemUri(songId: string, uri: string, autoPlay = false): Promise<void> {
    if (!this.isNativeAndroid() || !songId || !uri) return;
    if (uri.startsWith('blob:')) {
      throw new Error('WebView blob URLs cannot be passed directly to ExoPlayer');
    }
    this.init();
    this.nativeTrackUriCache.set(songId, uri);
    await this.getNativePlugin().updateQueueItemUri({ songId, uri, autoPlay });
  }

  public async updateNativeQueueItemMetadata(song: Song, clearArtwork = false): Promise<void> {
    if (!this.isNativeAndroid() || !song?.id) return;
    this.init();
    const plugin = this.getNativePlugin();
    if (!plugin.updateQueueItemMetadata) return;

    let artCache = this.nativeSentArtCache.get(plugin);
    if (!artCache) {
      artCache = { fallbackSig: '', artSigs: new Map() };
      this.nativeSentArtCache.set(plugin, artCache);
    }

    const artCandidate =
      clearArtwork
        ? ''
        : (song.artworkUrl && !song.artworkUrl.startsWith('data:image/svg') ? song.artworkUrl : '') ||
          song.coverUrl ||
          '';

    const payload: {
      songId: string;
      title: string;
      artist: string;
      album: string;
      artworkUrl?: string;
      artworkDataUrl?: string;
      clearArtwork?: boolean;
    } = {
      songId: song.id,
      title: cleanDisplayTitle(song.title),
      artist: cleanDisplayArtist(song.artist),
      album: cleanDisplayAlbum(song.album),
    };

    if (clearArtwork || !artCandidate) {
      artCache.artSigs.delete(song.id);
      if (clearArtwork) {
        payload.clearArtwork = true;
      }
    } else if (artCandidate.startsWith('data:image/')) {
      const sig = `${artCandidate.length}:${artCandidate.slice(0, 48)}:${artCandidate.slice(-24)}`;
      payload.artworkDataUrl = artCandidate;
      artCache.artSigs.set(song.id, sig);
      if (artCache.artSigs.size > 32) {
        const oldestKey = artCache.artSigs.keys().next().value;
        if (oldestKey !== undefined) {
          artCache.artSigs.delete(oldestKey);
        }
      }
    } else if (
      !artCandidate.startsWith('blob:') &&
      (artCandidate.startsWith('http://') ||
        artCandidate.startsWith('https://') ||
        artCandidate.startsWith('file://') ||
        artCandidate.startsWith('content://'))
    ) {
      payload.artworkUrl = artCandidate;
    }

    try {
      await plugin.updateQueueItemMetadata(payload);
    } catch (e) {
      this.reportNativeWarning('updateQueueItemMetadata', e);
    }
  }

  public async ensureNativeTrackArtworkSynced(song: Song): Promise<void> {
    if (!this.isNativeAndroid() || !song?.id) return;
    const artCandidate =
      (song.artworkUrl && !song.artworkUrl.startsWith('data:image/svg') ? song.artworkUrl : '') ||
      song.coverUrl ||
      '';
    if (!artCandidate.startsWith('data:image/')) return;
    const plugin = this.getNativePlugin();
    const artCache = this.nativeSentArtCache.get(plugin);
    const sig = `${artCandidate.length}:${artCandidate.slice(0, 48)}:${artCandidate.slice(-24)}`;
    if (artCache?.artSigs.get(song.id) === sig) return;
    await this.updateNativeQueueItemMetadata(song, false);
  }

  public async updateNativePlaybackMode(repeatMode: RepeatMode, autoplayNext: boolean): Promise<void> {
    if (!this.isNativeAndroid()) return;
    this.init();
    await this.getNativePlugin().updatePlaybackMode({ repeatMode, autoplayNext });
  }

  public async nativeNext(): Promise<void> {
    if (!this.isNativeAndroid()) return;
    this.init();
    await this.getNativePlugin().next();
  }

  public async nativePrevious(): Promise<void> {
    if (!this.isNativeAndroid()) return;
    this.init();
    await this.getNativePlugin().previous();
  }

  public async refreshNativeNotification(): Promise<void> {
    if (!this.isNativeAndroid()) return;
    this.init();
    try {
      await this.getNativePlugin().refreshNotification?.();
    } catch (e) {
      this.reportNativeWarning('refreshNotification', e);
    }
  }

  public async play(): Promise<void> {
    this.init();
    if (this.isNativeAndroid()) {
      await this.getNativePlugin().play();
      this.isPlaying = true;
      this.playStateCallbacks.forEach((cb) => cb(true));
      return;
    }

    this.setupWebAudioNodes();
    await this.resumeContext();

    if (this.audioElement) {
      if (!this.hasSource()) {
        this.isPlaying = false;
        throw new Error('The element has no supported sources.');
      }
      this.enforcePlaybackRateAndPitch();
      this.applyEffects(this.currentEffectsConfig);
      try {
        await this.audioElement.play();
        this.enforcePlaybackRateAndPitch();
        this.isPlaying = true;
      } catch (e: unknown) {
        if (e instanceof DOMException && e.name === 'AbortError') {
          return;
        }
        console.warn('Play prevented or failed', e);
        AppLogger.warning('AudioEngine', 'audio_play_failed', e instanceof Error ? e.message : 'Audio play failed');
        this.isPlaying = false;
        throw e;
      }
    }
  }

  public pause(): void {
    if (this.isNativeAndroid()) {
      this.getNativePlugin().pause().catch((e) => this.reportNativeWarning('pause', e));
      this.isPlaying = false;
      this.playStateCallbacks.forEach((cb) => cb(false));
      return;
    }

    if (this.audioElement) {
      this.audioElement.pause();
      this.isPlaying = false;
    }
  }

  public seek(seconds: number): void {
    if (this.isNativeAndroid()) {
      this.getNativePlugin().seek({ time: seconds }).catch((e) => this.reportNativeWarning('seek', e));
      return;
    }

    if (this.audioElement && isFinite(seconds)) {
      const dur = isFinite(this.audioElement.duration) && this.audioElement.duration > 0
        ? this.audioElement.duration
        : seconds;
      this.audioElement.currentTime = Math.max(0, Math.min(seconds, dur));
    }
  }

  private fadeMultiplier = 1.0;

  public setFadeMultiplier(multiplier: number): void {
    const clamped = Math.max(0, Math.min(1, multiplier));
    this.fadeMultiplier = clamped;
    if (this.isNativeAndroid()) {
      const baseVol = typeof this.currentEffectsConfig.volume === 'number' ? this.currentEffectsConfig.volume : 1.0;
      this.getNativePlugin().setVolume({ volume: baseVol * clamped }).catch((e) => this.reportNativeWarning('setFadeMultiplier', e));
      return;
    }

    if (this.masterGain && this.audioCtx) {
      const now = this.audioCtx.currentTime;
      const baseVol = typeof this.currentEffectsConfig.volume === 'number' ? this.currentEffectsConfig.volume : 1.0;
      const targetVol = baseVol * this.fadeMultiplier;
      this.masterGain.gain.cancelScheduledValues(now);
      this.masterGain.gain.setTargetAtTime(targetVol, now, 0.05);
    }
  }

  public resetFadeMultiplier(): void {
    this.setFadeMultiplier(1.0);
  }

  public setVolume(val: number): void {
    const clamped = Math.max(0, Math.min(1, val));
    this.currentEffectsConfig.volume = clamped;
    if (this.isNativeAndroid()) {
      this.getNativePlugin().setVolume({ volume: clamped * this.fadeMultiplier }).catch((e) => this.reportNativeWarning('setVolume', e));
      return;
    }

    if (this.masterGain && this.audioCtx) {
      const now = this.audioCtx.currentTime;
      this.masterGain.gain.cancelScheduledValues(now);
      this.masterGain.gain.setValueAtTime(clamped * this.fadeMultiplier, now);
    }
  }

  public applyEffects(config: AudioEffectsConfig): void {
    const speed = Math.max(0.5, Math.min(1.5, config.playbackRate || 1.0));
    const isSlowAesthetic =
      config.presetName === 'Slow + Reverb' ||
      config.presetName === 'Slow' ||
      config.presetName === 'Dreamy' ||
      config.presetName === 'Night' ||
      config.presetName === 'Cinematic' ||
      (speed < 0.98 && config.presetName !== 'Normal');

    const preservesPitch = typeof config.preservesPitch === 'boolean'
      ? config.preservesPitch
      : !isSlowAesthetic;

    const isEnabled = typeof config.isEnabled === 'boolean'
      ? config.isEnabled
      : (config.presetName !== 'Normal' || speed !== 1.0 || (config.reverbWet || 0) > 0.01 || (config.echoWet || 0) > 0.01 || config.bassGain !== 0 || config.trebleGain !== 0);

    this.currentEffectsConfig = {
      ...config,
      playbackRate: speed,
      preservesPitch,
      isEnabled,
    };

    PersistentSettingsService.saveAudioEffects(this.currentEffectsConfig);

    if (this.isNativeAndroid()) {
      const plugin = this.getNativePlugin();
      plugin.setEffects({
        playbackRate: this.isPartyModeActive ? this.partyDriftSpeed : speed,
        preservesPitch: this.isPartyModeActive ? true : preservesPitch,
        reverbWet: this.isPartyModeActive ? 0 : (config.reverbWet || 0),
        echoWet: this.isPartyModeActive ? 0 : (config.echoWet || 0),
        bassGain: this.isPartyModeActive ? 0 : (config.bassGain || 0),
        trebleGain: this.isPartyModeActive ? 0 : (config.trebleGain || 0),
      }).catch((e) => this.reportNativeWarning('setEffects', e));
      plugin.setVolume({
        volume: Math.max(0, Math.min(1, typeof config.volume === 'number' ? config.volume : 1.0)) * this.fadeMultiplier,
      }).catch((e) => this.reportNativeWarning('setVolume', e));
      return;
    }

    if (this.isPartyModeActive) {
      if (this.audioElement) {
        this.audioElement.defaultPlaybackRate = 1.0;
        this.audioElement.playbackRate = this.partyDriftSpeed;
      }
      if (this.masterGain && this.audioCtx) {
        const vol = Math.max(0, Math.min(1, typeof config.volume === 'number' ? config.volume : 1.0));
        this.masterGain.gain.cancelScheduledValues(this.audioCtx.currentTime);
        this.masterGain.gain.setTargetAtTime(vol * this.fadeMultiplier, this.audioCtx.currentTime, 0.02);
      }
      return;
    }

    if (!this.audioElement) return;

    this.audioElement.defaultPlaybackRate = speed;
    this.audioElement.playbackRate = speed;

    try {
      (this.audioElement as unknown as { preservesPitch?: boolean }).preservesPitch = preservesPitch;
      (this.audioElement as unknown as { mozPreservesPitch?: boolean }).mozPreservesPitch = preservesPitch;
      (this.audioElement as unknown as { webkitPreservesPitch?: boolean }).webkitPreservesPitch = preservesPitch;
    } catch {}

    if (!this.audioCtx) return;
    const now = this.audioCtx.currentTime;

    if (this.bassFilter) {
      this.bassFilter.gain.cancelScheduledValues(now);
      if (Math.abs(config.bassGain) < 0.1) {
        this.bassFilter.gain.setValueAtTime(0, now);
      } else {
        const bassDb = (config.bassGain / 50) * 12;
        this.bassFilter.gain.setTargetAtTime(bassDb, now, 0.02);
      }
    }

    if (this.trebleFilter) {
      this.trebleFilter.gain.cancelScheduledValues(now);
      if (Math.abs(config.trebleGain) < 0.1) {
        this.trebleFilter.gain.setValueAtTime(0, now);
      } else {
        const trebleDb = (config.trebleGain / 50) * 12;
        this.trebleFilter.gain.setTargetAtTime(trebleDb, now, 0.02);
      }
    }

    const reverbWet = Math.max(0, Math.min(1, config.reverbWet || 0));
    if (this.reverbInputGain && this.reverbWetGain && this.dryGain) {
      this.reverbInputGain.gain.cancelScheduledValues(now);
      this.reverbWetGain.gain.cancelScheduledValues(now);
      this.dryGain.gain.cancelScheduledValues(now);

      if (reverbWet <= 0.001) {
        this.reverbInputGain.gain.setValueAtTime(0.0, now);
        this.reverbWetGain.gain.setValueAtTime(0.0, now);
        this.dryGain.gain.setValueAtTime(1.0, now);
      } else {
        const dryLevel = Math.max(0.4, 1.0 - reverbWet * 0.35);
        this.reverbInputGain.gain.setValueAtTime(1.0, now);
        this.reverbWetGain.gain.setTargetAtTime(reverbWet * 0.75, now, 0.02);
        this.dryGain.gain.setTargetAtTime(dryLevel, now, 0.02);
      }
    }

    const echoWet = Math.max(0, Math.min(1, config.echoWet || 0));
    if (this.echoInputGain && this.echoWetGain && this.delayFeedback) {
      this.echoInputGain.gain.cancelScheduledValues(now);
      this.echoWetGain.gain.cancelScheduledValues(now);
      this.delayFeedback.gain.cancelScheduledValues(now);

      if (echoWet <= 0.001) {
        this.echoInputGain.gain.setValueAtTime(0.0, now);
        this.echoWetGain.gain.setValueAtTime(0.0, now);
        this.delayFeedback.gain.setValueAtTime(0.0, now);
      } else {
        this.echoInputGain.gain.setValueAtTime(1.0, now);
        this.echoWetGain.gain.setTargetAtTime(echoWet * 0.55, now, 0.02);
        this.delayFeedback.gain.setTargetAtTime(0.35, now, 0.02);
      }
    }

    if (this.masterGain) {
      const vol = Math.max(0, Math.min(1, typeof config.volume === 'number' ? config.volume : 1.0));
      this.masterGain.gain.cancelScheduledValues(now);
      this.masterGain.gain.setTargetAtTime(vol * this.fadeMultiplier, now, 0.02);
    }
  }

  public setPartyNeutralOverride(enabled: boolean): void {
    this.isPartyModeActive = enabled;
    this.partyDriftSpeed = 1.0;

    if (this.isNativeAndroid()) {
      if (enabled) {
        this.getNativePlugin()
          .setEffects({ playbackRate: 1.0, preservesPitch: true, reverbWet: 0, echoWet: 0, bassGain: 0, trebleGain: 0 })
          .catch((e) => this.reportNativeWarning('setPartyNeutralOverride', e));
      } else {
        this.applyEffects(this.currentEffectsConfig);
      }
      return;
    }

    if (enabled) {
      if (this.audioElement) {
        this.audioElement.defaultPlaybackRate = 1.0;
        this.audioElement.playbackRate = 1.0;
        try {
          (this.audioElement as unknown as { preservesPitch?: boolean }).preservesPitch = true;
          (this.audioElement as unknown as { mozPreservesPitch?: boolean }).mozPreservesPitch = true;
          (this.audioElement as unknown as { webkitPreservesPitch?: boolean }).webkitPreservesPitch = true;
        } catch {}
      }

      if (this.audioCtx) {
        const now = this.audioCtx.currentTime;
        if (this.bassFilter) this.bassFilter.gain.setValueAtTime(0, now);
        if (this.trebleFilter) this.trebleFilter.gain.setValueAtTime(0, now);
        if (this.reverbInputGain) this.reverbInputGain.gain.setValueAtTime(0.0, now);
        if (this.reverbWetGain) this.reverbWetGain.gain.setValueAtTime(0.0, now);
        if (this.dryGain) this.dryGain.gain.setValueAtTime(1.0, now);
        if (this.echoInputGain) this.echoInputGain.gain.setValueAtTime(0.0, now);
        if (this.echoWetGain) this.echoWetGain.gain.setValueAtTime(0.0, now);
        if (this.delayFeedback) this.delayFeedback.gain.setValueAtTime(0.0, now);
      }
    } else {
      this.applyEffects(this.currentEffectsConfig);
    }
  }

  public setPartyDriftSpeed(rate: number): void {
    if (!this.isPartyModeActive) return;
    this.partyDriftSpeed = Math.max(0.95, Math.min(1.05, rate));
    if (this.isNativeAndroid()) {
      this.getNativePlugin()
        .setEffects({
          playbackRate: this.partyDriftSpeed,
          preservesPitch: true,
          reverbWet: 0,
          echoWet: 0,
          bassGain: 0,
          trebleGain: 0,
        })
        .catch((e) => this.reportNativeWarning('setPartyDriftSpeed', e));
      return;
    }
    if (this.audioElement) {
      this.audioElement.playbackRate = this.partyDriftSpeed;
    }
  }

  public getAnalyserNode(): AnalyserNode | null {
    return this.analyserNode;
  }

  public getFrequencyData(): Uint8Array | null {
    if (!this.analyserNode || !this.freqDataBuffer) return null;
    this.analyserNode.getByteFrequencyData(this.freqDataBuffer as unknown as Uint8Array<ArrayBuffer>);
    return this.freqDataBuffer;
  }

  public getTimeDomainData(): Uint8Array | null {
    if (!this.analyserNode || !this.timeDataBuffer) return null;
    this.analyserNode.getByteTimeDomainData(this.timeDataBuffer as unknown as Uint8Array<ArrayBuffer>);
    return this.timeDataBuffer;
  }

  public getAudioBands(): AudioBands | null {
    if (!this.analyserNode || !this.freqDataBuffer || !this.timeDataBuffer) return null;
    this.analyserNode.getByteFrequencyData(this.freqDataBuffer as unknown as Uint8Array<ArrayBuffer>);
    this.analyserNode.getByteTimeDomainData(this.timeDataBuffer as unknown as Uint8Array<ArrayBuffer>);

    const freq = this.freqDataBuffer;
    const time = this.timeDataBuffer;
    const len = freq.length;

    let bassSum = 0;
    const bassEnd = Math.min(8, len);
    for (let i = 1; i < bassEnd; i++) bassSum += freq[i];
    const bass = bassSum / (Math.max(1, bassEnd - 1) * 255);

    let lowSum = 0;
    const lowEnd = Math.min(24, len);
    for (let i = bassEnd; i < lowEnd; i++) lowSum += freq[i];
    const low = lowSum / (Math.max(1, lowEnd - bassEnd) * 255);

    let midSum = 0;
    const midEnd = Math.min(64, len);
    for (let i = lowEnd; i < midEnd; i++) midSum += freq[i];
    const mid = midSum / (Math.max(1, midEnd - lowEnd) * 255);

    let highSum = 0;
    for (let i = midEnd; i < len; i++) highSum += freq[i];
    const high = highSum / (Math.max(1, len - midEnd) * 255);

    let sumSquares = 0;
    for (let i = 0; i < time.length; i++) {
      const norm = (time[i] - 128) / 128;
      sumSquares += norm * norm;
    }
    const volume = Math.min(1, Math.sqrt(sumSquares / time.length) * 1.8);

    return {
      bass,
      low,
      mid,
      high,
      volume,
      rawFrequency: freq,
      rawTimeDomain: time,
    };
  }

  public getCurrentEffects(): AudioEffectsConfig {
    return { ...this.currentEffectsConfig };
  }

  public onTimeUpdate(cb: (current: number, duration: number) => void): () => void {
    this.timeUpdateCallbacks.add(cb);
    return () => this.timeUpdateCallbacks.delete(cb);
  }

  public onPlayStateChange(cb: (isPlaying: boolean) => void): () => void {
    this.playStateCallbacks.add(cb);
    return () => this.playStateCallbacks.delete(cb);
  }

  public onEnded(cb: () => void): () => void {
    this.endedCallbacks.add(cb);
    return () => this.endedCallbacks.delete(cb);
  }

  public onError(cb: (err: string) => void): () => void {
    this.errorCallbacks.add(cb);
    return () => this.errorCallbacks.delete(cb);
  }

  public onNativeTrackChange(cb: (event: NativeQueueTrackEvent) => void): () => void {
    this.nativeTrackChangeCallbacks.add(cb);
    return () => this.nativeTrackChangeCallbacks.delete(cb);
  }

  public onNativeQueueEnded(cb: (event: NativeQueueEndedEvent) => void): () => void {
    this.nativeQueueEndedCallbacks.add(cb);
    return () => this.nativeQueueEndedCallbacks.delete(cb);
  }

  public onNativeSourceNeeded(cb: (songId: string, autoPlay?: boolean) => void): () => void {
    this.nativeSourceNeededCallbacks.add(cb);
    return () => this.nativeSourceNeededCallbacks.delete(cb);
  }
}

export const audioEngine = new AudioEngine();
