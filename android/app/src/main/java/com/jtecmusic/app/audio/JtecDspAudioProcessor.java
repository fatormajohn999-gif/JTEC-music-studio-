package com.jtecmusic.app.audio;

import android.annotation.SuppressLint;
import android.util.Log;

import androidx.media3.common.C;
import androidx.media3.common.audio.BaseAudioProcessor;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Arrays;

/**
 * Real-time stereo/mono 16-bit PCM DSP processor wired into ExoPlayer's DefaultAudioSink.
 *
 * Implements the JTEC Music Audio Effects Lab processing graph on native Android:
 *   1. 120 Hz low-shelf biquad (Bass EQ: (bassGain / 50) * 12 dB, Q = 0.7071)
 *   2. 4500 Hz high-shelf biquad (Treble EQ: (trebleGain / 50) * 12 dB, Q = 0.7071)
 *   3. Parallel Dry / Warm Damped Stereo Room Reverb (4-comb + 3-allpass Schroeder/Freeverb)
 *   4. Parallel Independent 320 ms Stereo Feedback Echo (feedback = 0.35, wet = echoWet * 0.55)
 *   5. Soft-knee anti-clipping limiter above 0.88 FS when DSP is active
 *   6. Bit-transparent bypass for "Normal" neutral preset
 *
 * Performance: lock-free volatile parameter snapshot + reusable byte[]/short[] scratch buffers
 * with zero per-buffer heap allocations and zero locks on the real-time audio thread.
 */
@SuppressLint("UnsafeOptInUsageError")
public class JtecDspAudioProcessor extends BaseAudioProcessor {
    private static final String TAG = "JtecDspAudioProcessor";
    private static final float BASS_FREQ_HZ = 120.0f;
    private static final float TREBLE_FREQ_HZ = 4500.0f;
    private static final float SHELF_Q = 0.70710678f;

    private static final float ECHO_DELAY_SECONDS = 0.32f;
    private static final float ECHO_FEEDBACK = 0.35f;
    private static final float ECHO_DAMP = 0.30f;

    // Warm Low-Pass Pre-Filter cutoff matching Web Audio Convolver impulse response (1200 Hz)
    private static final float REVERB_LPF_FREQ_HZ = 1200.0f;
    private float revFilterAlpha = 0.16f;
    private float revLpfL = 0.0f;
    private float revLpfR = 0.0f;

    // 8 Comb filters + 4 Allpass filters (Freeverb topology tuned for warm room diffusion)
    private static final float REVERB_COMB_FEEDBACK = 0.88f;
    private static final float REVERB_COMB_DAMP = 0.38f;
    private static final float REVERB_COMB_DRY = 1.0f - REVERB_COMB_DAMP;
    private static final float REVERB_ALLPASS_FEEDBACK = 0.5f;
    private static final float REVERB_OUTPUT_SCALE = 0.18f;

    private static final int[] COMB_TUNINGS_L = {1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617};
    private static final int[] ALLPASS_TUNINGS_L = {556, 441, 341, 225};
    private static final int STEREO_SPREAD = 23;
    private static final float INV_32768 = 1.0f / 32768.0f;

    private static final class DspParams {
        final float reverbWet;
        final float echoWet;
        final float bassGain;
        final float trebleGain;

        DspParams(float reverbWet, float echoWet, float bassGain, float trebleGain) {
            this.reverbWet = reverbWet;
            this.echoWet = echoWet;
            this.bassGain = bassGain;
            this.trebleGain = trebleGain;
        }
    }

    private volatile DspParams pendingParams = new DspParams(0.0f, 0.0f, 0.0f, 0.0f);
    private DspParams appliedParams = null;

    // Audio-thread active parameters
    private float activeReverbWet = 0.0f;
    private float activeEchoWet = 0.0f;
    private float activeBassGain = 0.0f;
    private float activeTrebleGain = 0.0f;

    private int sampleRate = 44100;
    private int allocatedSampleRate = -1;
    private int channelCount = 2;

    // Reusable batch PCM buffers (audio thread only, zero allocations in steady playback)
    private short[] pcmScratch = new short[4096];
    private byte[] pcmByteScratch = new byte[8192];

    // Low-shelf & high-shelf biquad state (up to 2 channels)
    private boolean bassEnabled = false;
    private float bassB0 = 1.0f, bassB1 = 0.0f, bassB2 = 0.0f, bassA1 = 0.0f, bassA2 = 0.0f;
    private final float[] bassX1 = new float[2];
    private final float[] bassX2 = new float[2];
    private final float[] bassY1 = new float[2];
    private final float[] bassY2 = new float[2];

    private boolean trebleEnabled = false;
    private float trebleB0 = 1.0f, trebleB1 = 0.0f, trebleB2 = 0.0f, trebleA1 = 0.0f, trebleA2 = 0.0f;
    private final float[] trebleX1 = new float[2];
    private final float[] trebleX2 = new float[2];
    private final float[] trebleY1 = new float[2];
    private final float[] trebleY2 = new float[2];

    // Stereo room reverb delay networks (4 combs + 3 allpasses per channel)
    private float[][] combBufL;
    private float[][] combBufR;
    private int[] combIdxL;
    private int[] combIdxR;
    private float[] combStoreL;
    private float[] combStoreR;

    private float[][] allpassBufL;
    private float[][] allpassBufR;
    private int[] allpassIdxL;
    private int[] allpassIdxR;

    // Independent 320 ms stereo echo
    private float[] echoBufL;
    private float[] echoBufR;
    private int echoIdx = 0;
    private int echoLength = 1;
    private float echoLpL = 0.0f;
    private float echoLpR = 0.0f;

