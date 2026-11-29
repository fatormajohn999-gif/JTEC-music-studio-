package com.jtecmusic.app.audio;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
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

import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

@SuppressLint("UnsafeOptInUsageError")
@CapacitorPlugin(name = "JtecAudioPlayer")
public class JtecAudioPlayerPlugin extends Plugin {
    private static final String TAG = "JtecAudioPlayer";
    private static final String PENDING_SCHEME = "jtec-pending";
    private static final String AUDIO_CACHE_DIR = "jtec_audio_cache";
    private static final String ART_CACHE_DIR = "jtec_art_cache";
    private static final long PROGRESS_INTERVAL_MS = 250L;
    private static final long PREVIOUS_RESTART_THRESHOLD_MS = 3000L;
    private static final int MAX_AUDIO_CACHE_FILES = 32;
    private static final long MAX_AUDIO_CACHE_BYTES = 250L * 1024L * 1024L;
    private static final int MAX_ART_CACHE_FILES = 48;
    private static final AtomicInteger TEMP_FILE_SEQ = new AtomicInteger(0);

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private volatile boolean isDestroyed = false;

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
            JSObject ret = new JSObject();
            ret.put("isPlaying", playing);
            notifyListeners("playStateChange", ret);
            emitTimeUpdateOnMain();
        }

        @Override
        public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) {
            if (isPlaylistManaged
                    && !playWhenReady
                    && reason == Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM) {
                JSObject pauseRet = new JSObject();
                pauseRet.put("isPlaying", false);
                notifyListeners("playStateChange", pauseRet);

                JSObject endRet = new JSObject();
                endRet.put("reason", "autoplay_off");
                notifyListeners("queueEnded", endRet);
            }
        }

        @Override
        public void onMediaItemTransition(@Nullable MediaItem mediaItem, int reason) {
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
                waitingForPendingSongId = songId;
                waitingPendingPositionMs = 0L;
                waitingPendingAutoPlay = activePlayer != null && activePlayer.getPlayWhenReady();
                if (activePlayer != null) {
                    activePlayer.pause();
                }
                emitTrackSourceNeededOnMain(songId);
            } else {
                requestUpcomingPendingSourceOnMain(activePlayer, idx);
            }

            emitTimeUpdateOnMain();
        }

        @Override
        public void onPlaybackStateChanged(int playbackState) {
            if (playbackState == Player.STATE_READY) {
                ExoPlayer activePlayer = player;
                if (activePlayer != null && hasAppliedEffects) {
                    applyStoredEffectsOnMain(activePlayer);
                }
                emitTimeUpdateOnMain();
            } else if (playbackState == Player.STATE_ENDED) {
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
        }

        @Override
        public void onPlayerError(@NonNull PlaybackException error) {
            ExoPlayer activePlayer = player;
            MediaItem currentItem = activePlayer != null ? activePlayer.getCurrentMediaItem() : null;
            if (currentItem != null && isPendingMediaItem(currentItem)) {
                String songId = currentItem.mediaId;
                waitingForPendingSongId = songId;
                waitingPendingAutoPlay = activePlayer.getPlayWhenReady();
                emitTrackSourceNeededOnMain(songId);
                return;
            }
            JSObject ret = new JSObject();
            ret.put("message", error.getMessage() != null ? error.getMessage() : "Audio playback error");
            ret.put("code", error.errorCode);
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
        if (ctx == null) {
            throw new IllegalStateException("Cannot start JtecMediaService without Android Context");
        }
        if (JtecMediaService.isServiceRunning()) {
            return;
        }
        Context appCtx = ctx.getApplicationContext();
        Intent intent = new Intent(appCtx, JtecMediaService.class);
        try {
            ContextCompat.startForegroundService(appCtx, intent);
        } catch (Throwable t) {
            Log.e(TAG, "Failed to start foreground JtecMediaService", t);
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

    private static byte[] decodeBase64Payload(String rawOrDataUri) {
        String payload = rawOrDataUri;
        int commaIdx = rawOrDataUri.indexOf(',');
        if (commaIdx >= 0) {
            payload = rawOrDataUri.substring(commaIdx + 1);
        }
        return Base64.decode(payload, Base64.DEFAULT);
    }

    private File getSubCacheDir(Context ctx, String subDir) {
        File dir = new File(ctx.getCacheDir(), subDir);
        if (!dir.exists()) {
            dir.mkdirs();
        }
        return dir;
    }

    private void trimCacheDirectory(File dir, int maxFiles, long maxBytes, String protectedName) {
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

    private Uri materializeArtworkUri(Context ctx, String songId, String artworkUrl, String artworkDataUrl, Uri fallbackArtUri) {
        if (artworkUrl != null && !artworkUrl.trim().isEmpty()) {
            String trimmed = artworkUrl.trim();
            if (trimmed.startsWith("http://") || trimmed.startsWith("https://")
                    || trimmed.startsWith("file://") || trimmed.startsWith("content://")) {
                return Uri.parse(trimmed);
            }
            if (trimmed.startsWith("data:image/")) {
                Uri cached = writeDataImageToCache(ctx, songId, trimmed);
                if (cached != null) return cached;
            }
        }
        if (artworkDataUrl != null && artworkDataUrl.startsWith("data:image/")) {
            Uri cached = writeDataImageToCache(ctx, songId, artworkDataUrl);
            if (cached != null) return cached;
        }
        return fallbackArtUri;
    }

    @Nullable
    private Uri writeDataImageToCache(Context ctx, String key, String dataUri) {
        try {
            String ext = resolveImageExtensionFromDataUri(dataUri);
            String safeKey = sanitizeFileKey(key) + "_" + Integer.toHexString(dataUri.hashCode());
            File dir = getSubCacheDir(ctx, ART_CACHE_DIR);
            File outFile = new File(dir, safeKey + ext);
            if (outFile.exists() && outFile.length() > 0) {
                outFile.setLastModified(System.currentTimeMillis());
                return Uri.fromFile(outFile);
            }
            byte[] decoded = decodeBase64Payload(dataUri);
            if (decoded == null || decoded.length == 0) {
                return null;
            }
            try (FileOutputStream fos = new FileOutputStream(outFile)) {
                fos.write(decoded);
            }
            trimCacheDirectory(dir, MAX_ART_CACHE_FILES, 0L, outFile.getName());
            return Uri.fromFile(outFile);
        } catch (Exception e) {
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
        MediaMetadata.Builder metaBuilder = new MediaMetadata.Builder()
                .setTitle(title != null && !title.trim().isEmpty() ? title.trim() : "Untitled Track")
                .setArtist(artist != null && !artist.trim().isEmpty() ? artist.trim() : "JTEC MUSIC")
                .setAlbumTitle(album != null && !album.trim().isEmpty() ? album.trim() : "JTEC MUSIC");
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
        final String songId = call.getString("songId");
        final Context ctx = getContext();
        if (songId == null || songId.trim().isEmpty() || ctx == null) {
            JSObject ret = new JSObject();
            ret.put("uri", JSONObject.NULL);
            call.resolve(ret);
            return;
        }
        String safePrefix = sanitizeFileKey(songId) + ".";
        File dir = getSubCacheDir(ctx, AUDIO_CACHE_DIR);
        File[] files = dir.listFiles();
        File matched = null;
        if (files != null) {
            for (File f : files) {
                if (f.getName().startsWith(safePrefix) && f.length() > 0) {
                    matched = f;
                    break;
                }
            }
        }
        JSObject ret = new JSObject();
        if (matched != null) {
            matched.setLastModified(System.currentTimeMillis());
            ret.put("uri", Uri.fromFile(matched).toString());
        } else {
            ret.put("uri", JSONObject.NULL);
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void cacheTrackAudio(final PluginCall call) {
        final String songId = call.getString("songId");
        final String data = call.getString("data");
        final Context ctx = getContext();
        if (songId == null || songId.trim().isEmpty() || data == null || data.isEmpty() || ctx == null) {
            call.reject("songId and base64 audio data are required");
            return;
        }
        try {
            String ext = resolveExtensionFromDataUri(data);
            byte[] decoded = decodeBase64Payload(data);
            if (decoded == null || decoded.length == 0) {
                call.reject("Decoded audio data is empty");
                return;
            }
            File dir = getSubCacheDir(ctx, AUDIO_CACHE_DIR);
            File target = new File(dir, sanitizeFileKey(songId) + ext);
            try (FileOutputStream fos = new FileOutputStream(target)) {
                fos.write(decoded);
            }
            target.setLastModified(System.currentTimeMillis());
            trimCacheDirectory(dir, MAX_AUDIO_CACHE_FILES, MAX_AUDIO_CACHE_BYTES, target.getName());

            JSObject ret = new JSObject();
            ret.put("uri", Uri.fromFile(target).toString());
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Failed to cache track audio: " + e.getMessage(), e);
        }
    }

    @PluginMethod
    public void cacheTrackArtwork(final PluginCall call) {
        final String songId = call.getString("songId");
        final String dataUrl = call.getString("dataUrl");
        final Context ctx = getContext();
        if (songId == null || songId.trim().isEmpty() || dataUrl == null || dataUrl.isEmpty() || ctx == null) {
            call.reject("songId and dataUrl are required");
            return;
        }
        Uri cached = writeDataImageToCache(ctx, songId, dataUrl);
        if (cached == null) {
            call.reject("Failed to decode artwork image data");
            return;
        }
        JSObject ret = new JSObject();
        ret.put("uri", cached.toString());
        call.resolve(ret);
    }

    @PluginMethod
    public void setQueue(final PluginCall call) {
        final JSArray rawItems = call.getArray("items");
        if (rawItems == null || rawItems.length() == 0) {
            call.reject("Queue items array is required");
            return;
        }
        final Context ctx = getContext();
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

        final Uri fallbackArtUri = (fallbackArtDataUrl != null && fallbackArtDataUrl.startsWith("data:image/"))
                ? writeDataImageToCache(ctx, "jtec_default_fallback", fallbackArtDataUrl)
                : null;

        final List<MediaItem> mediaItems = new ArrayList<>(rawItems.length());
        int resolvedTargetIdx = Math.min(requestedIndex, rawItems.length() - 1);

        try {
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
                Uri artUri = materializeArtworkUri(ctx, songId, artUrl, artDataUrl, fallbackArtUri);

                MediaItem item = buildMediaItem(songId, itemUri, title, artist, album, artUri);
                if (activeSongId != null && activeSongId.equals(songId)) {
                    resolvedTargetIdx = mediaItems.size();
                }
                mediaItems.add(item);
            }
        } catch (Exception e) {
            call.reject("Failed to parse queue items: " + e.getMessage(), e);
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
                activePlayer.stop();
                activePlayer.setMediaItems(mediaItems, targetIdx, startPosMs);
                cleanupActiveTempFileOnMain();

                if (isPendingMediaItem(targetItem)) {
                    waitingForPendingSongId = targetItem.mediaId;
                    waitingPendingPositionMs = startPosMs;
                    waitingPendingAutoPlay = autoPlay;
                    emitTrackSourceNeededOnMain(targetItem.mediaId);
                    call.resolve();
                    return;
                }

                activePlayer.prepare();
                if (hasAppliedEffects) {
                    applyStoredEffectsOnMain(activePlayer);
                }
                if (autoPlay) {
                    ensureMediaServiceStartedOnMain(ctx);
                    activePlayer.play();
                }
                requestUpcomingPendingSourceOnMain(activePlayer, targetIdx);
                call.resolve();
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

                    activePlayer.seekTo(matchedIdx, seekMs);
                    activePlayer.prepare();
                    if (hasAppliedEffects) {
                        applyStoredEffectsOnMain(activePlayer);
                    }
                    if (shouldPlay && ctx != null) {
                        ensureMediaServiceStartedOnMain(ctx);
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
                    activePlayer.seekTo(nextIdx, 0L);
                    if (activePlayer.getPlaybackState() == Player.STATE_IDLE) {
                        activePlayer.prepare();
                    }
                    ensureMediaServiceStartedOnMain(getContext());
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
                    activePlayer.seekTo(prevIdx, 0L);
                    if (activePlayer.getPlaybackState() == Player.STATE_IDLE) {
                        activePlayer.prepare();
                    }
                    ensureMediaServiceStartedOnMain(getContext());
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
                activePlayer.stop();
                Uri artUri = ctx != null ? materializeArtworkUri(ctx, songId, artUrl, null, null) : null;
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

        final String songId = call.getString("songId", "local_track");
        final String title = call.getString("title", "Untitled Track");
        final String artist = call.getString("artist", "JTEC MUSIC");
        final String album = call.getString("album", "JTEC MUSIC");
        final String artUrl = call.getString("artworkUrl", "");

        final File tempFile;
        try {
            String ext = resolveExtensionFromDataUri(base64Data);
            byte[] decodedBytes = decodeBase64Payload(base64Data);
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
                    isPlaylistManaged = false;
                    waitingForPendingSongId = null;
                    activePlayer.stop();
                    Uri artUri = materializeArtworkUri(ctx, songId, artUrl, null, null);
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
                if (activePlayer.getPlaybackState() == Player.STATE_IDLE && activePlayer.getMediaItemCount() > 0) {
                    MediaItem cur = activePlayer.getCurrentMediaItem();
                    if (isPendingMediaItem(cur)) {
                        waitingPendingAutoPlay = true;
                        emitTrackSourceNeededOnMain(cur.mediaId);
                        call.resolve();
                        return;
                    }
                    activePlayer.prepare();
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
                waitingPendingAutoPlay = false;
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

        JtecDspAudioProcessor dsp = JtecMediaService.getDspProcessorOnMain(getContext());
        if (dsp == null) {
            throw new IllegalStateException("Native JtecDspAudioProcessor is not initialized");
        }
        dsp.updateParameters(lastReverbWet, lastEchoWet, lastBassGain, lastTrebleGain);
    }
}
