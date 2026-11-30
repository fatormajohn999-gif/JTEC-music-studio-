package com.jtecmusic.app.audio;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.ForwardingPlayer;
import androidx.media3.common.MediaItem;
import androidx.media3.common.Player;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.audio.AudioSink;
import androidx.media3.exoplayer.audio.DefaultAudioSink;
import androidx.media3.session.DefaultMediaNotificationProvider;
import androidx.media3.session.MediaSession;
import androidx.media3.session.MediaSessionService;

import com.jtecmusic.app.MainActivity;
import com.jtecmusic.app.R;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicReference;

@SuppressLint("UnsafeOptInUsageError")
public class JtecMediaService extends MediaSessionService {
    private static final String TAG = "JtecMediaService";
    public static final String MEDIA_CHANNEL_ID = "jtec_media_playback";
    public static final int MEDIA_NOTIFICATION_ID = 1001;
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
        if (!serviceRunning && pluginRefCount <= 0) {
            releaseSharedPlayerOnMain();
        }
    }

    private static ExoPlayer ensurePlayerOnMain(Context context) {
        if (!isMainThread()) {
            throw new IllegalStateException("ExoPlayer must be created on the main thread");
        }
        if (sharedDspProcessor == null) {
            sharedDspProcessor = new JtecDspAudioProcessor();
        }
        if (sharedPlayer == null) {
            final Context appContext = context.getApplicationContext();
            final JtecDspAudioProcessor dsp = sharedDspProcessor;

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

            AudioAttributes audioAttributes = new AudioAttributes.Builder()
                    .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                    .setUsage(C.USAGE_MEDIA)
                    .build();

            sharedPlayer = new ExoPlayer.Builder(appContext, renderersFactory).build();
            sharedPlayer.setAudioAttributes(audioAttributes, true);
            sharedPlayer.setHandleAudioBecomingNoisy(true);
            sharedPlayer.setWakeMode(C.WAKE_MODE_NETWORK);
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
            } catch (Exception ignored) {
            } finally {
                sharedPlayer = null;
            }
        }
        sharedDspProcessor = null;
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
            if (command == COMMAND_SEEK_TO_NEXT || command == COMMAND_SEEK_TO_NEXT_MEDIA_ITEM) {
                return count > 1;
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
            }
            if (count > 1) {
                builder.add(COMMAND_SEEK_TO_NEXT);
                builder.add(COMMAND_SEEK_TO_NEXT_MEDIA_ITEM);
                builder.add(COMMAND_SEEK_TO_MEDIA_ITEM);
            }
            return builder.build();
        }

        @Override
        public void play() {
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
        }

        @Override
        public boolean hasNextMediaItem() {
            return getMediaItemCount() > 1;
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

        private void performSkipNext() {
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
                return;
            }
            wrapped.seekTo(nextIdx, 0L);
            if (wrapped.getPlaybackState() == Player.STATE_IDLE) {
                wrapped.prepare();
            }
            wrapped.play();
        }

        private void performSkipPrevious() {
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
                return;
            }
            wrapped.seekTo(prevIdx, 0L);
            if (wrapped.getPlaybackState() == Player.STATE_IDLE) {
                wrapped.prepare();
            }
            wrapped.play();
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

    @Override
    public void onCreate() {
        super.onCreate();
        serviceRunning = true;
        ensureMediaNotificationChannel();
        ExoPlayer player = ensurePlayerOnMain(this);

        DefaultMediaNotificationProvider notificationProvider =
                new DefaultMediaNotificationProvider.Builder(this)
                        .setChannelId(MEDIA_CHANNEL_ID)
                        .setNotificationId(MEDIA_NOTIFICATION_ID)
                        .build();
        notificationProvider.setSmallIcon(R.drawable.ic_widget_play);
        setMediaNotificationProvider(notificationProvider);

        if (sharedSession == null) {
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
        }
        addSession(sharedSession);
    }

    @Override
    public int onStartCommand(@Nullable Intent intent, int flags, int startId) {
        serviceRunning = true;
        ensurePlayerOnMain(this);
        int result = super.onStartCommand(intent, flags, startId);
        String action = intent != null ? intent.getAction() : null;
        if (sharedSession != null && !Intent.ACTION_MEDIA_BUTTON.equals(action)) {
            ExoPlayer active = sharedPlayer;
            if (active != null && (active.getPlayWhenReady() || active.isPlaying() || active.getMediaItemCount() > 0)) {
                onUpdateNotification(sharedSession, active.getPlayWhenReady() || active.isPlaying());
            }
        }
        return result;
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
                && (active.getPlayWhenReady() || pendingSourceHydration)
                && active.getMediaItemCount() > 0
                && active.getPlaybackState() != Player.STATE_ENDED;
        if (!shouldKeepAlive) {
            stopSelf();
        }
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        serviceRunning = false;
        pendingSourceHydration = false;
        if (sharedSession != null) {
            try {
                removeSession(sharedSession);
            } catch (Exception ignored) {
            }
            try {
                sharedSession.release();
            } catch (Exception ignored) {
            }
            sharedSession = null;
        }
        if (pluginRefCount <= 0) {
            releaseSharedPlayerOnMain();
        }
        super.onDestroy();
    }
}
