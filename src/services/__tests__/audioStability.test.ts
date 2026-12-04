import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// ---------------------------------------------------------------------------
// Minimal Memory Storage + Web Audio + HTMLAudioElement test harness
// ---------------------------------------------------------------------------
class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

class MockAudioParam {
  public value: number;
  public calls: Array<{ method: string; args: any[] }> = [];

  constructor(initial = 0) {
    this.value = initial;
  }

  setValueAtTime(value: number, time: number) {
    this.calls.push({ method: 'setValueAtTime', args: [value, time] });
    this.value = value;
  }

  cancelScheduledValues(time: number) {
    this.calls.push({ method: 'cancelScheduledValues', args: [time] });
  }

  cancelAndHoldAtTime(time: number) {
    this.calls.push({ method: 'cancelAndHoldAtTime', args: [time] });
  }

  setTargetAtTime(target: number, startTime: number, timeConstant: number) {
    this.calls.push({ method: 'setTargetAtTime', args: [target, startTime, timeConstant] });
    this.value = target;
  }
}

class MockAudioNode {
  public kind: string;
  public connections = new Set<MockAudioNode>();

  constructor(kind: string) {
    this.kind = kind;
  }

  connect(dest: MockAudioNode): MockAudioNode {
    this.connections.add(dest);
    return dest;
  }

  disconnect(dest?: MockAudioNode): void {
    if (dest) {
      this.connections.delete(dest);
    } else {
      this.connections.clear();
    }
  }
}

class MockGainNode extends MockAudioNode {
  public gain = new MockAudioParam(1);
  constructor() {
    super('GainNode');
  }
}

class MockBiquadFilterNode extends MockAudioNode {
  public type = 'lowshelf';
  public frequency = new MockAudioParam(350);
  public Q = new MockAudioParam(1);
  public gain = new MockAudioParam(0);
  constructor() {
    super('BiquadFilterNode');
  }
}

class MockConvolverNode extends MockAudioNode {
  public buffer: any = null;
  public normalize = true;
  constructor() {
    super('ConvolverNode');
  }
}

class MockDelayNode extends MockAudioNode {
  public delayTime = new MockAudioParam(0);
  constructor() {
    super('DelayNode');
  }
}

class MockDynamicsCompressorNode extends MockAudioNode {
  public threshold = new MockAudioParam(-24);
  public knee = new MockAudioParam(30);
  public ratio = new MockAudioParam(12);
  public attack = new MockAudioParam(0.003);
  public release = new MockAudioParam(0.25);
  constructor() {
    super('DynamicsCompressorNode');
  }
}

class MockAnalyserNode extends MockAudioNode {
  public fftSize = 256;
  public frequencyBinCount = 128;
  public smoothingTimeConstant = 0.8;
  constructor() {
    super('AnalyserNode');
  }
  getByteTimeDomainData(arr: Uint8Array) {
    arr.fill(128);
  }
  getByteFrequencyData(arr: Uint8Array) {
    arr.fill(0);
  }
}

class MockAudioBuffer {
  public numberOfChannels: number;
  public length: number;
  public sampleRate: number;
  private channels: Float32Array[];

  constructor(numberOfChannels: number, length: number, sampleRate: number) {
    this.numberOfChannels = numberOfChannels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }

  getChannelData(ch: number): Float32Array {
    return this.channels[ch];
  }
}

class MockAudioContext {
  public static instances: MockAudioContext[] = [];
  public static sampleRateOverride = 48000;
  public static throwOnConstruct = false;
  public static throwOnCreateBiquadFilter = false;
  public static resumeDelayMs = 0;

  public state: string = 'running';
  public currentTime = 1.0;
  public sampleRate: number;
  public destination = new MockAudioNode('DestinationNode');

  public mediaSources: MockAudioNode[] = [];
  public gains: MockGainNode[] = [];
  public filters: MockBiquadFilterNode[] = [];
  public convolvers: MockConvolverNode[] = [];
  public delays: MockDelayNode[] = [];
  public compressors: MockDynamicsCompressorNode[] = [];
  public analysers: MockAnalyserNode[] = [];
  public createdBuffers: MockAudioBuffer[] = [];
  public resumeCount = 0;
  public closeCount = 0;
  private listeners = new Map<string, Set<() => void>>();

  constructor(public options?: any) {
    if (MockAudioContext.throwOnConstruct) {
      throw new Error('AudioContext blocked');
    }
    this.sampleRate = MockAudioContext.sampleRateOverride;
    MockAudioContext.instances.push(this);
  }

