package com.jtecmusic.app.audio;

import android.content.Context;
import android.content.Intent;
import android.media.audiofx.BassBoost;
import android.media.audiofx.EnvironmentalReverb;
import android.media.audiofx.Equalizer;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;

import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicInteger;

@CapacitorPlugin(name = "JtecAudioPlayer")
public class JtecAudioPlayerPlugin extends Plugin {
    private static final long PROGRESS_INTERVAL_MS = 250L;
    private static final AtomicInteger TEMP_FILE_SEQ = new AtomicInteger(0);

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private volatile boolean isDestroyed = false;

    // All player, listener, audio effect, and temp-file state below are accessed ONLY on Looper.getMainLooper().
    private ExoPlayer player;
    private boolean pluginAcquired = false;
    private boolean listenerAttached = false;
    private boolean progressTickerRunning = false;
    private File activeTempFile = null;

    private BassBoost bassBoost;
    private EnvironmentalReverb reverb;
    private Equalizer equalizer;
    private int lastAudioEffectsSessionId = 0;

    private float lastPlaybackRate = 1.0f;
    private boolean lastPreservesPitch = true;
    private float lastReverbWet = 0.0f;
    private float lastEchoWet = 0.0f;
    private float lastBassGain = 0.0f;
    private float lastTrebleGain = 0.0f;
    private boolean hasAppliedEffects = false;

    private final Player.Listener playerListener = new Player.Listener() {
        @Override
        public void onIsPlayingChanged(boolean playing) {
            JSObject ret = new JSObject();
            ret.put("isPlaying", playing);
            notifyListeners("playStateChange", ret);
            emitTimeUpdateOnMain();
        }

        @Override
        public void onPlaybackStateChanged(int playbackState) {
            if (playbackState == Player.STATE_READY) {
                ExoPlayer activePlayer = player;
                if (activePlayer != null) {
                    int sessionId = activePlayer.getAudioSessionId();
                    if (hasAppliedEffects || (sessionId != 0 && sessionId != lastAudioEffectsSessionId)) {
                        applyStoredEffectsOnMain(activePlayer);
                    }
                }
                emitTimeUpdateOnMain();
            } else if (playbackState == Player.STATE_ENDED) {
                JSObject ret = new JSObject();
                notifyListeners("ended", ret);
            }
        }

        @Override
        public void onPlayerError(PlaybackException error) {
            JSObject ret = new JSObject();
            ret.put("message", error.getMessage() != null ? error.getMessage() : "Audio playback error");
            notifyListeners("error", ret);
        }
    };

    private final Runnable progressRunnable = new Runnable() {
        @Override
        public void run() {
            if (isDestroyed || !progressTickerRunning) {
                return;
            }
            ExoPlayer activePlayer = player;
            if (activePlayer != null && activePlayer.isPlaying()) {
                emitTimeUpdateOnMain();
            }
            mainHandler.postDelayed(this, PROGRESS_INTERVAL_MS);
        }
    };