    public JtecDspAudioProcessor() {
        allocateDelayBuffers(44100);
    }

    public void updateParameters(float reverbWet, float echoWet, float bassGain, float trebleGain) {
        float safeReverb = Float.isNaN(reverbWet) || Float.isInfinite(reverbWet) ? 0.0f : Math.max(0.0f, Math.min(1.0f, reverbWet));
        float safeEcho = Float.isNaN(echoWet) || Float.isInfinite(echoWet) ? 0.0f : Math.max(0.0f, Math.min(1.0f, echoWet));
        float safeBass = Float.isNaN(bassGain) || Float.isInfinite(bassGain) ? 0.0f : Math.max(-50.0f, Math.min(50.0f, bassGain));
        float safeTreble = Float.isNaN(trebleGain) || Float.isInfinite(trebleGain) ? 0.0f : Math.max(-50.0f, Math.min(50.0f, trebleGain));

        pendingParams = new DspParams(safeReverb, safeEcho, safeBass, safeTreble);
    }

    public boolean isBypassActive() {
        DspParams p = pendingParams;
        return p.reverbWet <= 0.001f
                && p.echoWet <= 0.001f
                && Math.abs(p.bassGain) < 0.1f
                && Math.abs(p.trebleGain) < 0.1f;
    }

    @Override
    protected AudioFormat onConfigure(AudioFormat inputAudioFormat) throws UnhandledAudioFormatException {
        if (inputAudioFormat.encoding != C.ENCODING_PCM_16BIT
                || (inputAudioFormat.channelCount != 1 && inputAudioFormat.channelCount != 2)
                || inputAudioFormat.sampleRate <= 0) {
            Log.i(TAG, "Bypassing unsupported format encoding=" + inputAudioFormat.encoding
                    + " channels=" + inputAudioFormat.channelCount
                    + " sampleRate=" + inputAudioFormat.sampleRate);
            return AudioFormat.NOT_SET;
        }
        sampleRate = inputAudioFormat.sampleRate;
        channelCount = inputAudioFormat.channelCount;
        revFilterAlpha = 1.0f - (float) Math.exp(-2.0 * Math.PI * REVERB_LPF_FREQ_HZ / sampleRate);
        allocateDelayBuffers(sampleRate);
        appliedParams = null; // Force coefficient recompute for new sampleRate
        syncParametersOnAudioThread();
        Log.i(TAG, "Configured PCM16 DSP sampleRate=" + sampleRate + " channels=" + channelCount);
        return inputAudioFormat;
    }

