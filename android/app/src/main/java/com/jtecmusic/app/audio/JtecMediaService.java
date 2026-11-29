package com.jtecmusic.app.audio;

import android.annotation.SuppressLint;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.ForwardingPlayer;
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

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicReference;

@SuppressLint("UnsafeOptInUsageError")
public class JtecMediaService extends MediaSessionService {
    private static final Handler MAIN_HANDLER = new Handler(Looper.getMainLooper());
    private static final long PREVIOUS_RESTART_THRESHOLD_MS = 3000L;

    // Strictly confined to the Android main Looper thread.
    private static ExoPlayer sharedPlayer;
    private static JtecDspAudioProcessor sharedDspProcessor;
    private static MediaSession sharedSession;
    private static volatile boolean serviceRunning = false;
    private static int pluginRefCount = 0;

    public static boolean isServiceRunning() {
        return serviceRunning;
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
                        boolean enableAudioOutputPlaybackParameters
                ) {
                    return new DefaultAudioSink.Builder(ctx)
                            .setEnableFloatOutput(false)
                            .setEnableAudioOutputPlaybackParameters(enableAudioOutputPlaybackParameters)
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
            return super.isCommandAvailable(command);
        }

        @NonNull
        @Override
        public Commands getAvailableCommands() {
            Commands.Builder builder = super.getAvailableCommands().buildUpon();
            int count = getMediaItemCount();
            if (count > 0) {
                builder.add(COMMAND_PLAY_PAUSE);
                builder.add(COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM);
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
            wrapped.seekTo(prevIdx, 0L);
            if (wrapped.getPlaybackState() == Player.STATE_IDLE) {
                wrapped.prepare();
            }
            wrapped.play();
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        serviceRunning = true;
        ExoPlayer player = ensurePlayerOnMain(this);

        if (sharedSession != null) {
            sharedSession.release();
            sharedSession = null;
        }

        setMediaNotificationProvider(new DefaultMediaNotificationProvider.Builder(this).build());

        Intent launchIntent = new Intent(this, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0);
        PendingIntent sessionActivity = PendingIntent.getActivity(this, 0, launchIntent, flags);

        JtecSessionPlayer sessionPlayer = new JtecSessionPlayer(player);
        sharedSession = new MediaSession.Builder(this, sessionPlayer)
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
                                .add(Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM)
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

    @Nullable
    @Override
    public MediaSession onGetSession(@NonNull MediaSession.ControllerInfo controllerInfo) {
        return sharedSession;
    }

    @Override
    public void onTaskRemoved(@Nullable Intent rootIntent) {
        ExoPlayer active = sharedPlayer;
        if (active == null
                || !active.getPlayWhenReady()
                || active.getMediaItemCount() == 0
                || active.getPlaybackState() == Player.STATE_ENDED) {
            stopSelf();
        }
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        serviceRunning = false;
        if (sharedSession != null) {
            sharedSession.release();
            sharedSession = null;
        }
        if (pluginRefCount <= 0) {
            releaseSharedPlayerOnMain();
        }
        super.onDestroy();
    }
}
