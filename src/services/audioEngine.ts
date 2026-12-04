import { AudioEffectsConfig, AudioBands } from '../types/music';
import { PersistentSettingsService } from './persistentSettings';
import { AppLogger } from './appLogger';

const clamp = (val: number, min: number, max: number): number => Math.max(min, Math.min(max, val));

class AudioEngine {
  private audioCtx: AudioContext | null = null;
  private audioElement: HTMLAudioElement | null = null;
  private sourceElementRef: HTMLAudioElement | null = null;
  private sourceNode: MediaElementAudioSourceNode | null = null;

  // Core DSP Spine
  private inputGain: GainNode | null = null;
  private bassFilter: BiquadFilterNode | null = null;
  private trebleFilter: BiquadFilterNode | null = null;
  private dryGain: GainNode | null = null;
  private mixBusGain: GainNode | null = null;
  private limiterNode: DynamicsCompressorNode | null = null;

  // Reverb Chain (Lazy initialized, disconnected when disabled)
  private reverbInputGain: GainNode | null = null;
  private convolver: ConvolverNode | null = null;
  private reverbWetGain: GainNode | null = null;
  private isReverbConnected = false;
  private reverbDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private static cachedWarmImpulses: Map<number, AudioBuffer> = new Map();

  // Echo Chain (Lazy initialized, disconnected when disabled)
  private echoInputGain: GainNode | null = null;
  private delayNode: DelayNode | null = null;
  private delayFeedbackFilter: BiquadFilterNode | null = null;
  private delayFeedback: GainNode | null = null;
  private echoWetGain: GainNode | null = null;
  private isEchoConnected = false;
  private echoDisconnectTimer: ReturnType<typeof setTimeout> | null = null;

  // Master & Visualization Nodes
  private masterGain: GainNode | null = null;
  private analyserNode: AnalyserNode | null = null;

  // Visualizer data buffers
  private timeDataBuffer: Uint8Array | null = null;
  private freqDataBuffer: Uint8Array | null = null;

  // Lifecycle & Concurrency state
  private isInitialized = false;
  private currentObjectUrl: string | null = null;
  private currentSource: string | Blob | null = null;
  private hasRetriedWithoutCors = false;
  private loadGeneration = 0;
  private playGeneration = 0;
  private currentEffectsConfig: AudioEffectsConfig = PersistentSettingsService.getAudioEffectsSync();
  private isPartyModeActive = false;
  private partyDriftSpeed = 1.0;
  private fadeMultiplier = 1.0;

  // Web Audio param de-duplication & recovery state
  private lastParamTargets = new WeakMap<AudioParam, number>();
  private resumePromise: Promise<void> | null = null;
  private lastResumeAttemptMs = 0;
  private handleContextStateChange: (() => void) | null = null;
  private visibilityListenerAttached = false;

  // Track playback state
  public isPlaying = false;
  public currentTime = 0;
  public duration = 0;

  // Listeners
  private timeUpdateCallbacks: Set<(current: number, duration: number) => void> = new Set();
  private playStateCallbacks: Set<(isPlaying: boolean) => void> = new Set();
  private endedCallbacks: Set<() => void> = new Set();
  private errorCallbacks: Set<(error: string) => void> = new Set();

  constructor() {
    // Browser Web Audio engine initialization on demand
  }

  public hasSource(): boolean {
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

  private handleVisibilityRecovery = () => {
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible' &&
      this.isPlaying &&
      this.audioElement &&
      !this.audioElement.paused
    ) {
      this.scheduleContextResume();
    }
  };