  addEventListener(type: string, fn: () => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }

  removeEventListener(type: string, fn: () => void) {
    this.listeners.get(type)?.delete(fn);
  }

  emitStateChange(nextState: string) {
    this.state = nextState;
    for (const fn of [...(this.listeners.get('statechange') || [])]) {
      fn();
    }
  }

  createMediaElementSource(_el: any) {
    const node = new MockAudioNode('MediaElementAudioSourceNode');
    this.mediaSources.push(node);
    return node;
  }

  createGain() {
    const node = new MockGainNode();
    this.gains.push(node);
    return node;
  }

  createBiquadFilter() {
    if (MockAudioContext.throwOnCreateBiquadFilter) {
      throw new Error('Biquad filter allocation failed');
    }
    const node = new MockBiquadFilterNode();
    this.filters.push(node);
    return node;
  }

  createConvolver() {
    const node = new MockConvolverNode();
    this.convolvers.push(node);
    return node;
  }

  createDelay(_maxDelay?: number) {
    const node = new MockDelayNode();
    this.delays.push(node);
    return node;
  }

  createDynamicsCompressor() {
    const node = new MockDynamicsCompressorNode();
    this.compressors.push(node);
    return node;
  }

  createAnalyser() {
    const node = new MockAnalyserNode();
    this.analysers.push(node);
    return node;
  }

  createBuffer(channels: number, length: number, sampleRate: number) {
    const buf = new MockAudioBuffer(channels, length, sampleRate);
    this.createdBuffers.push(buf);
    return buf;
  }

  async resume() {
    this.resumeCount += 1;
    if (MockAudioContext.resumeDelayMs > 0) {
      await new Promise((r) => setTimeout(r, MockAudioContext.resumeDelayMs));
    }
    this.state = 'running';
  }

  async close() {
    this.closeCount += 1;
    this.state = 'closed';
  }
}

class InstrumentedAudioElement {
  public src = '';
  public currentSrc = '';
  public crossOrigin: string | null = null;
  public preload = 'auto';
  public currentTime = 0;
  public duration = 200;
  public paused = true;
  public error: { code: number; message: string } | null = null;
  public attributes = new Map<string, string>();
  public listeners = new Map<string, Array<(...args: any[]) => void>>();

  private _defaultPlaybackRate = 1.0;
  private _playbackRate = 1.0;
  private _preservesPitch = true;

  public rateWrites = 0;
  public defaultRateWrites = 0;
  public pitchWrites = 0;
  public loadCalls = 0;
  public playCalls = 0;
  public pauseCalls = 0;

  get defaultPlaybackRate() {
    return this._defaultPlaybackRate;
  }
  set defaultPlaybackRate(v: number) {
    this.defaultRateWrites += 1;
    this._defaultPlaybackRate = v;
  }

  get playbackRate() {
    return this._playbackRate;
  }
  set playbackRate(v: number) {
    this.rateWrites += 1;
    this._playbackRate = v;
  }

  get preservesPitch() {
    return this._preservesPitch;
  }
  set preservesPitch(v: boolean) {
    this.pitchWrites += 1;
    this._preservesPitch = v;
  }

  addEventListener(type: string, fn: (...args: any[]) => void, options?: { once?: boolean }) {
    const arr = this.listeners.get(type) || [];
    if (options?.once) {
      const wrapper = (...args: any[]) => {
        this.listeners.set(
          type,
          (this.listeners.get(type) || []).filter((f) => f !== wrapper)
        );
        fn(...args);
      };
      arr.push(wrapper);
    } else {
      arr.push(fn);
    }
    this.listeners.set(type, arr);
  }

  emit(type: string) {
    for (const fn of [...(this.listeners.get(type) || [])]) {
      fn();
    }
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === 'src') {
      this.src = '';
      this.currentSrc = '';
    }
  }

  load() {
    this.loadCalls += 1;
    this.currentSrc = this.src;
    if (this.src) {
      this.emit('loadedmetadata');
    }
  }

  async play() {
    this.playCalls += 1;
    this.paused = false;
    this.emit('play');
  }

  pause() {
    this.pauseCalls += 1;
    this.paused = true;
    this.emit('pause');
  }
}