    @Override
    public void queueInput(ByteBuffer inputBuffer) {
        int remaining = inputBuffer.remaining();
        if (remaining == 0) {
            return;
        }

        syncParametersOnAudioThread();

        boolean currentlyBypassed = activeReverbWet <= 0.001f
                && activeEchoWet <= 0.001f
                && !bassEnabled
                && !trebleEnabled;

        if (currentlyBypassed
                || combBufL == null || combBufR == null
                || allpassBufL == null || allpassBufR == null
                || echoBufL == null || echoBufR == null) {
            ByteBuffer out = replaceOutputBuffer(remaining);
            out.put(inputBuffer);
            out.flip();
            return;
        }

        int channels = channelCount;
        int bytesPerFrame = Math.max(2, channels * 2);
        int frames = remaining / bytesPerFrame;
        if (frames <= 0) {
            ByteBuffer out = replaceOutputBuffer(remaining);
            out.put(inputBuffer);
            out.flip();
            return;
        }

        int totalSamples = frames * channels;
        int bytesToProcess = totalSamples * 2;
        if (pcmScratch.length < totalSamples) {
            pcmScratch = new short[Math.max(totalSamples, pcmScratch.length * 2)];
        }
        if (pcmByteScratch.length < bytesToProcess) {
            pcmByteScratch = new byte[Math.max(bytesToProcess, pcmByteScratch.length * 2)];
        }

        final byte[] bytes = pcmByteScratch;
        final short[] samples = pcmScratch;
        final boolean littleEndian = inputBuffer.order() == ByteOrder.LITTLE_ENDIAN;
        inputBuffer.get(bytes, 0, bytesToProcess);
        if (littleEndian) {
            for (int i = 0, b = 0; i < totalSamples; i++, b += 2) {
                samples[i] = (short) ((bytes[b] & 0xFF) | (bytes[b + 1] << 8));
            }
        } else {
            for (int i = 0, b = 0; i < totalSamples; i++, b += 2) {
                samples[i] = (short) ((bytes[b] << 8) | (bytes[b + 1] & 0xFF));
            }
        }

        float dryLevel = activeReverbWet <= 0.001f
                ? 1.0f
                : Math.max(0.4f, 1.0f - activeReverbWet * 0.35f);
        float revWetLevel = activeReverbWet <= 0.001f ? 0.0f : activeReverbWet * 0.75f;
        float echoWetLevel = activeEchoWet <= 0.001f ? 0.0f : activeEchoWet * 0.55f;

        boolean processBass = bassEnabled;
        boolean processTreble = trebleEnabled;
        boolean processReverb = revWetLevel > 0.0005f;
        boolean processEcho = echoWetLevel > 0.0005f && echoLength > 0;

        // Hoist biquad coefficients and state into local variables
        float bb0 = bassB0, bb1 = bassB1, bb2 = bassB2, ba1 = bassA1, ba2 = bassA2;
        float bx1L = bassX1[0], bx2L = bassX2[0], by1L = bassY1[0], by2L = bassY2[0];
        float bx1R = bassX1[1], bx2R = bassX2[1], by1R = bassY1[1], by2R = bassY2[1];

        float tb0 = trebleB0, tb1 = trebleB1, tb2 = trebleB2, ta1 = trebleA1, ta2 = trebleA2;
        float tx1L = trebleX1[0], tx2L = trebleX2[0], ty1L = trebleY1[0], ty2L = trebleY2[0];
        float tx1R = trebleX1[1], tx2R = trebleX2[1], ty1R = trebleY1[1], ty2R = trebleY2[1];

        // Hoist delay array references outside the sample loop (8 combs + 4 allpasses per channel)
        float[] cBufL0 = combBufL[0], cBufL1 = combBufL[1], cBufL2 = combBufL[2], cBufL3 = combBufL[3];
        float[] cBufL4 = combBufL[4], cBufL5 = combBufL[5], cBufL6 = combBufL[6], cBufL7 = combBufL[7];
        float[] cBufR0 = combBufR[0], cBufR1 = combBufR[1], cBufR2 = combBufR[2], cBufR3 = combBufR[3];
        float[] cBufR4 = combBufR[4], cBufR5 = combBufR[5], cBufR6 = combBufR[6], cBufR7 = combBufR[7];
        int cIdxL0 = combIdxL[0], cIdxL1 = combIdxL[1], cIdxL2 = combIdxL[2], cIdxL3 = combIdxL[3];
        int cIdxL4 = combIdxL[4], cIdxL5 = combIdxL[5], cIdxL6 = combIdxL[6], cIdxL7 = combIdxL[7];
        int cIdxR0 = combIdxR[0], cIdxR1 = combIdxR[1], cIdxR2 = combIdxR[2], cIdxR3 = combIdxR[3];
        int cIdxR4 = combIdxR[4], cIdxR5 = combIdxR[5], cIdxR6 = combIdxR[6], cIdxR7 = combIdxR[7];
        float cStL0 = combStoreL[0], cStL1 = combStoreL[1], cStL2 = combStoreL[2], cStL3 = combStoreL[3];
        float cStL4 = combStoreL[4], cStL5 = combStoreL[5], cStL6 = combStoreL[6], cStL7 = combStoreL[7];
        float cStR0 = combStoreR[0], cStR1 = combStoreR[1], cStR2 = combStoreR[2], cStR3 = combStoreR[3];
        float cStR4 = combStoreR[4], cStR5 = combStoreR[5], cStR6 = combStoreR[6], cStR7 = combStoreR[7];

        float[] aBufL0 = allpassBufL[0], aBufL1 = allpassBufL[1], aBufL2 = allpassBufL[2], aBufL3 = allpassBufL[3];
        float[] aBufR0 = allpassBufR[0], aBufR1 = allpassBufR[1], aBufR2 = allpassBufR[2], aBufR3 = allpassBufR[3];
        int aIdxL0 = allpassIdxL[0], aIdxL1 = allpassIdxL[1], aIdxL2 = allpassIdxL[2], aIdxL3 = allpassIdxL[3];
        int aIdxR0 = allpassIdxR[0], aIdxR1 = allpassIdxR[1], aIdxR2 = allpassIdxR[2], aIdxR3 = allpassIdxR[3];

        float rLpfL = revLpfL;
        float rLpfR = revLpfR;
        final float rAlpha = revFilterAlpha;

        float[] eBufL = echoBufL;
        float[] eBufR = echoBufR;
        int eIdx = echoIdx;
        int eLen = echoLength;
        float eLpL = echoLpL;
        float eLpR = echoLpR;

        if (channels == 2) {
            for (int s = 0; s < totalSamples; s += 2) {
                float eqL = samples[s] * INV_32768;
                float eqR = samples[s + 1] * INV_32768;

                if (processBass) {
                    float yL = bb0 * eqL + bb1 * bx1L + bb2 * bx2L - ba1 * by1L - ba2 * by2L;
                    bx2L = bx1L; bx1L = eqL; by2L = by1L; by1L = yL; eqL = yL;

                    float yR = bb0 * eqR + bb1 * bx1R + bb2 * bx2R - ba1 * by1R - ba2 * by2R;
                    bx2R = bx1R; bx1R = eqR; by2R = by1R; by1R = yR; eqR = yR;
                }

                if (processTreble) {
                    float yL = tb0 * eqL + tb1 * tx1L + tb2 * tx2L - ta1 * ty1L - ta2 * ty2L;
                    tx2L = tx1L; tx1L = eqL; ty2L = ty1L; ty1L = yL; eqL = yL;

                    float yR = tb0 * eqR + tb1 * tx1R + tb2 * tx2R - ta1 * ty1R - ta2 * ty2R;
                    tx2R = tx1R; tx1R = eqR; ty2R = ty1R; ty1R = yR; eqR = yR;
                }

                float outL = eqL * dryLevel;
                float outR = eqR * dryLevel;

                if (processReverb) {
                    rLpfL += rAlpha * (eqL - rLpfL);
                    rLpfR += rAlpha * (eqR - rLpfR);

                    float dL0 = cBufL0[cIdxL0]; cStL0 = dL0 * REVERB_COMB_DRY + cStL0 * REVERB_COMB_DAMP;
                    cBufL0[cIdxL0] = rLpfL + cStL0 * REVERB_COMB_FEEDBACK; if (++cIdxL0 >= cBufL0.length) cIdxL0 = 0;

                    float dL1 = cBufL1[cIdxL1]; cStL1 = dL1 * REVERB_COMB_DRY + cStL1 * REVERB_COMB_DAMP;
                    cBufL1[cIdxL1] = rLpfL + cStL1 * REVERB_COMB_FEEDBACK; if (++cIdxL1 >= cBufL1.length) cIdxL1 = 0;

                    float dL2 = cBufL2[cIdxL2]; cStL2 = dL2 * REVERB_COMB_DRY + cStL2 * REVERB_COMB_DAMP;
                    cBufL2[cIdxL2] = rLpfL + cStL2 * REVERB_COMB_FEEDBACK; if (++cIdxL2 >= cBufL2.length) cIdxL2 = 0;

                    float dL3 = cBufL3[cIdxL3]; cStL3 = dL3 * REVERB_COMB_DRY + cStL3 * REVERB_COMB_DAMP;
                    cBufL3[cIdxL3] = rLpfL + cStL3 * REVERB_COMB_FEEDBACK; if (++cIdxL3 >= cBufL3.length) cIdxL3 = 0;

                    float dL4 = cBufL4[cIdxL4]; cStL4 = dL4 * REVERB_COMB_DRY + cStL4 * REVERB_COMB_DAMP;
                    cBufL4[cIdxL4] = rLpfL + cStL4 * REVERB_COMB_FEEDBACK; if (++cIdxL4 >= cBufL4.length) cIdxL4 = 0;

                    float dL5 = cBufL5[cIdxL5]; cStL5 = dL5 * REVERB_COMB_DRY + cStL5 * REVERB_COMB_DAMP;
                    cBufL5[cIdxL5] = rLpfL + cStL5 * REVERB_COMB_FEEDBACK; if (++cIdxL5 >= cBufL5.length) cIdxL5 = 0;

                    float dL6 = cBufL6[cIdxL6]; cStL6 = dL6 * REVERB_COMB_DRY + cStL6 * REVERB_COMB_DAMP;
                    cBufL6[cIdxL6] = rLpfL + cStL6 * REVERB_COMB_FEEDBACK; if (++cIdxL6 >= cBufL6.length) cIdxL6 = 0;

                    float dL7 = cBufL7[cIdxL7]; cStL7 = dL7 * REVERB_COMB_DRY + cStL7 * REVERB_COMB_DAMP;
                    cBufL7[cIdxL7] = rLpfL + cStL7 * REVERB_COMB_FEEDBACK; if (++cIdxL7 >= cBufL7.length) cIdxL7 = 0;

                    float revL = (dL0 + dL1 + dL2 + dL3 + dL4 + dL5 + dL6 + dL7) * REVERB_OUTPUT_SCALE;

                    float aL0 = aBufL0[aIdxL0]; float vL0 = revL + aL0 * REVERB_ALLPASS_FEEDBACK;
                    aBufL0[aIdxL0] = vL0; revL = aL0 - REVERB_ALLPASS_FEEDBACK * vL0; if (++aIdxL0 >= aBufL0.length) aIdxL0 = 0;

                    float aL1 = aBufL1[aIdxL1]; float vL1 = revL + aL1 * REVERB_ALLPASS_FEEDBACK;
                    aBufL1[aIdxL1] = vL1; revL = aL1 - REVERB_ALLPASS_FEEDBACK * vL1; if (++aIdxL1 >= aBufL1.length) aIdxL1 = 0;

                    float aL2 = aBufL2[aIdxL2]; float vL2 = revL + aL2 * REVERB_ALLPASS_FEEDBACK;
                    aBufL2[aIdxL2] = vL2; revL = aL2 - REVERB_ALLPASS_FEEDBACK * vL2; if (++aIdxL2 >= aBufL2.length) aIdxL2 = 0;

                    float aL3 = aBufL3[aIdxL3]; float vL3 = revL + aL3 * REVERB_ALLPASS_FEEDBACK;
                    aBufL3[aIdxL3] = vL3; revL = aL3 - REVERB_ALLPASS_FEEDBACK * vL3; if (++aIdxL3 >= aBufL3.length) aIdxL3 = 0;

                    float dR0 = cBufR0[cIdxR0]; cStR0 = dR0 * REVERB_COMB_DRY + cStR0 * REVERB_COMB_DAMP;
                    cBufR0[cIdxR0] = rLpfR + cStR0 * REVERB_COMB_FEEDBACK; if (++cIdxR0 >= cBufR0.length) cIdxR0 = 0;

                    float dR1 = cBufR1[cIdxR1]; cStR1 = dR1 * REVERB_COMB_DRY + cStR1 * REVERB_COMB_DAMP;
                    cBufR1[cIdxR1] = rLpfR + cStR1 * REVERB_COMB_FEEDBACK; if (++cIdxR1 >= cBufR1.length) cIdxR1 = 0;

                    float dR2 = cBufR2[cIdxR2]; cStR2 = dR2 * REVERB_COMB_DRY + cStR2 * REVERB_COMB_DAMP;
                    cBufR2[cIdxR2] = rLpfR + cStR2 * REVERB_COMB_FEEDBACK; if (++cIdxR2 >= cBufR2.length) cIdxR2 = 0;

                    float dR3 = cBufR3[cIdxR3]; cStR3 = dR3 * REVERB_COMB_DRY + cStR3 * REVERB_COMB_DAMP;
                    cBufR3[cIdxR3] = rLpfR + cStR3 * REVERB_COMB_FEEDBACK; if (++cIdxR3 >= cBufR3.length) cIdxR3 = 0;

                    float dR4 = cBufR4[cIdxR4]; cStR4 = dR4 * REVERB_COMB_DRY + cStR4 * REVERB_COMB_DAMP;
                    cBufR4[cIdxR4] = rLpfR + cStR4 * REVERB_COMB_FEEDBACK; if (++cIdxR4 >= cBufR4.length) cIdxR4 = 0;

                    float dR5 = cBufR5[cIdxR5]; cStR5 = dR5 * REVERB_COMB_DRY + cStR5 * REVERB_COMB_DAMP;
                    cBufR5[cIdxR5] = rLpfR + cStR5 * REVERB_COMB_FEEDBACK; if (++cIdxR5 >= cBufR5.length) cIdxR5 = 0;

                    float dR6 = cBufR6[cIdxR6]; cStR6 = dR6 * REVERB_COMB_DRY + cStR6 * REVERB_COMB_DAMP;
                    cBufR6[cIdxR6] = rLpfR + cStR6 * REVERB_COMB_FEEDBACK; if (++cIdxR6 >= cBufR6.length) cIdxR6 = 0;

                    float dR7 = cBufR7[cIdxR7]; cStR7 = dR7 * REVERB_COMB_DRY + cStR7 * REVERB_COMB_DAMP;
                    cBufR7[cIdxR7] = rLpfR + cStR7 * REVERB_COMB_FEEDBACK; if (++cIdxR7 >= cBufR7.length) cIdxR7 = 0;

                    float revR = (dR0 + dR1 + dR2 + dR3 + dR4 + dR5 + dR6 + dR7) * REVERB_OUTPUT_SCALE;

                    float aR0 = aBufR0[aIdxR0]; float vR0 = revR + aR0 * REVERB_ALLPASS_FEEDBACK;
                    aBufR0[aIdxR0] = vR0; revR = aR0 - REVERB_ALLPASS_FEEDBACK * vR0; if (++aIdxR0 >= aBufR0.length) aIdxR0 = 0;

                    float aR1 = aBufR1[aIdxR1]; float vR1 = revR + aR1 * REVERB_ALLPASS_FEEDBACK;
                    aBufR1[aIdxR1] = vR1; revR = aR1 - REVERB_ALLPASS_FEEDBACK * vR1; if (++aIdxR1 >= aBufR1.length) aIdxR1 = 0;

                    float aR2 = aBufR2[aIdxR2]; float vR2 = revR + aR2 * REVERB_ALLPASS_FEEDBACK;
                    aBufR2[aIdxR2] = vR2; revR = aR2 - REVERB_ALLPASS_FEEDBACK * vR2; if (++aIdxR2 >= aBufR2.length) aIdxR2 = 0;

                    float aR3 = aBufR3[aIdxR3]; float vR3 = revR + aR3 * REVERB_ALLPASS_FEEDBACK;
                    aBufR3[aIdxR3] = vR3; revR = aR3 - REVERB_ALLPASS_FEEDBACK * vR3; if (++aIdxR3 >= aBufR3.length) aIdxR3 = 0;

                    outL += revL * revWetLevel;
                    outR += revR * revWetLevel;
                }

                if (processEcho) {
                    float delayedEchoL = eBufL[eIdx];
                    float delayedEchoR = eBufR[eIdx];

                    eLpL = delayedEchoL * (1.0f - ECHO_DAMP) + eLpL * ECHO_DAMP;
                    eLpR = delayedEchoR * (1.0f - ECHO_DAMP) + eLpR * ECHO_DAMP;

                    eBufL[eIdx] = eqL + eLpL * ECHO_FEEDBACK;
                    eBufR[eIdx] = eqR + eLpR * ECHO_FEEDBACK;
                    if (++eIdx >= eLen) eIdx = 0;

                    outL += delayedEchoL * echoWetLevel;
                    outR += delayedEchoR * echoWetLevel;
                }

                samples[s] = floatToPcm16Fast(softClipLimiter(outL));
                samples[s + 1] = floatToPcm16Fast(softClipLimiter(outR));
            }
        } else {
            for (int s = 0; s < totalSamples; s++) {
                float eqL = samples[s] * INV_32768;

                if (processBass) {
                    float yL = bb0 * eqL + bb1 * bx1L + bb2 * bx2L - ba1 * by1L - ba2 * by2L;
                    bx2L = bx1L; bx1L = eqL; by2L = by1L; by1L = yL; eqL = yL;
                }

                if (processTreble) {
                    float yL = tb0 * eqL + tb1 * tx1L + tb2 * tx2L - ta1 * ty1L - ta2 * ty2L;
                    tx2L = tx1L; tx1L = eqL; ty2L = ty1L; ty1L = yL; eqL = yL;
                }

                float outL = eqL * dryLevel;

                if (processReverb) {
                    rLpfL += rAlpha * (eqL - rLpfL);

                    float dL0 = cBufL0[cIdxL0]; cStL0 = dL0 * REVERB_COMB_DRY + cStL0 * REVERB_COMB_DAMP;
                    cBufL0[cIdxL0] = rLpfL + cStL0 * REVERB_COMB_FEEDBACK; if (++cIdxL0 >= cBufL0.length) cIdxL0 = 0;

                    float dL1 = cBufL1[cIdxL1]; cStL1 = dL1 * REVERB_COMB_DRY + cStL1 * REVERB_COMB_DAMP;
                    cBufL1[cIdxL1] = rLpfL + cStL1 * REVERB_COMB_FEEDBACK; if (++cIdxL1 >= cBufL1.length) cIdxL1 = 0;

                    float dL2 = cBufL2[cIdxL2]; cStL2 = dL2 * REVERB_COMB_DRY + cStL2 * REVERB_COMB_DAMP;
                    cBufL2[cIdxL2] = rLpfL + cStL2 * REVERB_COMB_FEEDBACK; if (++cIdxL2 >= cBufL2.length) cIdxL2 = 0;

                    float dL3 = cBufL3[cIdxL3]; cStL3 = dL3 * REVERB_COMB_DRY + cStL3 * REVERB_COMB_DAMP;
                    cBufL3[cIdxL3] = rLpfL + cStL3 * REVERB_COMB_FEEDBACK; if (++cIdxL3 >= cBufL3.length) cIdxL3 = 0;

                    float dL4 = cBufL4[cIdxL4]; cStL4 = dL4 * REVERB_COMB_DRY + cStL4 * REVERB_COMB_DAMP;
                    cBufL4[cIdxL4] = rLpfL + cStL4 * REVERB_COMB_FEEDBACK; if (++cIdxL4 >= cBufL4.length) cIdxL4 = 0;

                    float dL5 = cBufL5[cIdxL5]; cStL5 = dL5 * REVERB_COMB_DRY + cStL5 * REVERB_COMB_DAMP;
                    cBufL5[cIdxL5] = rLpfL + cStL5 * REVERB_COMB_FEEDBACK; if (++cIdxL5 >= cBufL5.length) cIdxL5 = 0;

                    float dL6 = cBufL6[cIdxL6]; cStL6 = dL6 * REVERB_COMB_DRY + cStL6 * REVERB_COMB_DAMP;
                    cBufL6[cIdxL6] = rLpfL + cStL6 * REVERB_COMB_FEEDBACK; if (++cIdxL6 >= cBufL6.length) cIdxL6 = 0;

                    float dL7 = cBufL7[cIdxL7]; cStL7 = dL7 * REVERB_COMB_DRY + cStL7 * REVERB_COMB_DAMP;
                    cBufL7[cIdxL7] = rLpfL + cStL7 * REVERB_COMB_FEEDBACK; if (++cIdxL7 >= cBufL7.length) cIdxL7 = 0;

                    float revL = (dL0 + dL1 + dL2 + dL3 + dL4 + dL5 + dL6 + dL7) * REVERB_OUTPUT_SCALE;

                    float aL0 = aBufL0[aIdxL0]; float vL0 = revL + aL0 * REVERB_ALLPASS_FEEDBACK;
                    aBufL0[aIdxL0] = vL0; revL = aL0 - REVERB_ALLPASS_FEEDBACK * vL0; if (++aIdxL0 >= aBufL0.length) aIdxL0 = 0;

                    float aL1 = aBufL1[aIdxL1]; float vL1 = revL + aL1 * REVERB_ALLPASS_FEEDBACK;
                    aBufL1[aIdxL1] = vL1; revL = aL1 - REVERB_ALLPASS_FEEDBACK * vL1; if (++aIdxL1 >= aBufL1.length) aIdxL1 = 0;

                    float aL2 = aBufL2[aIdxL2]; float vL2 = revL + aL2 * REVERB_ALLPASS_FEEDBACK;
                    aBufL2[aIdxL2] = vL2; revL = aL2 - REVERB_ALLPASS_FEEDBACK * vL2; if (++aIdxL2 >= aBufL2.length) aIdxL2 = 0;

                    float aL3 = aBufL3[aIdxL3]; float vL3 = revL + aL3 * REVERB_ALLPASS_FEEDBACK;
                    aBufL3[aIdxL3] = vL3; revL = aL3 - REVERB_ALLPASS_FEEDBACK * vL3; if (++aIdxL3 >= aBufL3.length) aIdxL3 = 0;

                    outL += revL * revWetLevel;
                }

                if (processEcho) {
                    float delayedEchoL = eBufL[eIdx];
                    eLpL = delayedEchoL * (1.0f - ECHO_DAMP) + eLpL * ECHO_DAMP;
                    eBufL[eIdx] = eqL + eLpL * ECHO_FEEDBACK;
                    if (++eIdx >= eLen) eIdx = 0;
                    outL += delayedEchoL * echoWetLevel;
                }

                samples[s] = floatToPcm16Fast(softClipLimiter(outL));
            }
        }

        // Write back register-hoisted state
        if (processBass) {
            bassX1[0] = bx1L; bassX2[0] = bx2L; bassY1[0] = by1L; bassY2[0] = by2L;
            bassX1[1] = bx1R; bassX2[1] = bx2R; bassY1[1] = by1R; bassY2[1] = by2R;
        }
        if (processTreble) {
            trebleX1[0] = tx1L; trebleX2[0] = tx2L; trebleY1[0] = ty1L; trebleY2[0] = ty2L;
            trebleX1[1] = tx1R; trebleX2[1] = tx2R; trebleY1[1] = ty1R; trebleY2[1] = ty2R;
        }
        if (processReverb) {
            revLpfL = rLpfL;
            revLpfR = rLpfR;
            combIdxL[0] = cIdxL0; combIdxL[1] = cIdxL1; combIdxL[2] = cIdxL2; combIdxL[3] = cIdxL3;
            combIdxL[4] = cIdxL4; combIdxL[5] = cIdxL5; combIdxL[6] = cIdxL6; combIdxL[7] = cIdxL7;
            combStoreL[0] = cStL0; combStoreL[1] = cStL1; combStoreL[2] = cStL2; combStoreL[3] = cStL3;
            combStoreL[4] = cStL4; combStoreL[5] = cStL5; combStoreL[6] = cStL6; combStoreL[7] = cStL7;
            allpassIdxL[0] = aIdxL0; allpassIdxL[1] = aIdxL1; allpassIdxL[2] = aIdxL2; allpassIdxL[3] = aIdxL3;

            if (channels == 2) {
                combIdxR[0] = cIdxR0; combIdxR[1] = cIdxR1; combIdxR[2] = cIdxR2; combIdxR[3] = cIdxR3;
                combIdxR[4] = cIdxR4; combIdxR[5] = cIdxR5; combIdxR[6] = cIdxR6; combIdxR[7] = cIdxR7;
                combStoreR[0] = cStR0; combStoreR[1] = cStR1; combStoreR[2] = cStR2; combStoreR[3] = cStR3;
                combStoreR[4] = cStR4; combStoreR[5] = cStR5; combStoreR[6] = cStR6; combStoreR[7] = cStR7;
                allpassIdxR[0] = aIdxR0; allpassIdxR[1] = aIdxR1; allpassIdxR[2] = aIdxR2; allpassIdxR[3] = aIdxR3;
            }
        }
        if (processEcho) {
            echoIdx = eIdx;
            echoLpL = eLpL;
            echoLpR = eLpR;
        }

        if (littleEndian) {
            for (int i = 0, b = 0; i < totalSamples; i++, b += 2) {
                short v = samples[i];
                bytes[b] = (byte) (v & 0xFF);
                bytes[b + 1] = (byte) ((v >>> 8) & 0xFF);
            }
        } else {
            for (int i = 0, b = 0; i < totalSamples; i++, b += 2) {
                short v = samples[i];
                bytes[b] = (byte) ((v >>> 8) & 0xFF);
                bytes[b + 1] = (byte) (v & 0xFF);
            }
        }

        ByteBuffer out = replaceOutputBuffer(bytesToProcess);
        out.put(bytes, 0, bytesToProcess);
        out.flip();
    }

