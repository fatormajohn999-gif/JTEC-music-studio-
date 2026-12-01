package com.jtecmusic.app.audio;

import android.annotation.SuppressLint;
import android.app.ForegroundServiceStartNotAllowedException;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.content.ContextCompat;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

@SuppressLint("UnsafeOptInUsageError")
@CapacitorPlugin(name = "JtecAudioPlayer")
public class JtecAudioPlayerPlugin extends Plugin {
    private static final String TAG = "JtecAudioPlayer";
    private static final String PENDING_SCHEME = "jtec-pending";
    private static final String AUDIO_CACHE_DIR = "jtec_audio_cache";
    private static final String ART_CACHE_DIR = "jtec_art_cache";
    private static final long PROGRESS_INTERVAL_MS = 500L;
    private static final long PREVIOUS_RESTART_THRESHOLD_MS = 3000L;
    private static final int MAX_AUDIO_CACHE_FILES = 32;
    private static final long MAX_AUDIO_CACHE_BYTES = 250L * 1024L * 1024L;
    private static final int MAX_ART_CACHE_FILES = 48;
    private static final int MAX_ARTWORK_DIMENSION_PX = 512;
    private static final AtomicInteger TEMP_FILE_SEQ = new AtomicInteger(0);
    private static volatile JtecAudioPlayerPlugin activeInstance = null;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService ioExecutor = Executors.newFixedThreadPool(2);
    private final Map<String, Uri> artworkUriBySongId = new ConcurrentHashMap<>();
    private final Map<String, Uri> artworkUriByKey = new ConcurrentHashMap<>();
    private volatile Uri cachedFallbackArtUri = null;
    private volatile Context appContext = null;
    private volatile boolean isDestroyed = false;

    private long lastEmittedTimeMs = -1L;
    private long lastEmittedDurationMs = -1L;

    // All state below is accessed strictly on Looper.getMainLooper().
    private ExoPlayer player;
    private boolean pluginAcquired = false;
    private boolean listenerAttached = false;
    private boolean progressTickerRunning = false;
    private File activeTempFile = null;

    private boolean isPlaylistManaged = false;
    private String lastNotifiedMediaId = null;
    private String waitingForPendingSongId = null;
    private long waitingPendingPositionMs = 0L;
    private boolean waitingPendingAutoPlay = false;

