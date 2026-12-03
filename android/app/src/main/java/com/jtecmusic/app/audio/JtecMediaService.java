package com.jtecmusic.app.audio;

import android.annotation.SuppressLint;
import android.app.ForegroundServiceStartNotAllowedException;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.drawable.Icon;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.util.LruCache;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.ForwardingPlayer;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.audio.AudioSink;
import androidx.media3.exoplayer.audio.DefaultAudioSink;
import androidx.media3.session.CommandButton;
import androidx.media3.session.DefaultMediaNotificationProvider;
import androidx.media3.session.MediaNotification;
import androidx.media3.session.MediaSession;
import androidx.media3.session.MediaSessionService;

import com.google.common.collect.ImmutableList;
import com.jtecmusic.app.MainActivity;
import com.jtecmusic.app.R;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

@SuppressLint("UnsafeOptInUsageError")
public class JtecMediaService extends MediaSessionService {
    private static final String TAG = "JtecMediaService";
    public static final String MEDIA_CHANNEL_ID = "jtec_media_playback";
    public static final int MEDIA_NOTIFICATION_ID = 1001;
    public static final String EXTRA_STARTED_IN_FOREGROUND = "com.jtecmusic.app.EXTRA_STARTED_IN_FOREGROUND";
    private static final String ACTION_BOOTSTRAP_PREVIOUS = "com.jtecmusic.app.action.BOOTSTRAP_PREVIOUS";
    private static final String ACTION_BOOTSTRAP_PLAY_PAUSE = "com.jtecmusic.app.action.BOOTSTRAP_PLAY_PAUSE";
    private static final String ACTION_BOOTSTRAP_NEXT = "com.jtecmusic.app.action.BOOTSTRAP_NEXT";
    private static final String PENDING_SCHEME = "jtec-pending";
    private static final long[] NOTIFICATION_RETRY_DELAYS_MS = new long[]{60L, 250L, 600L, 1200L};

    private static final Handler MAIN_HANDLER = new Handler(Looper.getMainLooper());
    private static final long PREVIOUS_RESTART_THRESHOLD_MS = 3000L;

    public interface ServiceCallback {
        void onTrackChangedFromService(@NonNull MediaItem item, int queueIndex, @NonNull String reason);
        void onTrackSourceNeededFromService(@NonNull String songId, boolean autoPlay);
        void onQueueEndedFromService(@NonNull String reason);
        void onPlayStateChangedFromService(boolean isPlaying);
        void onPositionChangedFromService();
        void onApplyEffectsRequested(@NonNull ExoPlayer player);
        void onRequestUpcomingPendingSource(int activeQueueIndex);
        void onPlayerErrorFromService(@NonNull PlaybackException error);
    }

    // Strictly confined to the Android main Looper thread.
    private static ExoPlayer sharedPlayer;
    private static JtecDspAudioProcessor sharedDspProcessor;
    private static MediaSession sharedSession;
    private static JtecSessionPlayer sharedSessionPlayer;
    private static volatile JtecMediaService activeServiceInstance = null;
    private static volatile ServiceCallback serviceCallback = null;
    private static volatile boolean serviceRunning = false;
    private static volatile boolean pendingSourceHydration = false;
    private static int pluginRefCount = 0;

    // Authoritative native queue state (accessed strictly on the main thread).
    private static final List<MediaItem> managedQueue = new ArrayList<>();
    private static int activeQueueIndex = -1;
    private static int exoSliceStartIndex = 0;
    private static boolean playlistManaged = false;
    private static int configuredRepeatMode = Player.REPEAT_MODE_ALL;
    private static boolean configuredAutoplayNext = true;
    private static String waitingPendingSongId = null;
    private static long waitingPendingPositionMs = 0L;
    private static boolean waitingPendingAutoPlay = false;
    private static String suppressTransitionForSongId = null;
    private static String suppressPendingRequestForSongId = null;
    private static String pendingReasonOverride = null;
    private static boolean handlingEndOfTrack = false;
    private static boolean sharedListenerAttached = false;

    private static final int ARTWORK_LRU_MAX_BYTES = 8 * 1024 * 1024;
    private static final ExecutorService ARTWORK_EXECUTOR = Executors.newFixedThreadPool(2);
    private static final Set<String> IN_FLIGHT_ARTWORK_LOADS = Collections.synchronizedSet(new HashSet<>());
    private static final LruCache<String, Bitmap> ARTWORK_LRU_CACHE = new LruCache<String, Bitmap>(ARTWORK_LRU_MAX_BYTES) {
        @Override
        protected int sizeOf(@NonNull String key, @NonNull Bitmap value) {
            return Math.max(1, value.getAllocationByteCount());
        }
    };
    private static final AtomicLong NOTIFICATION_GENERATION = new AtomicLong(0L);
    private static boolean coalescedNotificationScheduled = false;
    private static boolean coalescedNotificationForeground = false;

    private volatile boolean promotedForegroundInSession = false;
    private volatile boolean providerCreatedNotificationInPass = false;
    private volatile boolean hasPostedRealMediaNotification = false;

    private static final Runnable COALESCED_NOTIFICATION_RUNNABLE = new Runnable() {
        @Override
        public void run() {
            boolean fgRequired = coalescedNotificationForeground;
            coalescedNotificationScheduled = false;
            coalescedNotificationForeground = false;
            JtecMediaService svc = activeServiceInstance;
            if (svc != null && sharedSession != null) {
                svc.onUpdateNotification(sharedSession, fgRequired);
            }
        }
    };

    private final Runnable notificationSyncRetryRunnable = new Runnable() {
        @Override
        public void run() {
            if (!serviceRunning || sharedSession == null || hasPostedRealMediaNotification) {
                return;
            }
            ExoPlayer active = sharedPlayer;
            if (active != null && (active.getPlayWhenReady() || active.isPlaying() || pendingSourceHydration || active.getMediaItemCount() > 0)) {
                boolean fgRequired = active.getPlayWhenReady() || active.isPlaying() || pendingSourceHydration;
                Log.i(TAG, "[MediaNotification] Retry syncing DefaultMediaNotificationProvider fgRequired="
                        + fgRequired + " state=" + active.getPlaybackState());
                onUpdateNotification(sharedSession, fgRequired);
            }
        }
    };

    private static final Player.Listener SHARED_PLAYER_LISTENER = new Player.Listener() {
        @Override
        public void onIsPlayingChanged(boolean playing) {
            try {
                boolean isHydrationPauseFlicker = !playing && pendingSourceHydration;
                JtecMediaService svc = activeServiceInstance;
                if (svc != null) {
                    if (playing && sharedSession != null && !svc.hasPostedRealMediaNotification) {
                        refreshNotificationOnMain(true);
                    } else if (!playing && sharedPlayer != null && !sharedPlayer.getPlayWhenReady() && !pendingSourceHydration) {
                        svc.promotedForegroundInSession = false;
                    }
                }
                ServiceCallback cb = serviceCallback;
                if (cb != null && !isHydrationPauseFlicker) {
                    cb.onPlayStateChangedFromService(playing);
                }
            } catch (Throwable t) {
                Log.e(TAG, "Error in SHARED_PLAYER_LISTENER.onIsPlayingChanged", t);
            }
        }

        @Override
        public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) {
            try {
                if (playlistManaged
                        && !playWhenReady
                        && reason == Player.PLAY_WHEN_READY_CHANGE_REASON_END_OF_MEDIA_ITEM) {
                    pendingSourceHydration = false;
                    JtecMediaService svc = activeServiceInstance;
                    if (svc != null) {
                        svc.promotedForegroundInSession = false;
                    }
                    ServiceCallback cb = serviceCallback;
                    if (cb != null) {
                        cb.onPlayStateChangedFromService(false);
                        cb.onQueueEndedFromService("autoplay_off");
                    }
                }
            } catch (Throwable t) {
                Log.e(TAG, "Error in SHARED_PLAYER_LISTENER.onPlayWhenReadyChanged", t);
            }
        }