    @Override
    protected void onFlush() {
        clearDspState();
    }

    @Override
    protected void onReset() {
        clearDspState();
    }

    private void syncParametersOnAudioThread() {
        DspParams next = pendingParams;
        if (next == appliedParams) {
            return;
        }

        boolean wasReverbOff = activeReverbWet <= 0.001f;
        boolean wasEchoOff = activeEchoWet <= 0.001f;

        activeReverbWet = next.reverbWet;
        activeEchoWet = next.echoWet;
        activeBassGain = next.bassGain;
        activeTrebleGain = next.trebleGain;
        appliedParams = next;

        if (!wasReverbOff && activeReverbWet <= 0.001f) {
            clearReverbBuffers();
        }
        if (!wasEchoOff && activeEchoWet <= 0.001f) {
            clearEchoBuffers();
        }

        if (Math.abs(activeBassGain) < 0.1f) {
            bassEnabled = false;
            Arrays.fill(bassX1, 0.0f);
            Arrays.fill(bassX2, 0.0f);
            Arrays.fill(bassY1, 0.0f);
            Arrays.fill(bassY2, 0.0f);
        } else {
            bassEnabled = true;
            float db = (activeBassGain / 50.0f) * 12.0f;
            computeLowShelfCoefficients(BASS_FREQ_HZ, db, SHELF_Q, sampleRate);
        }

        if (Math.abs(activeTrebleGain) < 0.1f) {
            trebleEnabled = false;
            Arrays.fill(trebleX1, 0.0f);
            Arrays.fill(trebleX2, 0.0f);
            Arrays.fill(trebleY1, 0.0f);
            Arrays.fill(trebleY2, 0.0f);
        } else {
            trebleEnabled = true;
            float db = (activeTrebleGain / 50.0f) * 12.0f;
            computeHighShelfCoefficients(TREBLE_FREQ_HZ, db, SHELF_Q, sampleRate);
        }
    }