    @Override
    public void load() {
        super.load();
        isDestroyed = false;
        runOnMainThread(null, new Runnable() {
            @Override
            public void run() {
                ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                startProgressTickerOnMain();
                if (activePlayer != null && (activePlayer.isPlaying() || activePlayer.getPlaybackState() != Player.STATE_IDLE)) {
                    JSObject state = new JSObject();
                    state.put("isPlaying", activePlayer.isPlaying());
                    notifyListeners("playStateChange", state);
                    emitTimeUpdateOnMain();
                }
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        isDestroyed = true;
        Runnable cleanupTask = new Runnable() {
            @Override
            public void run() {
                progressTickerRunning = false;
                mainHandler.removeCallbacks(progressRunnable);
                if (player != null && listenerAttached) {
                    try {
                        player.removeListener(playerListener);
                    } catch (Exception ignored) {
                    }
                    listenerAttached = false;
                }
                releaseAudioEffectsOnMain();
                player = null;
                if (pluginAcquired) {
                    pluginAcquired = false;
                    JtecMediaService.releasePluginReferenceOnMain();
                }
                if (!JtecMediaService.isServiceRunning()) {
                    cleanupActiveTempFileOnMain();
                }
            }
        };

        if (Looper.myLooper() == Looper.getMainLooper()) {
            cleanupTask.run();
        } else {
            mainHandler.post(cleanupTask);
        }
        super.handleOnDestroy();
    }

    private void runOnMainThread(final PluginCall call, final Runnable action) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            executeMainAction(call, action);
            return;
        }
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                executeMainAction(call, action);
            }
        });
    }

    private void executeMainAction(PluginCall call, Runnable action) {
        if (isDestroyed && call != null) {
            call.reject("Audio plugin is destroyed");
            return;
        }
        try {
            action.run();
        } catch (Throwable t) {
            if (call != null) {
                String msg = t.getMessage() != null ? t.getMessage() : "Native audio operation failed";
                Exception ex = (t instanceof Exception) ? (Exception) t : new Exception(t);
                call.reject(msg, ex);
            }
        }
    }

    private ExoPlayer ensurePlayerReadyOnMain() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            throw new IllegalStateException("ExoPlayer accessed off main thread: " + Thread.currentThread().getName());
        }
        if (isDestroyed) {
            return null;
        }
        Context ctx = getContext();
        if (ctx == null) {
            return null;
        }
        if (player == null) {
            player = pluginAcquired
                    ? JtecMediaService.getSharedPlayer(ctx)
                    : JtecMediaService.acquirePlayerOnMain(ctx);
            if (player != null) {
                pluginAcquired = true;
            }
        }
        if (player != null && !listenerAttached) {
            player.addListener(playerListener);
            listenerAttached = true;
        }
        return player;
    }

    private void startProgressTickerOnMain() {
        if (progressTickerRunning || isDestroyed) {
            return;
        }
        progressTickerRunning = true;
        mainHandler.removeCallbacks(progressRunnable);
        mainHandler.postDelayed(progressRunnable, PROGRESS_INTERVAL_MS);
    }

    private void emitTimeUpdateOnMain() {
        ExoPlayer activePlayer = player;
        if (activePlayer == null || isDestroyed) {
            return;
        }
        long currentMs = Math.max(0L, activePlayer.getCurrentPosition());
        long rawDurationMs = activePlayer.getDuration();
        long durationMs = (rawDurationMs == C.TIME_UNSET || rawDurationMs < 0L) ? 0L : rawDurationMs;

        JSObject ret = new JSObject();
        ret.put("currentTime", currentMs / 1000.0);
        ret.put("duration", durationMs / 1000.0);
        notifyListeners("timeUpdate", ret);
    }

    private void ensureMediaServiceStartedOnMain(Context ctx) {
        if (ctx == null || JtecMediaService.isServiceRunning()) {
            return;
        }
        try {
            Context appCtx = ctx.getApplicationContext();
            Intent intent = new Intent(appCtx, JtecMediaService.class);
            appCtx.startService(intent);
        } catch (Throwable ignored) {
        }
    }

    private void cleanupActiveTempFileOnMain() {
        if (activeTempFile != null) {
            try {
                if (activeTempFile.exists()) {
                    activeTempFile.delete();
                }
            } catch (Exception ignored) {
            }
            activeTempFile = null;
        }
    }

    private void releaseAudioEffectsOnMain() {
        try {
            if (bassBoost != null) {
                bassBoost.release();
                bassBoost = null;
            }
        } catch (Exception ignored) {
            bassBoost = null;
        }
        try {
            if (reverb != null) {
                reverb.release();
                reverb = null;
            }
        } catch (Exception ignored) {
            reverb = null;
        }
        try {
            if (equalizer != null) {
                equalizer.release();
                equalizer = null;
            }
        } catch (Exception ignored) {
            equalizer = null;
        }
        lastAudioEffectsSessionId = 0;
    }

    private static String resolveExtensionFromDataUri(String dataUri) {
        if (dataUri == null) return ".mp3";
        int semiIdx = dataUri.indexOf(';');
        int commaIdx = dataUri.indexOf(',');
        if (dataUri.startsWith("data:") && commaIdx > 5) {
            int endIdx = (semiIdx > 5 && semiIdx < commaIdx) ? semiIdx : commaIdx;
            String mime = dataUri.substring(5, endIdx).toLowerCase(Locale.US);
            if (mime.contains("mp4") || mime.contains("m4a")) return ".m4a";
            if (mime.contains("flac")) return ".flac";
            if (mime.contains("ogg") || mime.contains("opus")) return ".ogg";
            if (mime.contains("wav")) return ".wav";
            if (mime.contains("aac")) return ".aac";
            if (mime.contains("webm")) return ".webm";
        }
        return ".mp3";
    }

    @PluginMethod
    public void loadSource(final PluginCall call) {
        final String url = call.getString("url");
        if (url == null || url.trim().isEmpty()) {
            call.reject("URL is required");
            return;
        }
        if (url.startsWith("blob:")) {
            call.reject("WebView blob URLs cannot be passed directly to ExoPlayer");
            return;
        }

        runOnMainThread(call, new Runnable() {
            @Override
            public void run() {
                ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                if (activePlayer == null) {
                    call.reject("Player not initialized");
                    return;
                }
                activePlayer.stop();
                MediaItem mediaItem = MediaItem.fromUri(Uri.parse(url));
                activePlayer.setMediaItem(mediaItem);
                cleanupActiveTempFileOnMain();
                activePlayer.prepare();
                if (hasAppliedEffects) {
                    applyStoredEffectsOnMain(activePlayer);
                }
                call.resolve();
            }
        });
    }

    @PluginMethod
    public void loadBase64Audio(final PluginCall call) {
        String base64Data = call.getString("data");
        if (base64Data == null || base64Data.isEmpty()) {
            call.reject("Base64 data is required");
            return;
        }
        final Context ctx = getContext();
        if (ctx == null) {
            call.reject("Context not available");
            return;
        }

        final File tempFile;
        try {
            String ext = resolveExtensionFromDataUri(base64Data);
            int commaIdx = base64Data.indexOf(',');
            if (commaIdx >= 0) {
                base64Data = base64Data.substring(commaIdx + 1);
            }

            byte[] decodedBytes = Base64.decode(base64Data, Base64.DEFAULT);
            if (decodedBytes == null || decodedBytes.length == 0) {
                call.reject("Decoded audio data is empty");
                return;
            }
            String fileName = "jtec_native_playback_" + System.currentTimeMillis() + "_" + TEMP_FILE_SEQ.incrementAndGet() + ext;
            tempFile = new File(ctx.getCacheDir(), fileName);
            try (FileOutputStream fos = new FileOutputStream(tempFile)) {
                fos.write(decodedBytes);
            }
        } catch (Exception e) {
            call.reject("Failed to decode base64 audio: " + e.getMessage(), e);
            return;
        }

        runOnMainThread(call, new Runnable() {
            @Override
            public void run() {
                ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                if (activePlayer == null) {
                    try {
                        tempFile.delete();
                    } catch (Exception ignored) {
                    }
                    call.reject("Player not initialized");
                    return;
                }
                try {
                    activePlayer.stop();
                    MediaItem mediaItem = MediaItem.fromUri(Uri.fromFile(tempFile));
                    activePlayer.setMediaItem(mediaItem);
                    cleanupActiveTempFileOnMain();
                    activeTempFile = tempFile;
                    activePlayer.prepare();
                    if (hasAppliedEffects) {
                        applyStoredEffectsOnMain(activePlayer);
                    }
                    call.resolve();
                } catch (Exception e) {
                    try {
                        tempFile.delete();
                    } catch (Exception ignored) {
                    }
                    throw e;
                }
            }
        });
    }

    @PluginMethod
    public void play(final PluginCall call) {
        runOnMainThread(call, new Runnable() {
            @Override
            public void run() {
                ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                if (activePlayer == null) {
                    call.reject("Player not initialized");
                    return;
                }
                ensureMediaServiceStartedOnMain(getContext());
                if (hasAppliedEffects) {
                    applyStoredEffectsOnMain(activePlayer);
                }
                activePlayer.play();
                call.resolve();
            }
        });
    }

    @PluginMethod
    public void pause(final PluginCall call) {
        runOnMainThread(call, new Runnable() {
            @Override
            public void run() {
                ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                if (activePlayer == null) {
                    call.reject("Player not initialized");
                    return;
                }
                activePlayer.pause();
                call.resolve();
            }
        });
    }

    @PluginMethod
    public void seek(final PluginCall call) {
        final Double timeSec = call.getDouble("time", 0.0);
        runOnMainThread(call, new Runnable() {
            @Override
            public void run() {
                ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                if (activePlayer == null) {
                    call.reject("Player not initialized");
                    return;
                }
                double safeSec = (timeSec != null && !Double.isNaN(timeSec) && !Double.isInfinite(timeSec))
                        ? Math.max(0.0, timeSec)
                        : 0.0;
                long posMs = (long) (safeSec * 1000.0);
                activePlayer.seekTo(posMs);
                emitTimeUpdateOnMain();
                call.resolve();
            }
        });
    }

    @PluginMethod
    public void setVolume(final PluginCall call) {
        final Double volume = call.getDouble("volume", 1.0);
        runOnMainThread(call, new Runnable() {
            @Override
            public void run() {
                ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                if (activePlayer == null) {
                    call.reject("Player not initialized");
                    return;
                }
                float rawVol = volume != null ? volume.floatValue() : 1.0f;
                if (Float.isNaN(rawVol) || Float.isInfinite(rawVol)) {
                    rawVol = 1.0f;
                }
                activePlayer.setVolume(Math.max(0.0f, Math.min(1.0f, rawVol)));
                call.resolve();
            }
        });
    }

    @PluginMethod
    public void setEffects(final PluginCall call) {
        final Double rate = call.getDouble("playbackRate", 1.0);
        final Boolean preservesPitch = call.getBoolean("preservesPitch", true);
        final Double reverbWet = call.getDouble("reverbWet", 0.0);
        final Double echoWet = call.getDouble("echoWet", 0.0);
        final Double bassGain = call.getDouble("bassGain", 0.0);
        final Double trebleGain = call.getDouble("trebleGain", 0.0);

        runOnMainThread(call, new Runnable() {
            @Override
            public void run() {
                ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                if (activePlayer == null) {
                    call.reject("Player not initialized");
                    return;
                }

                float rawRate = rate != null ? rate.floatValue() : 1.0f;
                if (Float.isNaN(rawRate) || Float.isInfinite(rawRate)) rawRate = 1.0f;
                lastPlaybackRate = Math.max(0.5f, Math.min(1.5f, rawRate));
                lastPreservesPitch = preservesPitch == null || preservesPitch;

                float rawRev = reverbWet != null ? reverbWet.floatValue() : 0.0f;
                lastReverbWet = Float.isNaN(rawRev) ? 0.0f : Math.max(0.0f, Math.min(1.0f, rawRev));

                float rawEcho = echoWet != null ? echoWet.floatValue() : 0.0f;
                lastEchoWet = Float.isNaN(rawEcho) ? 0.0f : Math.max(0.0f, Math.min(1.0f, rawEcho));

                float rawBass = bassGain != null ? bassGain.floatValue() : 0.0f;
                lastBassGain = Float.isNaN(rawBass) ? 0.0f : Math.max(-50.0f, Math.min(50.0f, rawBass));

                float rawTreble = trebleGain != null ? trebleGain.floatValue() : 0.0f;
                lastTrebleGain = Float.isNaN(rawTreble) ? 0.0f : Math.max(-50.0f, Math.min(50.0f, rawTreble));

                hasAppliedEffects = true;
                applyStoredEffectsOnMain(activePlayer);
                call.resolve();
            }
        });
    }

    private void applyStoredEffectsOnMain(ExoPlayer activePlayer) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            throw new IllegalStateException("applyStoredEffectsOnMain must run on main thread");
        }
        float speed = Math.max(0.5f, Math.min(1.5f, lastPlaybackRate));
        float pitch = lastPreservesPitch ? 1.0f : speed;
        activePlayer.setPlaybackParameters(new PlaybackParameters(speed, pitch));

        int audioSessionId = activePlayer.getAudioSessionId();
        if (audioSessionId == 0 || audioSessionId == C.AUDIO_SESSION_ID_UNSET) {
            return;
        }
        if (lastAudioEffectsSessionId != 0 && lastAudioEffectsSessionId != audioSessionId) {
            releaseAudioEffectsOnMain();
        }
        lastAudioEffectsSessionId = audioSessionId;

        // 1. Native BassBoost
        try {
            if (lastBassGain > 0.1f) {
                if (bassBoost == null) {
                    bassBoost = new BassBoost(0, audioSessionId);
                }
                short strength = (short) Math.max(0, Math.min(1000, Math.round((lastBassGain / 35.0f) * 1000.0f)));
                bassBoost.setStrength(strength);
                bassBoost.setEnabled(true);
            } else if (bassBoost != null) {
                bassBoost.setStrength((short) 0);
                bassBoost.setEnabled(false);
            }
        } catch (Exception ignored) {
        }

        // 2. Native EnvironmentalReverb (supports Reverb + Echo spaciousness)
        try {
            float effectiveSpatial = Math.max(lastReverbWet, lastEchoWet * 0.65f);
            if (effectiveSpatial > 0.01f) {
                if (reverb == null) {
                    reverb = new EnvironmentalReverb(0, audioSessionId);
                }
                short roomLevel = (short) Math.max(-9000, Math.min(0, Math.round(-3000.0f + (effectiveSpatial * 3000.0f))));
                int decayTimeMs = Math.max(100, Math.min(20000, Math.round(900.0f + effectiveSpatial * 2800.0f)));
                reverb.setRoomLevel(roomLevel);
                reverb.setDecayTime(decayTimeMs);
                if (lastEchoWet > 0.01f) {
                    int reflDelayMs = Math.max(0, Math.min(300, Math.round(60.0f + lastEchoWet * 190.0f)));
                    short reflLevel = (short) Math.max(-9000, Math.min(1000, Math.round(-2200.0f + lastEchoWet * 2200.0f)));
                    reverb.setReflectionsDelay(reflDelayMs);
                    reverb.setReflectionsLevel(reflLevel);
                }
                reverb.setEnabled(true);
            } else if (reverb != null) {
                reverb.setEnabled(false);
            }
        } catch (Exception ignored) {
        }

        // 3. Native Equalizer (low-band bass & high-band treble, neutral when 0)
        try {
            boolean needsEq = Math.abs(lastBassGain) >= 0.1f || Math.abs(lastTrebleGain) >= 0.1f;
            if (needsEq) {
                if (equalizer == null) {
                    equalizer = new Equalizer(0, audioSessionId);
                }
                short numBands = equalizer.getNumberOfBands();
                if (numBands >= 2) {
                    short[] range = equalizer.getBandLevelRange();
                    short minLevel = (range != null && range.length >= 2) ? range[0] : -1500;
                    short maxLevel = (range != null && range.length >= 2) ? range[1] : 1500;

                    short bassMillibels = (short) Math.max(minLevel, Math.min(maxLevel, Math.round((lastBassGain / 50.0f) * 1200.0f)));
                    short trebleMillibels = (short) Math.max(minLevel, Math.min(maxLevel, Math.round((lastTrebleGain / 50.0f) * 1200.0f)));

                    equalizer.setBandLevel((short) 0, bassMillibels);
                    equalizer.setBandLevel((short) (numBands - 1), trebleMillibels);
                    equalizer.setEnabled(true);
                }
            } else if (equalizer != null) {
                short numBands = equalizer.getNumberOfBands();
                if (numBands >= 2) {
                    equalizer.setBandLevel((short) 0, (short) 0);
                    equalizer.setBandLevel((short) (numBands - 1), (short) 0);
                }
                equalizer.setEnabled(false);
            }
        } catch (Exception ignored) {
        }
    }
}