        @Override
        public void onMediaItemTransition(@Nullable MediaItem mediaItem, int reason) {
            try {
                if (!playlistManaged || mediaItem == null) {
                    return;
                }
                ExoPlayer activePlayer = sharedPlayer;
                if (activePlayer == null) {
                    return;
                }

                int exoIdx = activePlayer.getCurrentMediaItemIndex();
                int candidateQueueIdx = exoSliceStartIndex + exoIdx;
                int resolvedQueueIdx = (exoIdx >= 0
                        && candidateQueueIdx >= 0
                        && candidateQueueIdx < managedQueue.size()
                        && mediaItem.mediaId != null
                        && mediaItem.mediaId.equals(managedQueue.get(candidateQueueIdx).mediaId))
                        ? candidateQueueIdx
                        : findQueueIndexBySongId(mediaItem.mediaId);
                if (resolvedQueueIdx >= 0 && resolvedQueueIdx < managedQueue.size()) {
                    activeQueueIndex = resolvedQueueIdx;
                }

                if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_PLAYLIST_CHANGED
                        && suppressTransitionForSongId != null
                        && suppressTransitionForSongId.equals(mediaItem.mediaId)) {
                    suppressTransitionForSongId = null;
                    pendingReasonOverride = null;
                    ServiceCallback cb = serviceCallback;
                    if (cb != null) {
                        cb.onApplyEffectsRequested(activePlayer);
                        if (activeQueueIndex >= 0) {
                            cb.onRequestUpcomingPendingSource(activeQueueIndex);
                        }
                    }
                    refreshNotificationOnMain(activePlayer.getPlayWhenReady() || activePlayer.isPlaying() || pendingSourceHydration);
                    return;
                }
                if (suppressTransitionForSongId != null && !suppressTransitionForSongId.equals(mediaItem.mediaId)) {
                    suppressTransitionForSongId = null;
                }

                String reasonStr;
                if (pendingReasonOverride != null) {
                    reasonStr = pendingReasonOverride;
                    pendingReasonOverride = null;
                } else {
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
                }

                NOTIFICATION_GENERATION.incrementAndGet();
                if (activeQueueIndex >= 0) {
                    prewarmQueueWindowArtworkOnMain(activeQueueIndex);
                }
                MediaItem authoritativeItem = getAuthoritativeCurrentMediaItem();
                MediaItem eventItem = authoritativeItem != null ? authoritativeItem : mediaItem;

                Log.i(TAG, "[AutoNextTrace] onMediaItemTransition songId=" + eventItem.mediaId
                        + " queueIdx=" + activeQueueIndex + "/" + managedQueue.size()
                        + " exoIdx=" + exoIdx + " reason=" + reasonStr
                        + " isPending=" + isPendingItem(eventItem));

                if (sharedSessionPlayer != null) {
                    sharedSessionPlayer.dispatchMediaMetadataChanged();
                }

                ServiceCallback cb = serviceCallback;
                if (cb != null) {
                    cb.onTrackChangedFromService(eventItem, activeQueueIndex, reasonStr);
                    cb.onApplyEffectsRequested(activePlayer);
                }

                if (isPendingItem(eventItem)) {
                    boolean shouldAutoPlay = waitingPendingAutoPlay
                            || reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO
                            || reason == Player.MEDIA_ITEM_TRANSITION_REASON_SEEK
                            || reason == Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT
                            || activePlayer.getPlayWhenReady();
                    waitingPendingSongId = eventItem.mediaId;
                    waitingPendingPositionMs = 0L;
                    waitingPendingAutoPlay = shouldAutoPlay;
                    pendingSourceHydration = shouldAutoPlay;
                    if (activePlayer.getPlayWhenReady()) {
                        activePlayer.pause();
                    }
                    if (suppressPendingRequestForSongId != null && suppressPendingRequestForSongId.equals(eventItem.mediaId)) {
                        suppressPendingRequestForSongId = null;
                    } else {
                        notifyTrackSourceNeededFromService(eventItem.mediaId, shouldAutoPlay);
                    }
                } else if (cb != null && activeQueueIndex >= 0) {
                    cb.onRequestUpcomingPendingSource(activeQueueIndex);
                }

                refreshNotificationOnMain(activePlayer.getPlayWhenReady() || activePlayer.isPlaying() || pendingSourceHydration);
            } catch (Throwable t) {
                Log.e(TAG, "Error in SHARED_PLAYER_LISTENER.onMediaItemTransition", t);
            }
        }

        @Override
        public void onPlaybackStateChanged(int playbackState) {
            try {
                ExoPlayer activePlayer = sharedPlayer;
                if (activePlayer == null) {
                    return;
                }
                if (playbackState == Player.STATE_READY) {
                    ServiceCallback cb = serviceCallback;
                    if (cb != null) {
                        cb.onApplyEffectsRequested(activePlayer);
                        cb.onPositionChangedFromService();
                    }
                    JtecMediaService svc = activeServiceInstance;
                    if (svc != null && !svc.hasPostedRealMediaNotification
                            && (activePlayer.getPlayWhenReady() || activePlayer.isPlaying())) {
                        refreshNotificationOnMain(true);
                    }
                } else if (playbackState == Player.STATE_ENDED) {
                    if (handlingEndOfTrack) {
                        Log.d(TAG, "[AutoNextTrace] Skipping re-entrant STATE_ENDED callback");
                        return;
                    }
                    handlingEndOfTrack = true;
                    try {
                        handlePlaybackEndedOnMain(activePlayer);
                    } finally {
                        handlingEndOfTrack = false;
                    }
                }
            } catch (Throwable t) {
                Log.e(TAG, "Error in SHARED_PLAYER_LISTENER.onPlaybackStateChanged state=" + playbackState, t);
            }
        }

        @Override
        public void onPositionDiscontinuity(
                @NonNull Player.PositionInfo oldPosition,
                @NonNull Player.PositionInfo newPosition,
                int reason
        ) {
            try {
                if (reason == Player.DISCONTINUITY_REASON_SEEK) {
                    ServiceCallback cb = serviceCallback;
                    if (cb != null) {
                        cb.onPositionChangedFromService();
                    }
                }
            } catch (Throwable t) {
                Log.e(TAG, "Error in SHARED_PLAYER_LISTENER.onPositionDiscontinuity", t);
            }
        }

        @Override
        public void onPlayerError(@NonNull PlaybackException error) {
            try {
                Log.e(TAG, "ExoPlayer playback error code=" + error.errorCode + " msg=" + error.getMessage(), error);
                ExoPlayer activePlayer = sharedPlayer;
                MediaItem currentItem = activePlayer != null ? activePlayer.getCurrentMediaItem() : null;
                if (currentItem != null && isPendingItem(currentItem)) {
                    boolean shouldAutoPlay = waitingPendingAutoPlay || activePlayer.getPlayWhenReady();
                    waitingPendingSongId = currentItem.mediaId;
                    waitingPendingAutoPlay = shouldAutoPlay;
                    pendingSourceHydration = shouldAutoPlay;
                    notifyTrackSourceNeededFromService(currentItem.mediaId, shouldAutoPlay);
                    return;
                }
                pendingSourceHydration = false;
                JtecMediaService svc = activeServiceInstance;
                if (svc != null) {
                    svc.promotedForegroundInSession = false;
                }
                ServiceCallback cb = serviceCallback;
                if (cb != null) {
                    cb.onPlayerErrorFromService(error);
                }
            } catch (Throwable t) {
                Log.e(TAG, "Error inside SHARED_PLAYER_LISTENER.onPlayerError", t);
            }
        }
    };

    public static boolean isServiceRunning() {
        return serviceRunning;
    }

    public static void setServiceCallback(@Nullable ServiceCallback callback) {
        serviceCallback = callback;
    }

    public static void setPendingSourceHydration(boolean active) {
        pendingSourceHydration = active;
    }

    public static boolean isPlaylistManaged() {
        return playlistManaged;
    }

    public static int getActiveQueueIndex() {
        return activeQueueIndex;
    }

    public static int getManagedQueueSize() {
        return managedQueue.size();
    }

    @Nullable
    public static MediaItem getManagedQueueItem(int index) {
        if (index < 0 || index >= managedQueue.size()) {
            return null;
        }
        return managedQueue.get(index);
    }

    @Nullable
    public static String getWaitingPendingSongId() {
        return waitingPendingSongId;
    }

    public static boolean isWaitingPendingAutoPlay() {
        return waitingPendingAutoPlay;
    }

    public static void cancelPendingAutoPlayOnMain() {
        waitingPendingAutoPlay = false;
        pendingSourceHydration = false;
        if (waitingPendingSongId == null) {
            waitingPendingPositionMs = 0L;
            suppressPendingRequestForSongId = null;
        }
    }

    public static void clearWaitingPendingState() {
        waitingPendingSongId = null;
        waitingPendingPositionMs = 0L;
        waitingPendingAutoPlay = false;
        suppressPendingRequestForSongId = null;
        pendingSourceHydration = false;
    }

    public static void clearManagedQueueForSingleItem() {
        playlistManaged = false;
        managedQueue.clear();
        activeQueueIndex = -1;
        exoSliceStartIndex = 0;
        clearWaitingPendingState();
        NOTIFICATION_GENERATION.incrementAndGet();
        if (sharedSessionPlayer != null) {
            sharedSessionPlayer.dispatchAvailableCommandsChanged();
            sharedSessionPlayer.dispatchMediaMetadataChanged();
        }
    }

    public static boolean isMainThread() {
        return Looper.myLooper() == Looper.getMainLooper();
    }

    @Nullable
    private static MediaItem getAuthoritativeCurrentMediaItem() {
        ExoPlayer active = sharedPlayer;
        MediaItem exoCurrent = active != null ? active.getCurrentMediaItem() : null;
        if (playlistManaged && !managedQueue.isEmpty()) {
            if (activeQueueIndex >= 0 && activeQueueIndex < managedQueue.size()) {
                MediaItem managed = managedQueue.get(activeQueueIndex);
                if (exoCurrent == null || exoCurrent.mediaId == null || exoCurrent.mediaId.equals(managed.mediaId)) {
                    return managed;
                }
            }
            if (exoCurrent != null && exoCurrent.mediaId != null) {
                int idx = findQueueIndexBySongId(exoCurrent.mediaId);
                if (idx >= 0) {
                    return managedQueue.get(idx);
                }
            }
            if (activeQueueIndex >= 0 && activeQueueIndex < managedQueue.size()) {
                return managedQueue.get(activeQueueIndex);
            }
        }
        return exoCurrent;
    }

    @Nullable
    public static MediaItem getAuthoritativeActiveMediaItem() {
        return getAuthoritativeCurrentMediaItem();
    }

    @Nullable
    public static Bitmap getCachedArtworkBitmap(@Nullable Uri artUri) {
        if (artUri == null) {
            return null;
        }
        Bitmap cached = ARTWORK_LRU_CACHE.get(artUri.toString());
        if (cached != null && !cached.isRecycled()) {
            return cached;
        }
        return null;
    }

    @Nullable
    private static Bitmap decodeBoundedFileBitmap(@Nullable Uri artUri) {
        if (artUri == null || !"file".equals(artUri.getScheme())) {
            return null;
        }
        String path = artUri.getPath();
        if (path == null || path.isEmpty()) {
            return null;
        }
        try {
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inJustDecodeBounds = true;
            BitmapFactory.decodeFile(path, opts);
            if (opts.outWidth <= 0 || opts.outHeight <= 0) {
                return null;
            }
            int sample = 1;
            while ((opts.outWidth / (sample * 2)) >= 256 && (opts.outHeight / (sample * 2)) >= 256) {
                sample *= 2;
            }
            BitmapFactory.Options decodeOpts = new BitmapFactory.Options();
            decodeOpts.inSampleSize = sample;
            return BitmapFactory.decodeFile(path, decodeOpts);
        } catch (Throwable ignored) {
            return null;
        }
    }

    public static void prewarmArtworkAsync(@Nullable final Uri artUri) {
        if (artUri == null || !"file".equals(artUri.getScheme())) {
            return;
        }
        final String key = artUri.toString();
        Bitmap existing = ARTWORK_LRU_CACHE.get(key);
        if (existing != null && !existing.isRecycled()) {
            return;
        }
        if (!IN_FLIGHT_ARTWORK_LOADS.add(key)) {
            return;
        }
        try {
            ARTWORK_EXECUTOR.execute(new Runnable() {
                @Override
                public void run() {
                    try {
                        Bitmap bmp = decodeBoundedFileBitmap(artUri);
                        if (bmp != null && !bmp.isRecycled()) {
                            ARTWORK_LRU_CACHE.put(key, bmp);
                        }
                    } finally {
                        IN_FLIGHT_ARTWORK_LOADS.remove(key);
                    }
                }
            });
        } catch (Throwable t) {
            IN_FLIGHT_ARTWORK_LOADS.remove(key);
        }
    }

    private static void prewarmQueueWindowArtworkOnMain(int centerIdx) {
        int size = managedQueue.size();
        if (size == 0 || centerIdx < 0 || centerIdx >= size) {
            return;
        }
        int[] indices = size == 1
                ? new int[]{centerIdx}
                : size == 2
                    ? new int[]{centerIdx, (centerIdx + 1) % size}
                    : new int[]{centerIdx, (centerIdx + 1) % size, (centerIdx - 1 + size) % size};
        for (int idx : indices) {
            MediaItem item = managedQueue.get(idx);
            if (item != null && item.mediaMetadata != null && item.mediaMetadata.artworkUri != null) {
                prewarmArtworkAsync(item.mediaMetadata.artworkUri);
            }
        }
    }

    public static void refreshNotificationOnMain(final boolean startInForegroundRequired) {
        Runnable schedule = new Runnable() {
            @Override
            public void run() {
                coalescedNotificationForeground = coalescedNotificationForeground || startInForegroundRequired;
                if (!coalescedNotificationScheduled) {
                    coalescedNotificationScheduled = true;
                    MAIN_HANDLER.post(COALESCED_NOTIFICATION_RUNNABLE);
                }
            }
        };
        if (isMainThread()) {
            schedule.run();
        } else {
            MAIN_HANDLER.post(schedule);
        }
    }

    private static void notifyTrackSourceNeededFromService(@Nullable final String songId) {
        notifyTrackSourceNeededFromService(songId, true);
    }

    private static void notifyTrackSourceNeededFromService(@Nullable final String songId, final boolean autoPlay) {
        if (songId == null || songId.isEmpty()) {
            return;
        }
        Runnable task = new Runnable() {
            @Override
            public void run() {
                ServiceCallback cb = serviceCallback;
                if (cb != null) {
                    cb.onTrackSourceNeededFromService(songId, autoPlay);
                }
            }
        };
        if (isMainThread()) {
            task.run();
        } else {
            MAIN_HANDLER.post(task);
        }
    }

    private static int findQueueIndexBySongId(@Nullable String songId) {
        if (songId == null || songId.isEmpty()) {
            return -1;
        }
        for (int i = 0; i < managedQueue.size(); i++) {
            if (songId.equals(managedQueue.get(i).mediaId)) {
                return i;
            }
        }
        return -1;
    }

    public static void applyPlaybackModeOnMain(
            @NonNull ExoPlayer activePlayer,
            @Nullable String repeatModeStr,
            @Nullable Boolean autoplayNext
    ) {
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
        syncExoPlayerRepeatAndPauseModeOnMain(activePlayer);
    }

    private static void syncExoPlayerRepeatAndPauseModeOnMain(@NonNull ExoPlayer activePlayer) {
        boolean fullQueueLoaded = playlistManaged
                && !managedQueue.isEmpty()
                && exoSliceStartIndex == 0
                && activePlayer.getMediaItemCount() == managedQueue.size();
        int effectiveExoRepeat = (configuredRepeatMode == Player.REPEAT_MODE_ALL && !fullQueueLoaded)
                ? Player.REPEAT_MODE_OFF
                : configuredRepeatMode;
        activePlayer.setRepeatMode(effectiveExoRepeat);
        boolean pauseAtEnd = !configuredAutoplayNext && configuredRepeatMode != Player.REPEAT_MODE_ONE;
        activePlayer.setPauseAtEndOfMediaItems(pauseAtEnd);
    }

    public static void setManagedQueueOnMain(
            @NonNull ExoPlayer activePlayer,
            @NonNull List<MediaItem> items,
            int targetIdx,
            long startPosMs,
            boolean autoPlay,
            boolean preservePlaying,
            @Nullable String repeatModeStr,
            @Nullable Boolean autoplayNext
    ) {
        if (!isMainThread()) {
            throw new IllegalStateException("setManagedQueueOnMain must run on main thread");
        }
        playlistManaged = true;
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

        managedQueue.clear();
        managedQueue.addAll(items);

        int safeTargetIdx = Math.max(0, Math.min(targetIdx, managedQueue.size() - 1));
        MediaItem targetItem = managedQueue.get(safeTargetIdx);
        MediaItem currentItem = activePlayer.getCurrentMediaItem();

        boolean canPreserve = preservePlaying
                && currentItem != null
                && currentItem.mediaId != null
                && currentItem.mediaId.equals(targetItem.mediaId)
                && activePlayer.getMediaItemCount() > 0
                && activePlayer.getPlaybackState() != Player.STATE_IDLE
                && !isPendingItem(currentItem)
                && !isPendingItem(targetItem);

        if (canPreserve) {
            long preservedPositionMs = Math.max(0L, activePlayer.getCurrentPosition());
            activeQueueIndex = safeTargetIdx;

            boolean allResolved = allItemsResolved();
            int newSliceStart = allResolved ? 0 : safeTargetIdx;
            int newSliceEnd = computeContiguousResolvedEnd(newSliceStart);
            int curExoIdx = activePlayer.getCurrentMediaItemIndex();
            if (curExoIdx >= 0 && curExoIdx < activePlayer.getMediaItemCount()) {
                if (curExoIdx + 1 < activePlayer.getMediaItemCount()) {
                    activePlayer.removeMediaItems(curExoIdx + 1, activePlayer.getMediaItemCount());
                }
                if (curExoIdx > 0) {
                    activePlayer.removeMediaItems(0, curExoIdx);
                }
                if (newSliceStart < safeTargetIdx) {
                    activePlayer.addMediaItems(0, new ArrayList<>(managedQueue.subList(newSliceStart, safeTargetIdx)));
                }
                int targetExoIdx = safeTargetIdx - newSliceStart;
                if (safeTargetIdx + 1 < newSliceEnd) {
                    activePlayer.addMediaItems(targetExoIdx + 1, new ArrayList<>(managedQueue.subList(safeTargetIdx + 1, newSliceEnd)));
                }
                boolean uriChanged = targetItem.localConfiguration == null
                        || currentItem.localConfiguration == null
                        || !targetItem.localConfiguration.equals(currentItem.localConfiguration);
                if (uriChanged) {
                    activePlayer.replaceMediaItem(targetExoIdx, targetItem);
                }
                exoSliceStartIndex = newSliceStart;
                syncExoPlayerRepeatAndPauseModeOnMain(activePlayer);
                prewarmQueueWindowArtworkOnMain(safeTargetIdx);
                NOTIFICATION_GENERATION.incrementAndGet();
                if (sharedSessionPlayer != null) {
                    sharedSessionPlayer.dispatchAvailableCommandsChanged();
                    sharedSessionPlayer.dispatchMediaMetadataChanged();
                }
                ServiceCallback cb = serviceCallback;
                if (cb != null) {
                    cb.onRequestUpcomingPendingSource(safeTargetIdx);
                }
                refreshNotificationOnMain(activePlayer.getPlayWhenReady() || activePlayer.isPlaying() || pendingSourceHydration);
                return;
            }
            startPosMs = preservedPositionMs;
        }

        clearWaitingPendingState();
        loadQueueWindowAtIndexOnMain(activePlayer, safeTargetIdx, startPosMs, autoPlay, true, true, "playlist");
        prewarmQueueWindowArtworkOnMain(safeTargetIdx);
        if (sharedSessionPlayer != null) {
            sharedSessionPlayer.dispatchAvailableCommandsChanged();
            sharedSessionPlayer.dispatchMediaMetadataChanged();
        }
    }

    public static void updateManagedQueueItemMetadataOnMain(
            @NonNull ExoPlayer activePlayer,
            @NonNull String songId,
            @Nullable String title,
            @Nullable String artist,
            @Nullable String album,
            @Nullable Uri artworkUri,
            boolean clearArtwork
    ) {
        if (!isMainThread()) {
            throw new IllegalStateException("updateManagedQueueItemMetadataOnMain must run on main thread");
        }
        int matchedQueueIdx = findQueueIndexBySongId(songId);
        if (matchedQueueIdx < 0) {
            return;
        }
        MediaItem oldItem = managedQueue.get(matchedQueueIdx);
        MediaMetadata oldMeta = oldItem.mediaMetadata != null ? oldItem.mediaMetadata : MediaMetadata.EMPTY;

        MediaMetadata.Builder metaBuilder = new MediaMetadata.Builder()
                .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC)
                .setIsBrowsable(false)
                .setIsPlayable(true);

        CharSequence cleanTitle = (title != null && !title.trim().isEmpty()) ? title.trim() : oldMeta.title;
        CharSequence cleanArtist = (artist != null && !artist.trim().isEmpty()) ? artist.trim() : oldMeta.artist;
        CharSequence cleanAlbum = (album != null && !album.trim().isEmpty()) ? album.trim() : oldMeta.albumTitle;

        if (cleanTitle != null) {
            metaBuilder.setTitle(cleanTitle).setDisplayTitle(cleanTitle);
        }
        if (cleanArtist != null) {
            metaBuilder.setArtist(cleanArtist).setSubtitle(cleanArtist).setAlbumArtist(cleanArtist);
        }
        if (cleanAlbum != null) {
            metaBuilder.setAlbumTitle(cleanAlbum);
        }

        Uri nextArtUri = clearArtwork ? artworkUri : (artworkUri != null ? artworkUri : oldMeta.artworkUri);
        if (nextArtUri != null) {
            metaBuilder.setArtworkUri(nextArtUri);
        }

        MediaItem updatedItem = oldItem.buildUpon().setMediaMetadata(metaBuilder.build()).build();
        managedQueue.set(matchedQueueIdx, updatedItem);

        if (nextArtUri != null) {
            prewarmArtworkAsync(nextArtUri);
        }

        int currentExoCount = activePlayer.getMediaItemCount();
        int sliceEnd = exoSliceStartIndex + currentExoCount;
        if (matchedQueueIdx >= exoSliceStartIndex && matchedQueueIdx < sliceEnd && matchedQueueIdx != activeQueueIndex) {
            int exoIdx = matchedQueueIdx - exoSliceStartIndex;
            if (exoIdx != activePlayer.getCurrentMediaItemIndex()) {
                activePlayer.replaceMediaItem(exoIdx, updatedItem);
            }
        }

        if (matchedQueueIdx == activeQueueIndex) {
            NOTIFICATION_GENERATION.incrementAndGet();
            if (sharedSessionPlayer != null) {
                sharedSessionPlayer.dispatchMediaMetadataChanged();
            }
            refreshNotificationOnMain(activePlayer.getPlayWhenReady() || activePlayer.isPlaying() || pendingSourceHydration);
        }
    }

    public static void updateManagedQueueItemUriOnMain(
            @NonNull ExoPlayer activePlayer,
            @NonNull String songId,
            @NonNull Uri newUri,
            boolean autoPlayIfActive
    ) {
        if (!isMainThread()) {
            throw new IllegalStateException("updateManagedQueueItemUriOnMain must run on main thread");
        }
        int matchedQueueIdx = findQueueIndexBySongId(songId);
        if (matchedQueueIdx < 0) {
            return;
        }
        MediaItem oldItem = managedQueue.get(matchedQueueIdx);
        MediaItem updatedItem = oldItem.buildUpon().setUri(newUri).build();
        managedQueue.set(matchedQueueIdx, updatedItem);

        boolean isWaitingTarget = songId.equals(waitingPendingSongId)
                || (matchedQueueIdx == activeQueueIndex
                    && (isPendingItem(activePlayer.getCurrentMediaItem())
                        || activePlayer.getPlaybackState() == Player.STATE_IDLE
                        || activePlayer.getPlayerError() != null));

        if (matchedQueueIdx == activeQueueIndex && isWaitingTarget) {
            long seekMs = songId.equals(waitingPendingSongId) ? waitingPendingPositionMs : Math.max(0L, activePlayer.getCurrentPosition());
            boolean shouldPlay = songId.equals(waitingPendingSongId)
                    ? waitingPendingAutoPlay
                    : autoPlayIfActive;

            clearWaitingPendingState();
            loadQueueWindowAtIndexOnMain(activePlayer, matchedQueueIdx, seekMs, shouldPlay, true, true, "playlist");
            return;
        }

        int currentExoCount = activePlayer.getMediaItemCount();
        int sliceEnd = exoSliceStartIndex + currentExoCount;

        if (matchedQueueIdx == sliceEnd) {
            // Contiguously extends the active ExoPlayer playlist without interrupting playback!
            int extendedEnd = computeContiguousResolvedEnd(matchedQueueIdx);
            if (extendedEnd > matchedQueueIdx) {
                activePlayer.addMediaItems(new ArrayList<>(managedQueue.subList(matchedQueueIdx, extendedEnd)));
            }
            if (allItemsResolved() && exoSliceStartIndex > 0) {
                activePlayer.addMediaItems(0, new ArrayList<>(managedQueue.subList(0, exoSliceStartIndex)));
                exoSliceStartIndex = 0;
            }
            syncExoPlayerRepeatAndPauseModeOnMain(activePlayer);
            return;
        }

        if (matchedQueueIdx >= exoSliceStartIndex && matchedQueueIdx < sliceEnd) {
            int exoIdx = matchedQueueIdx - exoSliceStartIndex;
            if (exoIdx != activePlayer.getCurrentMediaItemIndex()) {
                activePlayer.replaceMediaItem(exoIdx, updatedItem);
            }
            syncExoPlayerRepeatAndPauseModeOnMain(activePlayer);
        }
    }

    public static void skipToQueueIndexOnMain(
            @NonNull ExoPlayer activePlayer,
            int targetQueueIdx,
            long startPosMs,
            boolean autoPlay,
            @NonNull String reason
    ) {
        if (!isMainThread() || managedQueue.isEmpty()) {
            return;
        }
        int safeIdx = Math.max(0, Math.min(targetQueueIdx, managedQueue.size() - 1));
        MediaItem targetItem = managedQueue.get(safeIdx);
        prewarmQueueWindowArtworkOnMain(safeIdx);

        if (isPendingItem(targetItem)) {
            loadQueueWindowAtIndexOnMain(activePlayer, safeIdx, startPosMs, autoPlay, false, false, reason);
            return;
        }

        int exoCount = activePlayer.getMediaItemCount();
        int exoEnd = exoSliceStartIndex + exoCount;
        if (safeIdx >= exoSliceStartIndex && safeIdx < exoEnd && activePlayer.getPlaybackState() != Player.STATE_IDLE) {
            int exoIdx = safeIdx - exoSliceStartIndex;
            pendingSourceHydration = false;
            clearWaitingPendingState();
            boolean sameExoIndex = (exoIdx == activePlayer.getCurrentMediaItemIndex());
            activeQueueIndex = safeIdx;
            NOTIFICATION_GENERATION.incrementAndGet();
            pendingReasonOverride = reason;
            activePlayer.seekTo(exoIdx, startPosMs);
            if (activePlayer.getPlaybackState() == Player.STATE_IDLE) {
                activePlayer.prepare();
            }
            if (sharedSessionPlayer != null) {
                sharedSessionPlayer.dispatchMediaMetadataChanged();
            }
            ServiceCallback cb = serviceCallback;
            if (cb != null) {
                cb.onApplyEffectsRequested(activePlayer);
                if (sameExoIndex) {
                    cb.onPositionChangedFromService();
                }
            }
            if (autoPlay) {
                activePlayer.play();
            }
            refreshNotificationOnMain(autoPlay);
            return;
        }

        loadQueueWindowAtIndexOnMain(activePlayer, safeIdx, startPosMs, autoPlay, true, false, reason);
    }

    private static boolean allItemsResolved() {
        for (int i = 0; i < managedQueue.size(); i++) {
            if (isPendingItem(managedQueue.get(i))) {
                return false;
            }
        }
        return true;
    }

    private static int computeContiguousResolvedEnd(int startIdx) {
        int end = startIdx;
        while (end < managedQueue.size() && !isPendingItem(managedQueue.get(end))) {
            end++;
        }
        return end;
    }

    private static void loadQueueWindowAtIndexOnMain(
            @NonNull ExoPlayer activePlayer,
            int targetIdx,
            long startPosMs,
            boolean autoPlay,
            boolean forceReload,
            boolean suppressTransitionCallback,
            @NonNull String reason
    ) {
        if (managedQueue.isEmpty() || targetIdx < 0 || targetIdx >= managedQueue.size()) {
            return;
        }
        MediaItem targetItem = managedQueue.get(targetIdx);
        activeQueueIndex = targetIdx;
        NOTIFICATION_GENERATION.incrementAndGet();
        prewarmQueueWindowArtworkOnMain(targetIdx);

        if (isPendingItem(targetItem)) {
            exoSliceStartIndex = targetIdx;
            waitingPendingSongId = targetItem.mediaId;
            waitingPendingPositionMs = startPosMs;
            waitingPendingAutoPlay = autoPlay;
            pendingSourceHydration = autoPlay;
            suppressTransitionForSongId = suppressTransitionCallback ? targetItem.mediaId : null;
            suppressPendingRequestForSongId = targetItem.mediaId;
            pendingReasonOverride = suppressTransitionCallback ? null : reason;

            activePlayer.pause();
            activePlayer.setMediaItems(Collections.singletonList(targetItem), 0, startPosMs);
            suppressPendingRequestForSongId = null;
            syncExoPlayerRepeatAndPauseModeOnMain(activePlayer);
            if (sharedSessionPlayer != null) {
                sharedSessionPlayer.dispatchMediaMetadataChanged();
            }
            notifyTrackSourceNeededFromService(targetItem.mediaId, autoPlay);
            refreshNotificationOnMain(autoPlay);
            return;
        }

        clearWaitingPendingState();

        int sliceStart = allItemsResolved() ? 0 : targetIdx;
        int sliceEnd = computeContiguousResolvedEnd(sliceStart);
        List<MediaItem> slice = new ArrayList<>(managedQueue.subList(sliceStart, sliceEnd));
        int initialExoIdx = targetIdx - sliceStart;

        exoSliceStartIndex = sliceStart;
        suppressTransitionForSongId = suppressTransitionCallback ? targetItem.mediaId : null;
        pendingReasonOverride = suppressTransitionCallback ? null : reason;

        activePlayer.setMediaItems(slice, initialExoIdx, startPosMs);
        syncExoPlayerRepeatAndPauseModeOnMain(activePlayer);
        activePlayer.prepare();
        if (sharedSessionPlayer != null) {
            sharedSessionPlayer.dispatchMediaMetadataChanged();
        }

        ServiceCallback cb = serviceCallback;
        if (cb != null) {
            cb.onApplyEffectsRequested(activePlayer);
            cb.onRequestUpcomingPendingSource(targetIdx);
        }
        if (autoPlay) {
            activePlayer.play();
        }
        refreshNotificationOnMain(autoPlay);
    }

    private static void handlePlaybackEndedOnMain(@NonNull ExoPlayer activePlayer) {
        pendingSourceHydration = false;
        ServiceCallback cb = serviceCallback;
        if (!playlistManaged) {
            Log.i(TAG, "[AutoNextTrace] STATE_ENDED single item (playlistManaged=false)");
            JtecMediaService svc = activeServiceInstance;
            if (svc != null) {
                svc.promotedForegroundInSession = false;
            }
            activePlayer.setPlayWhenReady(false);
            if (cb != null) {
                cb.onPositionChangedFromService();
                cb.onPlayStateChangedFromService(false);
                cb.onQueueEndedFromService("single_ended");
            }
            return;
        }

        int qSize = managedQueue.size();
        if (activeQueueIndex < 0 && qSize > 0) {
            MediaItem current = activePlayer.getCurrentMediaItem();
            if (current != null) {
                activeQueueIndex = findQueueIndexBySongId(current.mediaId);
            }
        }

        int nextQueueIdx = -1;
        if (configuredRepeatMode == Player.REPEAT_MODE_ONE && qSize > 0) {
            nextQueueIdx = Math.max(0, Math.min(activeQueueIndex, qSize - 1));
        } else if (configuredAutoplayNext && qSize > 0) {
            if (activeQueueIndex >= 0 && activeQueueIndex + 1 < qSize) {
                nextQueueIdx = activeQueueIndex + 1;
            } else if (configuredRepeatMode == Player.REPEAT_MODE_ALL) {
                nextQueueIdx = 0;
            }
        }

        MediaItem nextItem = (nextQueueIdx >= 0 && nextQueueIdx < qSize) ? managedQueue.get(nextQueueIdx) : null;
        Log.i(TAG, "[AutoNextTrace] handlePlaybackEndedOnMain activeQueueIdx=" + activeQueueIndex
                + " qSize=" + qSize
                + " exoSliceStart=" + exoSliceStartIndex
                + " repeatMode=" + configuredRepeatMode
                + " autoplayNext=" + configuredAutoplayNext
                + " nextQueueIdx=" + nextQueueIdx
                + " nextSongId=" + (nextItem != null ? nextItem.mediaId : "null")
                + " nextIsPending=" + isPendingItem(nextItem));

        if (nextQueueIdx >= 0) {
            skipToQueueIndexOnMain(activePlayer, nextQueueIdx, 0L, true, "auto");
            return;
        }

        JtecMediaService svc = activeServiceInstance;
        if (svc != null) {
            svc.promotedForegroundInSession = false;
        }
        activePlayer.setPlayWhenReady(false);
        if (cb != null) {
            cb.onPositionChangedFromService();
            cb.onPlayStateChangedFromService(false);
            cb.onQueueEndedFromService(configuredAutoplayNext ? "completed" : "autoplay_off");
        }
    }

    public static ExoPlayer getSharedPlayer(final Context context) {
        if (context == null) {
            return null;
        }
        if (isMainThread()) {
            return ensurePlayerOnMain(context);
        }

        final CountDownLatch latch = new CountDownLatch(1);
        final AtomicReference<ExoPlayer> playerRef = new AtomicReference<>();
        final AtomicReference<RuntimeException> errorRef = new AtomicReference<>();

        MAIN_HANDLER.post(new Runnable() {
            @Override
            public void run() {
                try {
                    playerRef.set(ensurePlayerOnMain(context));
                } catch (RuntimeException e) {
                    errorRef.set(e);
                } finally {
                    latch.countDown();
                }
            }
        });

        try {
            latch.await();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Interrupted while initializing ExoPlayer on main thread", e);
        }

        if (errorRef.get() != null) {
            throw errorRef.get();
        }
        return playerRef.get();
    }

    public static JtecDspAudioProcessor getDspProcessorOnMain(Context context) {
        if (!isMainThread()) {
            throw new IllegalStateException("getDspProcessorOnMain must be called on the main thread");
        }
        if (context != null) {
            ensurePlayerOnMain(context);
        }
        return sharedDspProcessor;
    }

    public static ExoPlayer acquirePlayerOnMain(Context context) {
        if (!isMainThread()) {
            throw new IllegalStateException("acquirePlayerOnMain must be called on the main thread");
        }
        if (context == null) {
            return null;
        }
        ExoPlayer player = ensurePlayerOnMain(context);
        pluginRefCount++;
        Log.i(TAG, "acquirePlayerOnMain pluginRefCount=" + pluginRefCount);
        return player;
    }

    public static void releasePluginReferenceOnMain() {
        if (!isMainThread()) {
            MAIN_HANDLER.post(new Runnable() {
                @Override
                public void run() {
                    releasePluginReferenceOnMain();
                }
            });
            return;
        }
        if (pluginRefCount > 0) {
            pluginRefCount--;
        }
        Log.i(TAG, "releasePluginReferenceOnMain pluginRefCount=" + pluginRefCount + " serviceRunning=" + serviceRunning);
        if (!serviceRunning && pluginRefCount <= 0) {
            releaseSharedPlayerOnMain();
        }
    }

    private static ExoPlayer ensurePlayerOnMain(Context context) {
        if (!isMainThread()) {
            throw new IllegalStateException("ExoPlayer must be created on the main thread");
        }
        if (sharedDspProcessor == null) {
            try {
                sharedDspProcessor = new JtecDspAudioProcessor();
                Log.i(TAG, "Initialized JtecDspAudioProcessor");
            } catch (Throwable t) {
                Log.e(TAG, "Failed to initialize JtecDspAudioProcessor; continuing without custom DSP", t);
                sharedDspProcessor = null;
            }
        }
        if (sharedPlayer == null) {
            final Context appContext = context.getApplicationContext();
            final JtecDspAudioProcessor dsp = sharedDspProcessor;

            AudioAttributes audioAttributes = new AudioAttributes.Builder()
                    .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                    .setUsage(C.USAGE_MEDIA)
                    .build();

            try {
                if (dsp != null) {
                    DefaultRenderersFactory renderersFactory = new DefaultRenderersFactory(appContext) {
                        @Nullable
                        @Override
                        protected AudioSink buildAudioSink(
                                @NonNull Context ctx,
                                boolean enableFloatOutput,
                                boolean enableAudioTrackPlaybackParams
                        ) {
                            return new DefaultAudioSink.Builder(ctx)
                                    .setEnableFloatOutput(false)
                                    .setEnableAudioTrackPlaybackParams(enableAudioTrackPlaybackParams)
                                    .setAudioProcessors(new AudioProcessor[]{dsp})
                                    .build();
                        }
                    };
                    sharedPlayer = new ExoPlayer.Builder(appContext, renderersFactory).build();
                } else {
                    sharedPlayer = new ExoPlayer.Builder(appContext).build();
                }
            } catch (Throwable t) {
                Log.e(TAG, "Custom DSP ExoPlayer creation failed; falling back to default ExoPlayer", t);
                sharedDspProcessor = null;
                sharedPlayer = new ExoPlayer.Builder(appContext).build();
            }

            sharedPlayer.setAudioAttributes(audioAttributes, true);
            sharedPlayer.setHandleAudioBecomingNoisy(true);
            sharedPlayer.setWakeMode(C.WAKE_MODE_NETWORK);
            sharedListenerAttached = false;
            Log.i(TAG, "Initialized shared ExoPlayer instance");
        }
        if (sharedPlayer != null && !sharedListenerAttached) {
            sharedPlayer.addListener(SHARED_PLAYER_LISTENER);
            sharedListenerAttached = true;
        }
        return sharedPlayer;
    }

    private static void releaseSharedPlayerOnMain() {
        if (!isMainThread()) {
            return;
        }
        if (sharedPlayer != null) {
            try {
                if (sharedListenerAttached) {
                    sharedPlayer.removeListener(SHARED_PLAYER_LISTENER);
                    sharedListenerAttached = false;
                }
                sharedPlayer.stop();
                sharedPlayer.release();
            } catch (Throwable t) {
                Log.w(TAG, "Exception while releasing shared ExoPlayer", t);
            } finally {
                sharedPlayer = null;
            }
        }
        clearManagedQueueForSingleItem();
        sharedDspProcessor = null;
        Log.i(TAG, "Released shared ExoPlayer and DSP processor");
    }

    public static boolean isPendingItem(@Nullable MediaItem item) {
        return item != null
                && item.localConfiguration != null
                && item.localConfiguration.uri != null
                && PENDING_SCHEME.equals(item.localConfiguration.uri.getScheme());
    }

    /**
     * Wraps shared ExoPlayer for MediaSession so notification, lockscreen, Bluetooth, and headset
     * Next / Previous controls wrap seamlessly across the full synchronized queue regardless of
     * REPEAT_MODE_OFF, restart-after-3s semantics, and play immediately on skip.
     */
    private static final class JtecSessionPlayer extends ForwardingPlayer {
        private final CopyOnWriteArrayList<Player.Listener> originalListeners = new CopyOnWriteArrayList<>();
        private final Map<Player.Listener, Player.Listener> listenerWrappers = new IdentityHashMap<>();

        JtecSessionPlayer(Player player) {
            super(player);
        }

        private int getEffectiveQueueCount() {
            return playlistManaged && !managedQueue.isEmpty()
                    ? managedQueue.size()
                    : getWrappedPlayer().getMediaItemCount();
        }

        private boolean isPendingHydrationActive() {
            return playlistManaged && !managedQueue.isEmpty() && pendingSourceHydration;
        }

        @Override
        public int getPlaybackState() {
            int realState = super.getPlaybackState();
            if (realState == Player.STATE_IDLE && isPendingHydrationActive()) {
                return Player.STATE_BUFFERING;
            }
            return realState;
        }

        @Override
        public boolean getPlayWhenReady() {
            if (isPendingHydrationActive()) {
                return true;
            }
            return super.getPlayWhenReady();
        }

        @Nullable
        @Override
        public MediaItem getCurrentMediaItem() {
            MediaItem auth = getAuthoritativeCurrentMediaItem();
            return auth != null ? auth : super.getCurrentMediaItem();
        }

        @NonNull
        @Override
        public MediaMetadata getMediaMetadata() {
            MediaItem auth = getAuthoritativeCurrentMediaItem();
            if (auth != null && auth.mediaMetadata != null) {
                return auth.mediaMetadata;
            }
            return super.getMediaMetadata();
        }

        @NonNull
        @Override
        public MediaMetadata getPlaylistMetadata() {
            MediaItem auth = getAuthoritativeCurrentMediaItem();
            if (auth != null && auth.mediaMetadata != null) {
                return auth.mediaMetadata;
            }
            return super.getPlaylistMetadata();
        }

        void dispatchAvailableCommandsChanged() {
            Commands effectiveCommands = getAvailableCommands();
            for (Player.Listener listener : originalListeners) {
                try {
                    listener.onAvailableCommandsChanged(effectiveCommands);
                } catch (Throwable t) {
                    Log.w(TAG, "Error dispatching available commands to session listener", t);
                }
            }
        }

        void dispatchMediaMetadataChanged() {
            MediaMetadata effectiveMetadata = getMediaMetadata();
            for (Player.Listener listener : originalListeners) {
                try {
                    listener.onMediaMetadataChanged(effectiveMetadata);
                } catch (Throwable t) {
                    Log.w(TAG, "Error dispatching media metadata to session listener", t);
                }
            }
        }

        @Override
        public void addListener(@NonNull final Listener listener) {
            if (listenerWrappers.containsKey(listener)) {
                return;
            }
            Player.Listener wrapped = (Player.Listener) Proxy.newProxyInstance(
                    Player.Listener.class.getClassLoader(),
                    new Class<?>[]{Player.Listener.class},
                    new InvocationHandler() {
                        @Override
                        public Object invoke(Object proxy, Method method, Object[] args) throws Throwable {
                            String name = method.getName();
                            try {
                                if ("equals".equals(name)) {
                                    return proxy == (args != null && args.length == 1 ? args[0] : null);
                                }
                                if ("hashCode".equals(name)) {
                                    return System.identityHashCode(proxy);
                                }
                                if ("toString".equals(name)) {
                                    return "JtecSessionListenerProxy(" + listener + ")";
                                }
                                if ("onAvailableCommandsChanged".equals(name)) {
                                    listener.onAvailableCommandsChanged(JtecSessionPlayer.this.getAvailableCommands());
                                    return null;
                                }
                                if ("onMediaMetadataChanged".equals(name)) {
                                    listener.onMediaMetadataChanged(JtecSessionPlayer.this.getMediaMetadata());
                                    return null;
                                }
                                if ("onPlaylistMetadataChanged".equals(name)) {
                                    listener.onPlaylistMetadataChanged(JtecSessionPlayer.this.getPlaylistMetadata());
                                    return null;
                                }
                                if ("onMediaItemTransition".equals(name)
                                        && args != null
                                        && args.length == 2
                                        && args[1] instanceof Integer) {
                                    MediaItem authItem = getAuthoritativeCurrentMediaItem();
                                    MediaItem dispatchedItem = authItem != null
                                            ? authItem
                                            : (args[0] instanceof MediaItem ? (MediaItem) args[0] : null);
                                    listener.onMediaItemTransition(dispatchedItem, (Integer) args[1]);
                                    return null;
                                }
                                if ("onPlaybackStateChanged".equals(name)
                                        && args != null
                                        && args.length == 1
                                        && args[0] instanceof Integer) {
                                    int state = (Integer) args[0];
                                    if (state == Player.STATE_IDLE && isPendingHydrationActive()) {
                                        state = Player.STATE_BUFFERING;
                                    }
                                    listener.onPlaybackStateChanged(state);
                                    return null;
                                }
                                if ("onPlayWhenReadyChanged".equals(name)
                                        && args != null
                                        && args.length == 2
                                        && args[0] instanceof Boolean
                                        && args[1] instanceof Integer) {
                                    boolean pwr = (Boolean) args[0];
                                    int reason = (Integer) args[1];
                                    if (!pwr && isPendingHydrationActive()) {
                                        pwr = true;
                                    }
                                    listener.onPlayWhenReadyChanged(pwr, reason);
                                    return null;
                                }
                                if ("onEvents".equals(name) && args != null && args.length == 2 && args[1] instanceof Player.Events) {
                                    listener.onEvents(JtecSessionPlayer.this, (Player.Events) args[1]);
                                    return null;
                                }
                                return method.invoke(listener, args);
                            } catch (InvocationTargetException ite) {
                                Throwable cause = ite.getTargetException();
                                throw (cause != null) ? cause : ite;
                            }
                        }
                    }
            );
            listenerWrappers.put(listener, wrapped);
            originalListeners.addIfAbsent(listener);
            super.addListener(wrapped);
        }

        @Override
        public void removeListener(@NonNull Listener listener) {
            originalListeners.remove(listener);
            Player.Listener wrapped = listenerWrappers.remove(listener);
            if (wrapped != null) {
                super.removeListener(wrapped);
            } else {
                super.removeListener(listener);
            }
        }

        @Override
        public boolean isCommandAvailable(int command) {
            int count = getEffectiveQueueCount();
            if (command == COMMAND_SEEK_TO_NEXT || command == COMMAND_SEEK_TO_NEXT_MEDIA_ITEM || command == COMMAND_SEEK_TO_MEDIA_ITEM) {
                return count > 0;
            }
            if (command == COMMAND_SEEK_TO_PREVIOUS || command == COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM) {
                return count > 0;
            }
            if (command == COMMAND_PLAY_PAUSE || command == COMMAND_PREPARE || command == COMMAND_STOP
                    || command == COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM
                    || command == COMMAND_SEEK_TO_DEFAULT_POSITION
                    || command == COMMAND_SEEK_BACK
                    || command == COMMAND_SEEK_FORWARD) {
                return count > 0 || super.isCommandAvailable(command);
            }
            return super.isCommandAvailable(command);
        }

        @NonNull
        @Override
        public Commands getAvailableCommands() {
            Commands.Builder builder = super.getAvailableCommands().buildUpon();
            int count = getEffectiveQueueCount();
            if (count > 0) {
                builder.add(COMMAND_PLAY_PAUSE);
                builder.add(COMMAND_PREPARE);
                builder.add(COMMAND_STOP);
                builder.add(COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM);
                builder.add(COMMAND_SEEK_TO_DEFAULT_POSITION);
                builder.add(COMMAND_SEEK_BACK);
                builder.add(COMMAND_SEEK_FORWARD);
                builder.add(COMMAND_SEEK_TO_PREVIOUS);
                builder.add(COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM);
                builder.add(COMMAND_SEEK_TO_NEXT);
                builder.add(COMMAND_SEEK_TO_NEXT_MEDIA_ITEM);
                builder.add(COMMAND_SEEK_TO_MEDIA_ITEM);
            } else {
                builder.remove(COMMAND_PLAY_PAUSE);
                builder.remove(COMMAND_PREPARE);
                builder.remove(COMMAND_STOP);
                builder.remove(COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM);
                builder.remove(COMMAND_SEEK_TO_DEFAULT_POSITION);
                builder.remove(COMMAND_SEEK_BACK);
                builder.remove(COMMAND_SEEK_FORWARD);
                builder.remove(COMMAND_SEEK_TO_PREVIOUS);
                builder.remove(COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM);
                builder.remove(COMMAND_SEEK_TO_NEXT);
                builder.remove(COMMAND_SEEK_TO_NEXT_MEDIA_ITEM);
                builder.remove(COMMAND_SEEK_TO_MEDIA_ITEM);
            }
            return builder.build();
        }

        @Override
        public void play() {
            try {
                ExoPlayer activePlayer = sharedPlayer;
                Player wrapped = getWrappedPlayer();
                int count = getEffectiveQueueCount();
                if (count > 0) {
                    if (wrapped.getPlaybackState() == Player.STATE_ENDED) {
                        if (playlistManaged && !managedQueue.isEmpty() && activePlayer != null) {
                            skipToQueueIndexOnMain(activePlayer, 0, 0L, true, "seek");
                            return;
                        }
                        wrapped.seekTo(0, 0L);
                    } else if (wrapped.getPlaybackState() == Player.STATE_IDLE && !isPendingItem(wrapped.getCurrentMediaItem())) {
                        wrapped.prepare();
                    }
                }
                MediaItem currentItem = wrapped.getCurrentMediaItem();
                if (isPendingItem(currentItem) && currentItem.mediaId != null && !currentItem.mediaId.isEmpty()) {
                    waitingPendingSongId = currentItem.mediaId;
                    waitingPendingAutoPlay = true;
                    pendingSourceHydration = true;
                    notifyTrackSourceNeededFromService(currentItem.mediaId, true);
                    return;
                }
                pendingSourceHydration = false;
                super.play();
                refreshNotificationOnMain(true);
            } catch (Throwable t) {
                Log.e(TAG, "JtecSessionPlayer.play() failed", t);
            }
        }

        @Override
        public void pause() {
            try {
                cancelPendingAutoPlayOnMain();
                super.pause();
            } catch (Throwable t) {
                Log.e(TAG, "JtecSessionPlayer.pause() failed", t);
            }
        }

        @Override
        public boolean hasNextMediaItem() {
            return getEffectiveQueueCount() > 0;
        }

        @Override
        public boolean hasPreviousMediaItem() {
            return getEffectiveQueueCount() > 0;
        }

        @Override
        public void seekToNext() {
            performSkipNext();
        }

        @Override
        public void seekToNextMediaItem() {
            performSkipNext();
        }

        @Override
        public void seekToPrevious() {
            performSkipPrevious();
        }

        @Override
        public void seekToPreviousMediaItem() {
            performSkipPrevious();
        }

        @Override
        public void seekTo(long positionMs) {
            super.seekTo(positionMs);
            ServiceCallback cb = serviceCallback;
            if (cb != null) {
                cb.onPositionChangedFromService();
            }
        }

        @Override
        public void seekTo(int mediaItemIndex, long positionMs) {
            try {
                ExoPlayer activePlayer = sharedPlayer;
                if (playlistManaged && !managedQueue.isEmpty() && activePlayer != null) {
                    int targetQueueIdx = Math.max(0, Math.min(exoSliceStartIndex + mediaItemIndex, managedQueue.size() - 1));
                    skipToQueueIndexOnMain(activePlayer, targetQueueIdx, positionMs, activePlayer.getPlayWhenReady(), "seek");
                    return;
                }
                Player wrapped = getWrappedPlayer();
                int count = wrapped.getMediaItemCount();
                if (count <= 0) {
                    return;
                }
                int targetIdx = Math.max(0, Math.min(mediaItemIndex, count - 1));
                MediaItem targetItem = wrapped.getMediaItemAt(targetIdx);
                if (isPendingItem(targetItem)) {
                    pendingSourceHydration = true;
                    wrapped.pause();
                    wrapped.seekTo(targetIdx, positionMs);
                    if (targetItem.mediaId != null && !targetItem.mediaId.isEmpty()) {
                        notifyTrackSourceNeededFromService(targetItem.mediaId, true);
                    }
                    return;
                }
                pendingSourceHydration = false;
                wrapped.seekTo(targetIdx, positionMs);
                if (wrapped.getPlaybackState() == Player.STATE_IDLE) {
                    wrapped.prepare();
                }
                ServiceCallback cb = serviceCallback;
                if (cb != null) {
                    cb.onPositionChangedFromService();
                }
            } catch (Throwable t) {
                Log.e(TAG, "JtecSessionPlayer.seekTo() failed", t);
            }
        }

        private void performSkipNext() {
            try {
                ExoPlayer activePlayer = sharedPlayer;
                if (playlistManaged && !managedQueue.isEmpty() && activePlayer != null) {
                    int count = managedQueue.size();
                    int curIdx = (activeQueueIndex >= 0 && activeQueueIndex < count) ? activeQueueIndex : 0;
                    int nextIdx = (curIdx + 1 < count) ? (curIdx + 1) : 0;
                    MediaItem targetItem = managedQueue.get(nextIdx);
                    if (isPendingItem(targetItem)) {
                        skipToQueueIndexOnMain(activePlayer, nextIdx, 0L, true, "seek");
                        return;
                    }
                    skipToQueueIndexOnMain(activePlayer, nextIdx, 0L, true, "seek");
                    return;
                }

                Player wrapped = getWrappedPlayer();
                int count = wrapped.getMediaItemCount();
                if (count <= 0) {
                    return;
                }
                int curIdx = wrapped.getCurrentMediaItemIndex();
                int nextIdx = (curIdx >= 0 && curIdx + 1 < count) ? (curIdx + 1) : 0;
                MediaItem targetItem = wrapped.getMediaItemAt(nextIdx);
                if (isPendingItem(targetItem)) {
                    pendingSourceHydration = true;
                    wrapped.pause();
                    wrapped.seekTo(nextIdx, 0L);
                    if (targetItem.mediaId != null && !targetItem.mediaId.isEmpty()) {
                        notifyTrackSourceNeededFromService(targetItem.mediaId, true);
                    }
                    return;
                }
                pendingSourceHydration = false;
                wrapped.seekTo(nextIdx, 0L);
                if (wrapped.getPlaybackState() == Player.STATE_IDLE) {
                    wrapped.prepare();
                }
                wrapped.play();
                ServiceCallback cb = serviceCallback;
                if (cb != null) {
                    cb.onPositionChangedFromService();
                }
            } catch (Throwable t) {
                Log.e(TAG, "JtecSessionPlayer.performSkipNext() failed", t);
            }
        }

        private void performSkipPrevious() {
            try {
                Player wrapped = getWrappedPlayer();
                if (wrapped.getCurrentPosition() > PREVIOUS_RESTART_THRESHOLD_MS) {
                    wrapped.seekTo(0L);
                    ServiceCallback cb = serviceCallback;
                    if (cb != null) {
                        cb.onPositionChangedFromService();
                    }
                    return;
                }
                ExoPlayer activePlayer = sharedPlayer;
                if (playlistManaged && !managedQueue.isEmpty() && activePlayer != null) {
                    int count = managedQueue.size();
                    int curIdx = (activeQueueIndex >= 0 && activeQueueIndex < count) ? activeQueueIndex : 0;
                    int prevIdx = (curIdx > 0) ? (curIdx - 1) : (count - 1);
                    skipToQueueIndexOnMain(activePlayer, prevIdx, 0L, true, "seek");
                    return;
                }

                int count = wrapped.getMediaItemCount();
                if (count <= 0) {
                    return;
                }
                int curIdx = wrapped.getCurrentMediaItemIndex();
                int prevIdx = (curIdx > 0) ? (curIdx - 1) : (count - 1);
                MediaItem targetItem = wrapped.getMediaItemAt(prevIdx);
                if (isPendingItem(targetItem)) {
                    pendingSourceHydration = true;
                    wrapped.pause();
                    wrapped.seekTo(prevIdx, 0L);
                    if (targetItem.mediaId != null && !targetItem.mediaId.isEmpty()) {
                        notifyTrackSourceNeededFromService(targetItem.mediaId, true);
                    }
                    return;
                }
                pendingSourceHydration = false;
                wrapped.seekTo(prevIdx, 0L);
                if (wrapped.getPlaybackState() == Player.STATE_IDLE) {
                    wrapped.prepare();
                }
                wrapped.play();
                ServiceCallback cb = serviceCallback;
                if (cb != null) {
                    cb.onPositionChangedFromService();
                }
            } catch (Throwable t) {
                Log.e(TAG, "JtecSessionPlayer.performSkipPrevious() failed", t);
            }
        }
    }

    private PendingIntent buildSessionActivityPendingIntent() {
        Intent launchIntent = new Intent(this, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT
                | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);
        return PendingIntent.getActivity(this, 0, launchIntent, flags);
    }

    private void ensureMediaNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                NotificationManager nm = getSystemService(NotificationManager.class);
                if (nm != null && nm.getNotificationChannel(MEDIA_CHANNEL_ID) == null) {
                    NotificationChannel channel = new NotificationChannel(
                            MEDIA_CHANNEL_ID,
                            "Music Playback",
                            NotificationManager.IMPORTANCE_LOW
                    );
                    channel.setDescription("Playback controls for JTEC MUSIC");
                    channel.setShowBadge(false);
                    channel.setSound(null, null);
                    channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
                    nm.createNotificationChannel(channel);
                }
            } catch (Throwable t) {
                Log.w(TAG, "Unable to create media notification channel", t);
            }
        }
    }

    @Nullable
    private Bitmap loadBoundedLocalArtwork(@Nullable Uri artUri) {
        if (artUri == null) {
            return null;
        }
        Bitmap cached = getCachedArtworkBitmap(artUri);
        if (cached != null) {
            return cached;
        }
        prewarmArtworkAsync(artUri);
        return null;
    }

    private boolean isNotificationContextCurrent(
            long expectedGen,
            @Nullable String expectedSongId,
            @Nullable Uri expectedArtUri
    ) {
        if (NOTIFICATION_GENERATION.get() != expectedGen) {
            return false;
        }
        MediaItem curItem = getAuthoritativeCurrentMediaItem();
        String curSongId = curItem != null ? curItem.mediaId : null;
        if (expectedSongId != null && !expectedSongId.equals(curSongId)) {
            return false;
        }
        Uri curArtUri = (curItem != null && curItem.mediaMetadata != null) ? curItem.mediaMetadata.artworkUri : null;
        if (expectedArtUri == null) {
            return curArtUri == null;
        }
        return expectedArtUri.equals(curArtUri);
    }

    @NonNull
    private Notification attachLargeIconIfSupported(@NonNull Notification built, @NonNull Bitmap artworkBmp) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && !artworkBmp.isRecycled()) {
            try {
                return Notification.Builder.recoverBuilder(this, built)
                        .setLargeIcon(artworkBmp)
                        .build();
            } catch (Throwable t) {
                Log.w(TAG, "Unable to attach cached largeIcon via recoverBuilder", t);
            }
        }
        return built;
    }

    private PendingIntent buildServiceActionPendingIntent(String action, int requestCode) {
        Intent actionIntent = new Intent(this, JtecMediaService.class);
        actionIntent.setAction(action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT
                | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            return PendingIntent.getForegroundService(this, requestCode, actionIntent, flags);
        }
        return PendingIntent.getService(this, requestCode, actionIntent, flags);
    }

    @Nullable
    private android.media.session.MediaSession.Token resolvePlatformSessionTokenCompat(@Nullable MediaSession session) {
        if (session == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.LOLLIPOP) {
            return null;
        }
        try {
            // Media3 1.4+ exposes getPlatformToken() directly; probe via reflection to keep Media3 1.3.1 compilation clean.
            Method platformTokenMethod = MediaSession.class.getMethod("getPlatformToken");
            Object tokenObj = platformTokenMethod.invoke(session);
            if (tokenObj instanceof android.media.session.MediaSession.Token) {
                return (android.media.session.MediaSession.Token) tokenObj;
            }
        } catch (Throwable ignored) {
            // Expected on Media3 1.3.1 where getPlatformToken() is absent.
        }
        try {
            // Media3 1.3.1 exposes getSessionCompatToken() returning an internal support-compat token type not on compileClasspath.
            Method compatTokenMethod = MediaSession.class.getMethod("getSessionCompatToken");
            Object compatToken = compatTokenMethod.invoke(session);
            if (compatToken != null) {
                Method getTokenMethod = compatToken.getClass().getMethod("getToken");
                Object rawToken = getTokenMethod.invoke(compatToken);
                if (rawToken instanceof android.media.session.MediaSession.Token) {
                    return (android.media.session.MediaSession.Token) rawToken;
                }
            }
        } catch (Throwable t) {
            Log.w(TAG, "Unable to attach MediaSession token to bootstrap notification via reflection", t);
        }
        return null;
    }

    private Notification buildSafeBootstrapNotification() {
        String title = "JTEC MUSIC";
        String artist = "Playing audio";
        Bitmap largeIcon = null;
        boolean playingOrActive = pendingSourceHydration;
        ExoPlayer active = sharedPlayer;
        if (active != null) {
            try {
                playingOrActive = active.isPlaying() || active.getPlayWhenReady() || pendingSourceHydration;
                MediaItem authItem = getAuthoritativeCurrentMediaItem();
                MediaMetadata meta = (authItem != null && authItem.mediaMetadata != null)
                        ? authItem.mediaMetadata
                        : active.getMediaMetadata();
                if (meta != null) {
                    if (meta.title != null && meta.title.length() > 0) {
                        title = meta.title.toString();
                    }
                    if (meta.artist != null && meta.artist.length() > 0) {
                        artist = meta.artist.toString();
                    }
                    if (meta.artworkUri != null) {
                        largeIcon = loadBoundedLocalArtwork(meta.artworkUri);
                    }
                }
            } catch (Throwable t) {
                Log.w(TAG, "Unable to read metadata for bootstrap notification", t);
            }
        }

        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, MEDIA_CHANNEL_ID)
                : new Notification.Builder(this);
        builder.setSmallIcon(R.drawable.ic_widget_play)
                .setContentTitle(title)
                .setContentText(artist)
                .setContentIntent(buildSessionActivityPendingIntent())
                .setOngoing(playingOrActive)
                .setVisibility(Notification.VISIBILITY_PUBLIC);
        if (largeIcon != null) {
            builder.setLargeIcon(largeIcon);
        }

        Notification.Action prevAction = new Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_widget_prev),
                "Previous",
                buildServiceActionPendingIntent(ACTION_BOOTSTRAP_PREVIOUS, 101)
        ).build();
        Notification.Action playPauseAction = new Notification.Action.Builder(
                Icon.createWithResource(this, playingOrActive ? R.drawable.ic_widget_pause : R.drawable.ic_widget_play),
                playingOrActive ? "Pause" : "Play",
                buildServiceActionPendingIntent(ACTION_BOOTSTRAP_PLAY_PAUSE, 102)
        ).build();
        Notification.Action nextAction = new Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_widget_next),
                "Next",
                buildServiceActionPendingIntent(ACTION_BOOTSTRAP_NEXT, 103)
        ).build();

        builder.addAction(prevAction);
        builder.addAction(playPauseAction);
        builder.addAction(nextAction);

        boolean hasToken = false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            Notification.MediaStyle mediaStyle = new Notification.MediaStyle()
                    .setShowActionsInCompactView(0, 1, 2);
            android.media.session.MediaSession.Token platformToken = resolvePlatformSessionTokenCompat(sharedSession);
            if (platformToken != null) {
                mediaStyle.setMediaSession(platformToken);
                hasToken = true;
            }
            builder.setStyle(mediaStyle);
        }
        Log.i(TAG, "[MediaNotification] Built emergency bootstrap notification title=" + title
                + " playingOrActive=" + playingOrActive
                + " hasArtwork=" + (largeIcon != null)
                + " hasToken=" + hasToken);
        return builder.build();
    }

    private void scheduleNotificationSyncRetries() {
        MAIN_HANDLER.removeCallbacks(notificationSyncRetryRunnable);
        if (!hasPostedRealMediaNotification) {
            for (long delayMs : NOTIFICATION_RETRY_DELAYS_MS) {
                MAIN_HANDLER.postDelayed(notificationSyncRetryRunnable, delayMs);
            }
        }
    }

    private void ensureStartForegroundCalledIfNeeded(@Nullable Intent intent) {
        String action = intent != null ? intent.getAction() : null;
        boolean isBootstrapAction = action != null && action.startsWith("com.jtecmusic.app.action.BOOTSTRAP_");
        boolean startedInForeground = (intent != null && intent.getBooleanExtra(EXTRA_STARTED_IN_FOREGROUND, false))
                || isBootstrapAction;
        if (!startedInForeground || promotedForegroundInSession) {
            return;
        }
        try {
            if (sharedSession != null) {
                ExoPlayer active = sharedPlayer;
                boolean isPlayingOrReady = active != null && (active.getPlayWhenReady() || active.isPlaying() || pendingSourceHydration);
                providerCreatedNotificationInPass = false;
                onUpdateNotification(sharedSession, isPlayingOrReady);
                if (providerCreatedNotificationInPass && promotedForegroundInSession) {
                    return;
                }
            }
            Notification bootstrap = buildSafeBootstrapNotification();
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(MEDIA_NOTIFICATION_ID, bootstrap, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(MEDIA_NOTIFICATION_ID, bootstrap);
            }
            promotedForegroundInSession = true;
            scheduleNotificationSyncRetries();
            Log.i(TAG, "[MediaNotification] Promoted JtecMediaService to foreground immediately via bootstrap notification (waiting for DefaultMediaNotificationProvider)");
        } catch (Throwable t) {
            Log.e(TAG, "Immediate foreground promotion failed in JtecMediaService", t);
        }
    }

    private boolean handleBootstrapActionIntent(@Nullable Intent intent) {
        if (intent == null || intent.getAction() == null) {
            return false;
        }
        String action = intent.getAction();
        Player controllerPlayer = sharedSession != null ? sharedSession.getPlayer() : sharedSessionPlayer;
        if (controllerPlayer == null) {
            return ACTION_BOOTSTRAP_PREVIOUS.equals(action)
                    || ACTION_BOOTSTRAP_PLAY_PAUSE.equals(action)
                    || ACTION_BOOTSTRAP_NEXT.equals(action);
        }
        if (ACTION_BOOTSTRAP_PREVIOUS.equals(action)) {
            Log.i(TAG, "[MediaNotification] Bootstrap Previous action tapped");
            controllerPlayer.seekToPrevious();
            if (sharedSession != null) {
                onUpdateNotification(sharedSession, true);
            }
            return true;
        }
        if (ACTION_BOOTSTRAP_PLAY_PAUSE.equals(action)) {
            boolean currentlyActive = controllerPlayer.isPlaying() || controllerPlayer.getPlayWhenReady() || pendingSourceHydration;
            Log.i(TAG, "[MediaNotification] Bootstrap Play/Pause action tapped currentlyActive=" + currentlyActive);
            if (currentlyActive) {
                controllerPlayer.pause();
            } else {
                controllerPlayer.play();
            }
            if (sharedSession != null) {
                onUpdateNotification(sharedSession, !currentlyActive);
            }
            return true;
        }
        if (ACTION_BOOTSTRAP_NEXT.equals(action)) {
            Log.i(TAG, "[MediaNotification] Bootstrap Next action tapped");
            controllerPlayer.seekToNext();
            if (sharedSession != null) {
                onUpdateNotification(sharedSession, true);
            }
            return true;
        }
        return false;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        activeServiceInstance = this;
        serviceRunning = true;
        promotedForegroundInSession = false;
        hasPostedRealMediaNotification = false;
        Log.i(TAG, "JtecMediaService.onCreate");

        ensureMediaNotificationChannel();
        ExoPlayer player = ensurePlayerOnMain(this);

        DefaultMediaNotificationProvider defaultProvider =
                new DefaultMediaNotificationProvider.Builder(this)
                        .setChannelId(MEDIA_CHANNEL_ID)
                        .setNotificationId(MEDIA_NOTIFICATION_ID)
                        .build();
        defaultProvider.setSmallIcon(R.drawable.ic_widget_play);

        setMediaNotificationProvider(new MediaNotification.Provider() {
            @NonNull
            @Override
            public MediaNotification createNotification(
                    @NonNull MediaSession session,
                    @NonNull ImmutableList<CommandButton> customLayout,
                    @NonNull MediaNotification.ActionFactory actionFactory,
                    @NonNull MediaNotification.Provider.Callback onNotificationChangedCallback
            ) {
                final MediaItem authItem = getAuthoritativeCurrentMediaItem();
                final MediaMetadata authMeta = (authItem != null && authItem.mediaMetadata != null)
                        ? authItem.mediaMetadata
                        : session.getPlayer().getMediaMetadata();
                final String capturedSongId = authItem != null ? authItem.mediaId : null;
                final Uri capturedArtUri = authMeta != null ? authMeta.artworkUri : null;
                final long capturedGen = NOTIFICATION_GENERATION.get();

                MediaNotification.Provider.Callback guardedCallback = new MediaNotification.Provider.Callback() {
                    @Override
                    public void onNotificationChanged(@NonNull MediaNotification updated) {
                        if (!isNotificationContextCurrent(capturedGen, capturedSongId, capturedArtUri)) {
                            return;
                        }
                        Notification updatedBuilt = updated.notification;
                        if (updatedBuilt != null && updatedBuilt.getLargeIcon() == null && capturedArtUri != null) {
                            Bitmap memBmp = getCachedArtworkBitmap(capturedArtUri);
                            if (memBmp != null) {
                                updated = new MediaNotification(
                                        updated.notificationId,
                                        attachLargeIconIfSupported(updatedBuilt, memBmp)
                                );
                            }
                        }
                        onNotificationChangedCallback.onNotificationChanged(updated);
                    }
                };

                try {
                    MediaNotification mediaNotification = defaultProvider.createNotification(
                            session,
                            customLayout,
                            actionFactory,
                            guardedCallback
                    );
                    providerCreatedNotificationInPass = true;
                    hasPostedRealMediaNotification = true;

                    Notification built = mediaNotification.notification;
                    if (built != null && built.getLargeIcon() == null && capturedArtUri != null) {
                        Bitmap memBmp = getCachedArtworkBitmap(capturedArtUri);
                        if (memBmp != null) {
                            built = attachLargeIconIfSupported(built, memBmp);
                            mediaNotification = new MediaNotification(mediaNotification.notificationId, built);
                        } else if ("file".equals(capturedArtUri.getScheme())) {
                            final String artKey = capturedArtUri.toString();
                            if (IN_FLIGHT_ARTWORK_LOADS.add(artKey)) {
                                try {
                                    ARTWORK_EXECUTOR.execute(new Runnable() {
                                        @Override
                                        public void run() {
                                            try {
                                                final Bitmap decoded = decodeBoundedFileBitmap(capturedArtUri);
                                                if (decoded != null && !decoded.isRecycled()) {
                                                    ARTWORK_LRU_CACHE.put(artKey, decoded);
                                                    MAIN_HANDLER.post(new Runnable() {
                                                        @Override
                                                        public void run() {
                                                            if (isNotificationContextCurrent(capturedGen, capturedSongId, capturedArtUri)) {
                                                                ExoPlayer active = sharedPlayer;
                                                                boolean fg = active != null && (active.getPlayWhenReady() || active.isPlaying() || pendingSourceHydration);
                                                                refreshNotificationOnMain(fg);
                                                            }
                                                        }
                                                    });
                                                }
                                            } finally {
                                                IN_FLIGHT_ARTWORK_LOADS.remove(artKey);
                                            }
                                        }
                                    });
                                } catch (Throwable submitErr) {
                                    IN_FLIGHT_ARTWORK_LOADS.remove(artKey);
                                }
                            }
                        }
                    }

                    int actionCount = built != null && built.actions != null ? built.actions.length : 0;
                    boolean hasLargeIcon = built != null && built.getLargeIcon() != null;
                    String title = authMeta != null && authMeta.title != null ? authMeta.title.toString() : "";
                    String artist = authMeta != null && authMeta.artist != null ? authMeta.artist.toString() : "";
                    NotificationManager nm = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                            ? getSystemService(NotificationManager.class)
                            : null;
                    boolean notificationsEnabled = nm == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.N || nm.areNotificationsEnabled();

                    Log.i(TAG, "[MediaNotification] DefaultMediaNotificationProvider.createNotification SUCCESS"
                            + " id=" + mediaNotification.notificationId
                            + " title=" + title
                            + " artist=" + artist
                            + " actions=" + actionCount
                            + " hasArtwork=" + hasLargeIcon
                            + " state=" + session.getPlayer().getPlaybackState()
                            + " isPlaying=" + session.getPlayer().isPlaying()
                            + " commands=" + session.getPlayer().getAvailableCommands().size()
                            + " notificationsEnabled=" + notificationsEnabled);
                    return mediaNotification;
                } catch (Throwable t) {
                    hasPostedRealMediaNotification = false;
                    Log.e(TAG, "[MediaNotification] DefaultMediaNotificationProvider.createNotification FAILED; using bootstrap fallback", t);
                    return new MediaNotification(MEDIA_NOTIFICATION_ID, buildSafeBootstrapNotification());
                }
            }

            @Override
            public boolean handleCustomCommand(
                    @NonNull MediaSession session,
                    @NonNull String action,
                    @NonNull Bundle extras
            ) {
                try {
                    return defaultProvider.handleCustomCommand(session, action, extras);
                } catch (Throwable t) {
                    Log.w(TAG, "DefaultMediaNotificationProvider.handleCustomCommand failed", t);
                    return false;
                }
            }
        });

        if (sharedSession != null) {
            Log.w(TAG, "Found stale sharedSession during onCreate; releasing before recreating");
            try {
                removeSession(sharedSession);
            } catch (Throwable ignored) {
            }
            try {
                sharedSession.release();
            } catch (Throwable ignored) {
            }
            sharedSession = null;
        }
        sharedSessionPlayer = null;

        try {
            PendingIntent sessionActivity = buildSessionActivityPendingIntent();
            JtecSessionPlayer sessionPlayer = new JtecSessionPlayer(player);
            sharedSessionPlayer = sessionPlayer;
            sharedSession = new MediaSession.Builder(this, sessionPlayer)
                    .setId("jtec_music_session")
                    .setSessionActivity(sessionActivity)
                    .setCallback(new MediaSession.Callback() {
                        @NonNull
                        @Override
                        public MediaSession.ConnectionResult onConnect(
                                @NonNull MediaSession session,
                                @NonNull MediaSession.ControllerInfo controller
                        ) {
                            Player.Commands playerCommands = MediaSession.ConnectionResult.DEFAULT_PLAYER_COMMANDS
                                    .buildUpon()
                                    .add(Player.COMMAND_PLAY_PAUSE)
                                    .add(Player.COMMAND_PREPARE)
                                    .add(Player.COMMAND_STOP)
                                    .add(Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM)
                                    .add(Player.COMMAND_SEEK_TO_DEFAULT_POSITION)
                                    .add(Player.COMMAND_SEEK_BACK)
                                    .add(Player.COMMAND_SEEK_FORWARD)
                                    .add(Player.COMMAND_SEEK_TO_NEXT)
                                    .add(Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
                                    .add(Player.COMMAND_SEEK_TO_PREVIOUS)
                                    .add(Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
                                    .add(Player.COMMAND_SEEK_TO_MEDIA_ITEM)
                                    .build();
                            return new MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                                    .setAvailableSessionCommands(MediaSession.ConnectionResult.DEFAULT_SESSION_COMMANDS)
                                    .setAvailablePlayerCommands(playerCommands)
                                    .build();
                        }
                    })
                    .build();
            addSession(sharedSession);
            Log.i(TAG, "Created and registered shared MediaSession (id=jtec_music_session)");
        } catch (Throwable t) {
            Log.e(TAG, "Failed to create or register MediaSession in onCreate", t);
        }
    }

    @Override
    public int onStartCommand(@Nullable Intent intent, int flags, int startId) {
        activeServiceInstance = this;
        serviceRunning = true;
        String action = intent != null ? intent.getAction() : null;
        Log.i(TAG, "JtecMediaService.onStartCommand action=" + (action != null ? action : "null"));
        try {
            ensurePlayerOnMain(this);
        } catch (Throwable t) {
            Log.e(TAG, "ensurePlayerOnMain failed inside onStartCommand", t);
        }
        ensureStartForegroundCalledIfNeeded(intent);

        if (handleBootstrapActionIntent(intent)) {
            return START_STICKY;
        }

        int result = START_STICKY;
        try {
            result = super.onStartCommand(intent, flags, startId);
        } catch (Throwable t) {
            Log.e(TAG, "super.onStartCommand failed in JtecMediaService", t);
        }

        if (sharedSession != null && !Intent.ACTION_MEDIA_BUTTON.equals(action)) {
            ExoPlayer active = sharedPlayer;
            if (active != null && (active.getPlayWhenReady() || active.isPlaying() || pendingSourceHydration || active.getMediaItemCount() > 0)) {
                onUpdateNotification(sharedSession, active.getPlayWhenReady() || active.isPlaying() || pendingSourceHydration);
                scheduleNotificationSyncRetries();
            }
        }
        return result;
    }

    @Override
    public void onUpdateNotification(@NonNull MediaSession session, boolean startInForegroundRequired) {
        boolean effectiveForeground = startInForegroundRequired || pendingSourceHydration;
        ExoPlayer active = sharedPlayer;
        int state = active != null ? active.getPlaybackState() : Player.STATE_IDLE;
        int itemCount = active != null ? active.getMediaItemCount() : 0;
        try {
            providerCreatedNotificationInPass = false;
            super.onUpdateNotification(session, effectiveForeground);
            if (effectiveForeground && providerCreatedNotificationInPass) {
                promotedForegroundInSession = true;
            }
            Log.d(TAG, "[MediaNotification] onUpdateNotification completed fg=" + effectiveForeground
                    + " providerCreated=" + providerCreatedNotificationInPass
                    + " hasPostedReal=" + hasPostedRealMediaNotification
                    + " state=" + state
                    + " items=" + itemCount);
            if (!providerCreatedNotificationInPass && itemCount > 0 && !hasPostedRealMediaNotification) {
                scheduleNotificationSyncRetries();
            }
        } catch (Throwable t) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && t instanceof ForegroundServiceStartNotAllowedException) {
                Log.w(TAG, "ForegroundServiceStartNotAllowedException in onUpdateNotification; retrying non-foreground", t);
            } else {
                Log.e(TAG, "onUpdateNotification failed (startInForegroundRequired=" + effectiveForeground + ")", t);
            }
            if (effectiveForeground) {
                try {
                    super.onUpdateNotification(session, false);
                } catch (Throwable retryErr) {
                    Log.e(TAG, "Fallback non-foreground onUpdateNotification also failed", retryErr);
                }
            }
        }
    }

    @Nullable
    @Override
    public MediaSession onGetSession(@NonNull MediaSession.ControllerInfo controllerInfo) {
        return sharedSession;
    }

    @Override
    public void onTaskRemoved(@Nullable Intent rootIntent) {
        ExoPlayer active = sharedPlayer;
        boolean shouldKeepAlive = active != null
                && (active.getMediaItemCount() > 0 || !managedQueue.isEmpty())
                && active.getPlaybackState() != Player.STATE_IDLE
                && active.getPlaybackState() != Player.STATE_ENDED;
        if (!shouldKeepAlive) {
            stopSelf();
        }
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        Log.i(TAG, "JtecMediaService.onDestroy pluginRefCount=" + pluginRefCount);
        MAIN_HANDLER.removeCallbacks(notificationSyncRetryRunnable);
        MAIN_HANDLER.removeCallbacks(COALESCED_NOTIFICATION_RUNNABLE);
        coalescedNotificationScheduled = false;
        coalescedNotificationForeground = false;
        if (activeServiceInstance == this) {
            activeServiceInstance = null;
        }
        serviceRunning = false;
        promotedForegroundInSession = false;
        hasPostedRealMediaNotification = false;
        pendingSourceHydration = false;
        if (sharedSession != null) {
            try {
                removeSession(sharedSession);
            } catch (Throwable t) {
                Log.w(TAG, "Error removing session during onDestroy", t);
            }
            try {
                sharedSession.release();
            } catch (Throwable t) {
                Log.w(TAG, "Error releasing session during onDestroy", t);
            }
            sharedSession = null;
        }
        sharedSessionPlayer = null;
        if (pluginRefCount <= 0) {
            releaseSharedPlayerOnMain();
        }
        super.onDestroy();
    }
}