    private void computeLowShelfCoefficients(float freqHz, float dbGain, float q, int sr) {
        double safeFreq = Math.min(freqHz, sr * 0.45);
        double a = Math.pow(10.0, dbGain / 40.0);
        double w0 = 2.0 * Math.PI * safeFreq / sr;
        double cosW0 = Math.cos(w0);
        double sinW0 = Math.sin(w0);
        double alpha = sinW0 / (2.0 * q);
        double twoSqrtAAlpha = 2.0 * Math.sqrt(a) * alpha;

        double b0 = a * ((a + 1.0) - (a - 1.0) * cosW0 + twoSqrtAAlpha);
        double b1 = 2.0 * a * ((a - 1.0) - (a + 1.0) * cosW0);
        double b2 = a * ((a + 1.0) - (a - 1.0) * cosW0 - twoSqrtAAlpha);
        double a0 = (a + 1.0) + (a - 1.0) * cosW0 + twoSqrtAAlpha;
        double a1 = -2.0 * ((a - 1.0) + (a + 1.0) * cosW0);
        double a2 = (a + 1.0) + (a - 1.0) * cosW0 - twoSqrtAAlpha;

        bassB0 = (float) (b0 / a0);
        bassB1 = (float) (b1 / a0);
        bassB2 = (float) (b2 / a0);
        bassA1 = (float) (a1 / a0);
        bassA2 = (float) (a2 / a0);
    }