if (!(globalThis as any).localStorage) {
  (globalThis as any).localStorage = new MemoryStorage();
}
if (!(globalThis as any).sessionStorage) {
  (globalThis as any).sessionStorage = new MemoryStorage();
}
if (!(globalThis as any).window) {
  (globalThis as any).window = {
    localStorage: (globalThis as any).localStorage,
    sessionStorage: (globalThis as any).sessionStorage,
    location: { origin: 'https://jtec.app', href: 'https://jtec.app/', pathname: '/', search: '' },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

import { audioEngine } from '../audioEngine';
import { PartyAudioEngineClass } from '../../party/PartyAudioEngine';
import { AudioEffectsConfig } from '../../types/music';

const NORMAL_CONFIG: AudioEffectsConfig = {
  presetName: 'Normal',
  playbackRate: 1.0,
  reverbWet: 0.0,
  echoWet: 0.0,
  bassGain: 0,
  trebleGain: 0,
  volume: 1.0,
  preservesPitch: true,
  isEnabled: false,
};

const SLOW_REVERB_CONFIG: AudioEffectsConfig = {
  presetName: 'Slow + Reverb',
  playbackRate: 0.85,
  reverbWet: 0.65,
  echoWet: 0.15,
  bassGain: 15,
  trebleGain: -8,
  volume: 0.95,
  preservesPitch: false,
  isEnabled: true,
};

const CINEMATIC_CONFIG: AudioEffectsConfig = {
  presetName: 'Cinematic',
  playbackRate: 0.9,
  reverbWet: 0.7,
  echoWet: 0.25,
  bassGain: 20,
  trebleGain: 10,
  volume: 1.0,
  preservesPitch: false,
  isEnabled: true,
};

const BASS_BOOST_CONFIG: AudioEffectsConfig = {
  presetName: 'Bass',
  playbackRate: 1.0,
  reverbWet: 0.0,
  echoWet: 0.0,
  bassGain: 28,
  trebleGain: 0,
  volume: 1.0,
  preservesPitch: true,
  isEnabled: true,
};

const EXTREME_CUSTOM_CONFIG: AudioEffectsConfig = {
  presetName: 'Custom',
  playbackRate: 0.78,
  reverbWet: 1.0,
  echoWet: 1.0,
  bassGain: 50,
  trebleGain: 50,
  volume: 1.0,
  preservesPitch: false,
  isEnabled: true,
};

describe('JTEC Music Audio Stability & Signal Integrity Suite', () => {
  let prevAudio: any;
  let prevAudioCtx: any;
  let prevWebkitAudioCtx: any;
  let prevCreateObjectURL: any;
  let prevRevokeObjectURL: any;
  let createdUrls: string[] = [];
  let revokedUrls: string[] = [];

  beforeEach(() => {
    prevAudio = (globalThis as any).Audio;
    prevAudioCtx = (globalThis as any).window.AudioContext;
    prevWebkitAudioCtx = (globalThis as any).window.webkitAudioContext;
    prevCreateObjectURL = (globalThis as any).URL.createObjectURL;
    prevRevokeObjectURL = (globalThis as any).URL.revokeObjectURL;

    createdUrls = [];
    revokedUrls = [];
    MockAudioContext.instances = [];
    MockAudioContext.sampleRateOverride = 48000;
    MockAudioContext.throwOnConstruct = false;
    MockAudioContext.throwOnCreateBiquadFilter = false;
    MockAudioContext.resumeDelayMs = 0;

    (globalThis as any).Audio = InstrumentedAudioElement;
    (globalThis as any).window.AudioContext = MockAudioContext;
    (globalThis as any).window.webkitAudioContext = MockAudioContext;
    (globalThis as any).URL.createObjectURL = (blob: Blob) => {
      const url = `blob:stability-${createdUrls.length + 1}-${blob.size}`;
      createdUrls.push(url);
      return url;
    };
    (globalThis as any).URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };

    audioEngine.dispose();
    (audioEngine as any).constructor.cachedWarmImpulses?.clear();
    audioEngine.applyEffects(NORMAL_CONFIG);
  });

  afterEach(() => {
    audioEngine.dispose();
    (globalThis as any).Audio = prevAudio;
    (globalThis as any).window.AudioContext = prevAudioCtx;
    (globalThis as any).window.webkitAudioContext = prevWebkitAudioCtx;
    (globalThis as any).URL.createObjectURL = prevCreateObjectURL;
    (globalThis as any).URL.revokeObjectURL = prevRevokeObjectURL;
  });

  test('1. Core signal graph includes soft-knee output limiter and skips lazy reverb/echo when Normal', async () => {
    await audioEngine.loadAudio('https://cdn.example.com/clean.mp3');
    const ctx = MockAudioContext.instances[0];
    assert.ok(ctx, 'AudioContext should be constructed once');
    assert.deepEqual(ctx.options, { latencyHint: 'playback' });
    assert.equal(ctx.mediaSources.length, 1);
    assert.equal(ctx.compressors.length, 1, 'Safety DynamicsCompressorNode limiter must be attached');
    assert.equal(ctx.convolvers.length, 0, 'ConvolverNode must NOT be created in Normal mode');
    assert.equal(ctx.delays.length, 0, 'DelayNode must NOT be created in Normal mode');

    const eng = audioEngine as any;
    assert.equal(eng.sourceNode.connections.has(eng.analyserNode), true);
    assert.equal(eng.sourceNode.connections.has(eng.inputGain), true);
    assert.equal(eng.inputGain.connections.has(eng.bassFilter), true);
    assert.equal(eng.bassFilter.connections.has(eng.trebleFilter), true);
    assert.equal(eng.trebleFilter.connections.has(eng.dryGain), true);
    assert.equal(eng.dryGain.connections.has(eng.mixBusGain), true);
    assert.equal(eng.mixBusGain.connections.has(eng.limiterNode), true);
    assert.equal(eng.limiterNode.connections.has(eng.masterGain), true);
    assert.equal(eng.masterGain.connections.has(ctx.destination), true);
    assert.equal(eng.limiterNode.threshold.value < 0, true);
    assert.equal(eng.limiterNode.ratio.value >= 12, true);
  });

  test('2. Clipping & headroom protection under Bass, Cinematic, and Extreme Custom presets plus pre-delayed IR', async () => {
    await audioEngine.loadAudio('https://cdn.example.com/track.mp3');
    await audioEngine.play();

    audioEngine.applyEffects(BASS_BOOST_CONFIG);
    const eng = audioEngine as any;
    assert.equal(eng.inputGain.gain.value < 1.0, true, 'Positive bass boost must trigger gentle headroom trim');
    assert.equal(eng.bassFilter.gain.value <= 10, true, 'Bass shelf gain must stay capped safely <= +10 dB');
    assert.equal(eng.dryGain.gain.value, 1.0);

    audioEngine.applyEffects(EXTREME_CUSTOM_CONFIG);
    assert.equal(eng.bassFilter.gain.value <= 10, true);
    assert.equal(eng.trebleFilter.gain.value <= 9, true);
    assert.equal(eng.dryGain.gain.value >= 0.5 && eng.dryGain.gain.value < 0.7, true, 'Dry level compensates when wet buses peak');
    assert.equal(eng.reverbWetGain.gain.value <= 0.55, true, 'Reverb wet gain bounded to prevent clipping');
    assert.equal(eng.echoWetGain.gain.value <= 0.42, true, 'Echo wet gain bounded to prevent clipping');
    assert.equal(eng.delayFeedback.gain.value <= 0.32, true, 'Echo feedback safely damped below runaway threshold');
    assert.ok(eng.delayFeedbackFilter, 'Echo feedback loop must include low-pass damping filter');
    assert.equal(eng.delayFeedbackFilter.type, 'lowpass');

    // Verify impulse response has silent pre-delay preventing comb cancellation at i=0
    const ir = eng.convolver.buffer as MockAudioBuffer;
    assert.ok(ir);
    assert.equal(ir.getChannelData(0)[0], 0);
    assert.equal(ir.getChannelData(1)[0], 0);

    audioEngine.applyEffects(CINEMATIC_CONFIG);
    assert.equal(eng.isReverbConnected, true);
    assert.equal(eng.isEchoConnected, true);
  });

  test('3. Disabling effects or resetting to Normal returns clean untouched playback and disconnects DSP branches', async () => {
    await audioEngine.loadAudio('https://cdn.example.com/track.mp3');
    await audioEngine.play();

    audioEngine.applyEffects(SLOW_REVERB_CONFIG);
    const eng = audioEngine as any;
    assert.equal(eng.isReverbConnected, true);
    assert.equal(eng.isEchoConnected, true);
    assert.equal(eng.audioElement.playbackRate, 0.85);
    assert.equal(eng.audioElement.preservesPitch, false);

    // Explicitly disable effects while keeping non-neutral field values in config
    audioEngine.applyEffects({
      ...SLOW_REVERB_CONFIG,
      isEnabled: false,
    });

    assert.equal(eng.audioElement.playbackRate, 1.0);
    assert.equal(eng.audioElement.preservesPitch, true);
    assert.equal(eng.inputGain.gain.value, 1.0);
    assert.equal(eng.bassFilter.gain.value, 0);
    assert.equal(eng.trebleFilter.gain.value, 0);
    assert.equal(eng.dryGain.gain.value, 1.0);
    assert.equal(eng.reverbWetGain.gain.value, 0);
    assert.equal(eng.echoWetGain.gain.value, 0);
    assert.equal(eng.delayFeedback.gain.value, 0);

    // Wait for timed clean branch disconnection (150ms + buffer)
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(eng.isReverbConnected, false, 'Reverb branch must disconnect from graph when disabled');
    assert.equal(eng.isEchoConnected, false, 'Echo branch must disconnect from graph when disabled');
    assert.equal(eng.trebleFilter.connections.has(eng.reverbInputGain), false);
    assert.equal(eng.trebleFilter.connections.has(eng.echoInputGain), false);
    assert.equal(eng.trebleFilter.connections.has(eng.dryGain), true, 'Dry spine stays connected');

    // Reset back to Normal preset cleanly
    audioEngine.applyEffects(NORMAL_CONFIG);
    assert.equal(eng.audioElement.playbackRate, 1.0);
    assert.equal(eng.audioElement.preservesPitch, true);
  });

  test('4. Repeated preset switching creates zero duplicate AudioContexts/nodes and skips redundant AudioParam writes', async () => {
    await audioEngine.loadAudio('https://cdn.example.com/track.mp3');
    await audioEngine.play();

    const presets: AudioEffectsConfig[] = [
      NORMAL_CONFIG,
      { ...NORMAL_CONFIG, presetName: 'Slow', playbackRate: 0.85, bassGain: 5, preservesPitch: false, isEnabled: true },
      SLOW_REVERB_CONFIG,
      { ...SLOW_REVERB_CONFIG, presetName: 'Dreamy', playbackRate: 0.88, reverbWet: 0.75, echoWet: 0.25, bassGain: 8, trebleGain: 12 },
      { ...SLOW_REVERB_CONFIG, presetName: 'Night', playbackRate: 0.78, reverbWet: 0.70, echoWet: 0.20, bassGain: 18, trebleGain: -12 },
      BASS_BOOST_CONFIG,
      CINEMATIC_CONFIG,
      EXTREME_CUSTOM_CONFIG,
      SLOW_REVERB_CONFIG,
    ];

    for (const preset of presets) {
      audioEngine.applyEffects(preset);
    }

    assert.equal(MockAudioContext.instances.length, 1);
    const ctx = MockAudioContext.instances[0];
    assert.equal(ctx.convolvers.length, 1, 'Reverb ConvolverNode must be reused without duplicates');
    assert.equal(ctx.delays.length, 1, 'Echo DelayNode must be reused without duplicates');

    const eng = audioEngine as any;
    const bassCallsBefore = eng.bassFilter.gain.calls.length;
    const wetCallsBefore = eng.reverbWetGain.gain.calls.length;

    // Applying identical config again must not spam AudioParam automation
    audioEngine.applyEffects(SLOW_REVERB_CONFIG);
    assert.equal(eng.bassFilter.gain.calls.length, bassCallsBefore);
    assert.equal(eng.reverbWetGain.gain.calls.length, wetCallsBefore);

    // Smooth automation check: during active playback, previous transition used cancelAndHoldAtTime/setTargetAtTime
    assert.equal(
      eng.bassFilter.gain.calls.some((c: any) => c.method === 'setTargetAtTime'),
      true
    );
  });

  test('5. Slow preset playbackRate and preservesPitch remain stable without redundant setter churn', async () => {
    await audioEngine.loadAudio('https://cdn.example.com/slow.mp3');
    audioEngine.applyEffects(SLOW_REVERB_CONFIG);

    const el = (audioEngine as any).audioElement as InstrumentedAudioElement;
    assert.equal(el.playbackRate, 0.85);
    assert.equal(el.preservesPitch, false);

    const rateWritesAfterApply = el.rateWrites;
    const pitchWritesAfterApply = el.pitchWrites;

    // Simulate WebView lifecycle media events firing multiple times
    el.emit('loadstart');
    el.emit('loadedmetadata');
    el.emit('loadeddata');
    el.emit('canplay');
    await audioEngine.play();

    assert.equal(el.rateWrites, rateWritesAfterApply, 'Unchanged playbackRate must not be re-assigned on media events');
    assert.equal(el.pitchWrites, pitchWritesAfterApply, 'Unchanged preservesPitch must not be re-assigned on media events');
    assert.equal(el.playbackRate, 0.85);
    assert.equal(el.preservesPitch, false);
  });

  test('6. Rapid consecutive loadAudio / play calls discard stale loads and revoke old blob URLs', async () => {
    MockAudioContext.resumeDelayMs = 20;

    const blob1 = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/mp3' });
    const blob2 = new Blob([new Uint8Array([4, 5, 6, 7])], { type: 'audio/mp3' });

    const p1 = audioEngine.loadAudio(blob1, 35);
    const p2 = audioEngine.loadAudio(blob2, 12);
    await Promise.all([p1, p2]);

    const el = (audioEngine as any).audioElement as InstrumentedAudioElement;
    assert.equal(revokedUrls.includes('blob:stability-1-3'), true, 'Previous blob URL must be revoked');
    assert.equal(el.src, 'blob:stability-2-4', 'Newest track must win src assignment');
    assert.equal(el.currentTime, 12, 'Only newest initialPosition may apply');
  });

  test('7. Failed Web Audio DSP setup connects emergency destination bypass so playback never goes silent', async () => {
    MockAudioContext.throwOnCreateBiquadFilter = true;

    await audioEngine.loadAudio('https://cdn.example.com/fallback.mp3');
    await audioEngine.play();

    const ctx = MockAudioContext.instances[0];
    assert.ok(ctx);
    assert.equal(ctx.mediaSources.length, 1);
    assert.equal(
      ctx.mediaSources[0].connections.has(ctx.destination),
      true,
      'Emergency direct sourceNode -> destination bypass must keep audio audible on DSP init error'
    );
    assert.equal(audioEngine.isPlaying, true);
  });

  test('8. Interrupted or suspended AudioContext recovers automatically while playing, but stays quiet when paused', async () => {
    await audioEngine.loadAudio('https://cdn.example.com/recover.mp3');
    const ctx = MockAudioContext.instances[0];

    // While paused, suspended state should NOT force context resume
    ctx.emitStateChange('suspended');
    assert.equal(ctx.resumeCount, 0);

    await audioEngine.play();
    const resumesAfterPlay = ctx.resumeCount;

    // While actively playing, Android WebView 'interrupted' or 'suspended' state must trigger recovery
    ctx.emitStateChange('interrupted');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(ctx.resumeCount, resumesAfterPlay + 1);
    assert.equal(ctx.state, 'running');
  });

  test('9. Party isolation preserves independent PartyAudioEngine and cleans obsolete native-player hooks across source', async () => {
    await audioEngine.loadAudio('https://cdn.example.com/normal.mp3');
    audioEngine.applyEffects(SLOW_REVERB_CONFIG);

    const partyEngine = new PartyAudioEngineClass();
    await partyEngine.loadTrack('https://cdn.example.com/party.mp3');
    partyEngine.setDriftSpeed(1.03);

    // Enable party neutral override on normal engine: does not overwrite saved effects preset
    audioEngine.setPartyNeutralOverride(true);
    const eng = audioEngine as any;
    assert.equal(eng.audioElement.playbackRate, 1.0);
    assert.equal(audioEngine.getCurrentEffects().presetName, 'Slow + Reverb');

    audioEngine.setPartyNeutralOverride(false);
    assert.equal(eng.audioElement.playbackRate, 0.85);
    assert.notEqual(eng.audioElement, partyEngine.getAudioElement());
    partyEngine.stopAndUnload();

    // Verify no obsolete native audio player references remain in main playback modules
    const audioEngineSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/services/audioEngine.ts'), 'utf8');
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    const settingsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/screens/SettingsScreen.tsx'), 'utf8');

    for (const forbidden of [
      'audioEngine.isAndroidNative',
      'isUsingNativePlaylist',
      'syncNativeQueue',
      'cacheLocalTrackForNative',
      'refreshNativeNotification',
      'ExoPlayer',
      'Media3',
      'JtecAudioPlayer',
    ]) {
      assert.equal(audioEngineSrc.includes(forbidden), false, `audioEngine.ts must not contain ${forbidden}`);
      assert.equal(appSrc.includes(forbidden), false, `App.tsx must not contain ${forbidden}`);
      assert.equal(settingsSrc.includes(forbidden), false, `SettingsScreen.tsx must not contain ${forbidden}`);
    }
  });
});
