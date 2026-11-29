package com.jtecmusic.app.audio;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;

import androidx.annotation.Nullable;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.session.MediaSession;
import androidx.media3.session.MediaSessionService;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicReference;

public class JtecMediaService extends MediaSessionService {
    private static final Handler MAIN_HANDLER = new Handler(Looper.getMainLooper());

    // All mutations and accesses to sharedPlayer, sharedSession, serviceRunning, and pluginRefCount
    // are strictly confined to the Android main Looper thread.
    private static ExoPlayer sharedPlayer;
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
        if (sharedPlayer == null) {
            Context appContext = context.getApplicationContext();
            AudioAttributes audioAttributes = new AudioAttributes.Builder()
                    .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                    .setUsage(C.USAGE_MEDIA)
                    .build();

            sharedPlayer = new ExoPlayer.Builder(appContext).build();
            sharedPlayer.setAudioAttributes(audioAttributes, true);
            sharedPlayer.setHandleAudioBecomingNoisy(true);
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
        sharedSession = new MediaSession.Builder(this, player).build();
    }

    @Nullable
    @Override
    public MediaSession onGetSession(MediaSession.ControllerInfo controllerInfo) {
        return sharedSession;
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
