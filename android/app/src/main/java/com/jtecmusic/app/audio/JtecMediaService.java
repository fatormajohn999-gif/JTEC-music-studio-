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
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.ForwardingPlayer;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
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

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicReference;

@SuppressLint("UnsafeOptInUsageError")
public class JtecMediaService extends MediaSessionService {
    private static final String TAG = "JtecMediaService";
    public static final String MEDIA_CHANNEL_ID = "jtec_media_playback";
    public static final int MEDIA_NOTIFICATION_ID = 1001;
    public static final String EXTRA_STARTED_IN_FOREGROUND = "com.jtecmusic.app.EXTRA_STARTED_IN_FOREGROUND";
    private static final String PENDING_SCHEME = "jtec-pending";

    private static final Handler MAIN_HANDLER = new Handler(Looper.getMainLooper());
    private static final long PREVIOUS_RESTART_THRESHOLD_MS = 3000L;

    // Strictly confined to the Android main Looper thread.
    private static ExoPlayer sharedPlayer;
    private static JtecDspAudioProcessor sharedDspProcessor;
    private static MediaSession sharedSession;
    private static volatile boolean serviceRunning = false;
    private static volatile boolean pendingSourceHydration = false;
    private static int pluginRefCount = 0;

    private volatile boolean promotedForegroundInSession = false;

    public static boolean isServiceRunning() {
        return serviceRunning;
    }

    public static void setPendingSourceHydration(boolean active) {
        pendingSourceHydration = active;
    }