    private void computeHighShelfCoefficients(float freqHz, float dbGain, float q, int sr) {
        double safeFreq = Math.min(freqHz, sr * 0.45);
        double a = Math.pow(10.0, dbGain / 40.0);
        double w0 = 2.0 * Math.PI * safeFreq / sr;
        double cosW0 = Math.cos(w0);
        double sinW0 = Math.sin(w0);
        double alpha = sinW0 / (2.0 * q);
        double twoSqrtAAlpha = 2.0 * Math.sqrt(a) * alpha;

        double b0 = a * ((a + 1.0) + (a - 1.0) * cosW0 + twoSqrtAAlpha);
        double b1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * cosW0);
        double b2 = a * ((a + 1.0) + (a - 1.0) * cosW0 - twoSqrtAAlpha);
        double a0 = (a + 1.0) - (a - 1.0) * cosW0 + twoSqrtAAlpha;
        double a1 = 2.0 * ((a - 1.0) - (a + 1.0) * cosW0);
        double a2 = (a + 1.0) - (a - 1.0) * cosW0 - twoSqrtAAlpha;

        trebleB0 = (float) (b0 / a0);
        trebleB1 = (float) (b1 / a0);
        trebleB2 = (float) (b2 / a0);
        trebleA1 = (float) (a1 / a0);
        trebleA2 = (float) (a2 / a0);
    }

    private static float softClipLimiter(float sample) {
        float abs = Math.abs(sample);
        if (abs <= 0.88f) {
            return sample;
        }
        float over = abs - 0.88f;
        float limited = 0.88f + (0.119f * over) / (0.119f + over);
        return sample < 0.0f ? -limited : limited;
    }

    private static short floatToPcm16Fast(float sample) {
        float clamped = sample >= 0.9999f ? 0.9999f : (sample <= -0.9999f ? -0.9999f : sample);
        float scaled = clamped * 32767.0f;
        return (short) (scaled >= 0.0f ? (scaled + 0.5f) : (scaled - 0.5f));
    }

    private void allocateDelayBuffers(int sr) {
        if (allocatedSampleRate == sr && combBufL != null && echoBufL != null) {
            return;
        }
        allocatedSampleRate = sr;
        double scale = Math.max(0.25, sr / 44100.0);

        combBufL = new float[COMB_TUNINGS_L.length][];
        combBufR = new float[COMB_TUNINGS_L.length][];
        combIdxL = new int[COMB_TUNINGS_L.length];
        combIdxR = new int[COMB_TUNINGS_L.length];
        combStoreL = new float[COMB_TUNINGS_L.length];
        combStoreR = new float[COMB_TUNINGS_L.length];

        for (int i = 0; i < COMB_TUNINGS_L.length; i++) {
            int lenL = Math.max(16, (int) Math.round(COMB_TUNINGS_L[i] * scale));
            int lenR = Math.max(16, (int) Math.round((COMB_TUNINGS_L[i] + STEREO_SPREAD) * scale));
            combBufL[i] = new float[lenL];
            combBufR[i] = new float[lenR];
        }

        allpassBufL = new float[ALLPASS_TUNINGS_L.length][];
        allpassBufR = new float[ALLPASS_TUNINGS_L.length][];
        allpassIdxL = new int[ALLPASS_TUNINGS_L.length];
        allpassIdxR = new int[ALLPASS_TUNINGS_L.length];

        for (int i = 0; i < ALLPASS_TUNINGS_L.length; i++) {
            int lenL = Math.max(8, (int) Math.round(ALLPASS_TUNINGS_L[i] * scale));
            int lenR = Math.max(8, (int) Math.round((ALLPASS_TUNINGS_L[i] + STEREO_SPREAD) * scale));
            allpassBufL[i] = new float[lenL];
            allpassBufR[i] = new float[lenR];
        }

        echoLength = Math.max(64, (int) Math.round(sr * ECHO_DELAY_SECONDS));
        echoBufL = new float[echoLength];
        echoBufR = new float[echoLength];
        echoIdx = 0;
        echoLpL = 0.0f;
        echoLpR = 0.0f;
    }

    private void clearDspState() {
        Arrays.fill(bassX1, 0.0f);
        Arrays.fill(bassX2, 0.0f);
        Arrays.fill(bassY1, 0.0f);
        Arrays.fill(bassY2, 0.0f);
        Arrays.fill(trebleX1, 0.0f);
        Arrays.fill(trebleX2, 0.0f);
        Arrays.fill(trebleY1, 0.0f);
        Arrays.fill(trebleY2, 0.0f);
        clearReverbBuffers();
        clearEchoBuffers();
    }

    private void clearReverbBuffers() {
        revLpfL = 0.0f;
        revLpfR = 0.0f;
        if (combBufL != null) {
            for (int i = 0; i < combBufL.length; i++) {
                if (combBufL[i] != null) Arrays.fill(combBufL[i], 0.0f);
                if (combBufR[i] != null) Arrays.fill(combBufR[i], 0.0f);
            }
            Arrays.fill(combIdxL, 0);
            Arrays.fill(combIdxR, 0);
            Arrays.fill(combStoreL, 0.0f);
            Arrays.fill(combStoreR, 0.0f);
        }
        if (allpassBufL != null) {
            for (int i = 0; i < allpassBufL.length; i++) {
                if (allpassBufL[i] != null) Arrays.fill(allpassBufL[i], 0.0f);
                if (allpassBufR[i] != null) Arrays.fill(allpassBufR[i], 0.0f);
            }
            Arrays.fill(allpassIdxL, 0);
            Arrays.fill(allpassIdxR, 0);
        }
    }

    private void clearEchoBuffers() {
        if (echoBufL != null) Arrays.fill(echoBufL, 0.0f);
        if (echoBufR != null) Arrays.fill(echoBufR, 0.0f);
        echoIdx = 0;
        echoLpL = 0.0f;
        echoLpR = 0.0f;
    }
}