    private int configuredRepeatMode = Player.REPEAT_MODE_ALL;
    private boolean configuredAutoplayNext = true;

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
            try {
                if (playing) {
                    startProgressTickerOnMain();
                } else {
                    stopProgressTickerOnMain();
                }
                JSObject ret = new JSObject();
                ret.put("isPlaying", playing);
                notifyListeners("playStateChange", ret);
                emitTimeUpdateOnMain();
            } catch (Throwable t) {
                Log.e(TAG, "Error in playerListener.onIsPlayingChanged", t);
            }
        }

        @Override
        public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) {
            try {
                if (isPlaylistManaged
                        && !playWhenReady
                        && reason == Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM) {
                    JtecMediaService.setPendingSourceHydration(false);
                    JSObject pauseRet = new JSObject();
                    pauseRet.put("isPlaying", false);
                    notifyListeners("playStateChange", pauseRet);

                    JSObject endRet = new JSObject();
                    endRet.put("reason", "autoplay_off");
                    notifyListeners("queueEnded", endRet);
                }
            } catch (Throwable t) {
                Log.e(TAG, "Error in playerListener.onPlayWhenReadyChanged", t);
            }
        }

        @Override
        public void onMediaItemTransition(@Nullable MediaItem mediaItem, int reason) {
            try {
                if (!isPlaylistManaged || mediaItem == null) {
                    return;
                }
                String songId = mediaItem.mediaId;
                ExoPlayer activePlayer = player;
                int idx = activePlayer != null ? activePlayer.getCurrentMediaItemIndex() : -1;

                String reasonStr;
                switch (reason) {
                    case Player.MEDIA_ITEM_TRANSITION_REASON_AUTO:
                        reasonStr = "auto";
                        break;
                    case Player.MEDIA_ITEM_TRANSITION_REASON_SEEK:
                        reasonStr = "seek";
                        break;
                    case Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT:
                        reasonStr = "repeat";
                        break;
                    default:
                        reasonStr = "playlist";
                        break;
                }

                lastEmittedTimeMs = -1L;
                lastEmittedDurationMs = -1L;

                if (reason != Player.MEDIA_ITEM_TRANSITION_REASON_PLAYLIST_CHANGED
                        || !songId.equals(lastNotifiedMediaId)) {
                    lastNotifiedMediaId = songId;
                    JSObject changeRet = new JSObject();
                    changeRet.put("songId", songId);
                    changeRet.put("index", idx);
                    changeRet.put("reason", reasonStr);
                    notifyListeners("trackChange", changeRet);
                }

                if (isPendingMediaItem(mediaItem)) {
                    boolean shouldAutoPlay = waitingPendingAutoPlay
                            || reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO
                            || reason == Player.MEDIA_ITEM_TRANSITION_REASON_SEEK
                            || reason == Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT
                            || (activePlayer != null && activePlayer.getPlayWhenReady());
                    waitingForPendingSongId = songId;
                    waitingPendingPositionMs = 0L;
                    waitingPendingAutoPlay = shouldAutoPlay;
                    JtecMediaService.setPendingSourceHydration(shouldAutoPlay);
                    if (activePlayer != null && activePlayer.getPlayWhenReady()) {
                        activePlayer.pause();
                    }
                    emitTrackSourceNeededOnMain(songId);
                } else {
                    requestUpcomingPendingSourceOnMain(activePlayer, idx);
                }

                if (activePlayer != null && hasAppliedEffects) {
                    applyStoredEffectsOnMain(activePlayer);
                }

                emitTimeUpdateOnMain();
            } catch (Throwable t) {
                Log.e(TAG, "Error in playerListener.onMediaItemTransition", t);
            }
        }

        @Override
        public void onPlaybackStateChanged(int playbackState) {
            try {
                if (playbackState == Player.STATE_READY) {
                    ExoPlayer activePlayer = player;
                    if (activePlayer != null && hasAppliedEffects) {
                        applyStoredEffectsOnMain(activePlayer);
                    }
                    emitTimeUpdateOnMain();
                } else if (playbackState == Player.STATE_ENDED) {
                    stopProgressTickerOnMain();
                    JtecMediaService.setPendingSourceHydration(false);
                    JSObject playRet = new JSObject();
                    playRet.put("isPlaying", false);
                    notifyListeners("playStateChange", playRet);

                    if (isPlaylistManaged) {
                        JSObject ret = new JSObject();
                        ret.put("reason", "completed");
                        notifyListeners("queueEnded", ret);
                    } else {
                        JSObject ret = new JSObject();
                        notifyListeners("ended", ret);
                    }
                }
            } catch (Throwable t) {
                Log.e(TAG, "Error in playerListener.onPlaybackStateChanged state=" + playbackState, t);
            }
        }

        @Override
        public void onPlayerError(@NonNull PlaybackException error) {
            try {
                Log.e(TAG, "ExoPlayer playback error code=" + error.errorCode + " msg=" + error.getMessage(), error);
                ExoPlayer activePlayer = player;
                MediaItem currentItem = activePlayer != null ? activePlayer.getCurrentMediaItem() : null;
                if (currentItem != null && isPendingMediaItem(currentItem)) {
                    String songId = currentItem.mediaId;
                    boolean shouldAutoPlay = waitingPendingAutoPlay || activePlayer.getPlayWhenReady();
                    waitingForPendingSongId = songId;
                    waitingPendingAutoPlay = shouldAutoPlay;
                    JtecMediaService.setPendingSourceHydration(shouldAutoPlay);
                    emitTrackSourceNeededOnMain(songId);
                    return;
                }
                stopProgressTickerOnMain();
                JtecMediaService.setPendingSourceHydration(false);
                JSObject ret = new JSObject();
                ret.put("message", error.getMessage() != null ? error.getMessage() : "Audio playback error");
                ret.put("code", error.errorCode);
                notifyListeners("error", ret);
            } catch (Throwable t) {
                Log.e(TAG, "Error inside playerListener.onPlayerError", t);
            }
        }
    };

    private final Runnable progressRunnable = new Runnable() {
        @Override
        public void run() {
            try {
                if (isDestroyed || !progressTickerRunning) {
                    return;
                }
                ExoPlayer activePlayer = player;
                if (activePlayer != null && activePlayer.isPlaying()) {
                    emitTimeUpdateOnMain();
                    mainHandler.postDelayed(this, PROGRESS_INTERVAL_MS);
                } else {
                    progressTickerRunning = false;
                }
            } catch (Throwable t) {
                Log.e(TAG, "Error inside progressRunnable", t);
                progressTickerRunning = false;
            }
        }
    };

    public static void notifyTrackSourceNeededFromService(final String songId) {
        final JtecAudioPlayerPlugin instance = activeInstance;
        if (instance == null || instance.isDestroyed || songId == null || songId.isEmpty()) {
            return;
        }
        instance.runOnMainThread(null, new Runnable() {
            @Override
            public void run() {
                instance.waitingForPendingSongId = songId;
                instance.waitingPendingAutoPlay = true;
                instance.emitTrackSourceNeededOnMain(songId);
            }
        });
    }

    public static void notifySkipFromServiceOnMain(final int index) {
        final JtecAudioPlayerPlugin instance = activeInstance;
        if (instance == null || instance.isDestroyed) {
            return;
        }
        instance.runOnMainThread(null, new Runnable() {
            @Override
            public void run() {
                ExoPlayer activePlayer = instance.player;
                if (activePlayer != null && index >= 0 && index < activePlayer.getMediaItemCount()) {
                    MediaItem item = activePlayer.getMediaItemAt(index);
                    if (item != null && item.mediaId != null && !item.mediaId.isEmpty()) {
                        instance.lastNotifiedMediaId = item.mediaId;
                        com.getcapacitor.JSObject changeRet = new com.getcapacitor.JSObject();
                        changeRet.put("songId", item.mediaId);
                        changeRet.put("index", index);
                        changeRet.put("reason", "auto");
                        instance.notifyListeners("trackChange", changeRet);
                    }
                    instance.emitTimeUpdateOnMain();
                }
            }
        });
    }

    @Override
    public void load() {
        super.load();
        isDestroyed = false;
        activeInstance = this;
        Context ctx = getContext();
        if (ctx != null) {
            appContext = ctx.getApplicationContext();
        }
        Log.i(TAG, "JtecAudioPlayerPlugin.load()");
        runOnMainThread(null, new Runnable() {
            @Override
            public void run() {
                ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                if (activePlayer != null && (activePlayer.isPlaying() || activePlayer.getPlaybackState() != Player.STATE_IDLE)) {
                    if (activePlayer.isPlaying()) {
                        startProgressTickerOnMain();
                    }
                    MediaItem current = activePlayer.getCurrentMediaItem();
                    if (current != null && current.mediaId != null && !current.mediaId.isEmpty()) {
                        lastNotifiedMediaId = current.mediaId;
                        JSObject change = new JSObject();
                        change.put("songId", current.mediaId);
                        change.put("index", activePlayer.getCurrentMediaItemIndex());
                        change.put("reason", "restore");
                        notifyListeners("trackChange", change);
                    }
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
        if (activeInstance == this) {
            activeInstance = null;
        }
        try {
            ioExecutor.shutdown();
        } catch (Exception ignored) {
        }
        Runnable cleanupTask = new Runnable() {
            @Override
            public void run() {
                stopProgressTickerOnMain();
                if (player != null && listenerAttached) {
                    try {
                        player.removeListener(playerListener);
                    } catch (Exception ignored) {
                    }
                    listenerAttached = false;
                }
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
            Log.e(TAG, "Native audio operation failed", t);
            if (call != null) {
                String msg = t.getMessage() != null ? t.getMessage() : "Native audio operation failed";
                Exception ex = (t instanceof Exception) ? (Exception) t : new Exception(t);
                call.reject(msg, ex);
            } else {
                JSObject err = new JSObject();
                err.put("message", t.getMessage() != null ? t.getMessage() : "Native audio operation failed");
                notifyListeners("error", err);
            }
        }
    }

    @Nullable
    private Context resolveContext() {
        Context ctx = getContext();
        if (ctx != null) {
            appContext = ctx.getApplicationContext();
            return ctx;
        }
        return appContext;
    }

    private ExoPlayer ensurePlayerReadyOnMain() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            throw new IllegalStateException("ExoPlayer accessed off main thread: " + Thread.currentThread().getName());
        }
        if (isDestroyed) {
            return null;
        }
        Context ctx = resolveContext();
        if (ctx == null) {
            Log.w(TAG, "ensurePlayerReadyOnMain skipped: Context is null");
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

    private void stopProgressTickerOnMain() {
        progressTickerRunning = false;
        mainHandler.removeCallbacks(progressRunnable);
    }

    private void emitTimeUpdateOnMain() {
        ExoPlayer activePlayer = player;
        if (activePlayer == null || isDestroyed) {
            return;
        }
        long currentMs = Math.max(0L, activePlayer.getCurrentPosition());
        long rawDurationMs = activePlayer.getDuration();
        long durationMs = (rawDurationMs == C.TIME_UNSET || rawDurationMs < 0L) ? 0L : rawDurationMs;

        if (!activePlayer.isPlaying() && currentMs == lastEmittedTimeMs && durationMs == lastEmittedDurationMs) {
            return;
        }
        lastEmittedTimeMs = currentMs;
        lastEmittedDurationMs = durationMs;

        JSObject ret = new JSObject();
        ret.put("currentTime", currentMs / 1000.0);
        ret.put("duration", durationMs / 1000.0);
        notifyListeners("timeUpdate", ret);
    }

    private void emitTrackSourceNeededOnMain(String songId) {
        if (songId == null || songId.isEmpty() || isDestroyed) {
            return;
        }
        JSObject req = new JSObject();
        req.put("songId", songId);
        notifyListeners("trackSourceNeeded", req);
    }

    private void requestUpcomingPendingSourceOnMain(ExoPlayer activePlayer, int curIdx) {
        if (activePlayer == null || curIdx < 0) {
            return;
        }
        int count = activePlayer.getMediaItemCount();
        if (count <= 1) {
            return;
        }
        int nextIdx = (curIdx + 1 < count) ? (curIdx + 1) : 0;
        MediaItem nextItem = activePlayer.getMediaItemAt(nextIdx);
        if (isPendingMediaItem(nextItem) && nextItem.mediaId != null && !nextItem.mediaId.isEmpty()) {
            emitTrackSourceNeededOnMain(nextItem.mediaId);
        }
    }

    private void ensureMediaServiceStartedOnMain(Context ctx) {
        ensureMediaServiceStartedOnMain(ctx, true);
    }

    private void ensureMediaServiceStartedOnMain(Context ctx, boolean allowBackgroundFallback) {
        Context resolved = ctx != null ? ctx : appContext;
        if (resolved == null) {
            Log.e(TAG, "Cannot start JtecMediaService: Android Context is null");
            if (allowBackgroundFallback) {
                return;
            }
            throw new IllegalStateException("Cannot start JtecMediaService without Android Context");
        }
        if (JtecMediaService.isServiceRunning()) {
            return;
        }
        Context appCtx = resolved.getApplicationContext();
        Intent intent = new Intent(appCtx, JtecMediaService.class);
        try {
            appCtx.startService(intent);
            Log.i(TAG, "Started JtecMediaService via startService()");
        } catch (IllegalStateException backgroundRestricted) {
            Log.w(TAG, "startService() restricted; promoting via startForegroundService()", backgroundRestricted);
            intent.putExtra(JtecMediaService.EXTRA_STARTED_IN_FOREGROUND, true);
            try {
                ContextCompat.startForegroundService(appCtx, intent);
                Log.i(TAG, "Started JtecMediaService via startForegroundService()");
            } catch (Throwable t) {
                if (allowBackgroundFallback
                        && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                        && t instanceof ForegroundServiceStartNotAllowedException) {
                    Log.w(TAG, "Foreground service promotion blocked in background; continuing with shared session player", t);
                    return;
                }
                Log.e(TAG, "Failed to start foreground JtecMediaService", t);
                if (allowBackgroundFallback) {
                    return;
                }
                throw new IllegalStateException("Failed to start background media service: " + t.getMessage(), t);
            }
        } catch (Throwable t) {
            Log.e(TAG, "Failed to start JtecMediaService", t);
            if (allowBackgroundFallback) {
                return;
            }
            throw new IllegalStateException("Failed to start background media service: " + t.getMessage(), t);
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

    private static boolean isPendingMediaItem(@Nullable MediaItem item) {
        if (item == null || item.localConfiguration == null || item.localConfiguration.uri == null) {
            return false;
        }
        return PENDING_SCHEME.equals(item.localConfiguration.uri.getScheme());
    }

    private static String sanitizeFileKey(String rawId) {
        if (rawId == null || rawId.isEmpty()) {
            return "track";
        }
        return rawId.replaceAll("[^a-zA-Z0-9._-]", "_");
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

    private static String resolveImageExtensionFromDataUri(String dataUri) {
        if (dataUri == null) return ".jpg";
        int semiIdx = dataUri.indexOf(';');
        int commaIdx = dataUri.indexOf(',');
        if (dataUri.startsWith("data:") && commaIdx > 5) {
            int endIdx = (semiIdx > 5 && semiIdx < commaIdx) ? semiIdx : commaIdx;
            String mime = dataUri.substring(5, endIdx).toLowerCase(Locale.US);
            if (mime.contains("png")) return ".png";
            if (mime.contains("webp")) return ".webp";
        }
        return ".jpg";
    }

    /**
     * Decodes a large Base64 string or data URI to disk in bounded 64KB chunks
     * to avoid large single byte[] allocations and OutOfMemoryError crashes.
     */
    private static long writeBase64PayloadToFile(String rawOrDataUri, File outFile) throws IOException {
        int commaIdx = rawOrDataUri.indexOf(',');
        int start = commaIdx >= 0 ? commaIdx + 1 : 0;
        int len = rawOrDataUri.length();
        long totalBytes = 0L;
        final int chunkChars = 65536; // multiple of 4
        String carry = "";

        try (BufferedOutputStream bos = new BufferedOutputStream(new FileOutputStream(outFile), 32768)) {
            for (int pos = start; pos < len; pos += chunkChars) {
                int end = Math.min(len, pos + chunkChars);
                String slice = rawOrDataUri.substring(pos, end);
                boolean hasWs = false;
                for (int j = 0; j < slice.length(); j++) {
                    if (Character.isWhitespace(slice.charAt(j))) {
                        hasWs = true;
                        break;
                    }
                }
                if (hasWs) {
                    StringBuilder sb = new StringBuilder(slice.length());
                    for (int j = 0; j < slice.length(); j++) {
                        char ch = slice.charAt(j);
                        if (!Character.isWhitespace(ch)) {
                            sb.append(ch);
                        }
                    }
                    slice = sb.toString();
                }

                String combined = carry.isEmpty() ? slice : (carry + slice);
                int rem = (end < len) ? (combined.length() & 3) : 0;
                int decodeLen = combined.length() - rem;
                carry = rem > 0 ? combined.substring(decodeLen) : "";

                if (decodeLen > 0) {
                    String toDecode = rem > 0 ? combined.substring(0, decodeLen) : combined;
                    byte[] decoded = Base64.decode(toDecode, Base64.DEFAULT);
                    if (decoded != null && decoded.length > 0) {
                        bos.write(decoded);
                        totalBytes += decoded.length;
                    }
                }
            }

            if (!carry.isEmpty()) {
                byte[] decoded = Base64.decode(carry, Base64.DEFAULT);
                if (decoded != null && decoded.length > 0) {
                    bos.write(decoded);
                    totalBytes += decoded.length;
                }
            }
            bos.flush();
        }
        return totalBytes;
    }

    private File getSubCacheDir(Context ctx, String subDir) {
        File dir = new File(ctx.getCacheDir(), subDir);
        if (!dir.exists()) {
            dir.mkdirs();
        }
        return dir;
    }

    @Nullable
    private File findCachedAudioFile(Context ctx, String songId) {
        String safePrefix = sanitizeFileKey(songId) + ".";
        File dir = getSubCacheDir(ctx, AUDIO_CACHE_DIR);
        File[] files = dir.listFiles();
        if (files == null) {
            return null;
        }
        for (File f : files) {
            if (f.getName().startsWith(safePrefix) && f.length() > 0) {
                return f;
            }
        }
        return null;
    }

    private void trimCacheDirectory(File dir, int maxFiles, long maxBytes, @Nullable String protectedName) {
        File[] files = dir.listFiles();
        if (files == null || files.length == 0) {
            return;
        }
        Arrays.sort(files, new Comparator<File>() {
            @Override
            public int compare(File a, File b) {
                return Long.compare(a.lastModified(), b.lastModified());
            }
        });
        long totalBytes = 0L;
        for (File f : files) {
            totalBytes += f.length();
        }
        int remaining = files.length;
        for (File f : files) {
            if (remaining <= maxFiles && (maxBytes <= 0L || totalBytes <= maxBytes)) {
                break;
            }
            if (protectedName != null && protectedName.equals(f.getName())) {
                continue;
            }
            long len = f.length();
            if (f.delete()) {
                remaining--;
                totalBytes -= len;
            }
        }
    }

    private Uri materializeArtworkUri(
            Context ctx,
            String songId,
            String artworkUrl,
            String artworkDataUrl,
            Uri fallbackArtUri,
            @Nullable boolean[] wroteNewFileFlag
    ) {
        if (artworkUrl != null && !artworkUrl.trim().isEmpty()) {
            String trimmed = artworkUrl.trim();
            if (trimmed.startsWith("http://") || trimmed.startsWith("https://")
                    || trimmed.startsWith("file://") || trimmed.startsWith("content://")) {
                Uri parsed = Uri.parse(trimmed);
                artworkUriBySongId.put(songId, parsed);
                return parsed;
            }
            if (trimmed.startsWith("data:image/")) {
                Uri cached = writeDataImageToCache(ctx, songId, trimmed, wroteNewFileFlag);
                if (cached != null) {
                    artworkUriBySongId.put(songId, cached);
                    return cached;
                }
            }
        }
        if (artworkDataUrl != null && artworkDataUrl.startsWith("data:image/")) {
            Uri cached = writeDataImageToCache(ctx, songId, artworkDataUrl, wroteNewFileFlag);
            if (cached != null) {
                artworkUriBySongId.put(songId, cached);
                return cached;
            }
        }
        Uri remembered = artworkUriBySongId.get(songId);
        if (remembered != null) {
            if ("file".equals(remembered.getScheme())) {
                String p = remembered.getPath();
                if (p != null && new File(p).exists()) {
                    return remembered;
                }
                artworkUriBySongId.remove(songId);
            } else {
                return remembered;
            }
        }
        return fallbackArtUri;
    }

    private static byte[] decodeBase64PayloadBytes(String rawOrDataUri) {
        int commaIdx = rawOrDataUri.indexOf(',');
        String payload = commaIdx >= 0 ? rawOrDataUri.substring(commaIdx + 1) : rawOrDataUri;
        return Base64.decode(payload, Base64.DEFAULT);
    }

    private static boolean writeBoundedArtworkJpeg(byte[] imageBytes, File outFile) {
        Bitmap decoded = null;
        Bitmap scaled = null;
        try {
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(imageBytes, 0, imageBytes.length, bounds);
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
                return false;
            }

            int sampleSize = 1;
            int halfW = bounds.outWidth / 2;
            int halfH = bounds.outHeight / 2;
            while ((halfW / sampleSize) >= MAX_ARTWORK_DIMENSION_PX
                    && (halfH / sampleSize) >= MAX_ARTWORK_DIMENSION_PX) {
                sampleSize *= 2;
            }

            BitmapFactory.Options decodeOpts = new BitmapFactory.Options();
            decodeOpts.inSampleSize = sampleSize;
            decoded = BitmapFactory.decodeByteArray(imageBytes, 0, imageBytes.length, decodeOpts);
            if (decoded == null) {
                return false;
            }

            int w = decoded.getWidth();
            int h = decoded.getHeight();
            Bitmap output = decoded;
            if (w > MAX_ARTWORK_DIMENSION_PX || h > MAX_ARTWORK_DIMENSION_PX) {
                float scale = Math.min(
                        (float) MAX_ARTWORK_DIMENSION_PX / Math.max(1, w),
                        (float) MAX_ARTWORK_DIMENSION_PX / Math.max(1, h)
                );
                int dstW = Math.max(1, Math.round(w * scale));
                int dstH = Math.max(1, Math.round(h * scale));
                scaled = Bitmap.createScaledBitmap(decoded, dstW, dstH, true);
                output = scaled;
            }

            try (BufferedOutputStream bos = new BufferedOutputStream(new FileOutputStream(outFile), 16384)) {
                boolean ok = output.compress(Bitmap.CompressFormat.JPEG, 88, bos);
                bos.flush();
                return ok && outFile.length() > 0;
            }
        } catch (Throwable ignored) {
            return false;
        } finally {
            if (scaled != null && scaled != decoded) {
                scaled.recycle();
            }
            if (decoded != null) {
                decoded.recycle();
            }
        }
    }

    @Nullable
    private Uri writeDataImageToCache(Context ctx, String key, String dataUri) {
        return writeDataImageToCache(ctx, key, dataUri, null);
    }

    @Nullable
    private Uri writeDataImageToCache(Context ctx, String key, String dataUri, @Nullable boolean[] wroteNewFileFlag) {
        try {
            String ext = resolveImageExtensionFromDataUri(dataUri);
            String safeKey = sanitizeFileKey(key) + "_" + Integer.toHexString(dataUri.hashCode());
            Uri memHit = artworkUriByKey.get(safeKey);
            if (memHit != null && memHit.getPath() != null && new File(memHit.getPath()).exists()) {
                return memHit;
            }

            File dir = getSubCacheDir(ctx, ART_CACHE_DIR);
            File jpegFile = new File(dir, safeKey + ".jpg");
            if (jpegFile.exists() && jpegFile.length() > 0) {
                jpegFile.setLastModified(System.currentTimeMillis());
                Uri uri = Uri.fromFile(jpegFile);
                artworkUriByKey.put(safeKey, uri);
                return uri;
            }

            File outFile = new File(dir, safeKey + ext);
            if (outFile.exists() && outFile.length() > 0) {
                outFile.setLastModified(System.currentTimeMillis());
                Uri uri = Uri.fromFile(outFile);
                artworkUriByKey.put(safeKey, uri);
                return uri;
            }

            boolean wrote = false;
            File finalFile = outFile;
            byte[] decodedBytes = decodeBase64PayloadBytes(dataUri);
            if (decodedBytes != null && decodedBytes.length > 0) {
                if (writeBoundedArtworkJpeg(decodedBytes, jpegFile)) {
                    wrote = true;
                    finalFile = jpegFile;
                } else {
                    long written = writeBase64PayloadToFile(dataUri, outFile);
                    wrote = written > 0L;
                }
            }
            if (!wrote) {
                try {
                    if (jpegFile.exists()) jpegFile.delete();
                    if (outFile.exists()) outFile.delete();
                } catch (Exception ignored) {
                }
                return null;
            }
            Uri uri = Uri.fromFile(finalFile);
            artworkUriByKey.put(safeKey, uri);
            if (wroteNewFileFlag != null && wroteNewFileFlag.length > 0) {
                wroteNewFileFlag[0] = true;
            } else {
                trimCacheDirectory(dir, MAX_ART_CACHE_FILES, 0L, finalFile.getName());
            }
            return uri;
        } catch (Throwable e) {
            Log.w(TAG, "Failed to materialize artwork data URI: " + e.getMessage());
            return null;
        }
    }

    private MediaItem buildMediaItem(
            String songId,
            Uri uri,
            String title,
            String artist,
            String album,
            @Nullable Uri artworkUri
    ) {
        String cleanTitle = (title != null && !title.trim().isEmpty()) ? title.trim() : "Untitled Track";
        String cleanArtist = (artist != null && !artist.trim().isEmpty()) ? artist.trim() : "JTEC MUSIC";
        String cleanAlbum = (album != null && !album.trim().isEmpty()) ? album.trim() : "JTEC MUSIC";

        MediaMetadata.Builder metaBuilder = new MediaMetadata.Builder()
                .setTitle(cleanTitle)
                .setDisplayTitle(cleanTitle)
                .setArtist(cleanArtist)
                .setSubtitle(cleanArtist)
                .setAlbumTitle(cleanAlbum)
                .setAlbumArtist(cleanArtist)
                .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC)
                .setIsBrowsable(false)
                .setIsPlayable(true);
        if (artworkUri != null) {
            metaBuilder.setArtworkUri(artworkUri);
        }
        return new MediaItem.Builder()
                .setMediaId(songId)
                .setUri(uri)
                .setMediaMetadata(metaBuilder.build())
                .build();
    }

    private void applyPlaybackModeOnMain(ExoPlayer activePlayer, @Nullable String repeatModeStr, @Nullable Boolean autoplayNext) {
        if (repeatModeStr != null) {
            if ("one".equals(repeatModeStr)) {
                configuredRepeatMode = Player.REPEAT_MODE_ONE;
            } else if ("off".equals(repeatModeStr)) {
                configuredRepeatMode = Player.REPEAT_MODE_OFF;
            } else {
                configuredRepeatMode = Player.REPEAT_MODE_ALL;
            }
        }
        if (autoplayNext != null) {
            configuredAutoplayNext = autoplayNext;
        }
        activePlayer.setRepeatMode(configuredRepeatMode);
        boolean pauseAtEnd = !configuredAutoplayNext && configuredRepeatMode != Player.REPEAT_MODE_ONE;
        activePlayer.setPauseAtEndOfMediaItems(pauseAtEnd);
    }

    @PluginMethod
    public void getCachedTrackUri(final PluginCall call) {
        try {
            final String songId = call.getString("songId");
            final Context ctx = resolveContext();
            if (songId == null || songId.trim().isEmpty() || ctx == null) {
                JSObject ret = new JSObject();
                ret.put("uri", JSONObject.NULL);
                call.resolve(ret);
                return;
            }
            File matched = findCachedAudioFile(ctx, songId);
            JSObject ret = new JSObject();
            if (matched != null) {
                matched.setLastModified(System.currentTimeMillis());
                ret.put("uri", Uri.fromFile(matched).toString());
            } else {
                ret.put("uri", JSONObject.NULL);
            }
            call.resolve(ret);
        } catch (Throwable t) {
            Log.e(TAG, "getCachedTrackUri failed", t);
            JSObject ret = new JSObject();
            ret.put("uri", JSONObject.NULL);
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void cacheTrackAudio(final PluginCall call) {
        final String songId = call.getString("songId");
        final String data = call.getString("data");
        final Context ctx = resolveContext();
        if (songId == null || songId.trim().isEmpty() || data == null || data.isEmpty() || ctx == null) {
            call.reject("songId and base64 audio data are required");
            return;
        }
        ioExecutor.execute(new Runnable() {
            @Override
            public void run() {
                File target = null;
                try {
                    File existing = findCachedAudioFile(ctx, songId);
                    if (existing != null) {
                        existing.setLastModified(System.currentTimeMillis());
                        JSObject ret = new JSObject();
                        ret.put("uri", Uri.fromFile(existing).toString());
                        call.resolve(ret);
                        return;
                    }

                    String ext = resolveExtensionFromDataUri(data);
                    File dir = getSubCacheDir(ctx, AUDIO_CACHE_DIR);
                    target = new File(dir, sanitizeFileKey(songId) + ext);
                    long written = writeBase64PayloadToFile(data, target);
                    if (written <= 0L) {
                        try {
                            target.delete();
                        } catch (Exception ignored) {
                        }
                        call.reject("Decoded audio data is empty");
                        return;
                    }
                    target.setLastModified(System.currentTimeMillis());
                    trimCacheDirectory(dir, MAX_AUDIO_CACHE_FILES, MAX_AUDIO_CACHE_BYTES, target.getName());

                    JSObject ret = new JSObject();
                    ret.put("uri", Uri.fromFile(target).toString());
                    call.resolve(ret);
                } catch (Throwable t) {
                    Log.e(TAG, "cacheTrackAudio failed for songId=" + songId, t);
                    if (target != null) {
                        try {
                            target.delete();
                        } catch (Exception ignored) {
                        }
                    }
                    call.reject("Failed to cache track audio: " + t.getMessage());
                }
            }
        });
    }

    @PluginMethod
    public void cacheTrackArtwork(final PluginCall call) {
        final String songId = call.getString("songId");
        final String dataUrl = call.getString("dataUrl");
        final Context ctx = resolveContext();
        if (songId == null || songId.trim().isEmpty() || dataUrl == null || dataUrl.isEmpty() || ctx == null) {
            call.reject("songId and dataUrl are required");
            return;
        }
        ioExecutor.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    Uri cached = writeDataImageToCache(ctx, songId, dataUrl);
                    if (cached == null) {
                        call.reject("Failed to decode artwork image data");
                        return;
                    }
                    artworkUriBySongId.put(songId, cached);
                    JSObject ret = new JSObject();
                    ret.put("uri", cached.toString());
                    call.resolve(ret);
                } catch (Throwable t) {
                    Log.e(TAG, "cacheTrackArtwork failed for songId=" + songId, t);
                    call.reject("Failed to cache track artwork: " + t.getMessage());
                }
            }
        });
    }

    @PluginMethod
    public void setQueue(final PluginCall call) {
        final JSArray rawItems = call.getArray("items");
        if (rawItems == null || rawItems.length() == 0) {
            call.reject("Queue items array is required");
            return;
        }
        final Context ctx = resolveContext();
        if (ctx == null) {
            call.reject("Context not available");
            return;
        }

        final String activeSongId = call.getString("activeSongId");
        final int requestedIndex = Math.max(0, call.getInt("activeIndex", 0));
        final double startPosSec = Math.max(0.0, call.getDouble("startPosition", 0.0));
        final boolean autoPlay = Boolean.TRUE.equals(call.getBoolean("autoPlay", false));
        final boolean preservePlaying = Boolean.TRUE.equals(call.getBoolean("preservePlaying", false));
        final String repeatModeStr = call.getString("repeatMode");
        final Boolean autoplayNext = call.getBoolean("autoplayNext");
        final String fallbackArtDataUrl = call.getString("fallbackArtworkDataUrl");

        ioExecutor.execute(new Runnable() {
            @Override
            public void run() {
                if (isDestroyed) {
                    call.reject("Audio plugin is destroyed");
                    return;
                }

                final List<MediaItem> mediaItems = new ArrayList<>(rawItems.length());
                int resolvedTargetIdx = Math.min(requestedIndex, rawItems.length() - 1);

                try {
                    final boolean[] wroteArtFile = new boolean[]{false};
                    Uri fallbackArtUri = cachedFallbackArtUri;
                    if (fallbackArtDataUrl != null && fallbackArtDataUrl.startsWith("data:image/")) {
                        Uri resolvedFallback = writeDataImageToCache(ctx, "jtec_default_fallback", fallbackArtDataUrl, wroteArtFile);
                        if (resolvedFallback != null) {
                            cachedFallbackArtUri = resolvedFallback;
                            fallbackArtUri = resolvedFallback;
                        }
                    } else if (fallbackArtUri != null && "file".equals(fallbackArtUri.getScheme())) {
                        String path = fallbackArtUri.getPath();
                        if (path == null || !new File(path).exists()) {
                            fallbackArtUri = null;
                            cachedFallbackArtUri = null;
                        }
                    }

                    for (int i = 0; i < rawItems.length(); i++) {
                        JSONObject obj = rawItems.getJSONObject(i);
                        String songId = obj.optString("songId", "");
                        if (songId.isEmpty()) continue;

                        String rawUri = obj.optString("uri", "");
                        if (rawUri.startsWith("blob:")) {
                            call.reject("WebView blob URLs cannot be passed directly to ExoPlayer");
                            return;
                        }
                        Uri itemUri = rawUri.isEmpty()
                                ? Uri.parse(PENDING_SCHEME + "://" + Uri.encode(songId))
                                : Uri.parse(rawUri);

                        String title = obj.optString("title", "Untitled Track");
                        String artist = obj.optString("artist", "JTEC MUSIC");
                        String album = obj.optString("album", "JTEC MUSIC");
                        String artUrl = obj.optString("artworkUrl", "");
                        String artDataUrl = obj.optString("artworkDataUrl", "");
                        Uri artUri = materializeArtworkUri(ctx, songId, artUrl, artDataUrl, fallbackArtUri, wroteArtFile);

                        MediaItem item = buildMediaItem(songId, itemUri, title, artist, album, artUri);
                        if (activeSongId != null && activeSongId.equals(songId)) {
                            resolvedTargetIdx = mediaItems.size();
                        }
                        mediaItems.add(item);
                    }

                    if (wroteArtFile[0]) {
                        trimCacheDirectory(getSubCacheDir(ctx, ART_CACHE_DIR), MAX_ART_CACHE_FILES, 0L, null);
                    }
                } catch (Throwable e) {
                    Log.e(TAG, "setQueue background preparation failed", e);
                    call.reject("Failed to parse queue items: " + e.getMessage());
                    return;
                }

                if (mediaItems.isEmpty()) {
                    call.reject("No valid tracks in queue");
                    return;
                }

                final int targetIdx = Math.max(0, Math.min(resolvedTargetIdx, mediaItems.size() - 1));

                runOnMainThread(call, new Runnable() {
                    @Override
                    public void run() {
                        ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                        if (activePlayer == null) {
                            call.reject("Player not initialized");
                            return;
                        }

                        isPlaylistManaged = true;
                        applyPlaybackModeOnMain(activePlayer, repeatModeStr, autoplayNext);

                        MediaItem currentItem = activePlayer.getCurrentMediaItem();
                        MediaItem targetItem = mediaItems.get(targetIdx);
                        boolean canPreserve = preservePlaying
                                && currentItem != null
                                && currentItem.mediaId != null
                                && currentItem.mediaId.equals(targetItem.mediaId)
                                && activePlayer.getMediaItemCount() > 0
                                && activePlayer.getPlaybackState() != Player.STATE_IDLE
                                && !isPendingMediaItem(currentItem)
                                && !isPendingMediaItem(targetItem);

                        if (canPreserve) {
                            int oldIdx = activePlayer.getCurrentMediaItemIndex();
                            int oldCount = activePlayer.getMediaItemCount();
                            if (oldIdx >= 0 && oldIdx < oldCount) {
                                if (oldIdx + 1 < oldCount) {
                                    activePlayer.removeMediaItems(oldIdx + 1, oldCount);
                                }
                                if (oldIdx > 0) {
                                    activePlayer.removeMediaItems(0, oldIdx);
                                }
                                if (targetIdx > 0) {
                                    activePlayer.addMediaItems(0, mediaItems.subList(0, targetIdx));
                                }
                                if (targetIdx + 1 < mediaItems.size()) {
                                    activePlayer.addMediaItems(targetIdx + 1, mediaItems.subList(targetIdx + 1, mediaItems.size()));
                                }
                                if (!targetItem.equals(currentItem)) {
                                    activePlayer.replaceMediaItem(targetIdx, targetItem);
                                }
                                lastNotifiedMediaId = targetItem.mediaId;
                                requestUpcomingPendingSourceOnMain(activePlayer, targetIdx);
                                call.resolve();
                                return;
                            }
                        }

                        waitingForPendingSongId = null;
                        waitingPendingPositionMs = 0L;
                        waitingPendingAutoPlay = false;

                        long startPosMs = Math.round(startPosSec * 1000.0);
                        lastNotifiedMediaId = targetItem.mediaId;

                        if (isPendingMediaItem(targetItem)) {
                            activePlayer.pause();
                            activePlayer.setMediaItems(mediaItems, targetIdx, startPosMs);
                            cleanupActiveTempFileOnMain();
                            waitingForPendingSongId = targetItem.mediaId;
                            waitingPendingPositionMs = startPosMs;
                            waitingPendingAutoPlay = autoPlay;
                            JtecMediaService.setPendingSourceHydration(autoPlay);
                            emitTrackSourceNeededOnMain(targetItem.mediaId);
                            call.resolve();
                            return;
                        }

                        JtecMediaService.setPendingSourceHydration(false);
                        activePlayer.setMediaItems(mediaItems, targetIdx, startPosMs);
                        cleanupActiveTempFileOnMain();
                        activePlayer.prepare();
                        if (hasAppliedEffects) {
                            applyStoredEffectsOnMain(activePlayer);
                        }
                        if (autoPlay) {
                            ensureMediaServiceStartedOnMain(resolveContext(), true);
                            activePlayer.play();
                        }
                        requestUpcomingPendingSourceOnMain(activePlayer, targetIdx);
                        call.resolve();
                    }
                });
            }
        });
    }

    @PluginMethod
    public void updateQueueItemUri(final PluginCall call) {
        final String songId = call.getString("songId");
        final String uriStr = call.getString("uri");
        final boolean autoPlayIfActive = Boolean.TRUE.equals(call.getBoolean("autoPlay", false));
        final Context ctx = getContext();

        if (songId == null || songId.trim().isEmpty() || uriStr == null || uriStr.trim().isEmpty()) {
            call.reject("songId and uri are required");
            return;
        }
        if (uriStr.startsWith("blob:")) {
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

                int count = activePlayer.getMediaItemCount();
                int matchedIdx = -1;
                MediaItem matchedItem = null;
                for (int i = 0; i < count; i++) {
                    MediaItem candidate = activePlayer.getMediaItemAt(i);
                    if (songId.equals(candidate.mediaId)) {
                        matchedIdx = i;
                        matchedItem = candidate;
                        break;
                    }
                }

                if (matchedIdx < 0 || matchedItem == null) {
                    call.resolve();
                    return;
                }

                MediaItem updated = matchedItem.buildUpon()
                        .setUri(Uri.parse(uriStr))
                        .build();
                activePlayer.replaceMediaItem(matchedIdx, updated);

                boolean isActiveItem = matchedIdx == activePlayer.getCurrentMediaItemIndex();
                boolean needsStart = songId.equals(waitingForPendingSongId)
                        || (isActiveItem && (activePlayer.getPlaybackState() == Player.STATE_IDLE || activePlayer.getPlayerError() != null));

                if (isActiveItem && needsStart) {
                    long seekMs = songId.equals(waitingForPendingSongId) ? waitingPendingPositionMs : 0L;
                    boolean shouldPlay = songId.equals(waitingForPendingSongId)
                            ? (waitingPendingAutoPlay || autoPlayIfActive)
                            : autoPlayIfActive;

                    waitingForPendingSongId = null;
                    waitingPendingPositionMs = 0L;
                    waitingPendingAutoPlay = false;
                    JtecMediaService.setPendingSourceHydration(false);

                    activePlayer.seekTo(matchedIdx, seekMs);
                    activePlayer.prepare();
                    if (hasAppliedEffects) {
                        applyStoredEffectsOnMain(activePlayer);
                    }
                    if (shouldPlay) {
                        ensureMediaServiceStartedOnMain(resolveContext(), true);
                        activePlayer.play();
                    }
                }

                call.resolve();
            }
        });
    }

    @PluginMethod
    public void updatePlaybackMode(final PluginCall call) {
        final String repeatModeStr = call.getString("repeatMode");
        final Boolean autoplayNext = call.getBoolean("autoplayNext");

        runOnMainThread(call, new Runnable() {
            @Override
            public void run() {
                ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                if (activePlayer == null) {
                    call.reject("Player not initialized");
                    return;
                }
                applyPlaybackModeOnMain(activePlayer, repeatModeStr, autoplayNext);
                call.resolve();
            }
        });
    }

    @PluginMethod
    public void next(final PluginCall call) {
        runOnMainThread(call, new Runnable() {
            @Override
            public void run() {
                ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                if (activePlayer == null) {
                    call.reject("Player not initialized");
                    return;
                }
                int count = activePlayer.getMediaItemCount();
                if (count > 0) {
                    int curIdx = activePlayer.getCurrentMediaItemIndex();
                    int nextIdx = (curIdx >= 0 && curIdx + 1 < count) ? (curIdx + 1) : 0;
                    MediaItem targetItem = activePlayer.getMediaItemAt(nextIdx);
                    if (isPendingMediaItem(targetItem)) {
                        waitingForPendingSongId = targetItem.mediaId;
                        waitingPendingPositionMs = 0L;
                        waitingPendingAutoPlay = true;
                        JtecMediaService.setPendingSourceHydration(true);
                        activePlayer.pause();
                        activePlayer.seekTo(nextIdx, 0L);
                        emitTrackSourceNeededOnMain(targetItem.mediaId);
                        call.resolve();
                        return;
                    }
                    JtecMediaService.setPendingSourceHydration(false);
                    activePlayer.seekTo(nextIdx, 0L);
                    if (activePlayer.getPlaybackState() == Player.STATE_IDLE) {
                        activePlayer.prepare();
                    }
                    if (hasAppliedEffects) {
                        applyStoredEffectsOnMain(activePlayer);
                    }
                    ensureMediaServiceStartedOnMain(resolveContext(), true);
                    activePlayer.play();
                }
                call.resolve();
            }
        });
    }

    @PluginMethod
    public void previous(final PluginCall call) {
        runOnMainThread(call, new Runnable() {
            @Override
            public void run() {
                ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                if (activePlayer == null) {
                    call.reject("Player not initialized");
                    return;
                }
                if (activePlayer.getCurrentPosition() > PREVIOUS_RESTART_THRESHOLD_MS) {
                    activePlayer.seekTo(0L);
                    emitTimeUpdateOnMain();
                    call.resolve();
                    return;
                }
                int count = activePlayer.getMediaItemCount();
                if (count > 0) {
                    int curIdx = activePlayer.getCurrentMediaItemIndex();
                    int prevIdx = (curIdx > 0) ? (curIdx - 1) : (count - 1);
                    MediaItem targetItem = activePlayer.getMediaItemAt(prevIdx);
                    if (isPendingMediaItem(targetItem)) {
                        waitingForPendingSongId = targetItem.mediaId;
                        waitingPendingPositionMs = 0L;
                        waitingPendingAutoPlay = true;
                        JtecMediaService.setPendingSourceHydration(true);
                        activePlayer.pause();
                        activePlayer.seekTo(prevIdx, 0L);
                        emitTrackSourceNeededOnMain(targetItem.mediaId);
                        call.resolve();
                        return;
                    }
                    JtecMediaService.setPendingSourceHydration(false);
                    activePlayer.seekTo(prevIdx, 0L);
                    if (activePlayer.getPlaybackState() == Player.STATE_IDLE) {
                        activePlayer.prepare();
                    }
                    if (hasAppliedEffects) {
                        applyStoredEffectsOnMain(activePlayer);
                    }
                    ensureMediaServiceStartedOnMain(resolveContext(), true);
                    activePlayer.play();
                }
                call.resolve();
            }
        });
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

        final String songId = call.getString("songId", "single_track");
        final String title = call.getString("title", "Untitled Track");
        final String artist = call.getString("artist", "JTEC MUSIC");
        final String album = call.getString("album", "JTEC MUSIC");
        final String artUrl = call.getString("artworkUrl", "");
        final Context ctx = getContext();

        if (artUrl != null && artUrl.startsWith("data:image/") && ctx != null) {
            ioExecutor.execute(new Runnable() {
                @Override
                public void run() {
                    Uri resolvedArt = null;
                    try {
                        resolvedArt = materializeArtworkUri(ctx, songId, artUrl, null, cachedFallbackArtUri, null);
                    } catch (Throwable t) {
                        Log.e(TAG, "loadSource artwork materialization failed", t);
                    }
                    applyLoadedSourceOnMain(call, url, songId, title, artist, album, resolvedArt);
                }
            });
            return;
        }

        final Uri resolvedArt = ctx != null ? materializeArtworkUri(ctx, songId, artUrl, null, cachedFallbackArtUri, null) : null;
        applyLoadedSourceOnMain(call, url, songId, title, artist, album, resolvedArt);
    }

    private void applyLoadedSourceOnMain(
            final PluginCall call,
            final String url,
            final String songId,
            final String title,
            final String artist,
            final String album,
            @Nullable final Uri artUri
    ) {
        runOnMainThread(call, new Runnable() {
            @Override
            public void run() {
                ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                if (activePlayer == null) {
                    call.reject("Player not initialized");
                    return;
                }
                isPlaylistManaged = false;
                waitingForPendingSongId = null;
                JtecMediaService.setPendingSourceHydration(false);
                MediaItem mediaItem = buildMediaItem(songId, Uri.parse(url), title, artist, album, artUri);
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
        final String base64Data = call.getString("data");
        if (base64Data == null || base64Data.isEmpty()) {
            call.reject("Base64 data is required");
            return;
        }
        final Context ctx = resolveContext();
        if (ctx == null) {
            call.reject("Context not available");
            return;
        }

        final String songId = call.getString("songId", "local_track");
        final String title = call.getString("title", "Untitled Track");
        final String artist = call.getString("artist", "JTEC MUSIC");
        final String album = call.getString("album", "JTEC MUSIC");
        final String artUrl = call.getString("artworkUrl", "");

        ioExecutor.execute(new Runnable() {
            @Override
            public void run() {
                final File tempFile;
                try {
                    String ext = resolveExtensionFromDataUri(base64Data);
                    String fileName = "jtec_native_playback_" + System.currentTimeMillis() + "_" + TEMP_FILE_SEQ.incrementAndGet() + ext;
                    tempFile = new File(ctx.getCacheDir(), fileName);
                    long written = writeBase64PayloadToFile(base64Data, tempFile);
                    if (written <= 0L) {
                        try {
                            tempFile.delete();
                        } catch (Exception ignored) {
                        }
                        call.reject("Decoded audio data is empty");
                        return;
                    }
                } catch (Throwable e) {
                    Log.e(TAG, "loadBase64Audio failed decoding payload", e);
                    call.reject("Failed to decode base64 audio: " + e.getMessage());
                    return;
                }

                Uri resolvedArtUri = null;
                try {
                    resolvedArtUri = materializeArtworkUri(ctx, songId, artUrl, null, cachedFallbackArtUri, null);
                } catch (Throwable t) {
                    Log.w(TAG, "loadBase64Audio artwork materialization failed", t);
                }
                final Uri artUri = resolvedArtUri;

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
                            isPlaylistManaged = false;
                            waitingForPendingSongId = null;
                            JtecMediaService.setPendingSourceHydration(false);
                            MediaItem mediaItem = buildMediaItem(songId, Uri.fromFile(tempFile), title, artist, album, artUri);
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
                int playbackState = activePlayer.getPlaybackState();
                int count = activePlayer.getMediaItemCount();
                if (playbackState == Player.STATE_ENDED && count > 0) {
                    activePlayer.seekTo(0, 0L);
                }
                MediaItem cur = activePlayer.getCurrentMediaItem();
                if (isPendingMediaItem(cur)) {
                    waitingForPendingSongId = cur.mediaId;
                    waitingPendingAutoPlay = true;
                    JtecMediaService.setPendingSourceHydration(true);
                    emitTrackSourceNeededOnMain(cur.mediaId);
                    call.resolve();
                    return;
                }
                if (activePlayer.getPlaybackState() == Player.STATE_IDLE && count > 0) {
                    activePlayer.prepare();
                }
                JtecMediaService.setPendingSourceHydration(false);
                if (hasAppliedEffects) {
                    applyStoredEffectsOnMain(activePlayer);
                }
                Log.i(TAG, "play() starting playback state=" + activePlayer.getPlaybackState() + " count=" + count);
                ensureMediaServiceStartedOnMain(resolveContext(), true);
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
                waitingPendingAutoPlay = false;
                JtecMediaService.setPendingSourceHydration(false);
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
        try {
            float speed = Math.max(0.5f, Math.min(1.5f, lastPlaybackRate));
            float pitch = lastPreservesPitch ? 1.0f : speed;
            activePlayer.setPlaybackParameters(new PlaybackParameters(speed, pitch));
        } catch (Throwable t) {
            Log.e(TAG, "Failed to apply playback parameters", t);
        }

        JtecDspAudioProcessor dsp = JtecMediaService.getDspProcessorOnMain(getContext());
        if (dsp == null && appContext != null) {
            dsp = JtecMediaService.getDspProcessorOnMain(appContext);
        }
        if (dsp == null) {
            Log.w(TAG, "Native JtecDspAudioProcessor unavailable; continuing playback without custom DSP");
            return;
        }
        try {
            dsp.updateParameters(lastReverbWet, lastEchoWet, lastBassGain, lastTrebleGain);
        } catch (Throwable t) {
            Log.e(TAG, "Failed to update DSP parameters", t);
        }
    }
}
