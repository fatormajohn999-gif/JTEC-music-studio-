import test, { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

describe('JTEC Music — Audio Effect Parity (Browser Web Audio vs Android Native DSP)', () => {
  // 1. Target Presets Verification
  const EXPECTED_PRESETS = {
    'Normal': { playbackRate: 1.0, reverbWet: 0.0, echoWet: 0.0, bassGain: 0, trebleGain: 0, preservesPitch: true },
    'Slow': { playbackRate: 0.85, reverbWet: 0.0, echoWet: 0.0, bassGain: 5, trebleGain: 0, preservesPitch: false },
    'Slow + Reverb': { playbackRate: 0.85, reverbWet: 0.65, echoWet: 0.15, bassGain: 15, trebleGain: -8, preservesPitch: false },
    'Dreamy': { playbackRate: 0.88, reverbWet: 0.75, echoWet: 0.25, bassGain: 8, trebleGain: 12, preservesPitch: false },
    'Night': { playbackRate: 0.78, reverbWet: 0.70, echoWet: 0.20, bassGain: 18, trebleGain: -12, preservesPitch: false },
    'Bass': { playbackRate: 1.0, reverbWet: 0.0, echoWet: 0.0, bassGain: 28, trebleGain: 0, preservesPitch: true },
    'Cinematic': { playbackRate: 0.90, reverbWet: 0.70, echoWet: 0.25, bassGain: 20, trebleGain: 10, preservesPitch: false },
  };

  it('1. AudioEffectsModal contains the exact preset parameter definitions', () => {
    const modalPath = path.resolve(process.cwd(), 'src/components/AudioEffectsModal.tsx');
    const modalContent = fs.readFileSync(modalPath, 'utf-8');

    const presetsMatch = modalContent.match(/const PRESETS:[\s\S]*?=\s*({[\s\S]*?\n};)/);
    assert.ok(presetsMatch, 'PRESETS constant definition must exist');

    const presetsStr = presetsMatch[1];
    for (const [preset, values] of Object.entries(EXPECTED_PRESETS)) {
      const presetBlockRegex = new RegExp(`'${preset.replace('+', '\\+')}':\\s*{([^}]+)}`);
      const blockMatch = presetsStr.match(presetBlockRegex);
      assert.ok(blockMatch, `Preset ${preset} not found`);
      const block = blockMatch[1];

      const rateMatch = block.match(/playbackRate:\s*([\d.]+)/);
      const reverbMatch = block.match(/reverbWet:\s*([\d.]+)/);
      const echoMatch = block.match(/echoWet:\s*([\d.]+)/);
      const bassMatch = block.match(/bassGain:\s*(-?[\d.]+)/);
      const trebleMatch = block.match(/trebleGain:\s*(-?[\d.]+)/);
      const pitchMatch = block.match(/preservesPitch:\s*(true|false)/);

      assert.equal(Number(rateMatch?.[1]), values.playbackRate, `${preset} playbackRate mismatch`);
      assert.equal(Number(reverbMatch?.[1]), values.reverbWet, `${preset} reverbWet mismatch`);
      assert.equal(Number(echoMatch?.[1]), values.echoWet, `${preset} echoWet mismatch`);
      assert.equal(Number(bassMatch?.[1]), values.bassGain, `${preset} bassGain mismatch`);
      assert.equal(Number(trebleMatch?.[1]), values.trebleGain, `${preset} trebleGain mismatch`);
      assert.equal(pitchMatch?.[1] === 'true', values.preservesPitch, `${preset} preservesPitch mismatch`);
    }
  });

  it('2. audioEngine.ts maps parameters identically for Web Audio and Native Android', () => {
    const enginePath = path.resolve(process.cwd(), 'src/services/audioEngine.ts');
    const engineContent = fs.readFileSync(enginePath, 'utf-8');

    // Web Audio Gain Formulas
    assert.ok(engineContent.includes('Math.max(0.4, 1.0 - reverbWet * 0.35)'), 'dryLevel formula mismatch');
    assert.ok(engineContent.includes('reverbWet * 0.75'), 'reverbWetLevel formula mismatch');
    assert.ok(engineContent.includes('echoWet * 0.55'), 'echoWetLevel formula mismatch');
    assert.ok(engineContent.includes('this.delayFeedback.gain.setTargetAtTime(0.35, now, 0.02)'), 'delayFeedback mismatch');
    assert.ok(engineContent.includes('this.delayNode.delayTime.value = 0.32'), 'delayTime mismatch');

    // Biquad frequencies in Web Audio
    assert.ok(engineContent.includes('this.bassFilter.frequency.value = 120'), 'bass frequency mismatch');
    assert.ok(engineContent.includes('this.trebleFilter.frequency.value = 4500'), 'treble frequency mismatch');
    assert.ok(engineContent.includes('(config.bassGain / 50) * 12'), 'bass dB conversion mismatch');
    assert.ok(engineContent.includes('(config.trebleGain / 50) * 12'), 'treble dB conversion mismatch');

    // Android plugin call passes all parameters
    assert.ok(engineContent.includes('playbackRate: this.isPartyModeActive ? this.partyDriftSpeed : speed'));
    assert.ok(engineContent.includes('preservesPitch: this.isPartyModeActive ? true : preservesPitch'));
    assert.ok(engineContent.includes('reverbWet: this.isPartyModeActive ? 0 : (config.reverbWet || 0)'));
    assert.ok(engineContent.includes('echoWet: this.isPartyModeActive ? 0 : (config.echoWet || 0)'));
    assert.ok(engineContent.includes('bassGain: this.isPartyModeActive ? 0 : (config.bassGain || 0)'));
    assert.ok(engineContent.includes('trebleGain: this.isPartyModeActive ? 0 : (config.trebleGain || 0)'));
  });

  it('3. Android JtecDspAudioProcessor implements matching filter and gain parameters', () => {
    const dspPath = path.resolve(process.cwd(), 'android/app/src/main/java/com/jtecmusic/app/audio/JtecDspAudioProcessor.java');
    const dspContent = fs.readFileSync(dspPath, 'utf-8');

    // Frequencies and Q
    assert.ok(dspContent.includes('BASS_FREQ_HZ = 120.0f'), 'BASS_FREQ_HZ mismatch');
    assert.ok(dspContent.includes('TREBLE_FREQ_HZ = 4500.0f'), 'TREBLE_FREQ_HZ mismatch');
    assert.ok(dspContent.includes('SHELF_Q = 0.70710678f'), 'SHELF_Q mismatch');

    // Echo constants matching browser
    assert.ok(dspContent.includes('ECHO_DELAY_SECONDS = 0.32f'), 'ECHO_DELAY_SECONDS mismatch');
    assert.ok(dspContent.includes('ECHO_FEEDBACK = 0.35f'), 'ECHO_FEEDBACK mismatch');
    assert.ok(dspContent.includes('activeEchoWet * 0.55f'), 'activeEchoWet scale mismatch');

    // Reverb gain scaling matching browser
    assert.ok(dspContent.includes('Math.max(0.4f, 1.0f - activeReverbWet * 0.35f)'), 'dryLevel calculation mismatch');
    assert.ok(dspContent.includes('activeReverbWet * 0.75f'), 'activeReverbWet scale mismatch');

    // Reverb pre-filter matching 1200 Hz Web Audio Convolver characteristic
    assert.ok(dspContent.includes('REVERB_LPF_FREQ_HZ = 1200.0f'), 'REVERB_LPF_FREQ_HZ mismatch');
    assert.ok(dspContent.includes('revFilterAlpha = 1.0f - (float) Math.exp(-2.0 * Math.PI * REVERB_LPF_FREQ_HZ / sampleRate)'));

    // 8-comb + 4-allpass Freeverb topology with stereo spread
    assert.ok(dspContent.includes('COMB_TUNINGS_L = {1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617}'));
    assert.ok(dspContent.includes('ALLPASS_TUNINGS_L = {556, 441, 341, 225}'));
    assert.ok(dspContent.includes('STEREO_SPREAD = 23'));

    // Anti-clipping soft limiter threshold
    assert.ok(dspContent.includes('abs <= 0.88f'));
    assert.ok(dspContent.includes('0.88f + (0.119f * over) / (0.119f + over)'));

    // Bit-transparent bypass
    assert.ok(dspContent.includes('isBypassActive()'));
    assert.ok(dspContent.includes('p.reverbWet <= 0.001f'));
    assert.ok(dspContent.includes('p.echoWet <= 0.001f'));
  });

  it('4. Android JtecAudioPlayerPlugin persists pitch preservation and effects across track changes', () => {
    const pluginPath = path.resolve(process.cwd(), 'android/app/src/main/java/com/jtecmusic/app/audio/JtecAudioPlayerPlugin.java');
    const pluginContent = fs.readFileSync(pluginPath, 'utf-8');
    const servicePath = path.resolve(process.cwd(), 'android/app/src/main/java/com/jtecmusic/app/audio/JtecMediaService.java');
    const serviceContent = fs.readFileSync(servicePath, 'utf-8');

    // Pitch preservation formula: if preservesPitch is true, pitch = 1.0; if false, pitch = speed (vinyl drop)
    assert.ok(pluginContent.includes('float pitch = lastPreservesPitch ? 1.0f : speed;'));
    assert.ok(pluginContent.includes('activePlayer.setPlaybackParameters(new PlaybackParameters(speed, pitch));'));

    // applyStoredEffectsOnMain called in service transitions and plugin next/previous
    assert.ok(serviceContent.includes('onMediaItemTransition'));
    assert.ok(/onMediaItemTransition[\s\S]*?onApplyEffectsRequested/.test(serviceContent));
    assert.ok(/onApplyEffectsRequested[\s\S]*?applyStoredEffectsOnMain/.test(pluginContent));
    assert.ok(/next\([\s\S]*?applyStoredEffectsOnMain/.test(pluginContent));
    assert.ok(/previous\([\s\S]*?applyStoredEffectsOnMain/.test(pluginContent));
  });

  it('5. RBJ / W3C Web Audio shelf biquad filter formulas are mathematically identical', () => {
    const sr = 44100;
    const freq = 120;
    const dbGain = 12; // max bass boost
    const q = 0.70710678;

    const a = Math.pow(10.0, dbGain / 40.0);
    const w0 = (2.0 * Math.PI * freq) / sr;
    const cosW0 = Math.cos(w0);
    const sinW0 = Math.sin(w0);
    const alpha = sinW0 / (2.0 * q);
    const twoSqrtAAlpha = 2.0 * Math.sqrt(a) * alpha;

    const b0 = a * (a + 1.0 - (a - 1.0) * cosW0 + twoSqrtAAlpha);
    const b1 = 2.0 * a * (a - 1.0 - (a + 1.0) * cosW0);
    const b2 = a * (a + 1.0 - (a - 1.0) * cosW0 - twoSqrtAAlpha);
    const a0 = a + 1.0 + (a - 1.0) * cosW0 + twoSqrtAAlpha;
    const a1 = -2.0 * (a - 1.0 + (a + 1.0) * cosW0);
    const a2 = a + 1.0 + (a - 1.0) * cosW0 - twoSqrtAAlpha;

    const normB0 = b0 / a0;
    const normA2 = a2 / a0;

    // Filter must be stable: roots of 1 + a1*z^-1 + a2*z^-2 must lie inside the unit circle (|a2| < 1)
    assert.ok(Math.abs(normA2) < 1.0, 'Filter must be stable');
    assert.ok(normB0 > 1.0, 'Boost at low frequencies produces b0 > 1');
    // At DC (z = 1, frequency = 0), DC gain = (b0 + b1 + b2) / (a0 + a1 + a2) = a^2 = 10^(dbGain / 20)
    const dcGain = (b0 + b1 + b2) / (a0 + a1 + a2);
    assert.ok(Math.abs(dcGain - Math.pow(10, dbGain / 20)) < 0.001, 'DC gain must match target dB boost');
  });

  it('6. Soft limiter prevents clipping while maintaining linearity below 0.88 FS', () => {
    function softClipLimiter(sample: number): number {
      const abs = Math.abs(sample);
      if (abs <= 0.88) return sample;
      const over = abs - 0.88;
      const limited = 0.88 + (0.119 * over) / (0.119 + over);
      return sample < 0 ? -limited : limited;
    }

    // Completely transparent below 0.88
    assert.equal(softClipLimiter(0.0), 0.0);
    assert.equal(softClipLimiter(0.5), 0.5);
    assert.equal(softClipLimiter(0.88), 0.88);
    assert.equal(softClipLimiter(-0.88), -0.88);

    // Smoothly compressed above 0.88, never exceeding 0.999
    assert.ok(softClipLimiter(1.0) < 1.0);
    assert.ok(softClipLimiter(1.5) < 1.0);
    assert.ok(softClipLimiter(10.0) < 1.0);
    assert.ok(softClipLimiter(-10.0) > -1.0);
  });
});