  public init() {
    if (this.isInitialized && this.audioElement) return;
    if (this.isInitialized && !this.audioElement) {
      this.isInitialized = false;
    }
    if (this.isInitialized) return;

    this.audioElement = new Audio();
    this.audioElement.preload = 'auto';

    if (!this.visibilityListenerAttached && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', this.handleVisibilityRecovery);
      this.visibilityListenerAttached = true;
    }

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
      this.scheduleContextResume();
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

  private clearBranchTimers() {
    if (this.reverbDisconnectTimer) {
      clearTimeout(this.reverbDisconnectTimer);
      this.reverbDisconnectTimer = null;
    }
    if (this.echoDisconnectTimer) {
      clearTimeout(this.echoDisconnectTimer);
      this.echoDisconnectTimer = null;
    }
  }

  private safeDisconnect(node: AudioNode | null, target?: AudioNode | null) {
    if (!node) return;
    try {
      if (target && typeof node.disconnect === 'function') {
        node.disconnect(target);
      } else if (typeof node.disconnect === 'function') {
        node.disconnect();
      }
    } catch {
      // Fallback if selective disconnect(target) is unsupported on an environment mock
      if (target) {
        try {
          node.disconnect();
        } catch {
          // ignore
        }
      }
    }
  }

  private disconnectReverbNodes() {
    if (!this.isReverbConnected) return;
    this.safeDisconnect(this.trebleFilter, this.reverbInputGain);
    this.safeDisconnect(this.reverbInputGain);
    this.safeDisconnect(this.convolver);
    this.safeDisconnect(this.reverbWetGain);
    this.isReverbConnected = false;
  }

  private disconnectEchoNodes() {
    if (!this.isEchoConnected) return;
    this.safeDisconnect(this.trebleFilter, this.echoInputGain);
    this.safeDisconnect(this.echoInputGain);
    this.safeDisconnect(this.delayNode);
    this.safeDisconnect(this.delayFeedbackFilter);
    this.safeDisconnect(this.delayFeedback);
    this.safeDisconnect(this.echoWetGain);
    this.isEchoConnected = false;
  }

  private teardownWebAudioGraph() {
    this.clearBranchTimers();
    this.disconnectReverbNodes();
    this.disconnectEchoNodes();

    this.safeDisconnect(this.sourceNode);
    this.safeDisconnect(this.analyserNode);
    this.safeDisconnect(this.inputGain);
    this.safeDisconnect(this.bassFilter);
    this.safeDisconnect(this.trebleFilter);
    this.safeDisconnect(this.dryGain);
    this.safeDisconnect(this.mixBusGain);
    this.safeDisconnect(this.limiterNode);
    this.safeDisconnect(this.masterGain);

    if (this.audioCtx && this.handleContextStateChange) {
      try {
        this.audioCtx.removeEventListener?.('statechange', this.handleContextStateChange);
      } catch {
        // ignore
      }
    }
    if (this.audioCtx && typeof this.audioCtx.close === 'function' && (this.audioCtx.state as string) !== 'closed') {
      try {
        this.audioCtx.close().catch(() => {});
      } catch {
        // ignore
      }
    }

    this.handleContextStateChange = null;
    this.audioCtx = null;
    this.sourceNode = null;
    this.sourceElementRef = null;
    this.inputGain = null;
    this.bassFilter = null;
    this.trebleFilter = null;
    this.dryGain = null;
    this.mixBusGain = null;
    this.limiterNode = null;
    this.reverbInputGain = null;
    this.convolver = null;
    this.reverbWetGain = null;
    this.echoInputGain = null;
    this.delayNode = null;
    this.delayFeedbackFilter = null;
    this.delayFeedback = null;
    this.echoWetGain = null;
    this.masterGain = null;
    this.analyserNode = null;
    this.lastParamTargets = new WeakMap<AudioParam, number>();
  }

  private setupWebAudioNodes() {
    if (!this.audioElement) return;

    // If audioElement changed (e.g., reset in tests), tear down previous context/bindings cleanly
    if (this.sourceElementRef && this.sourceElementRef !== this.audioElement) {
      this.teardownWebAudioGraph();
    }

    if (this.audioCtx && this.sourceNode && this.sourceElementRef === this.audioElement) {
      return;
    }

    try {
      const win = typeof window !== 'undefined' ? window : ({} as any);
      const AudioContextClass = win.AudioContext || win.webkitAudioContext;
      if (!AudioContextClass) return;

      let ctx: AudioContext;
      try {
        ctx = new AudioContextClass({ latencyHint: 'playback' });
      } catch {
        ctx = new AudioContextClass();
      }
      this.audioCtx = ctx;

      this.handleContextStateChange = () => {
        if (!this.audioCtx) return;
        const state = this.audioCtx.state as string;
        if ((state === 'suspended' || state === 'interrupted') && this.isPlaying && this.audioElement && !this.audioElement.paused) {
          this.scheduleContextResume();
        }
      };
      this.audioCtx.addEventListener?.('statechange', this.handleContextStateChange);

      this.sourceNode = this.audioCtx.createMediaElementSource(this.audioElement);
      this.sourceElementRef = this.audioElement;

      this.inputGain = this.audioCtx.createGain();
      this.inputGain.gain.value = 1.0;

      this.analyserNode = this.audioCtx.createAnalyser();
      this.analyserNode.fftSize = 256;
      this.analyserNode.smoothingTimeConstant = 0.8;
      this.timeDataBuffer = new Uint8Array(this.analyserNode.fftSize);
      this.freqDataBuffer = new Uint8Array(this.analyserNode.frequencyBinCount);

      this.bassFilter = this.audioCtx.createBiquadFilter();
      this.bassFilter.type = 'lowshelf';
      this.bassFilter.frequency.value = 115;
      this.bassFilter.gain.value = 0;

      this.trebleFilter = this.audioCtx.createBiquadFilter();
      this.trebleFilter.type = 'highshelf';
      this.trebleFilter.frequency.value = 4500;
      this.trebleFilter.gain.value = 0;

      this.dryGain = this.audioCtx.createGain();
      this.dryGain.gain.value = 1.0;

      this.mixBusGain = this.audioCtx.createGain();
      this.mixBusGain.gain.value = 1.0;

      // Soft-knee output safety limiter: transparent on normal tracks, catches clipped peaks when effects boost energy
      if (typeof this.audioCtx.createDynamicsCompressor === 'function') {
        try {
          const comp = this.audioCtx.createDynamicsCompressor();
          comp.threshold.value = -0.8;
          comp.knee.value = 1.6;
          comp.ratio.value = 16;
          comp.attack.value = 0.002;
          comp.release.value = 0.09;
          this.limiterNode = comp;
        } catch {
          this.limiterNode = null;
        }
      }

      this.masterGain = this.audioCtx.createGain();
      const baseVol = typeof this.currentEffectsConfig.volume === 'number'
        ? clamp(this.currentEffectsConfig.volume, 0, 1)
        : 1.0;
      this.masterGain.gain.value = baseVol * this.fadeMultiplier;

      // Connect core audio path: sourceNode -> inputGain -> bassFilter -> trebleFilter -> dryGain -> mixBusGain -> [limiterNode] -> masterGain -> destination
      this.sourceNode.connect(this.analyserNode);
      this.sourceNode.connect(this.inputGain);
      this.inputGain.connect(this.bassFilter);
      this.bassFilter.connect(this.trebleFilter);
      this.trebleFilter.connect(this.dryGain);
      this.dryGain.connect(this.mixBusGain);

      if (this.limiterNode) {
        this.mixBusGain.connect(this.limiterNode);
        this.limiterNode.connect(this.masterGain);
      } else {
        this.mixBusGain.connect(this.masterGain);
      }
      this.masterGain.connect(this.audioCtx.destination);
    } catch (e) {
      console.warn('Web Audio API setup warning:', e);
      AppLogger.warning('AudioEngine', 'webaudio_setup_failed', 'Web Audio API setup failed', {
        error: e instanceof Error ? e.message : String(e),
      });

      // CRITICAL SAFETY FALLBACK:
      // If createMediaElementSource succeeded before a downstream node threw, audioElement is detached from speakers.
      // Connect sourceNode directly to destination so audio NEVER goes silent.
      if (this.sourceNode && this.audioCtx) {
        try {
          this.safeDisconnect(this.sourceNode);
          this.sourceNode.connect(this.audioCtx.destination);
        } catch {
          // ignore
        }
      }

      // Reset partial intermediate nodes so effects code doesn't poke broken nodes
      this.inputGain = null;
      this.bassFilter = null;
      this.trebleFilter = null;
      this.dryGain = null;
      this.mixBusGain = null;
      this.limiterNode = null;
      this.masterGain = null;
    }
  }

  private ensureReverbNodes(): boolean {
    if (!this.audioCtx || !this.trebleFilter || !this.mixBusGain) return false;

    if (this.reverbDisconnectTimer) {
      clearTimeout(this.reverbDisconnectTimer);
      this.reverbDisconnectTimer = null;
    }

    try {
      const sampleRateKey = Math.round(this.audioCtx.sampleRate || 48000);
      if (!this.convolver) {
        this.reverbInputGain = this.audioCtx.createGain();
        this.reverbInputGain.gain.value = 0.0;
        this.convolver = this.audioCtx.createConvolver();
        this.convolver.normalize = true;
        this.reverbWetGain = this.audioCtx.createGain();
        this.reverbWetGain.gain.value = 0.0;
      }

      let ir = AudioEngine.cachedWarmImpulses.get(sampleRateKey);
      if (!ir) {
        ir = this.createWarmImpulseResponse(this.audioCtx, 1.65, 3.4);
        if (AudioEngine.cachedWarmImpulses.size >= 4) {
          const oldestKey = AudioEngine.cachedWarmImpulses.keys().next().value;
          if (typeof oldestKey === 'number') {
            AudioEngine.cachedWarmImpulses.delete(oldestKey);
          }
        }
        AudioEngine.cachedWarmImpulses.set(sampleRateKey, ir);
      }

      if (this.convolver.buffer !== ir) {
        this.convolver.buffer = ir;
      }

      if (!this.isReverbConnected && this.reverbInputGain && this.reverbWetGain) {
        this.trebleFilter.connect(this.reverbInputGain);
        this.reverbInputGain.connect(this.convolver);
        this.convolver.connect(this.reverbWetGain);
        this.reverbWetGain.connect(this.mixBusGain);
        this.isReverbConnected = true;
      }
      return true;
    } catch (e) {
      console.warn('Reverb node setup failed:', e);
      return false;
    }
  }

  private ensureEchoNodes(): boolean {
    if (!this.audioCtx || !this.trebleFilter || !this.mixBusGain) return false;

    if (this.echoDisconnectTimer) {
      clearTimeout(this.echoDisconnectTimer);
      this.echoDisconnectTimer = null;
    }

    try {
      if (!this.delayNode) {
        this.echoInputGain = this.audioCtx.createGain();
        this.echoInputGain.gain.value = 0.0;

        this.delayNode = this.audioCtx.createDelay(1.5);
        this.delayNode.delayTime.value = 0.34;

        this.delayFeedback = this.audioCtx.createGain();
        this.delayFeedback.gain.value = 0.0;

        if (typeof this.audioCtx.createBiquadFilter === 'function') {
          this.delayFeedbackFilter = this.audioCtx.createBiquadFilter();
          this.delayFeedbackFilter.type = 'lowpass';
          this.delayFeedbackFilter.frequency.value = 2800;
          this.delayFeedbackFilter.Q.value = 0.7;
        }

        this.echoWetGain = this.audioCtx.createGain();
        this.echoWetGain.gain.value = 0.0;
      }

      if (!this.isEchoConnected && this.echoInputGain && this.delayNode && this.delayFeedback && this.echoWetGain) {
        this.trebleFilter.connect(this.echoInputGain);
        this.echoInputGain.connect(this.delayNode);
        if (this.delayFeedbackFilter) {
          this.delayNode.connect(this.delayFeedbackFilter);
          this.delayFeedbackFilter.connect(this.delayFeedback);
        } else {
          this.delayNode.connect(this.delayFeedback);
        }
        this.delayFeedback.connect(this.delayNode);
        this.delayNode.connect(this.echoWetGain);
        this.echoWetGain.connect(this.mixBusGain);
        this.isEchoConnected = true;
      }
      return true;
    } catch (e) {
      console.warn('Echo node setup failed:', e);
      return false;
    }
  }

  private scheduleReverbDisconnect() {
    if (!this.isReverbConnected) return;
    if (this.reverbDisconnectTimer) clearTimeout(this.reverbDisconnectTimer);
    this.reverbDisconnectTimer = setTimeout(() => {
      this.reverbDisconnectTimer = null;
      const cfg = this.currentEffectsConfig;
      const reverbActive = !this.isPartyModeActive && cfg.isEnabled !== false && (cfg.reverbWet || 0) > 0.001;
      if (!reverbActive) {
        this.disconnectReverbNodes();
      }
    }, 150);
  }

  private scheduleEchoDisconnect() {
    if (!this.isEchoConnected) return;
    if (this.echoDisconnectTimer) clearTimeout(this.echoDisconnectTimer);
    this.echoDisconnectTimer = setTimeout(() => {
      this.echoDisconnectTimer = null;
      const cfg = this.currentEffectsConfig;
      const echoActive = !this.isPartyModeActive && cfg.isEnabled !== false && (cfg.echoWet || 0) > 0.001;
      if (!echoActive) {
        this.disconnectEchoNodes();
      }
    }, 150);
  }

  private createWarmImpulseResponse(ctx: AudioContext, duration: number, decay: number): AudioBuffer {
    const sampleRate = Math.max(8000, ctx.sampleRate || 48000);
    const length = Math.max(256, Math.floor(sampleRate * duration));
    const impulse = ctx.createBuffer(2, length, sampleRate);
    const left = impulse.getChannelData(0);
    const right = impulse.getChannelData(1);

    // 12ms pre-delay prevents early-reflection comb filtering against the dry vocal,
    // followed by a 12ms fade-in so there is never an onset click.
    const preDelaySamples = Math.min(Math.floor(sampleRate * 0.012), Math.floor(length * 0.1));
    const fadeInSamples = Math.max(1, Math.min(Math.floor(sampleRate * 0.012), length - preDelaySamples));
    const tailFadeSamples = Math.max(1, Math.floor(length * 0.06));
    const tailStart = length - tailFadeSamples;
    const activeLen = Math.max(1, length - preDelaySamples);

    let leftFilter = 0;
    let rightFilter = 0;
    const filterCoef = 0.16;

    for (let i = preDelaySamples; i < length; i++) {
      const idxSinceOnset = i - preDelaySamples;
      const progress = idxSinceOnset / activeLen;
      let envelope = Math.exp(-decay * progress);

      if (idxSinceOnset < fadeInSamples) {
        envelope *= idxSinceOnset / fadeInSamples;
      }
      if (i > tailStart) {
        envelope *= (length - i) / tailFadeSamples;
      }

      const noiseL = (Math.random() * 2 - 1) * envelope;
      const noiseR = (Math.random() * 2 - 1) * envelope;

      leftFilter += filterCoef * (noiseL - leftFilter);
      rightFilter += filterCoef * (noiseR - rightFilter);

      left[i] = leftFilter;
      right[i] = rightFilter;
    }

    return impulse;
  }

  private setParamSmooth(param: AudioParam | null | undefined, target: number, timeConstant = 0.025) {
    if (!param || !this.audioCtx) return;
    const safeTarget = Number.isFinite(target) ? target : 0;
    const prevTarget = this.lastParamTargets.get(param);
    if (prevTarget !== undefined && Math.abs(prevTarget - safeTarget) < 0.0002) {
      return;
    }
    this.lastParamTargets.set(param, safeTarget);

    const now = this.audioCtx.currentTime || 0;
    const isActivelyRunning = this.isPlaying || this.audioCtx.state === 'running';

    if (!isActivelyRunning) {
      try {
        param.cancelScheduledValues?.(now);
        param.setValueAtTime?.(safeTarget, now);
        param.value = safeTarget;
      } catch {
        // ignore mock/suspended param failures
      }
      return;
    }

    try {
      const p = param as AudioParam & { cancelAndHoldAtTime?: (t: number) => void };
      if (typeof p.cancelAndHoldAtTime === 'function') {
        p.cancelAndHoldAtTime(now);
      } else {
        param.cancelScheduledValues?.(now);
        param.setValueAtTime?.(param.value, now);
      }
      param.setTargetAtTime?.(safeTarget, now, timeConstant);
    } catch {
      try {
        param.value = safeTarget;
      } catch {
        // ignore
      }
    }
  }

  private computeEffectivePlaybackSettings(config: AudioEffectsConfig): {
    speed: number;
    defaultSpeed: number;
    preservesPitch: boolean;
  } {
    if (this.isPartyModeActive) {
      return {
        speed: this.partyDriftSpeed,
        defaultSpeed: 1.0,
        preservesPitch: true,
      };
    }

    if (config.isEnabled === false) {
      return {
        speed: 1.0,
        defaultSpeed: 1.0,
        preservesPitch: true,
      };
    }

    const speed = clamp(config.playbackRate || 1.0, 0.5, 1.5);
    const isSlowAesthetic =
      config.presetName === 'Slow + Reverb' ||
      config.presetName === 'Slow' ||
      config.presetName === 'Dreamy' ||
      config.presetName === 'Night' ||
      config.presetName === 'Cinematic' ||
      (speed < 0.98 && config.presetName !== 'Normal');

    const preservesPitch =
      typeof config.preservesPitch === 'boolean' ? config.preservesPitch : !isSlowAesthetic;

    return {
      speed,
      defaultSpeed: speed,
      preservesPitch,
    };
  }

  public enforcePlaybackRateAndPitch = () => {
    if (!this.audioElement) return;

    const { speed, defaultSpeed, preservesPitch } = this.computeEffectivePlaybackSettings(
      this.currentEffectsConfig
    );

    try {
      // Only write HTMLMediaElement rate/pitch when values actually changed to prevent
      // resetting Android WebView's WSOLA time-stretcher mid-stream.
      if (Math.abs((this.audioElement.defaultPlaybackRate ?? 1.0) - defaultSpeed) > 0.0001) {
        this.audioElement.defaultPlaybackRate = defaultSpeed;
      }
      if (Math.abs((this.audioElement.playbackRate ?? 1.0) - speed) > 0.0001) {
        this.audioElement.playbackRate = speed;
      }

      const pitchEl = this.audioElement as unknown as {
        preservesPitch?: boolean;
        mozPreservesPitch?: boolean;
        webkitPreservesPitch?: boolean;
      };
      if (pitchEl.preservesPitch !== preservesPitch) {
        pitchEl.preservesPitch = preservesPitch;
      }
      if ('mozPreservesPitch' in pitchEl && pitchEl.mozPreservesPitch !== preservesPitch) {
        pitchEl.mozPreservesPitch = preservesPitch;
      }
      if ('webkitPreservesPitch' in pitchEl && pitchEl.webkitPreservesPitch !== preservesPitch) {
        pitchEl.webkitPreservesPitch = preservesPitch;
      }
    } catch {
      // ignore unsupported browser pitch properties
    }
  };

  private scheduleContextResume() {
    if (!this.audioCtx) return;
    const state = this.audioCtx.state as string;
    if (state !== 'suspended' && state !== 'interrupted') return;
    const nowMs = Date.now();
    if (nowMs - this.lastResumeAttemptMs < 250 && this.resumePromise) return;
    this.lastResumeAttemptMs = nowMs;
    void this.resumeContext();
  }

  public async resumeContext() {
    if (!this.audioCtx) return;
    const state = this.audioCtx.state as string;
    if (state !== 'suspended' && state !== 'interrupted') return;

    if (this.resumePromise) {
      return this.resumePromise;
    }

    this.resumePromise = (async () => {
      try {
        await this.audioCtx?.resume();
      } catch (err) {
        console.warn('Could not resume audio context', err);
      } finally {
        this.resumePromise = null;
      }
    })();

    return this.resumePromise;
  }

  public async loadAudio(blobOrUrl: Blob | string, initialPosition?: number): Promise<void> {
    if (!blobOrUrl) return;
    if (typeof Blob !== 'undefined' && blobOrUrl instanceof Blob && blobOrUrl.size === 0) {
      console.warn('Cannot load empty audio blob (0 bytes)');
      return;
    }
    if (typeof blobOrUrl === 'string' && (!blobOrUrl.trim() || blobOrUrl === 'about:blank')) {
      return;
    }

    this.loadGeneration += 1;
    const expectedGeneration = this.loadGeneration;

    this.init();
    if (!this.audioElement) return;

    this.currentSource = blobOrUrl;
    this.setupWebAudioNodes();

    // Update element src synchronously under loadGeneration before awaiting resumeContext
    // so rapid consecutive loadAudio() calls never race or load stale tracks.
    this.hasRetriedWithoutCors = false;
    const oldUrl = this.currentObjectUrl;

    if (typeof Blob !== 'undefined' && blobOrUrl instanceof Blob) {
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
      this.audioElement.src = String(blobOrUrl);
    }

    if (oldUrl && oldUrl !== this.currentObjectUrl) {
      try {
        URL.revokeObjectURL(oldUrl);
      } catch {
        // ignore
      }
    }

    if (typeof initialPosition === 'number' && initialPosition > 0) {
      const applyPos = () => {
        if (this.audioElement && this.loadGeneration === expectedGeneration) {
          this.audioElement.currentTime = initialPosition;
          this.currentTime = initialPosition;
        }
      };
      this.audioElement.addEventListener('loadedmetadata', applyPos, { once: true });
    }

    this.enforcePlaybackRateAndPitch();
    this.audioElement.load();
    this.applyEffectsToGraph(this.currentEffectsConfig);

    await this.resumeContext();
    if (this.loadGeneration !== expectedGeneration) return;
  }

  public async play(): Promise<void> {
    this.init();
    this.setupWebAudioNodes();

    const expectedLoadGen = this.loadGeneration;
    this.playGeneration += 1;
    const expectedPlayGen = this.playGeneration;

    await this.resumeContext();

    if (this.loadGeneration !== expectedLoadGen || this.playGeneration !== expectedPlayGen) {
      return;
    }

    if (!this.audioElement) return;

    if (!this.hasSource()) {
      this.isPlaying = false;
      throw new Error('The element has no supported sources.');
    }

    this.enforcePlaybackRateAndPitch();
    this.applyEffectsToGraph(this.currentEffectsConfig);

    try {
      await this.audioElement.play();
      if (this.loadGeneration !== expectedLoadGen || this.playGeneration !== expectedPlayGen || !this.hasSource()) {
        try {
          this.audioElement.pause();
        } catch {
          // ignore
        }
        this.isPlaying = false;
        return;
      }
      this.enforcePlaybackRateAndPitch();
      this.isPlaying = true;
    } catch (e: unknown) {
      if (typeof DOMException !== 'undefined' && e instanceof DOMException && e.name === 'AbortError') {
        return;
      }
      console.warn('Play prevented or failed', e);
      AppLogger.warning('AudioEngine', 'audio_play_failed', e instanceof Error ? e.message : 'Audio play failed');
      this.isPlaying = false;
      throw e;
    }
  }

  public pause(): void {
    this.playGeneration += 1;
    if (this.audioElement) {
      this.audioElement.pause();
    }
    this.isPlaying = false;
  }

  public seek(seconds: number): void {
    if (this.audioElement && isFinite(seconds)) {
      const dur =
        isFinite(this.audioElement.duration) && this.audioElement.duration > 0
          ? this.audioElement.duration
          : seconds;
      const target = Math.max(0, Math.min(seconds, dur));
      this.audioElement.currentTime = target;
      this.currentTime = target;
    }
  }

  public setFadeMultiplier(multiplier: number): void {
    const clamped = clamp(multiplier, 0, 1);
    this.fadeMultiplier = clamped;

    if (this.masterGain && this.audioCtx) {
      const baseVol =
        typeof this.currentEffectsConfig.volume === 'number'
          ? clamp(this.currentEffectsConfig.volume, 0, 1)
          : 1.0;
      this.setParamSmooth(this.masterGain.gain, baseVol * this.fadeMultiplier, 0.04);
    }
  }

  public resetFadeMultiplier(): void {
    this.setFadeMultiplier(1.0);
  }

  public setVolume(val: number): void {
    const clamped = clamp(val, 0, 1);
    this.currentEffectsConfig.volume = clamped;

    if (this.masterGain && this.audioCtx) {
      this.setParamSmooth(this.masterGain.gain, clamped * this.fadeMultiplier, 0.02);
    }
  }

  private applyEffectsToGraph(config: AudioEffectsConfig): void {
    if (this.isPartyModeActive) {
      this.enforcePlaybackRateAndPitch();
      this.setParamSmooth(this.inputGain?.gain, 1.0, 0.02);
      this.setParamSmooth(this.bassFilter?.gain, 0, 0.02);
      this.setParamSmooth(this.trebleFilter?.gain, 0, 0.02);
      this.setParamSmooth(this.reverbInputGain?.gain, 0.0, 0.02);
      this.setParamSmooth(this.reverbWetGain?.gain, 0.0, 0.02);
      this.setParamSmooth(this.dryGain?.gain, 1.0, 0.02);
      this.setParamSmooth(this.echoInputGain?.gain, 0.0, 0.02);
      this.setParamSmooth(this.echoWetGain?.gain, 0.0, 0.02);
      this.setParamSmooth(this.delayFeedback?.gain, 0.0, 0.02);
      this.scheduleReverbDisconnect();
      this.scheduleEchoDisconnect();

      const vol = clamp(typeof config.volume === 'number' ? config.volume : 1.0, 0, 1);
      this.setParamSmooth(this.masterGain?.gain, vol * this.fadeMultiplier, 0.02);
      return;
    }

    if (this.audioElement) {
      this.enforcePlaybackRateAndPitch();
    }

    if (!this.audioCtx) return;

    const effectsActive = config.isEnabled !== false;
    const rawBass = effectsActive ? clamp(config.bassGain || 0, -50, 50) : 0;
    const rawTreble = effectsActive ? clamp(config.trebleGain || 0, -50, 50) : 0;

    const bassDb = Math.abs(rawBass) < 0.1 ? 0 : clamp((rawBass / 50) * 10, -12, 10);
    const trebleDb = Math.abs(rawTreble) < 0.1 ? 0 : clamp((rawTreble / 50) * 9, -12, 9);

    const reverbWet = effectsActive ? clamp(config.reverbWet || 0, 0, 1) : 0;
    const echoWet = effectsActive ? clamp(config.echoWet || 0, 0, 1) : 0;

    // Gentle pre-EQ headroom trim only when positive EQ boosts exceed +1dB so filters stay linear.
    const maxPositiveEq = Math.max(0, bassDb, trebleDb);
    const inputTrim = maxPositiveEq > 1 ? Math.pow(10, -(maxPositiveEq - 1) * 0.025) : 1.0;

    this.setParamSmooth(this.inputGain?.gain, inputTrim, 0.025);
    this.setParamSmooth(this.bassFilter?.gain, bassDb, 0.025);
    this.setParamSmooth(this.trebleFilter?.gain, trebleDb, 0.025);

    const reverbEnabled = reverbWet > 0.001;
    const echoEnabled = echoWet > 0.001;
    const dryLevel = !reverbEnabled && !echoEnabled
      ? 1.0
      : Math.max(0.55, 1.0 - reverbWet * 0.35 - echoWet * 0.12);

    this.setParamSmooth(this.dryGain?.gain, dryLevel, 0.025);

    if (reverbEnabled) {
      this.ensureReverbNodes();
      this.setParamSmooth(this.reverbInputGain?.gain, 1.0, 0.025);
      this.setParamSmooth(this.reverbWetGain?.gain, reverbWet * 0.55, 0.025);
    } else {
      this.setParamSmooth(this.reverbInputGain?.gain, 0.0, 0.02);
      this.setParamSmooth(this.reverbWetGain?.gain, 0.0, 0.02);
      this.scheduleReverbDisconnect();
    }

    if (echoEnabled) {
      this.ensureEchoNodes();
      this.setParamSmooth(this.echoInputGain?.gain, 1.0, 0.025);
      this.setParamSmooth(this.echoWetGain?.gain, echoWet * 0.42, 0.025);
      this.setParamSmooth(this.delayFeedback?.gain, 0.30, 0.025);
    } else {
      this.setParamSmooth(this.echoInputGain?.gain, 0.0, 0.02);
      this.setParamSmooth(this.echoWetGain?.gain, 0.0, 0.02);
      this.setParamSmooth(this.delayFeedback?.gain, 0.0, 0.02);
      this.scheduleEchoDisconnect();
    }

    const vol = clamp(typeof config.volume === 'number' ? config.volume : 1.0, 0, 1);
    this.setParamSmooth(this.masterGain?.gain, vol * this.fadeMultiplier, 0.02);
  }

  public applyEffects(config: AudioEffectsConfig): void {
    const speed = clamp(config.playbackRate || 1.0, 0.5, 1.5);
    const isSlowAesthetic =
      config.presetName === 'Slow + Reverb' ||
      config.presetName === 'Slow' ||
      config.presetName === 'Dreamy' ||
      config.presetName === 'Night' ||
      config.presetName === 'Cinematic' ||
      (speed < 0.98 && config.presetName !== 'Normal');

    const preservesPitch =
      typeof config.preservesPitch === 'boolean' ? config.preservesPitch : !isSlowAesthetic;

    const isEnabled =
      typeof config.isEnabled === 'boolean'
        ? config.isEnabled
        : config.presetName !== 'Normal' ||
          speed !== 1.0 ||
          (config.reverbWet || 0) > 0.01 ||
          (config.echoWet || 0) > 0.01 ||
          config.bassGain !== 0 ||
          config.trebleGain !== 0;

    this.currentEffectsConfig = {
      ...config,
      playbackRate: speed,
      preservesPitch,
      isEnabled,
    };

    PersistentSettingsService.saveAudioEffects(this.currentEffectsConfig);
    this.applyEffectsToGraph(this.currentEffectsConfig);
  }

  public setPartyNeutralOverride(enabled: boolean): void {
    this.isPartyModeActive = enabled;
    this.partyDriftSpeed = 1.0;

    if (enabled) {
      this.applyEffectsToGraph(this.currentEffectsConfig);
    } else {
      this.applyEffectsToGraph(this.currentEffectsConfig);
    }
  }

  public setPartyDriftSpeed(rate: number): void {
    if (!this.isPartyModeActive) return;
    this.partyDriftSpeed = clamp(rate, 0.95, 1.05);
    if (this.audioElement) {
      this.enforcePlaybackRateAndPitch();
    }
  }

  public getCurrentEffects(): AudioEffectsConfig {
    return { ...this.currentEffectsConfig };
  }

  public dispose(): void {
    this.loadGeneration += 1;
    this.playGeneration += 1;
    this.pause();

    if (this.audioElement) {
      try {
        this.audioElement.removeAttribute('src');
        this.audioElement.src = '';
      } catch {
        // ignore
      }
    }

    if (this.currentObjectUrl) {
      try {
        URL.revokeObjectURL(this.currentObjectUrl);
      } catch {
        // ignore
      }
      this.currentObjectUrl = null;
    }

    this.teardownWebAudioGraph();
    this.audioElement = null;
    this.isInitialized = false;
    this.currentSource = null;
    this.currentTime = 0;
    this.duration = 0;

    if (this.visibilityListenerAttached && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', this.handleVisibilityRecovery);
      this.visibilityListenerAttached = false;
    }
  }

  public getAudioBands(): AudioBands {
    if (!this.analyserNode || !this.timeDataBuffer || !this.freqDataBuffer) {
      const empty = new Uint8Array(128);
      return { bass: 0, low: 0, mid: 0, high: 0, volume: 0, rawFrequency: empty, rawTimeDomain: empty };
    }

    this.analyserNode.getByteTimeDomainData(this.timeDataBuffer as any);
    this.analyserNode.getByteFrequencyData(this.freqDataBuffer as any);

    let sumSq = 0;
    for (let i = 0; i < this.timeDataBuffer.length; i++) {
      const v = (this.timeDataBuffer[i] - 128) / 128;
      sumSq += v * v;
    }
    const volume = Math.sqrt(sumSq / this.timeDataBuffer.length);

    let bassSum = 0;
    let midSum = 0;
    let highSum = 0;
    const len = this.freqDataBuffer.length;
    const bassEnd = Math.floor(len * 0.15);
    const midEnd = Math.floor(len * 0.6);

    for (let i = 0; i < len; i++) {
      const val = this.freqDataBuffer[i] / 255;
      if (i < bassEnd) bassSum += val;
      else if (i < midEnd) midSum += val;
      else highSum += val;
    }

    const bass = bassEnd > 0 ? bassSum / bassEnd : 0;
    const mid = midEnd - bassEnd > 0 ? midSum / (midEnd - bassEnd) : 0;
    const high = len - midEnd > 0 ? highSum / (len - midEnd) : 0;

    return {
      bass,
      low: bass,
      mid,
      high,
      volume,
      rawFrequency: this.freqDataBuffer,
      rawTimeDomain: this.timeDataBuffer,
    };
  }

  public getAnalyserData(dataArray: Uint8Array): void {
    if (this.analyserNode && this.timeDataBuffer) {
      this.analyserNode.getByteTimeDomainData(dataArray as any);
    }
  }

  public getFrequencyData(dataArray: Uint8Array): void {
    if (this.analyserNode && this.freqDataBuffer) {
      this.analyserNode.getByteFrequencyData(dataArray as any);
    }
  }

  // Event subscription methods
  public onTimeUpdate(cb: (current: number, duration: number) => void): () => void {
    this.timeUpdateCallbacks.add(cb);
    return () => this.timeUpdateCallbacks.delete(cb);
  }

  public onPlayStateChange(cb: (playing: boolean) => void): () => void {
    this.playStateCallbacks.add(cb);
    return () => this.playStateCallbacks.delete(cb);
  }

  public onEnded(cb: () => void): () => void {
    this.endedCallbacks.add(cb);
    return () => this.endedCallbacks.delete(cb);
  }

  public onError(cb: (error: string) => void): () => void {
    this.errorCallbacks.add(cb);
    return () => this.errorCallbacks.delete(cb);
  }
}

export const audioEngine = new AudioEngine();
