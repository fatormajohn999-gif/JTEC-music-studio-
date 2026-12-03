package com.jtecmusic.app.audio;

import android.annotation.SuppressLint;
import android.app.ForegroundServiceStartNotAllowedException;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;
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
import com.jtecmusic.app.R;

import org.json.JSONObject;

import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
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

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService ioExecutor = Executors.newFixedThreadPool(2);
    private final Map<String, Uri> artworkUriBySongId = new ConcurrentHashMap<>();
    private final Map<String, Uri> artworkUriByKey = new ConcurrentHashMap<>();
    private final Map<String, String> latestRequestedArtUrlBySongId = new ConcurrentHashMap<>();
    private final Set<String> inFlightRemoteArtDownloads = Collections.synchronizedSet(new HashSet<>());
    private volatile Uri cachedFallbackArtUri = null;
    private volatile Context appContext = null;
    private volatile boolean isDestroyed = false;
    private volatile boolean appInBackground = false;

    private long lastEmittedTimeMs = -1L;
    private long lastEmittedDurationMs = -1L;
    private String lastEmittedMediaId = null;
    private boolean lastEmittedIsPlaying = false;

    // All state below is accessed strictly on Looper.getMainLooper().
    private ExoPlayer player;
    private boolean pluginAcquired = false;
    private boolean progressTickerRunning = false;
    private File activeTempFile = null;

    private String lastNotifiedMediaId = null;

    private float lastPlaybackRate = 1.0f;
    private boolean lastPreservesPitch = true;
    private float lastReverbWet = 0.0f;
    private float lastEchoWet = 0.0f;
    private float lastBassGain = 0.0f;
    private float lastTrebleGain = 0.0f;
    private boolean hasAppliedEffects = false;

    private final JtecMediaService.ServiceCallback serviceCallback = new JtecMediaService.ServiceCallback() {
        @Override
        public void onTrackChangedFromService(@NonNull MediaItem item, int queueIndex, @NonNull String reason) {
            if (isDestroyed) {
                return;
            }
            String songId = item.mediaId;
            if (songId == null || songId.isEmpty()) {
                return;
            }
            lastEmittedTimeMs = -1L;
            lastEmittedDurationMs = -1L;
            lastEmittedMediaId = null;

            if (!"playlist".equals(reason) || !songId.equals(lastNotifiedMediaId)) {
                lastNotifiedMediaId = songId;
                JSObject changeRet = new JSObject();
                changeRet.put("songId", songId);
                changeRet.put("index", queueIndex);
                changeRet.put("reason", reason);
                notifyListeners("trackChange", changeRet);
            }
            emitTimeUpdateOnMain();
        }

        @Override
        public void onTrackSourceNeededFromService(@NonNull String songId, boolean autoPlay) {
            if (isDestroyed || songId.isEmpty()) {
                return;
            }
            emitTrackSourceNeededOnMain(songId, autoPlay);
        }

        @Override
        public void onQueueEndedFromService(@NonNull String reason) {
            if (isDestroyed) {
                return;
            }
            stopProgressTickerOnMain();
            if ("single_ended".equals(reason)) {
                JSObject ret = new JSObject();
                notifyListeners("ended", ret);
                return;
            }
            JSObject ret = new JSObject();
            ret.put("reason", reason);
            notifyListeners("queueEnded", ret);
        }

        @Override
        public void onPlayStateChangedFromService(boolean playing) {
            if (isDestroyed) {
                return;
            }
            if (playing) {
                startProgressTickerOnMain();
            } else {
                stopProgressTickerOnMain();
            }
            JSObject ret = new JSObject();
            ret.put("isPlaying", playing);
            notifyListeners("playStateChange", ret);
            emitTimeUpdateOnMain();
        }

        @Override
        public void onPositionChangedFromService() {
            if (isDestroyed) {
                return;
            }
            emitTimeUpdateOnMain();
        }

        @Override
        public void onApplyEffectsRequested(@NonNull ExoPlayer activePlayer) {
            if (!isDestroyed && hasAppliedEffects) {
                applyStoredEffectsOnMain(activePlayer);
            }
        }

        @Override
        public void onRequestUpcomingPendingSource(int activeQueueIndex) {
            if (!isDestroyed) {
                requestUpcomingPendingSourceOnMain(activeQueueIndex);
            }
        }

        @Override
        public void onPlayerErrorFromService(@NonNull PlaybackException error) {
            if (isDestroyed) {
                return;
            }
            stopProgressTickerOnMain();
            JSObject ret = new JSObject();
            ret.put("message", error.getMessage() != null ? error.getMessage() : "Audio playback error");
            ret.put("code", error.errorCode);
            notifyListeners("error", ret);
        }
    };

    private final Runnable progressRunnable = new Runnable() {
        @Override
        public void run() {
            try {
                if (isDestroyed || !progressTickerRunning || appInBackground) {
                    progressTickerRunning = false;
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

    @Override
    public void load() {
        super.load();
        isDestroyed = false;
        Context ctx = getContext();
        if (ctx != null) {
            appContext = ctx.getApplicationContext();
        }
        Log.i(TAG, "JtecAudioPlayerPlugin.load()");
        JtecMediaService.setServiceCallback(serviceCallback);
        runOnMainThread(null, new Runnable() {
            @Override
            public void run() {
                ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                if (activePlayer != null && (activePlayer.isPlaying() || activePlayer.getPlaybackState() != Player.STATE_IDLE)) {
                    if (activePlayer.isPlaying()) {
                        startProgressTickerOnMain();
                    }
                    MediaItem current = activePlayer.getCurrentMediaItem();
                    int managedIdx = JtecMediaService.getActiveQueueIndex();
                    int reportedIdx = managedIdx >= 0 ? managedIdx : activePlayer.getCurrentMediaItemIndex();
                    if (current != null && current.mediaId != null && !current.mediaId.isEmpty()) {
                        lastNotifiedMediaId = current.mediaId;
                        JSObject change = new JSObject();
                        change.put("songId", current.mediaId);
                        change.put("index", reportedIdx);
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
    protected void handleOnPause() {
        appInBackground = true;
        if (Looper.myLooper() == Looper.getMainLooper()) {
            stopProgressTickerOnMain();
        } else {
            mainHandler.post(new Runnable() {
                @Override
                public void run() {
                    stopProgressTickerOnMain();
                }
            });
        }
        super.handleOnPause();
    }

    @Override
    protected void handleOnResume() {
        appInBackground = false;
        super.handleOnResume();
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                if (isDestroyed || appInBackground) {
                    return;
                }
                ExoPlayer activePlayer = player;
                if (activePlayer == null && JtecMediaService.isServiceRunning()) {
                    activePlayer = ensurePlayerReadyOnMain();
                }
                if (activePlayer != null) {
                    MediaItem authItem = JtecMediaService.getAuthoritativeActiveMediaItem();
                    if (authItem == null) {
                        authItem = activePlayer.getCurrentMediaItem();
                    }
                    int managedIdx = JtecMediaService.getActiveQueueIndex();
                    int reportedIdx = managedIdx >= 0 ? managedIdx : activePlayer.getCurrentMediaItemIndex();
                    if (authItem != null && authItem.mediaId != null && !authItem.mediaId.isEmpty()) {
                        lastNotifiedMediaId = authItem.mediaId;
                        JSObject change = new JSObject();
                        change.put("songId", authItem.mediaId);
                        change.put("index", reportedIdx);
                        change.put("reason", "resume");
                        notifyListeners("trackChange", change);
                    }
                    boolean playing = activePlayer.isPlaying();
                    JSObject state = new JSObject();
                    state.put("isPlaying", playing);
                    notifyListeners("playStateChange", state);
                    emitTimeUpdateOnMain();
                    if (playing) {
                        startProgressTickerOnMain();
                    }
                }
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        isDestroyed = true;
        appInBackground = true;
        JtecMediaService.setServiceCallback(null);
        try {
            ioExecutor.shutdown();
        } catch (Exception ignored) {
        }
        Runnable cleanupTask = new Runnable() {
            @Override
            public void run() {
                stopProgressTickerOnMain();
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
        JtecMediaService.setServiceCallback(serviceCallback);
        return player;
    }

    private void startProgressTickerOnMain() {
        if (progressTickerRunning || isDestroyed || appInBackground) {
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
        boolean playing = activePlayer.isPlaying();
        MediaItem authItem = JtecMediaService.getAuthoritativeActiveMediaItem();
        if (authItem == null) {
            authItem = activePlayer.getCurrentMediaItem();
        }
        String activeSongId = (authItem != null && authItem.mediaId != null) ? authItem.mediaId : "";
        int managedIdx = JtecMediaService.getActiveQueueIndex();
        int reportedIdx = managedIdx >= 0 ? managedIdx : activePlayer.getCurrentMediaItemIndex();

        if (!playing
                && currentMs == lastEmittedTimeMs
                && durationMs == lastEmittedDurationMs
                && playing == lastEmittedIsPlaying
                && activeSongId.equals(lastEmittedMediaId != null ? lastEmittedMediaId : "")) {
            return;
        }
        lastEmittedTimeMs = currentMs;
        lastEmittedDurationMs = durationMs;
        lastEmittedMediaId = activeSongId;
        lastEmittedIsPlaying = playing;

        JSObject ret = new JSObject();
        ret.put("currentTime", currentMs / 1000.0);
        ret.put("duration", durationMs / 1000.0);
        ret.put("isPlaying", playing);
        if (!activeSongId.isEmpty()) {
            ret.put("songId", activeSongId);
            ret.put("index", reportedIdx);
        }
        notifyListeners("timeUpdate", ret);
    }

    private void emitTrackSourceNeededOnMain(String songId, boolean autoPlay) {
        if (songId == null || songId.isEmpty() || isDestroyed) {
            return;
        }
        JSObject req = new JSObject();
        req.put("songId", songId);
        req.put("autoPlay", autoPlay);
        notifyListeners("trackSourceNeeded", req);
    }

    private void requestUpcomingPendingSourceOnMain(int activeQueueIdx) {
        int count = JtecMediaService.getManagedQueueSize();
        if (count <= 1 || activeQueueIdx < 0) {
            return;
        }
        int nextIdx = (activeQueueIdx + 1 < count) ? (activeQueueIdx + 1) : 0;
        MediaItem nextItem = JtecMediaService.getManagedQueueItem(nextIdx);
        if (isPendingMediaItem(nextItem) && nextItem.mediaId != null && !nextItem.mediaId.isEmpty()) {
            emitTrackSourceNeededOnMain(nextItem.mediaId, false);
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
            JtecMediaService.refreshNotificationOnMain(true);
            return;
        }
        Context appCtx = resolved.getApplicationContext();
        Intent intent = new Intent(appCtx, JtecMediaService.class);
        intent.putExtra(JtecMediaService.EXTRA_STARTED_IN_FOREGROUND, true);
        try {
            ContextCompat.startForegroundService(appCtx, intent);
            Log.i(TAG, "Started JtecMediaService via startForegroundService()");
        } catch (Throwable fgError) {
            boolean blockedInBackground = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                    && fgError instanceof ForegroundServiceStartNotAllowedException;
            Log.w(TAG, "startForegroundService() unavailable; trying startService()", fgError);
            intent = new Intent(appCtx, JtecMediaService.class);
            try {
                appCtx.startService(intent);
                Log.i(TAG, "Started JtecMediaService via startService()");
            } catch (Throwable bgError) {
                if (allowBackgroundFallback || blockedInBackground) {
                    Log.w(TAG, "Service start deferred in background; continuing with shared session player", bgError);
                    return;
                }
                Log.e(TAG, "Failed to start JtecMediaService", bgError);
                throw new IllegalStateException("Failed to start background media service: " + bgError.getMessage(), bgError);
            }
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

    private Map<String, File> buildCachedAudioFileMap(Context ctx) {
        Map<String, File> map = new HashMap<>();
        File dir = getSubCacheDir(ctx, AUDIO_CACHE_DIR);
        File[] files = dir.listFiles();
        if (files == null) {
            return map;
        }
        for (File f : files) {
            if (f == null || f.length() <= 0L) {
                continue;
            }
            String name = f.getName();
            int dotIdx = name.lastIndexOf('.');
            if (dotIdx <= 0) {
                continue;
            }
            String stem = name.substring(0, dotIdx);
            File existing = map.get(stem);
            if (existing == null || f.lastModified() > existing.lastModified()) {
                map.put(stem, f);
            }
        }
        return map;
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

    @Nullable
    private Uri ensureNativeFallbackArtUri(Context ctx) {
        Uri existing = cachedFallbackArtUri;
        if (existing != null && "file".equals(existing.getScheme())) {
            String path = existing.getPath();
            if (path != null && new File(path).exists()) {
                return existing;
            }
        }
        try {
            File dir = getSubCacheDir(ctx, ART_CACHE_DIR);
            File outFile = new File(dir, "jtec_native_app_fallback.jpg");
            if (outFile.exists() && outFile.length() > 0) {
                Uri uri = Uri.fromFile(outFile);
                cachedFallbackArtUri = uri;
                return uri;
            }
            Drawable icon = ContextCompat.getDrawable(ctx, R.mipmap.ic_launcher);
            if (icon == null) {
                return null;
            }
            int size = 256;
            Bitmap bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
            try {
                Canvas canvas = new Canvas(bmp);
                canvas.drawColor(0xFF070B18);
                icon.setBounds(0, 0, size, size);
                icon.draw(canvas);
                try (BufferedOutputStream bos = new BufferedOutputStream(new FileOutputStream(outFile), 16384)) {
                    if (bmp.compress(Bitmap.CompressFormat.JPEG, 90, bos)) {
                        bos.flush();
                    }
                }
            } finally {
                bmp.recycle();
            }
            if (outFile.exists() && outFile.length() > 0) {
                Uri uri = Uri.fromFile(outFile);
                cachedFallbackArtUri = uri;
                return uri;
            }
        } catch (Throwable t) {
            Log.w(TAG, "Unable to generate native fallback artwork", t);
        }
        return null;
    }

    @Nullable
    private File getRemoteArtCacheFile(Context ctx, String songId, String remoteUrl) {
        File dir = getSubCacheDir(ctx, ART_CACHE_DIR);
        String key = sanitizeFileKey(songId) + "_url_" + Integer.toHexString(remoteUrl.hashCode()) + ".jpg";
        return new File(dir, key);
    }

    private void cacheRemoteArtworkAsync(
            final Context ctx,
            final String songId,
            final String remoteUrl,
            final boolean autoTrim
    ) {
        final String flightKey = songId + "|" + remoteUrl;
        if (!inFlightRemoteArtDownloads.add(flightKey) || isDestroyed) {
            return;
        }
        try {
            ioExecutor.execute(new Runnable() {
                @Override
                public void run() {
                    HttpURLConnection conn = null;
                    File outFile = getRemoteArtCacheFile(ctx, songId, remoteUrl);
                    try {
                        if (isDestroyed || outFile == null) {
                            return;
                        }
                        if (outFile.exists() && outFile.length() > 0L) {
                            final Uri cachedUri = Uri.fromFile(outFile);
                            if (remoteUrl.equals(latestRequestedArtUrlBySongId.get(songId))) {
                                artworkUriBySongId.put(songId, cachedUri);
                                JtecMediaService.prewarmArtworkAsync(cachedUri);
                                mainHandler.post(new Runnable() {
                                    @Override
                                    public void run() {
                                        if (!isDestroyed && player != null && remoteUrl.equals(latestRequestedArtUrlBySongId.get(songId))) {
                                            JtecMediaService.updateManagedQueueItemMetadataOnMain(
                                                    player, songId, null, null, null, cachedUri, false
                                            );
                                        }
                                    }
                                });
                            }
                            return;
                        }

                        URL url = new URL(remoteUrl);
                        conn = (HttpURLConnection) url.openConnection();
                        conn.setConnectTimeout(8000);
                        conn.setReadTimeout(8000);
                        conn.setInstanceFollowRedirects(true);
                        int code = conn.getResponseCode();
                        if (code < 200 || code >= 300) {
                            return;
                        }
                        try (InputStream is = conn.getInputStream();
                             ByteArrayOutputStream baos = new ByteArrayOutputStream()) {
                            byte[] buf = new byte[8192];
                            int total = 0;
                            final int maxBytes = 5 * 1024 * 1024;
                            int read;
                            while ((read = is.read(buf)) != -1) {
                                total += read;
                                if (total > maxBytes) {
                                    return;
                                }
                                baos.write(buf, 0, read);
                            }
                            byte[] rawBytes = baos.toByteArray();
                            if (rawBytes.length == 0) {
                                return;
                            }
                            if (writeBoundedArtworkJpeg(rawBytes, outFile)) {
                                outFile.setLastModified(System.currentTimeMillis());
                                if (autoTrim) {
                                    trimCacheDirectory(getSubCacheDir(ctx, ART_CACHE_DIR), MAX_ART_CACHE_FILES, 0L, outFile.getName());
                                }
                                final Uri cachedUri = Uri.fromFile(outFile);
                                if (remoteUrl.equals(latestRequestedArtUrlBySongId.get(songId))) {
                                    artworkUriBySongId.put(songId, cachedUri);
                                    JtecMediaService.prewarmArtworkAsync(cachedUri);
                                    mainHandler.post(new Runnable() {
                                        @Override
                                        public void run() {
                                            if (!isDestroyed && player != null && remoteUrl.equals(latestRequestedArtUrlBySongId.get(songId))) {
                                                JtecMediaService.updateManagedQueueItemMetadataOnMain(
                                                        player, songId, null, null, null, cachedUri, false
                                                );
                                            }
                                        }
                                    });
                                }
                            }
                        }
                    } catch (Throwable ignored) {
                        // Remote cover remains active as https:// fallback
                    } finally {
                        if (conn != null) {
                            conn.disconnect();
                        }
                        inFlightRemoteArtDownloads.remove(flightKey);
                    }
                }
            });
        } catch (Throwable t) {
            inFlightRemoteArtDownloads.remove(flightKey);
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
        return materializeArtworkUri(ctx, songId, artworkUrl, artworkDataUrl, fallbackArtUri, wroteNewFileFlag, true, false);
    }

    private Uri materializeArtworkUri(
            Context ctx,
            String songId,
            String artworkUrl,
            String artworkDataUrl,
            Uri fallbackArtUri,
            @Nullable boolean[] wroteNewFileFlag,
            boolean allowRememberedArtwork,
            boolean clearArtwork
    ) {
        if (clearArtwork) {
            artworkUriBySongId.remove(songId);
            latestRequestedArtUrlBySongId.remove(songId);
            return fallbackArtUri;
        }
        if (artworkUrl != null && !artworkUrl.trim().isEmpty()) {
            String trimmed = artworkUrl.trim();
            if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
                latestRequestedArtUrlBySongId.put(songId, trimmed);
                File cachedRemote = getRemoteArtCacheFile(ctx, songId, trimmed);
                if (cachedRemote != null && cachedRemote.exists() && cachedRemote.length() > 0L) {
                    cachedRemote.setLastModified(System.currentTimeMillis());
                    Uri cachedUri = Uri.fromFile(cachedRemote);
                    artworkUriBySongId.put(songId, cachedUri);
                    return cachedUri;
                }
                Uri parsed = Uri.parse(trimmed);
                artworkUriBySongId.put(songId, parsed);
                cacheRemoteArtworkAsync(ctx, songId, trimmed, wroteNewFileFlag == null);
                return parsed;
            }
            if (trimmed.startsWith("file://") || trimmed.startsWith("content://")) {
                latestRequestedArtUrlBySongId.remove(songId);
                Uri parsed = Uri.parse(trimmed);
                artworkUriBySongId.put(songId, parsed);
                return parsed;
            }
            if (trimmed.startsWith("data:image/")) {
                latestRequestedArtUrlBySongId.remove(songId);
                Uri cached = writeDataImageToCache(ctx, songId, trimmed, wroteNewFileFlag);
                if (cached != null) {
                    artworkUriBySongId.put(songId, cached);
                    return cached;
                }
            }
        }
        if (artworkDataUrl != null && artworkDataUrl.startsWith("data:image/")) {
            latestRequestedArtUrlBySongId.remove(songId);
            Uri cached = writeDataImageToCache(ctx, songId, artworkDataUrl, wroteNewFileFlag);
            if (cached != null) {
                artworkUriBySongId.put(songId, cached);
                return cached;
            }
        }
        if (allowRememberedArtwork) {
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

    @PluginMethod
    public void refreshNotification(final PluginCall call) {
        runOnMainThread(call, new Runnable() {
            @Override
            public void run() {
                ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                if (activePlayer == null) {
                    call.resolve();
                    return;
                }
                boolean isPlayingOrReady = activePlayer.isPlaying() || activePlayer.getPlayWhenReady();
                if (isPlayingOrReady) {
                    ensureMediaServiceStartedOnMain(resolveContext(), true);
                } else {
                    JtecMediaService.refreshNotificationOnMain(false);
                }
                call.resolve();
            }
        });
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
                    if (fallbackArtUri == null) {
                        fallbackArtUri = ensureNativeFallbackArtUri(ctx);
                    }

                    final Map<String, File> cachedAudioMap = buildCachedAudioFileMap(ctx);
                    for (int i = 0; i < rawItems.length(); i++) {
                        JSONObject obj = rawItems.getJSONObject(i);
                        String songId = obj.optString("songId", "");
                        if (songId.isEmpty()) continue;

                        String rawUri = obj.optString("uri", "");
                        if (rawUri.startsWith("blob:")) {
                            call.reject("WebView blob URLs cannot be passed directly to ExoPlayer");
                            return;
                        }
                        Uri itemUri;
                        if (rawUri.isEmpty()) {
                            File cachedAudio = cachedAudioMap.get(sanitizeFileKey(songId));
                            if (cachedAudio != null && cachedAudio.length() > 0L) {
                                cachedAudio.setLastModified(System.currentTimeMillis());
                                itemUri = Uri.fromFile(cachedAudio);
                            } else {
                                itemUri = Uri.parse(PENDING_SCHEME + "://" + Uri.encode(songId));
                            }
                        } else {
                            itemUri = Uri.parse(rawUri);
                        }

                        String title = obj.optString("title", "Untitled Track");
                        String artist = obj.optString("artist", "JTEC MUSIC");
                        String album = obj.optString("album", "JTEC MUSIC");
                        String artUrl = obj.optString("artworkUrl", "");
                        String artDataUrl = obj.optString("artworkDataUrl", "");
                        boolean clearArt = obj.optBoolean("clearArtwork", false);
                        Uri artUri = materializeArtworkUri(
                                ctx, songId, artUrl, artDataUrl, fallbackArtUri, wroteArtFile, !clearArt, clearArt
                        );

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

                        MediaItem targetItem = mediaItems.get(targetIdx);
                        long startPosMs = Math.round(startPosSec * 1000.0);
                        lastNotifiedMediaId = targetItem.mediaId;

                        cleanupActiveTempFileOnMain();
                        JtecMediaService.setManagedQueueOnMain(
                                activePlayer,
                                mediaItems,
                                targetIdx,
                                startPosMs,
                                false,
                                preservePlaying,
                                repeatModeStr,
                                autoplayNext
                        );
                        if (hasAppliedEffects) {
                            applyStoredEffectsOnMain(activePlayer);
                        }
                        if (autoPlay && !isPendingMediaItem(targetItem)) {
                            ensureMediaServiceStartedOnMain(resolveContext(), true);
                            activePlayer.play();
                        }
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

                int activeIdxBefore = JtecMediaService.getActiveQueueIndex();
                MediaItem activeItemBefore = JtecMediaService.getManagedQueueItem(activeIdxBefore);
                String waitingSongId = JtecMediaService.getWaitingPendingSongId();
                boolean isWaitingActive = activeItemBefore != null
                        && songId.equals(activeItemBefore.mediaId)
                        && (songId.equals(waitingSongId)
                            || isPendingMediaItem(activePlayer.getCurrentMediaItem())
                            || activePlayer.getPlaybackState() == Player.STATE_IDLE
                            || activePlayer.getPlayerError() != null);

                boolean shouldEnsureService = isWaitingActive
                        && (autoPlayIfActive || JtecMediaService.isWaitingPendingAutoPlay());
                Log.i(TAG, "[AutoNextTrace] updateQueueItemUri songId=" + songId
                        + " activeIdxBefore=" + activeIdxBefore
                        + " isWaitingActive=" + isWaitingActive
                        + " shouldEnsureService=" + shouldEnsureService
                        + " state=" + activePlayer.getPlaybackState());
                if (shouldEnsureService) {
                    ensureMediaServiceStartedOnMain(resolveContext(), true);
                }

                JtecMediaService.updateManagedQueueItemUriOnMain(
                        activePlayer,
                        songId,
                        Uri.parse(uriStr),
                        autoPlayIfActive
                );

                if (hasAppliedEffects) {
                    applyStoredEffectsOnMain(activePlayer);
                }

                if (isWaitingActive && activePlayer.getPlayWhenReady()) {
                    ensureMediaServiceStartedOnMain(resolveContext(), true);
                    activePlayer.play();
                }

                call.resolve();
            }
        });
    }

    @PluginMethod
    public void updateQueueItemMetadata(final PluginCall call) {
        final String songId = call.getString("songId");
        if (songId == null || songId.trim().isEmpty()) {
            call.reject("songId is required");
            return;
        }
        final Context ctx = resolveContext();
        if (ctx == null) {
            call.reject("Context not available");
            return;
        }
        final String title = call.getString("title");
        final String artist = call.getString("artist");
        final String album = call.getString("album");
        final String artUrl = call.getString("artworkUrl", "");
        final String artDataUrl = call.getString("artworkDataUrl", "");
        final boolean clearArtwork = Boolean.TRUE.equals(call.getBoolean("clearArtwork", false));

        ioExecutor.execute(new Runnable() {
            @Override
            public void run() {
                if (isDestroyed) {
                    call.reject("Audio plugin is destroyed");
                    return;
                }
                Uri fallbackArtUri = ensureNativeFallbackArtUri(ctx);
                final boolean hasArtInput = clearArtwork
                        || (artUrl != null && !artUrl.trim().isEmpty())
                        || (artDataUrl != null && artDataUrl.startsWith("data:image/"));
                final Uri resolvedArtUri = hasArtInput
                        ? materializeArtworkUri(ctx, songId, artUrl, artDataUrl, fallbackArtUri, null, !clearArtwork, clearArtwork)
                        : null;

                runOnMainThread(call, new Runnable() {
                    @Override
                    public void run() {
                        ExoPlayer activePlayer = ensurePlayerReadyOnMain();
                        if (activePlayer == null) {
                            call.reject("Player not initialized");
                            return;
                        }
                        JtecMediaService.updateManagedQueueItemMetadataOnMain(
                                activePlayer,
                                songId,
                                title,
                                artist,
                                album,
                                resolvedArtUri,
                                clearArtwork
                        );
                        call.resolve();
                    }
                });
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
                JtecMediaService.applyPlaybackModeOnMain(activePlayer, repeatModeStr, autoplayNext);
                call.resolve();
            }
        });
    }

    @PluginMethod
    public void skipToIndex(final PluginCall call) {
        final Integer indexObj = call.getInt("index");
        if (indexObj == null || indexObj < 0) {
            call.reject("Valid index is required");
            return;
        }
        final int targetIdx = indexObj;
        final String expectedSongId = call.getString("songId");
        final Double startPosObj = call.getDouble("startPosition", 0.0);
        final double startPosSec = (startPosObj != null && !Double.isNaN(startPosObj) && !Double.isInfinite(startPosObj))
                ? Math.max(0.0, startPosObj)
                : 0.0;
        final boolean autoPlay = Boolean.TRUE.equals(call.getBoolean("autoPlay", false));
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
                int managedCount = JtecMediaService.getManagedQueueSize();
                if (!JtecMediaService.isPlaylistManaged() || managedCount <= 0 || targetIdx >= managedCount) {
                    call.reject("Managed queue not loaded for fast skip");
                    return;
                }
                MediaItem targetItem = JtecMediaService.getManagedQueueItem(targetIdx);
                if (targetItem == null) {
                    call.reject("Target queue item unavailable");
                    return;
                }
                if (expectedSongId != null && !expectedSongId.isEmpty() && !expectedSongId.equals(targetItem.mediaId)) {
                    call.reject("Queue songId mismatch");
                    return;
                }
                if (repeatModeStr != null || autoplayNext != null) {
                    JtecMediaService.applyPlaybackModeOnMain(activePlayer, repeatModeStr, autoplayNext);
                }
                long startPosMs = Math.round(startPosSec * 1000.0);
                lastNotifiedMediaId = targetItem.mediaId;
                cleanupActiveTempFileOnMain();

                if (isPendingMediaItem(targetItem)) {
                    JtecMediaService.skipToQueueIndexOnMain(activePlayer, targetIdx, startPosMs, autoPlay, "seek");
                    call.resolve();
                    return;
                }
                if (autoPlay) {
                    ensureMediaServiceStartedOnMain(resolveContext(), true);
                }
                JtecMediaService.skipToQueueIndexOnMain(activePlayer, targetIdx, startPosMs, autoPlay, "seek");
                if (hasAppliedEffects) {
                    applyStoredEffectsOnMain(activePlayer);
                }
                if (autoPlay) {
                    activePlayer.play();
                }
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
                int managedCount = JtecMediaService.getManagedQueueSize();
                if (JtecMediaService.isPlaylistManaged() && managedCount > 0) {
                    int curIdx = Math.max(0, JtecMediaService.getActiveQueueIndex());
                    int nextIdx = (curIdx + 1 < managedCount) ? (curIdx + 1) : 0;
                    MediaItem targetItem = JtecMediaService.getManagedQueueItem(nextIdx);
                    if (isPendingMediaItem(targetItem)) {
                        JtecMediaService.skipToQueueIndexOnMain(activePlayer, nextIdx, 0L, true, "seek");
                        call.resolve();
                        return;
                    }
                    ensureMediaServiceStartedOnMain(resolveContext(), true);
                    JtecMediaService.skipToQueueIndexOnMain(activePlayer, nextIdx, 0L, true, "seek");
                    if (hasAppliedEffects) {
                        applyStoredEffectsOnMain(activePlayer);
                    }
                    activePlayer.play();
                    call.resolve();
                    return;
                }

                int count = activePlayer.getMediaItemCount();
                if (count > 0) {
                    int curIdx = activePlayer.getCurrentMediaItemIndex();
                    int nextIdx = (curIdx >= 0 && curIdx + 1 < count) ? (curIdx + 1) : 0;
                    MediaItem targetItem = activePlayer.getMediaItemAt(nextIdx);
                    if (isPendingMediaItem(targetItem)) {
                        JtecMediaService.setPendingSourceHydration(true);
                        activePlayer.pause();
                        activePlayer.seekTo(nextIdx, 0L);
                        emitTrackSourceNeededOnMain(targetItem.mediaId, true);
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
                int managedCount = JtecMediaService.getManagedQueueSize();
                if (JtecMediaService.isPlaylistManaged() && managedCount > 0) {
                    int curIdx = Math.max(0, JtecMediaService.getActiveQueueIndex());
                    int prevIdx = (curIdx > 0) ? (curIdx - 1) : (managedCount - 1);
                    MediaItem targetItem = JtecMediaService.getManagedQueueItem(prevIdx);
                    if (isPendingMediaItem(targetItem)) {
                        JtecMediaService.skipToQueueIndexOnMain(activePlayer, prevIdx, 0L, true, "seek");
                        call.resolve();
                        return;
                    }
                    ensureMediaServiceStartedOnMain(resolveContext(), true);
                    JtecMediaService.skipToQueueIndexOnMain(activePlayer, prevIdx, 0L, true, "seek");
                    if (hasAppliedEffects) {
                        applyStoredEffectsOnMain(activePlayer);
                    }
                    activePlayer.play();
                    call.resolve();
                    return;
                }

                int count = activePlayer.getMediaItemCount();
                if (count > 0) {
                    int curIdx = activePlayer.getCurrentMediaItemIndex();
                    int prevIdx = (curIdx > 0) ? (curIdx - 1) : (count - 1);
                    MediaItem targetItem = activePlayer.getMediaItemAt(prevIdx);
                    if (isPendingMediaItem(targetItem)) {
                        JtecMediaService.setPendingSourceHydration(true);
                        activePlayer.pause();
                        activePlayer.seekTo(prevIdx, 0L);
                        emitTrackSourceNeededOnMain(targetItem.mediaId, true);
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
        final Context ctx = resolveContext();

        if (artUrl != null && artUrl.startsWith("data:image/") && ctx != null) {
            ioExecutor.execute(new Runnable() {
                @Override
                public void run() {
                    Uri resolvedArt = null;
                    try {
                        Uri fallback = ensureNativeFallbackArtUri(ctx);
                        resolvedArt = materializeArtworkUri(ctx, songId, artUrl, null, fallback, null);
                    } catch (Throwable t) {
                        Log.e(TAG, "loadSource artwork materialization failed", t);
                    }
                    applyLoadedSourceOnMain(call, url, songId, title, artist, album, resolvedArt);
                }
            });
            return;
        }

        final Uri fallback = ctx != null ? ensureNativeFallbackArtUri(ctx) : cachedFallbackArtUri;
        final Uri resolvedArt = ctx != null ? materializeArtworkUri(ctx, songId, artUrl, null, fallback, null) : null;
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
                JtecMediaService.clearManagedQueueForSingleItem();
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
                    Uri fallback = ensureNativeFallbackArtUri(ctx);
                    resolvedArtUri = materializeArtworkUri(ctx, songId, artUrl, null, fallback, null);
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
                            JtecMediaService.clearManagedQueueForSingleItem();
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
                if (playbackState == Player.STATE_ENDED) {
                    if (JtecMediaService.isPlaylistManaged() && JtecMediaService.getManagedQueueSize() > 0) {
                        JtecMediaService.skipToQueueIndexOnMain(activePlayer, 0, 0L, false, "seek");
                        MediaItem firstItem = JtecMediaService.getManagedQueueItem(0);
                        if (isPendingMediaItem(firstItem)) {
                            call.resolve();
                            return;
                        }
                    } else if (count > 0) {
                        activePlayer.seekTo(0, 0L);
                    }
                }
                MediaItem cur = activePlayer.getCurrentMediaItem();
                if (isPendingMediaItem(cur)) {
                    JtecMediaService.setPendingSourceHydration(true);
                    emitTrackSourceNeededOnMain(cur.mediaId, true);
                    call.resolve();
                    return;
                }
                if (activePlayer.getPlaybackState() == Player.STATE_IDLE && activePlayer.getMediaItemCount() > 0) {
                    activePlayer.prepare();
                }
                JtecMediaService.setPendingSourceHydration(false);
                if (hasAppliedEffects) {
                    applyStoredEffectsOnMain(activePlayer);
                }
                Log.i(TAG, "play() starting playback state=" + activePlayer.getPlaybackState() + " count=" + activePlayer.getMediaItemCount());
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
                JtecMediaService.cancelPendingAutoPlayOnMain();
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