    public static boolean isMainThread() {
        return Looper.myLooper() == Looper.getMainLooper();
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
            Log.i(TAG, "Initialized shared ExoPlayer instance");
        }
        return sharedPlayer;
    }

    private static void releaseSharedPlayerOnMain() {
        if (!isMainThread()) {
            return;
        }
        if (sharedPlayer != null) {
            try {
                sharedPlayer.stop();
                sharedPlayer.release();
            } catch (Throwable t) {
                Log.w(TAG, "Exception while releasing shared ExoPlayer", t);
            } finally {
                sharedPlayer = null;
            }
        }
        sharedDspProcessor = null;
        Log.i(TAG, "Released shared ExoPlayer and DSP processor");
    }

    private static boolean isPendingItem(@Nullable MediaItem item) {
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
        JtecSessionPlayer(Player player) {
            super(player);
        }

        @Override
        public boolean isCommandAvailable(int command) {
            int count = getMediaItemCount();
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
            int count = getMediaItemCount();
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
                Player wrapped = getWrappedPlayer();
                int count = wrapped.getMediaItemCount();
                if (count > 0) {
                    if (wrapped.getPlaybackState() == Player.STATE_ENDED) {
                        wrapped.seekTo(0, 0L);
                    } else if (wrapped.getPlaybackState() == Player.STATE_IDLE) {
                        wrapped.prepare();
                    }
                }
                MediaItem currentItem = wrapped.getCurrentMediaItem();
                if (isPendingItem(currentItem) && currentItem.mediaId != null && !currentItem.mediaId.isEmpty()) {
                    pendingSourceHydration = true;
                    JtecAudioPlayerPlugin.notifyTrackSourceNeededFromService(currentItem.mediaId);
                    return;
                }
                pendingSourceHydration = false;
                super.play();
            } catch (Throwable t) {
                Log.e(TAG, "JtecSessionPlayer.play() failed", t);
            }
        }

        @Override
        public void pause() {
            try {
                super.pause();
            } catch (Throwable t) {
                Log.e(TAG, "JtecSessionPlayer.pause() failed", t);
            }
        }

        @Override
        public boolean hasNextMediaItem() {
            return getMediaItemCount() > 0;
        }

        @Override
        public boolean hasPreviousMediaItem() {
            return getMediaItemCount() > 0;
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
        public void seekTo(int mediaItemIndex, long positionMs) {
            try {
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
                        JtecAudioPlayerPlugin.notifyTrackSourceNeededFromService(targetItem.mediaId);
                    }
                    return;
                }
                pendingSourceHydration = false;
                wrapped.seekTo(targetIdx, positionMs);
                if (wrapped.getPlaybackState() == Player.STATE_IDLE) {
                    wrapped.prepare();
                }
            } catch (Throwable t) {
                Log.e(TAG, "JtecSessionPlayer.seekTo() failed", t);
            }
        }

        private void performSkipNext() {
            try {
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
                        JtecAudioPlayerPlugin.notifyTrackSourceNeededFromService(targetItem.mediaId);
                    }
                    return;
                }
                pendingSourceHydration = false;
                wrapped.seekTo(nextIdx, 0L);
                if (wrapped.getPlaybackState() == Player.STATE_IDLE) {
                    wrapped.prepare();
                }
                wrapped.play();
                JtecAudioPlayerPlugin.notifySkipFromServiceOnMain(nextIdx);
            } catch (Throwable t) {
                Log.e(TAG, "JtecSessionPlayer.performSkipNext() failed", t);
            }
        }

        private void performSkipPrevious() {
            try {
                Player wrapped = getWrappedPlayer();
                if (wrapped.getCurrentPosition() > PREVIOUS_RESTART_THRESHOLD_MS) {
                    wrapped.seekTo(0L);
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
                        JtecAudioPlayerPlugin.notifyTrackSourceNeededFromService(targetItem.mediaId);
                    }
                    return;
                }
                pendingSourceHydration = false;
                wrapped.seekTo(prevIdx, 0L);
                if (wrapped.getPlaybackState() == Player.STATE_IDLE) {
                    wrapped.prepare();
                }
                wrapped.play();
                JtecAudioPlayerPlugin.notifySkipFromServiceOnMain(prevIdx);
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

    private Notification buildSafeBootstrapNotification() {
        String title = "JTEC MUSIC";
        String artist = "Playing audio";
        ExoPlayer active = sharedPlayer;
        if (active != null) {
            try {
                MediaMetadata meta = active.getMediaMetadata();
                if (meta != null) {
                    if (meta.title != null && meta.title.length() > 0) {
                        title = meta.title.toString();
                    }
                    if (meta.artist != null && meta.artist.length() > 0) {
                        artist = meta.artist.toString();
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
                .setOngoing(true)
                .setVisibility(Notification.VISIBILITY_PUBLIC);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            builder.setStyle(new Notification.MediaStyle());
        }
        return builder.build();
    }

    private void ensureStartForegroundCalledIfNeeded(@Nullable Intent intent) {
        boolean startedInForeground = intent != null && intent.getBooleanExtra(EXTRA_STARTED_IN_FOREGROUND, false);
        if (!startedInForeground || promotedForegroundInSession) {
            return;
        }
        try {
            if (sharedSession != null) {
                ExoPlayer active = sharedPlayer;
                boolean isPlayingOrReady = active != null && (active.getPlayWhenReady() || active.isPlaying());
                onUpdateNotification(sharedSession, isPlayingOrReady);
                if (promotedForegroundInSession) {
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
            Log.i(TAG, "Promoted JtecMediaService to foreground immediately via bootstrap notification");
        } catch (Throwable t) {
            Log.e(TAG, "Immediate foreground promotion failed in JtecMediaService", t);
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        serviceRunning = true;
        promotedForegroundInSession = false;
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
                try {
                    return defaultProvider.createNotification(
                            session,
                            customLayout,
                            actionFactory,
                            onNotificationChangedCallback
                    );
                } catch (Throwable t) {
                    Log.e(TAG, "DefaultMediaNotificationProvider.createNotification failed; using fallback notification", t);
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

        try {
            PendingIntent sessionActivity = buildSessionActivityPendingIntent();
            JtecSessionPlayer sessionPlayer = new JtecSessionPlayer(player);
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
            Log.i(TAG, "Created and registered shared MediaSession");
        } catch (Throwable t) {
            Log.e(TAG, "Failed to create or register MediaSession in onCreate", t);
        }
    }

    @Override
    public int onStartCommand(@Nullable Intent intent, int flags, int startId) {
        serviceRunning = true;
        Log.i(TAG, "JtecMediaService.onStartCommand action=" + (intent != null ? intent.getAction() : "null"));
        try {
            ensurePlayerOnMain(this);
        } catch (Throwable t) {
            Log.e(TAG, "ensurePlayerOnMain failed inside onStartCommand", t);
        }
        ensureStartForegroundCalledIfNeeded(intent);

        int result = START_STICKY;
        try {
            result = super.onStartCommand(intent, flags, startId);
        } catch (Throwable t) {
            Log.e(TAG, "super.onStartCommand failed in JtecMediaService", t);
        }

        String action = intent != null ? intent.getAction() : null;
        if (sharedSession != null && !Intent.ACTION_MEDIA_BUTTON.equals(action)) {
            ExoPlayer active = sharedPlayer;
            if (active != null && (active.getPlayWhenReady() || active.isPlaying() || active.getMediaItemCount() > 0)) {
                onUpdateNotification(sharedSession, active.getPlayWhenReady() || active.isPlaying());
            }
        }
        return result;
    }

    @Override
    public void onUpdateNotification(@NonNull MediaSession session, boolean startInForegroundRequired) {
        try {
            super.onUpdateNotification(session, startInForegroundRequired);
            if (startInForegroundRequired) {
                promotedForegroundInSession = true;
            }
        } catch (Throwable t) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && t instanceof ForegroundServiceStartNotAllowedException) {
                Log.w(TAG, "ForegroundServiceStartNotAllowedException in onUpdateNotification; retrying non-foreground", t);
            } else {
                Log.e(TAG, "onUpdateNotification failed (startInForegroundRequired=" + startInForegroundRequired + ")", t);
            }
            if (startInForegroundRequired) {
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
                && active.getMediaItemCount() > 0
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
        serviceRunning = false;
        promotedForegroundInSession = false;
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
        if (pluginRefCount <= 0) {
            releaseSharedPlayerOnMain();
        }
        super.onDestroy();
    }
}
