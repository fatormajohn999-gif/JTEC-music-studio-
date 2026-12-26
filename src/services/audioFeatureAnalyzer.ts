// ==============================================================================
// JTEC MUSIC — LIGHTWEIGHT BOUNDED AUDIO-SAMPLE ANALYZER
// ==============================================================================
// Performs a tiny HTTP Range read (max 256 KB, short timeout) against a song's
// audio URL and decodes it via Web Audio API when CORS and browser support allow.
// NEVER downloads full audio files or entire libraries into memory.
// Explicitly and honestly reports `{ available: false, reason }` whenever audio
// decoding is unavailable so callers fall back transparently to metadata analysis.

export interface BoundedAudioFeatures {
  available: boolean;
  source: 'bounded_audio_sample' | 'unavailable';
  reason?: string;
  sampleBytes?: number;
  analyzedSeconds?: number;
  energyLevel?: 'low' | 'medium' | 'high';
  brightnessLevel?: 'dark' | 'balanced' | 'bright';
  dynamicLevel?: 'calm' | 'moderate' | 'dynamic';
  rms?: number;
  peak?: number;
  zeroCrossingRate?: number;
  summary?: string;
}

const DEFAULT_MAX_BYTES = 262_144; // 256 KB bounded sample
const DEFAULT_TIMEOUT_MS = 4500;

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * Pure PCM sample feature computation (unit-testable in Node/Bun without Web Audio).
 */
export function computeAudioSampleFeatures(
  samples: Float32Array,
  sampleRate = 44100,
  sampleBytes = 0
): BoundedAudioFeatures {
  if (!samples || samples.length < 256) {
    return {
      available: false,
      source: 'unavailable',
      reason: 'Decoded audio sample was too short for feature analysis.',
    };
  }

  let sumSq = 0;
  let peak = 0;
  let zeroCrossings = 0;
  let prev = samples[0];

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const abs = Math.abs(s);
    if (abs > peak) peak = abs;
    sumSq += s * s;
    if (i > 0 && ((prev >= 0 && s < 0) || (prev < 0 && s >= 0))) {
      zeroCrossings += 1;
    }
    prev = s;
  }

  const rms = Math.sqrt(sumSq / samples.length);
  const zcr = zeroCrossings / samples.length;
  const crestFactor = rms > 0.0001 ? peak / rms : 1;

  const energyLevel: 'low' | 'medium' | 'high' =
    rms < 0.08 ? 'low' : rms < 0.18 ? 'medium' : 'high';
  const brightnessLevel: 'dark' | 'balanced' | 'bright' =
    zcr < 0.045 ? 'dark' : zcr < 0.11 ? 'balanced' : 'bright';
  const dynamicLevel: 'calm' | 'moderate' | 'dynamic' =
    crestFactor < 3.2 ? 'calm' : crestFactor < 5.2 ? 'moderate' : 'dynamic';

  const analyzedSeconds = round3(samples.length / Math.max(1, sampleRate));
  const summary = `${energyLevel} energy, ${brightnessLevel} tone, ${dynamicLevel} dynamics (${analyzedSeconds.toFixed(1)}s sample)`;

  return {
    available: true,
    source: 'bounded_audio_sample',
    sampleBytes: sampleBytes || undefined,
    analyzedSeconds,
    energyLevel,
    brightnessLevel,
    dynamicLevel,
    rms: round3(rms),
    peak: round3(peak),
    zeroCrossingRate: round3(zcr),
    summary,
  };
}

/**
 * Fetches at most `maxBytes` (default 256 KB) of the track via HTTP Range request
 * and decodes it in browser Web Audio API. Always safe on mobile and fails honestly.
 */
export async function analyzeTrackAudioSample(
  audioUrl: string | null | undefined,
  options: {
    maxBytes?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    signal?: AbortSignal;
  } = {}
): Promise<BoundedAudioFeatures> {
  const cleanUrl = String(audioUrl || '').trim();
  if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
    return {
      available: false,
      source: 'unavailable',
      reason: 'No valid HTTP(S) audio URL available; falling back to metadata analysis.',
    };
  }

  const AudioCtx =
    typeof window !== 'undefined'
      ? window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      : undefined;

  if (!AudioCtx) {
    return {
      available: false,
      source: 'unavailable',
      reason: 'Web Audio API unavailable in this environment; using metadata analysis.',
    };
  }

  const maxBytes = Math.min(Math.max(options.maxBytes ?? DEFAULT_MAX_BYTES, 32_768), 524_288);
  const timeoutMs = Math.min(Math.max(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1500), 10_000);
  const fetchFn = options.fetchImpl ?? fetch;

  const ctrl = new AbortController();
  const onExternalAbort = () => ctrl.abort();
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  let audioCtx: AudioContext | null = null;
  try {
    const res = await fetchFn(cleanUrl, {
      method: 'GET',
      headers: { Range: `bytes=0-${maxBytes - 1}` },
      signal: ctrl.signal,
    });

    if (!res.ok && res.status !== 206) {
      return {
        available: false,
        source: 'unavailable',
        reason: `Audio host returned HTTP ${res.status}; using metadata analysis.`,
      };
    }

    const contentLenHeader = Number(res.headers.get('content-length') || 0);
    if (res.status === 200 && contentLenHeader > maxBytes * 2) {
      return {
        available: false,
        source: 'unavailable',
        reason: 'Audio host ignored Range request; skipped full download and used metadata analysis.',
      };
    }

    // Stream-cap bytes in case the server sends more than requested
    let arrayBuf: ArrayBuffer;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (total < maxBytes) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          const remaining = maxBytes - total;
          const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
          chunks.push(slice);
          total += slice.byteLength;
          if (value.byteLength >= remaining) {
            await reader.cancel().catch(() => {});
            break;
          }
        }
      } finally {
        reader.releaseLock();
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      arrayBuf = merged.buffer;
    } else {
      const raw = await res.arrayBuffer();
      arrayBuf = raw.byteLength > maxBytes ? raw.slice(0, maxBytes) : raw;
    }

    if (arrayBuf.byteLength < 1024) {
      return {
        available: false,
        source: 'unavailable',
        reason: 'Audio sample too small to decode; using metadata analysis.',
      };
    }

    audioCtx = new AudioCtx();
    const decoded = await audioCtx.decodeAudioData(arrayBuf.slice(0));
    const channelData = decoded.getChannelData(0);
    const maxSamples = Math.min(channelData.length, decoded.sampleRate * 12);
    const sampleSlice = channelData.length > maxSamples ? channelData.subarray(0, maxSamples) : channelData;

    return computeAudioSampleFeatures(sampleSlice, decoded.sampleRate, arrayBuf.byteLength);
  } catch (err: any) {
    const msg =
      err?.name === 'AbortError'
        ? 'Audio sample request timed out; using metadata analysis.'
        : 'Audio sample could not be decoded (CORS or codec restriction); using metadata analysis.';
    return {
      available: false,
      source: 'unavailable',
      reason: msg,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onExternalAbort);
    if (audioCtx && typeof audioCtx.close === 'function') {
      await audioCtx.close().catch(() => {});
    }
  }
}
