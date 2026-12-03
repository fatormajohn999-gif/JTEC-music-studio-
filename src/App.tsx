import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import { 
  Song, Playlist, AudioEffectsConfig, VisualizerMode, PerformanceMode, RepeatMode, AppSettings, 
  ArtworkPalette, CinematicScene, CloudSong, PlaybackSessionState 
} from './types/music';
import { StorageService } from './services/storage';
import { SupabaseService } from './services/supabase';
import { audioEngine } from './services/audioEngine';
import { MediaSessionManager, buildFallbackCover512Jpeg } from './services/mediaSession';
import { WidgetBridge } from './services/widgetBridge';
import { NotificationPermissionManager } from './services/notificationPermission';
import { extractPaletteFromImage } from './services/colorExtractor';
import { PersistentSettingsService } from './services/persistentSettings';
import { AppLogger } from './services/appLogger';

// UI Components
import { Header } from './components/Header';
import { Navbar, NavTab } from './components/Navbar';
import { MiniPlayer } from './components/MiniPlayer';
import { FullPlayer } from './components/FullPlayer';
import { AudioEffectsModal } from './components/AudioEffectsModal';
import { QueueDrawer } from './components/QueueDrawer';
import { ImportModal } from './components/ImportModal';
import { PlaylistModal } from './components/PlaylistModal';
import { SongDetailsModal } from './components/SongDetailsModal';
import { SongOptionsMenu } from './components/SongOptionsMenu';
import { StartupScreen } from './components/StartupScreen';
import { NativeUpdateBottomSheet } from './components/NativeUpdateBottomSheet';
import { 
  NativeUpdateService, 
  NativeUpdateInfo, 
  isCellularConnection,
  APK_DOWNLOAD_URL,
  resolveApkDownloadUrl,
  getFriendlyUpdateError,
  getInstalledBuildSync
} from './services/nativeUpdate';
import { 
  isNativeAndroid,
  clearSavedMinVersionState,
  sendAnonymousPing, 
  startStillHereHeartbeat,
  stopStillHereHeartbeat,
  handleAppBackground,
  handleAppForeground,
  checkMinimumVersion, 
  getSavedMinVersionStatusSync,
  MinVersionStatus 
} from './services/appConfig';
import { Network } from '@capacitor/network';
import { WhatsNewModal } from './components/WhatsNewModal';
import { CellularDataConfirmModal } from './components/CellularDataConfirmModal';
import { RequiredUpdateOverlay } from './components/RequiredUpdateOverlay';
import { repairExistingSongCovers } from './services/coverMigration';

// Screens
import { HomeScreen } from './screens/HomeScreen';
import { LibraryScreen } from './screens/LibraryScreen';
import { SearchScreen } from './screens/SearchScreen';
import { PlaylistsScreen } from './screens/PlaylistsScreen';
import { SettingsScreen, SettingsSubView } from './screens/SettingsScreen';
import { CloudScreen } from './screens/CloudScreen';
import { PartyBanner, PartyInviteBanner, usePartyPlayer } from './party';
import { Capacitor } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { usePWAUpdate } from './hooks/usePWAUpdate';
import { 
  initializeGlobalNavigation, 
  saveScrollPosition, 
  getSavedScrollPosition, 
  restoreScroll, 
  registerBackHandler 
} from './services/navigation';

export default function App() {
  // Navigation & Screen state
  const [currentTab, setCurrentTab] = useState<NavTab>(() => {
    try {
      const searchParams = new URLSearchParams(window.location.search);
      const tab = searchParams.get('tab');
      if (tab === 'library' || tab === 'cloud' || tab === 'playlists' || tab === 'search' || tab === 'home') {
        return tab as NavTab;
      }
    } catch {
      // ignore
    }
    return 'home';
  });
  const [isSettingsView, setIsSettingsView] = useState<boolean>(() => {
    try {
      const searchParams = new URLSearchParams(window.location.search);
      const partyCode = (searchParams.get('party') || searchParams.get('room') || '').trim();
      if (/^[a-zA-Z0-9]{6}$/.test(partyCode)) return true;
    } catch {
      // ignore
    }
    return false;
  });
  const [visitedTabs, setVisitedTabs] = useState<Set<NavTab>>(() => new Set([currentTab]));
  const [visitedSettings, setVisitedSettings] = useState<boolean>(isSettingsView);
  const [showStartup, setShowStartup] = useState(true);

  // Native Android Update Controller (only runs on native Android)
  const [nativeUpdateInfo, setNativeUpdateInfo] = useState<NativeUpdateInfo | null>(() => {
    if (!isNativeAndroid()) {
      NativeUpdateService.clearWebUpdateBlockingState();
      return null;
    }
    return NativeUpdateService.getCachedPendingUpdateSync();
  });
  const [isDownloadingNativeUpdate, setIsDownloadingNativeUpdate] = useState(false);
  const [nativeDownloadProgress, setNativeDownloadProgress] = useState(0);
  const [isNativeUpdateDownloaded, setIsNativeUpdateDownloaded] = useState(false);
  const [isInstallingNativeUpdate, setIsInstallingNativeUpdate] = useState(false);
  const [isInstallerOpened, setIsInstallerOpened] = useState(false);
  const [nativeDownloadError, setNativeDownloadError] = useState<string | null>(null);
  const [nativeDownloadReasonCode, setNativeDownloadReasonCode] = useState<string | null>(null);
  const [showCellularConfirm, setShowCellularConfirm] = useState(false);
  const [isOnline, setIsOnline] = useState(navigator.onLine);

  // Settings update sheet state (for manual checks from Settings when not on Home)
  const [isSettingsUpdateSheetOpen, setIsSettingsUpdateSheetOpen] = useState(false);

  // Minimum Version Block State (from app_config id = 1) - native Android ONLY
  // At app launch, if installed build < saved min_build, show screen immediately before any network call
  const [minVersionStatus, setMinVersionStatus] = useState<MinVersionStatus | null>(() => {
    if (!isNativeAndroid()) {
      clearSavedMinVersionState();
      return null;
    }
    return getSavedMinVersionStatusSync();
  });

  // Post-update "What's new" state
  const [whatsNewData, setWhatsNewData] = useState<{
    isOpen: boolean;
    versionName: string;
    bullets: string[];
  }>({
    isOpen: false,
    versionName: '',
    bullets: [],
  });

  // Track online status for required update overlay
  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Update check runner (native Android only; spaced at least 3 minutes apart, 2 min on failure)
  const runNativeUpdateCheck = useCallback(async (manual = false) => {
    if (!isNativeAndroid()) {
      return null;
    }
    try {
      const result = await NativeUpdateService.checkForUpdate(manual);
      if (result && result.hasUpdate) {
        setNativeUpdateInfo(result);
        return result;
      } else if (result && !result.hasUpdate) {
        setNativeUpdateInfo(null);
        return result;
      }
    } catch {
      // Stay silent on errors
    }
    return null;
  }, []);

  // Minimum version check runner (native Android only)
  // - At app launch (isForegroundCheck = false): check without waiting period
  // - Returning to foreground (isForegroundCheck = true): check at most once every 5 minutes
  const runMinVersionCheck = useCallback(async (isForegroundCheck = false) => {
    if (!isNativeAndroid()) {
      clearSavedMinVersionState();
      setMinVersionStatus(null);
      return;
    }
    try {
      const res = await checkMinimumVersion(isForegroundCheck);
      if (res && res.isBlocked) {
        setMinVersionStatus(res);
        runNativeUpdateCheck(false);
      } else if (res && !res.isBlocked) {
        setMinVersionStatus(null);
      }
    } catch {
      // If check fails or no internet, let app work normally
    }
  }, [runNativeUpdateCheck]);

  // Lifecycle update checks:
  // 1. At app launch: send anonymous ping (all platforms), and run native Android update/min-version checks (Android only)
  // 2. Check every 10 minutes while app is visible (native Android only; web SW self-update runs in usePWAUpdate)
  // 3. When phone reconnects to internet (@capacitor/network networkStatusChange & window online)
  // 4. When app returns to foreground (Capacitor appStateChange / document visibility)
  useEffect(() => {
    let isMounted = true;
    const isAndroidNative = isNativeAndroid();

    // Ensure any stale blocked state from older versions is cleared on Web immediately
    if (!isAndroidNative) {
      clearSavedMinVersionState();
      NativeUpdateService.clearWebUpdateBlockingState();
    }

    // 1. App Launch: Anonymous ping (open count) and initial checks, plus still-here heartbeat
    // Requirement 3: Ensure ping sends name on every cold start
    sendAnonymousPing(true);
    startStillHereHeartbeat();

    if (isAndroidNative) {
      runMinVersionCheck(false);
      runNativeUpdateCheck(false);

      // Check if app was just updated to a newer build
      NativeUpdateService.checkPostUpdate().then((post) => {
        if (isMounted && post && post.showWhatsNew) {
          setWhatsNewData({
            isOpen: true,
            versionName: post.versionName,
            bullets: post.notesBullets,
          });
        }
      });
    }

    // 2. Periodic check every 10 minutes while app is visible (native Android APK check)
    const periodicTimer = isAndroidNative
      ? setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
            runNativeUpdateCheck(false);
          }
        }, 10 * 60 * 1000)
      : null;

    // 3. Network reconnect check
    let capNetworkHandle: any = null;
    if (isAndroidNative) {
      Network.addListener('networkStatusChange', (status) => {
        if (status.connected) {
          runNativeUpdateCheck(false);
          runMinVersionCheck(false);
        }
      }).then((handle) => {
        capNetworkHandle = handle;
      }).catch(() => {});
    }

    const handleWindowOnline = () => {
      if (isAndroidNative) {
        runNativeUpdateCheck(false);
        runMinVersionCheck(false);
      }
    };
    window.addEventListener('online', handleWindowOnline);

    // 4. Foreground / background lifecycle listeners
    // - Foreground: ping if away >= 30 mins, else touch_install once, and resume 5-min heartbeat
    // - Background: stop heartbeat and save background timestamp
    let capAppHandle: any = null;
    if (Capacitor.isNativePlatform()) {
      CapApp.addListener('appStateChange', (state: { isActive: boolean }) => {
        if (state.isActive) {
          handleAppForeground();
          if (isAndroidNative) {
            runNativeUpdateCheck(false);
            runMinVersionCheck(true);
            MediaSessionManager.forceWidgetSync();
          }
        } else {
          handleAppBackground();
        }
      }).then((handle) => {
        capAppHandle = handle;
      }).catch(() => {});
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        handleAppForeground();
        if (isAndroidNative) {
          runNativeUpdateCheck(false);
          runMinVersionCheck(true);
        }
      } else if (document.visibilityState === 'hidden') {
        handleAppBackground();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const handleWindowFocus = () => {
      if (document.visibilityState === 'visible') {
        handleAppForeground();
        if (isAndroidNative) {
          runNativeUpdateCheck(false);
          runMinVersionCheck(true);
        }
      }
    };
    window.addEventListener('focus', handleWindowFocus);

    const handleWindowPageHide = () => {
      handleAppBackground();
    };
    window.addEventListener('pagehide', handleWindowPageHide);

    return () => {
      isMounted = false;
      stopStillHereHeartbeat();
      if (periodicTimer) clearInterval(periodicTimer);
      window.removeEventListener('online', handleWindowOnline);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleWindowFocus);
      window.removeEventListener('pagehide', handleWindowPageHide);
      if (capNetworkHandle) {
        capNetworkHandle.remove();
      }
      if (capAppHandle) {
        capAppHandle.remove();
      }
    };
  }, [runNativeUpdateCheck, runMinVersionCheck]);

  // Listen for manual update checks triggered from Settings (native Android only)
  useEffect(() => {
    if (!isNativeAndroid()) return;

    const handleManualUpdateEvent = async (e: Event) => {
      const customEvent = e as CustomEvent<{ updateInfo?: NativeUpdateInfo; versionName?: string }>;
      const result = customEvent.detail?.updateInfo ?? (await runNativeUpdateCheck(true));
      if (result && result.hasUpdate) {
        setNativeUpdateInfo(result);
        if (isSettingsView) {
          setIsSettingsUpdateSheetOpen(true);
        }
      }
    };

    window.addEventListener('jtec:show-native-update', handleManualUpdateEvent);
    return () => {
      window.removeEventListener('jtec:show-native-update', handleManualUpdateEvent);
    };
  }, [runNativeUpdateCheck, isSettingsView]);

  // Execute APK download and installation
  const executeApkDownload = useCallback(async (info: NativeUpdateInfo) => {
    setIsDownloadingNativeUpdate(true);
    setNativeDownloadProgress(0);
    setNativeDownloadError(null);
    setNativeDownloadReasonCode(null);
    setIsInstallerOpened(false);

    try {
      const apkUri = await NativeUpdateService.downloadApk({
        downloadUrl: info.downloadUrl,
        expectedSizeBytes: info.fileSizeBytes,
        onProgress: (pct) => {
          setNativeDownloadProgress(pct);
        },
      });

      setIsDownloadingNativeUpdate(false);
      setIsNativeUpdateDownloaded(true);
      setIsInstallingNativeUpdate(true);

      // Launch package installer immediately with real URI
      await NativeUpdateService.installDownloadedApk(apkUri);
      setIsInstallingNativeUpdate(false);
      setIsInstallerOpened(true);
    } catch (err: unknown) {
      console.error('[NativeUpdate] Technical details of download/install failure:', err);
      AppLogger.error(
        'Updater',
        'native_update_flow_failed',
        err instanceof Error ? err.message : 'Native APK download/install failed'
      );
      setIsDownloadingNativeUpdate(false);
      setIsInstallingNativeUpdate(false);
      setIsNativeUpdateDownloaded(false);
      setIsInstallerOpened(false);
      const friendly = getFriendlyUpdateError(err);
      setNativeDownloadError(friendly.message);
      setNativeDownloadReasonCode(friendly.reasonCode);
    }
  }, []);

  // Main trigger: handles both Home update card and RequiredUpdateOverlay
  const handleTriggerNativeUpdate = useCallback(
    async (customDownloadUrl?: string | unknown, skipCellularPrompt = false) => {
      let info = nativeUpdateInfo;
      const cleanCustomUrl =
        typeof customDownloadUrl === 'string' && customDownloadUrl.trim()
          ? customDownloadUrl.trim()
          : undefined;

      // Unified URL resolution: app_config.apk_url -> latest.json -> APK_DOWNLOAD_URL
      const targetUrl = resolveApkDownloadUrl(cleanCustomUrl || minVersionStatus?.apkUrl);

      if (!info) {
        info = {
          hasUpdate: true,
          versionName: minVersionStatus?.minBuild ? `Build ${minVersionStatus.minBuild}` : 'Latest',
          latestBuild: minVersionStatus?.minBuild || 999,
          currentBuild: getInstalledBuildSync(),
          currentVersionName: 'Current',
          downloadUrl: targetUrl,
          fileSizeBytes: 0,
          formattedSize: '',
          notesBullets: minVersionStatus?.notesBullets || [],
          isRequired: true,
          rawBody: '',
        };
      } else {
        info = {
          ...info,
          downloadUrl: targetUrl,
        };
      }

      // If running on web, open direct browser download
      if (!Capacitor.isNativePlatform()) {
        await NativeUpdateService.openBrowserDownload(targetUrl);
        return;
      }

      if (isNativeUpdateDownloaded && !nativeDownloadError) {
        // If already downloaded, launch installer directly
        try {
          setIsInstallingNativeUpdate(true);
          await NativeUpdateService.installDownloadedApk();
          setIsInstallingNativeUpdate(false);
          setIsInstallerOpened(true);
        } catch (err: unknown) {
          console.error('[NativeUpdate] Technical details of installer launch error:', err);
          setIsInstallingNativeUpdate(false);
          setIsNativeUpdateDownloaded(false);
          setIsInstallerOpened(false);
          const friendly = getFriendlyUpdateError(err);
          setNativeDownloadError(friendly.message);
          setNativeDownloadReasonCode(friendly.reasonCode);
        }
        return;
      }

      if (!skipCellularPrompt) {
        const isCellular = await isCellularConnection();
        if (isCellular) {
          setShowCellularConfirm(true);
          return;
        }
      }

      await executeApkDownload(info);
    },
    [nativeUpdateInfo, minVersionStatus, isNativeUpdateDownloaded, nativeDownloadError, executeApkDownload]
  );

  // Confirmed mobile data download
  const handleConfirmCellularDownload = useCallback(async () => {
    setShowCellularConfirm(false);
    if (nativeUpdateInfo) {
      await executeApkDownload(nativeUpdateInfo);
    }
  }, [nativeUpdateInfo, executeApkDownload]);

  // Acknowledge What's New dialog
  const handleAcknowledgeWhatsNew = useCallback(async () => {
    await NativeUpdateService.markWhatsNewAcknowledged();
    setWhatsNewData({ isOpen: false, versionName: '', bullets: [] });
  }, []);

  // Dismiss manual settings update sheet for later
  const handleDismissSettingsUpdateSheet = useCallback(() => {
    setIsSettingsUpdateSheetOpen(false);
    NativeUpdateService.dismissForLater();
  }, []);

  // Music & Library State
  const [songs, setSongs] = useState<Song[]>([]);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [recentlyPlayedIds, setRecentlyPlayedIds] = useState<string[]>([]);
  const [storageStats, setStorageStats] = useState({
    songCount: 0,
    estimatedBytes: 0,
    downloadCount: 0,
    downloadBytes: 0,
    isPersisted: false,
  });

  // Cloud State
  const [cloudSongs, setCloudSongs] = useState<CloudSong[]>([]);
  const mainContainerRef = useRef<HTMLElement | null>(null);


  // Playback & Queue State
  const [currentSong, setCurrentSong] = useState<Song | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);

  // PWA Automatic Updates Controller (pass isPlaying so auto-apply waits while music plays)
  const {
    updateAvailable,
    isUpdating: isPWAUpdating,
    updateApp: handleUpdateApp,
  } = usePWAUpdate({ isPlaying });
  const [queue, setQueue] = useState<Song[]>([]);
  const [repeatMode, setRepeatMode] = useState<RepeatMode>(() => {
    return PersistentSettingsService.getPlaybackSettingsSync().repeatMode;
  });
  const [isShuffle, setIsShuffle] = useState(() => {
    return PersistentSettingsService.getPlaybackSettingsSync().isShuffle;
  });

  // Dynamic Cinematic Artwork Palette
  const [currentPalette, setCurrentPalette] = useState<ArtworkPalette>({
    main: '#00f0ff',
    primary: '#00f0ff',
    secondary: '#a855f7',
    accent: '#ec4899',
    glow: 'rgba(0, 240, 255, 0.45)',
    darkBg: '#070b18',
    hasCover: false,
  });

  // Audio Effects State (persisted permanently)
  const [effects, setEffects] = useState<AudioEffectsConfig>(() => {
    return PersistentSettingsService.getAudioEffectsSync();
  });

  // App Settings & Performance (persisted permanently)
  const [settings, setSettings] = useState<AppSettings>(() => {
    const vis = PersistentSettingsService.getVisualizerSettingsSync();
    const play = PersistentSettingsService.getPlaybackSettingsSync();
    const dl = PersistentSettingsService.getDownloadSettingsSync();
    return {
      performanceMode: vis.performanceMode,
      visualizerMode: vis.visualizerMode,
      reactionStrength: vis.reactionStrength,
      autoplayNext: play.autoplayNext,
      rememberLastSong: true,
      neonGlow: true,
      reducedMotion: false,
      downloadOnWifiOnly: dl.downloadOnWifiOnly,
    };
  });

  // Modals
  const [isFullPlayerOpen, setIsFullPlayerOpen] = useState(false);
  const [isEffectsModalOpen, setIsEffectsModalOpen] = useState(false);
  const [isQueueOpen, setIsQueueOpen] = useState(false);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [isPlaylistModalOpen, setIsPlaylistModalOpen] = useState(false);
  const [songToAddPlaylist, setSongToAddPlaylist] = useState<Song | null>(null);
  const [detailsSong, setDetailsSong] = useState<Song | null>(null);
  const [optionsMenuSong, setOptionsMenuSong] = useState<Song | null>(null);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [settingsSubView, setSettingsSubView] = useState<SettingsSubView>(() => {
    try {
      const searchParams = new URLSearchParams(window.location.search);
      const partyCode = (searchParams.get('party') || searchParams.get('room') || '').trim();
      if (/^[a-zA-Z0-9]{6}$/.test(partyCode)) return 'party';
    } catch {
      // ignore
    }
    return 'main';
  });

  // JTEC Party state (playback uses isolated PartyAudioEngine and never overwrites normal currentSong)
  const { partyState } = usePartyPlayer();

  // Initialize Global Android and Web Back Navigation
  useEffect(() => {
    return initializeGlobalNavigation();
  }, []);

  // Settings & Tab Scroll Navigation
  const handleOpenSettings = useCallback(() => {
    setSettingsSubView('main');
    setVisitedSettings(true);
    if (mainContainerRef.current) {
      saveScrollPosition('tab:' + currentTab, mainContainerRef.current.scrollTop);
    }
    setIsSettingsView(true);
    const target = getSavedScrollPosition('settings:root');
    restoreScroll(mainContainerRef.current, target);
    AppLogger.info('Navigation', 'open_settings', 'Opened Settings screen');
  }, [currentTab]);

  const handleOpenPartyScreen = useCallback(() => {
    setSettingsSubView('party');
    setVisitedSettings(true);
    if (mainContainerRef.current) {
      saveScrollPosition('tab:' + currentTab, mainContainerRef.current.scrollTop);
    }
    setIsSettingsView(true);
    restoreScroll(mainContainerRef.current, 0);
    AppLogger.info('Navigation', 'open_party', 'Opened JTEC Party screen', undefined, 'jtec_party');
  }, [currentTab]);

  const handleBackFromSettings = useCallback(() => {
    if (mainContainerRef.current) {
      saveScrollPosition('settings:root', mainContainerRef.current.scrollTop);
    }
    setIsSettingsView(false);
    setSettingsSubView('main');
    const target = getSavedScrollPosition('tab:' + currentTab);
    restoreScroll(mainContainerRef.current, target);
  }, [currentTab]);

  const handleSelectTab = useCallback((targetTab: NavTab) => {
    setVisitedTabs((prev) => {
      if (prev.has(targetTab)) return prev;
      const next = new Set(prev);
      next.add(targetTab);
      return next;
    });
    if (targetTab === 'home' && isNativeAndroid()) {
      runNativeUpdateCheck(false);
    }

    if (isSettingsView) {
      if (mainContainerRef.current) {
        saveScrollPosition('settings:root', mainContainerRef.current.scrollTop);
      }
      setIsSettingsView(false);
      setSettingsSubView('main');
      if (targetTab === currentTab) {
        const target = getSavedScrollPosition('tab:' + targetTab);
        restoreScroll(mainContainerRef.current, target);
        return;
      }
    }

    if (targetTab === currentTab) {
      mainContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
      window.scrollTo({ top: 0, behavior: 'smooth' });
      saveScrollPosition('tab:' + currentTab, 0);
      return;
    }

    if (mainContainerRef.current) {
      saveScrollPosition('tab:' + currentTab, mainContainerRef.current.scrollTop);
    }
    setCurrentTab(targetTab);
    AppLogger.info('Navigation', 'select_tab', `Switched tab to ${targetTab}`, { tab: targetTab });
    const target = getSavedScrollPosition('tab:' + targetTab);
    restoreScroll(mainContainerRef.current, target);
  }, [currentTab, isSettingsView, runNativeUpdateCheck]);

  // Back handlers for top-level modals, sheets, settings, and tabs
  useEffect(() => {
    if (whatsNewData.isOpen) {
      return registerBackHandler('modal_whats_new', 110, () => {
        handleAcknowledgeWhatsNew();
        return true;
      });
    }
    if (showCellularConfirm) {
      return registerBackHandler('modal_cellular_confirm', 110, () => {
        setShowCellularConfirm(false);
        return true;
      });
    }
    if (isSettingsUpdateSheetOpen) {
      return registerBackHandler('modal_settings_update', 110, () => {
        handleDismissSettingsUpdateSheet();
        return true;
      });
    }
    if (optionsMenuSong !== null) {
      return registerBackHandler('menu_song_options', 100, () => {
        setOptionsMenuSong(null);
        return true;
      });
    }
    if (detailsSong !== null) {
      return registerBackHandler('modal_song_details', 100, () => {
        setDetailsSong(null);
        return true;
      });
    }
    if (isPlaylistModalOpen) {
      return registerBackHandler('modal_playlist', 100, () => {
        setIsPlaylistModalOpen(false);
        setSongToAddPlaylist(null);
        return true;
      });
    }
    if (isImportOpen) {
      return registerBackHandler('modal_import', 100, () => {
        setIsImportOpen(false);
        return true;
      });
    }
    if (isQueueOpen) {
      return registerBackHandler('drawer_queue', 90, () => {
        setIsQueueOpen(false);
        return true;
      });
    }
    if (isEffectsModalOpen) {
      return registerBackHandler('modal_effects', 90, () => {
        setIsEffectsModalOpen(false);
        return true;
      });
    }
    if (isFullPlayerOpen) {
      return registerBackHandler('modal_full_player', 80, () => {
        setIsFullPlayerOpen(false);
        return true;
      });
    }
    if (isSettingsView) {
      return registerBackHandler('view_settings', 20, () => {
        handleBackFromSettings();
        return true;
      });
    }
    if (currentTab !== 'home') {
      return registerBackHandler('tab_return_home', 10, () => {
        handleSelectTab('home');
        return true;
      });
    }
  }, [
    whatsNewData.isOpen,
    showCellularConfirm,
    isSettingsUpdateSheetOpen,
    optionsMenuSong,
    detailsSong,
    isPlaylistModalOpen,
    isImportOpen,
    isQueueOpen,
    isEffectsModalOpen,
    isFullPlayerOpen,
    isSettingsView,
    currentTab,
    handleAcknowledgeWhatsNew,
    handleDismissSettingsUpdateSheet,
    handleBackFromSettings,
    handleSelectTab
  ]);

  // References to keep callbacks fresh
  const currentSongRef = useRef(currentSong);
  currentSongRef.current = currentSong;
  const currentTimeRef = useRef(0);
  const queueRef = useRef(queue);
  queueRef.current = queue;
  const originalQueueRef = useRef<Song[]>([]);
  const songsRef = useRef(songs);
  songsRef.current = songs;
  const repeatModeRef = useRef(repeatMode);
  repeatModeRef.current = repeatMode;
  const isShuffleRef = useRef(isShuffle);
  isShuffleRef.current = isShuffle;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const effectsRef = useRef(effects);
  effectsRef.current = effects;
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const durationRef = useRef(0);
  const precacheTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const precacheTokenRef = useRef(0);
  const notifDeniedNoticeShownRef = useRef(false);
  const consecutiveErrorCountRef = useRef(0);
  const paletteCacheRef = useRef<Map<string, ArtworkPalette>>(new Map());
  const lastSavedSessionSigRef = useRef<string>('');
  const handleNextTrackRef = useRef<(isAutoAdvance?: boolean) => void>(() => {});
  const handleTogglePlayRef = useRef<() => Promise<void> | void>(() => {});
  const handleSeekRef = useRef<(seconds: number) => void>(() => {});
  const handleToggleFavoriteRef = useRef<(song: Song) => Promise<void> | void>(() => {});
  const playSongRef = useRef<(song: Song, contextQueue?: Song[], startPosition?: number) => Promise<void>>(async () => {});

  // Synchronize cloud songs with local state & IndexedDB cache
  const syncCloudWithLocalSongs = async (cloudList: CloudSong[]) => {
    setCloudSongs(cloudList);
    const localList = await StorageService.getAllSongs();
    const updatedSongs = [...localList];
    const toPersist: { song: Song }[] = [];

    for (const cs of cloudList) {
      const existing = updatedSongs.find(
        (s) => s.cloudId === cs.id || (cs.file_hash && s.fileHash === cs.file_hash) ||
               (s.title.trim().toLowerCase() === cs.title.trim().toLowerCase() && 
                s.artist.trim().toLowerCase() === cs.artist.trim().toLowerCase())
      );

      if (existing) {
        existing.isCloud = true;
        existing.cloudId = cs.id;
        existing.audioUrl = cs.audio_url;
        if (!existing.artworkUrl && cs.cover_url) {
          existing.artworkUrl = cs.cover_url;
        }
        toPersist.push({ song: existing });
      } else {
        const streamableSong: Song = {
          id: `cloud_${cs.id}`,
          title: cs.title,
          artist: cs.artist,
          album: cs.album,
          duration: cs.duration,
          genre: cs.genre,
          artworkUrl: cs.cover_url,
          format: (cs.file_name.split('.').pop() || 'mp3').toLowerCase(),
          size: cs.file_size,
          dateAdded: new Date(cs.created_at).getTime() || Date.now(),
          hasStoredBlob: false,
          cloudId: cs.id,
          isCloud: true,
          audioUrl: cs.audio_url,
          fileHash: cs.file_hash,
        };
        updatedSongs.push(streamableSong);
        toPersist.push({ song: streamableSong });
      }
    }

    if (toPersist.length > 0) {
      await StorageService.saveMultipleSongs(toPersist);
    }

    setSongs(updatedSongs);
    return updatedSongs;
  };

  // Initialize Library and Database
  useEffect(() => {
    async function initApp() {
      try {
        // Purge any legacy localStorage overrides once on start so every device uses build-time config only
        SupabaseService.purgeLegacyStorageOverrides();

        // Initialize persistent settings service and load saved preferences
        await PersistentSettingsService.initialize();
        const pEffects = await PersistentSettingsService.getAudioEffects();
        const pVis = await PersistentSettingsService.getVisualizerSettings();
        const pPlay = await PersistentSettingsService.getPlaybackSettings();
        const pDl = await PersistentSettingsService.getDownloadSettings();

        setEffects(pEffects);
        effectsRef.current = pEffects;
        audioEngine.applyEffects(pEffects);
        setRepeatMode(pPlay.repeatMode);
        setIsShuffle(pPlay.isShuffle);

        const storedSettings = await StorageService.getSettings();
        setSettings({
          ...storedSettings,
          visualizerMode: pVis.visualizerMode,
          performanceMode: pVis.performanceMode,
          reactionStrength: pVis.reactionStrength,
          autoplayNext: pPlay.autoplayNext,
          downloadOnWifiOnly: pDl.downloadOnWifiOnly,
        });

        let storedSongs = await StorageService.getAllSongs();
        let storedPlaylists = await StorageService.getAllPlaylists();
        const storedRecents = await StorageService.getRecentlyPlayed();

        // Purge any old demo/placeholder songs if present in database
        const hasDemoTracks = storedSongs.some(
          (s) => s.id.startsWith('demo-') || s.isDemo || s.artist === 'JTEC Sound Lab' || s.title?.includes('Neon Skyline')
        );
        if (hasDemoTracks) {
          for (const s of storedSongs) {
            if (s.id.startsWith('demo-') || s.isDemo || s.artist === 'JTEC Sound Lab' || s.title?.includes('Neon Skyline')) {
              await StorageService.deleteSong(s.id);
            }
          }
          storedSongs = await StorageService.getAllSongs();
        }

        // Clean any demo track IDs out of playlists
        let playlistsNeedUpdate = false;
        storedPlaylists = storedPlaylists.map((pl) => {
          const cleanIds = pl.songIds.filter((id) => !id.startsWith('demo-'));
          if (cleanIds.length !== pl.songIds.length) {
            playlistsNeedUpdate = true;
            return { ...pl, songIds: cleanIds };
          }
          return pl;
        });
        if (playlistsNeedUpdate) {
          for (const pl of storedPlaylists) {
            await StorageService.savePlaylist(pl);
          }
        }

        // Clean demo IDs from recently played
        const cleanRecents = storedRecents.filter((id) => !id.startsWith('demo-'));
        if (cleanRecents.length !== storedRecents.length) {
          await StorageService.saveRecentlyPlayed(cleanRecents);
        }

        // If no playlists exist yet, create default starter playlists (empty, ready for real user music)
        if (storedPlaylists.length === 0) {
          const starterPlaylists: Playlist[] = [
            {
              id: 'pl-favorites',
              name: 'Favorite Songs',
              description: 'Your starred and loved tracks',
              songIds: [],
              coverGradient: 'from-pink-500 to-rose-600',
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
            {
              id: 'pl-slow-reverb',
              name: 'Slow + Reverb Mix',
              description: 'Spaced out aesthetic vibing',
              songIds: [],
              coverGradient: 'from-purple-500 to-indigo-600',
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
            {
              id: 'pl-chill',
              name: 'Chill Beats',
              description: 'Relaxing sounds for night walks',
              songIds: [],
              coverGradient: 'from-cyan-500 to-blue-600',
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
          ];

          for (const pl of starterPlaylists) {
            await StorageService.savePlaylist(pl);
          }
          storedPlaylists = starterPlaylists;
        }

        // Only keep songs that have actual confirmed stored blobs in local storage
        const offlineOnly = storedSongs.filter((s) => s.hasStoredBlob);
        for (const s of storedSongs) {
          if (!s.hasStoredBlob) {
            await StorageService.deleteSong(s.id);
          }
        }
        storedSongs = offlineOnly;

        for (const s of storedSongs) {
          if (s.palette) {
            paletteCacheRef.current.set(s.id, s.palette);
          }
        }
        setSongs(storedSongs);
        setPlaylists(storedPlaylists);
        setRecentlyPlayedIds(storedRecents);
        originalQueueRef.current = storedSongs;
        setQueue(storedSongs);

        // Check saved playback session to restore exact song, position, queue, shuffle, repeat & theme
        const savedSession = await StorageService.getPlaybackSession();
        let targetSong: Song | null = null;
        let restoredPosition = 0;

        if (savedSession && savedSession.songId) {
          const match = storedSongs.find((s) => s.id === savedSession.songId);
          if (match) {
            targetSong = match;
            restoredPosition = Math.max(0, savedSession.position || 0);

            // Restore queue if valid
            if (savedSession.queueSongIds && savedSession.queueSongIds.length > 0) {
              const restoredQueue = savedSession.queueSongIds
                .map((id) => storedSongs.find((s) => s.id === id))
                .filter((s): s is Song => Boolean(s));
              if (restoredQueue.length > 0) {
                setQueue(restoredQueue);
              }
            }

            // Restore shuffle, repeat, and visualizer theme
            if (typeof savedSession.isShuffle === 'boolean') {
              setIsShuffle(savedSession.isShuffle);
            }
            if (savedSession.repeatMode) {
              setRepeatMode(savedSession.repeatMode);
            }
            if (savedSession.visualizerTheme) {
              const validThemes = ['auto', 'jt_night', 'dark_spectrum', 'cyber_city', 'fire_energy', 'rainy_night', 'deep_ocean', 'off'];
              const safeTheme = validThemes.includes(savedSession.visualizerTheme) ? savedSession.visualizerTheme : 'dark_spectrum';
              setSettings((prev) => ({ ...prev, visualizerMode: safeTheme }));
            }
          }
        }

        // Fallback to first song if no saved session or saved song no longer exists
        if (!targetSong && storedSongs.length > 0 && storedSettings.rememberLastSong) {
          targetSong = storedSongs[0];
          restoredPosition = 0;
        }

        if (targetSong) {
          setCurrentSong(targetSong);
          currentTimeRef.current = restoredPosition;
          durationRef.current = targetSong.duration || 0;
          audioEngine.currentTime = restoredPosition;
          audioEngine.duration = targetSong.duration || 0;
          MediaSessionManager.publishNowPlaying(targetSong, {
            playing: false,
            position: restoredPosition,
            duration: targetSong.duration || 0,
            playbackRate: pEffects.playbackRate || 1.0,
          });

          // Prepare audio engine at exact second, PAUSED (Do NOT auto-play unless launched from widget Play)
          let blob = await StorageService.getSongBlob(targetSong.id);
          if (!blob && targetSong.cloudId) {
            blob = await StorageService.getSongBlob(`cloud_${targetSong.cloudId}`);
            if (!blob) blob = await StorageService.getSongBlob(targetSong.cloudId);
          }

          if (audioEngine.isAndroidNative()) {
            const startupQueue =
              savedSession?.queueSongIds && savedSession.queueSongIds.length > 0
                ? savedSession.queueSongIds
                    .map((id) => storedSongs.find((s) => s.id === id))
                    .filter((s): s is Song => Boolean(s))
                : storedSongs;
            const effectiveQueue = startupQueue.length > 0 ? startupQueue : [targetSong];
            const resolvedUris: Record<string, string> = {};
            if (blob && blob.size > 0) {
              const cachedUri = await audioEngine.cacheLocalTrackForNative(targetSong.id, blob);
              if (cachedUri) {
                resolvedUris[targetSong.id] = cachedUri;
              }
            } else if (targetSong.audioUrl && !targetSong.audioUrl.startsWith('blob:')) {
              resolvedUris[targetSong.id] = targetSong.audioUrl;
            }
            const fallbackCover = await buildFallbackCover512Jpeg().catch(() => undefined);
            await audioEngine
              .syncNativeQueue(effectiveQueue, {
                activeSongId: targetSong.id,
                startPosition: restoredPosition,
                autoPlay: false,
                preservePlaying: false,
                repeatMode: savedSession?.repeatMode || pPlay.repeatMode,
                autoplayNext: pPlay.autoplayNext ?? true,
                fallbackArtworkDataUrl: fallbackCover,
                resolvedUris,
              })
              .catch((err) => console.warn('Native startup queue sync warning:', err));
          } else {
            if (blob && blob.size > 0) {
              await audioEngine.loadAudio(blob, restoredPosition);
            } else if (targetSong.audioUrl && !targetSong.audioUrl.startsWith('blob:')) {
              try {
                await audioEngine.loadAudio(targetSong.audioUrl, restoredPosition);
              } catch {
                // ignore
              }
            }
          }

          if (targetSong.artworkUrl) {
            if (targetSong.palette) {
              setCurrentPalette({ ...targetSong.palette, hasCover: true });
            } else {
              extractPaletteFromImage(targetSong.artworkUrl).then((pal) => {
                setCurrentPalette(pal);
                StorageService.updateSongPalette(targetSong!.id, pal);
              });
            }
          } else {
            setCurrentPalette({
              main: '#00f0ff',
              primary: '#00f0ff',
              secondary: '#a855f7',
              accent: '#ec4899',
              glow: 'rgba(0, 240, 255, 0.45)',
              darkBg: '#070b18',
              hasCover: false,
            });
          }

          const launchAction = await WidgetBridge.getLaunchAction();
          if (launchAction === 'playPause') {
            try {
              audioEngine.applyEffects(pEffects);
              if (audioEngine.hasSource()) {
                await audioEngine.play();
              } else {
                await playSong(targetSong, storedSongs, restoredPosition);
              }
            } catch {
              // ignore autoplay restrictions
            }
          }
        } else {
          MediaSessionManager.publishNowPlaying(null, { playing: false });
          MediaSessionManager.updatePlaybackState('none');
          await WidgetBridge.getLaunchAction();
        }

        StorageService.requestPersistentStorage();

        const stats = await StorageService.getStorageStats();
        setStorageStats(stats);

        // Background Cover Repair & Migration (non-blocking, runs after initial render)
        setTimeout(() => {
          repairExistingSongCovers((updatedSongs) => {
            setSongs(updatedSongs);
            setCurrentSong((curr) => {
              if (!curr) return null;
              const matched = updatedSongs.find((s) => s.id === curr.id);
              if (matched && matched.artworkUrl !== curr.artworkUrl) {
                if (matched.palette) {
                  setCurrentPalette({ ...matched.palette, hasCover: true });
                }
                MediaSessionManager.publishNowPlaying(matched);
                if (audioEngine.isAndroidNative()) {
                  audioEngine.updateNativeQueueItemMetadata(matched, !matched.artworkUrl).catch(() => {});
                }
                return matched;
              }
              return curr;
            });
            StorageService.getStorageStats().then(setStorageStats);
          });
        }, 1200);
        AppLogger.success('App', 'app_initialized', 'Library and player initialized', {
          songs: storedSongs.length,
          playlists: storedPlaylists.length,
        });
      } catch (err) {
        console.error('Initialization error:', err);
        AppLogger.error(
          'App',
          'app_init_error',
          err instanceof Error ? err.message : 'App initialization failed'
        );
      }
    }

    initApp();

    // Re-check and retry cloud covers when device comes online
    const handleOnline = () => {
      repairExistingSongCovers((updatedSongs) => {
        setSongs(updatedSongs);
        StorageService.getStorageStats().then(setStorageStats);
      });
    };
    window.addEventListener('online', handleOnline);

    return () => {
      window.removeEventListener('online', handleOnline);
    };
  }, []);

  // Always reset scroll to top when Settings screen is opened (Requirement 4)
  useEffect(() => {
    if (isSettingsView && mainContainerRef.current) {
      mainContainerRef.current.scrollTop = 0;
    }
  }, [isSettingsView]);

  // Listen for shared audio files from Service Worker Share Target or shortcut navigation
  useEffect(() => {
    const handlePopState = () => {
      try {
        const searchParams = new URLSearchParams(window.location.search);
        const tab = searchParams.get('tab');
        if (tab === 'library' || tab === 'cloud' || tab === 'playlists' || tab === 'search' || tab === 'home') {
          setCurrentTab(tab as NavTab);
        }
      } catch {
        // ignore
      }
    };

    window.addEventListener('popstate', handlePopState);

    const handleSWMessage = async (event: MessageEvent) => {
      if (event.data?.type === 'SHARED_SONGS_ADDED') {
        setCurrentTab('library');
        try {
          const freshSongs = await StorageService.getAllSongs();
          setSongs(freshSongs);
          const stats = await StorageService.getStorageStats();
          setStorageStats(stats);
        } catch (err) {
          console.warn('Failed to refresh songs following share event:', err);
        }
      }
    };

    if (!Capacitor.isNativePlatform() && 'serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', handleSWMessage);
    }

    return () => {
      window.removeEventListener('popstate', handlePopState);
      if (!Capacitor.isNativePlatform() && 'serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', handleSWMessage);
      }
    };
  }, []);

  const resolveLocalBlobForSong = useCallback(async (song: Song): Promise<Blob | null> => {
    let blob = await StorageService.getSongBlob(song.id);
    if (!blob && song.cloudId) {
      blob = await StorageService.getSongBlob(`cloud_${song.cloudId}`);
      if (!blob) {
        blob = await StorageService.getSongBlob(song.cloudId);
      }
    }
    if (!blob && song.fileHash) {
      const inMemoryMatch = songsRef.current.find((s) => s.hasStoredBlob && s.fileHash === song.fileHash);
      if (inMemoryMatch) {
        blob = await StorageService.getSongBlob(inMemoryMatch.id);
      } else {
        const allSongs = await StorageService.getAllSongs();
        const offlineMatch = allSongs.find((s) => s.hasStoredBlob && s.fileHash === song.fileHash);
        if (offlineMatch) {
          blob = await StorageService.getSongBlob(offlineMatch.id);
        }
      }
    }
    return blob && blob.size > 0 ? blob : null;
  }, []);

  const hydrateSongUriForNative = useCallback(
    async (song: Song): Promise<string | null> => {
      if (!audioEngine.isAndroidNative()) return null;
      const existingCached = await audioEngine.getCachedNativeUri(song.id);
      if (existingCached) return existingCached;

      const blob = await resolveLocalBlobForSong(song);
      if (blob) {
        return audioEngine.cacheLocalTrackForNative(song.id, blob);
      }
      if (song.audioUrl && !song.audioUrl.startsWith('blob:')) {
        return song.audioUrl;
      }
      return null;
    },
    [resolveLocalBlobForSong]
  );

  const checkNotificationPermissionOnPlay = useCallback(() => {
    NotificationPermissionManager.checkAndRequestOnFirstPlay()
      .then((status) => {
        if (status === 'granted') {
          if (audioEngine.isAndroidNative() && (audioEngine.isPlaying || audioEngine.hasSource())) {
            audioEngine.refreshNativeNotification();
          }
          return;
        }
        if (status === 'denied' && !notifDeniedNoticeShownRef.current) {
          notifDeniedNoticeShownRef.current = true;
          const msg = NotificationPermissionManager.getDeniedExplanationMessage();
          AppLogger.warning('Player', 'notification_permission_denied', msg);
          setGlobalError(msg);
          setTimeout(() => {
            setGlobalError((prev) => (prev === msg ? null : prev));
          }, 5000);
        }
      })
      .catch(() => {
        // ignore permission prompt cancellation
      });
  }, []);

  const precacheAdjacentNativeTracks = useCallback(
    (activeQueue: Song[], activeIndex: number) => {
      if (!audioEngine.isAndroidNative() || activeQueue.length <= 1 || activeIndex < 0) return;
      if (precacheTimerRef.current) {
        clearTimeout(precacheTimerRef.current);
        precacheTimerRef.current = null;
      }
      const token = ++precacheTokenRef.current;
      const len = activeQueue.length;
      const nextIdx = (activeIndex + 1) % len;
      if (nextIdx === activeIndex) return;
      const candidate = activeQueue[nextIdx];
      if (!candidate) return;

      precacheTimerRef.current = setTimeout(async () => {
        precacheTimerRef.current = null;
        if (token !== precacheTokenRef.current) return;
        try {
          const existingUri = await audioEngine.getCachedNativeUri(candidate.id);
          if (token !== precacheTokenRef.current) return;
          if (existingUri) {
            await audioEngine.updateNativeQueueItemUri(candidate.id, existingUri, false);
            await audioEngine.ensureNativeTrackArtworkSynced(candidate);
            return;
          }

          const blob = await resolveLocalBlobForSong(candidate);
          if (token !== precacheTokenRef.current) return;

          const MAX_PRECACHE_BLOB_BYTES = 40 * 1024 * 1024;
          let uri: string | null = null;
          if (blob) {
            if (blob.size > MAX_PRECACHE_BLOB_BYTES) {
              return;
            }
            uri = await audioEngine.cacheLocalTrackForNative(candidate.id, blob);
          } else if (candidate.audioUrl && !candidate.audioUrl.startsWith('blob:')) {
            uri = candidate.audioUrl;
          }

          if (uri && token === precacheTokenRef.current) {
            await audioEngine.updateNativeQueueItemUri(candidate.id, uri, false);
            await audioEngine.ensureNativeTrackArtworkSynced(candidate);
          }
        } catch (err) {
          console.warn('Adjacent native track pre-cache warning:', candidate.id, err);
        }
      }, 350);
    },
    [resolveLocalBlobForSong]
  );

  const syncQueueStructureToNative = useCallback(async (nextQueue: Song[]) => {
    if (!audioEngine.isUsingNativePlaylist() || nextQueue.length === 0) return;
    const cur = currentSongRef.current;
    if (!cur || !nextQueue.some((s) => s.id === cur.id)) return;
    try {
      const fallbackCover = await buildFallbackCover512Jpeg().catch(() => undefined);
      await audioEngine.syncNativeQueue(nextQueue, {
        activeSongId: cur.id,
        preservePlaying: true,
        repeatMode: repeatModeRef.current,
        autoplayNext: settingsRef.current.autoplayNext ?? true,
        fallbackArtworkDataUrl: fallbackCover,
      });
      const idx = nextQueue.findIndex((s) => s.id === cur.id);
      if (idx >= 0) {
        precacheAdjacentNativeTracks(nextQueue, idx);
      }
    } catch (err) {
      console.warn('Native queue structure sync warning:', err);
    }
  }, [precacheAdjacentNativeTracks]);

  // Keep native ExoPlayer repeatMode & autoplayNext synchronized
  useEffect(() => {
    if (audioEngine.isAndroidNative()) {
      audioEngine.updateNativePlaybackMode(repeatMode, settings.autoplayNext ?? true).catch((err) => {
        console.warn('Native playback mode update warning:', err);
      });
    }
  }, [repeatMode, settings.autoplayNext]);

  // Hook Audio Engine events
  useEffect(() => {
    const unsubTime = audioEngine.onTimeUpdate((curr, dur) => {
      currentTimeRef.current = curr;
      durationRef.current = dur;
      if (curr > 0.5) {
        consecutiveErrorCountRef.current = 0;
      }

      MediaSessionManager.updatePositionState(curr, dur, effectsRef.current.playbackRate);
    });

    const unsubPlayState = audioEngine.onPlayStateChange((playing) => {
      setIsPlaying(playing);
      MediaSessionManager.updatePlaybackState(playing);
    });

    const unsubEnded = audioEngine.onEnded(() => {
      if (!audioEngine.isUsingNativePlaylist()) {
        handleNextTrackRef.current(true);
      }
    });

    const unsubNativeTrackChange = audioEngine.onNativeTrackChange(({ songId, index, reason }) => {
      const q = queueRef.current.length > 0 ? queueRef.current : songsRef.current;
      const matched = q.find((s) => s.id === songId) || songsRef.current.find((s) => s.id === songId);
      if (!matched) return;

      const isSameSong = currentSongRef.current?.id === matched.id;
      if (isSameSong && (reason === 'playlist' || reason === 'resume' || reason === 'sync')) {
        return;
      }

      setCurrentSong(matched);
      currentSongRef.current = matched;
      const isLiveSync = reason === 'resume' || reason === 'sync';
      if (!isLiveSync) {
        currentTimeRef.current = 0;
        audioEngine.currentTime = 0;
      }
      const nextDur = matched.duration || 0;
      durationRef.current = nextDur;
      if (!isLiveSync) {
        audioEngine.duration = nextDur;
      }

      MediaSessionManager.publishNowPlaying(matched, {
        playing: audioEngine.isPlaying,
        position: isLiveSync ? currentTimeRef.current : 0,
        duration: nextDur,
        playbackRate: effectsRef.current.playbackRate || 1.0,
      });

      if (audioEngine.isAndroidNative()) {
        audioEngine.ensureNativeTrackArtworkSynced(matched).catch(() => {});
      }

      if (matched.artworkUrl) {
        const cachedPalette = matched.palette || paletteCacheRef.current.get(matched.id);
        if (cachedPalette) {
          setCurrentPalette({ ...cachedPalette, hasCover: true });
        } else {
          extractPaletteFromImage(matched.artworkUrl).then((pal) => {
            paletteCacheRef.current.set(matched.id, pal);
            matched.palette = pal;
            if (currentSongRef.current?.id === matched.id) {
              setCurrentPalette(pal);
            }
            StorageService.updateSongPalette(matched.id, pal);
          });
        }
      } else {
        setCurrentPalette({
          main: '#00f0ff',
          primary: '#00f0ff',
          secondary: '#a855f7',
          accent: '#ec4899',
          glow: 'rgba(0, 240, 255, 0.45)',
          darkBg: '#070b18',
          hasCover: false,
        });
      }

      StorageService.addRecentlyPlayed(matched.id)
        .then((updatedRecents) => setRecentlyPlayedIds(updatedRecents))
        .catch(() => {});

      const activeIdx = index >= 0 ? index : q.findIndex((s) => s.id === matched.id);
      if (activeIdx >= 0) {
        precacheAdjacentNativeTracks(q, activeIdx);
      }
    });

    const unsubNativeQueueEnded = audioEngine.onNativeQueueEnded(() => {
      setIsPlaying(false);
    });

    const unsubNativeSourceNeeded = audioEngine.onNativeSourceNeeded(async (songId, autoPlay) => {
      const q = queueRef.current.length > 0 ? queueRef.current : songsRef.current;
      const target = q.find((s) => s.id === songId) || songsRef.current.find((s) => s.id === songId);
      if (!target) return;
      const shouldAutoPlay = Boolean(autoPlay);
      try {
        const uri = await hydrateSongUriForNative(target);
        if (uri) {
          await audioEngine.updateNativeQueueItemUri(songId, uri, shouldAutoPlay);
          return;
        }
        if (shouldAutoPlay && currentSongRef.current?.id === songId) {
          setGlobalError(target.isCloud ? "Can't reach JTEC Cloud right now. Check your internet and try again." : "Audio file unavailable. Skipping to next song...");
          setTimeout(() => setGlobalError(null), 3000);
          if (q.length > 1 && repeatModeRef.current !== 'one') {
            setTimeout(() => {
              handleNextTrackRef.current(true);
            }, 600);
          } else {
            setIsPlaying(false);
          }
        }
      } catch (err) {
        console.warn('Native pending track source hydration failed:', songId, err);
        if (shouldAutoPlay && currentSongRef.current?.id === songId && q.length > 1 && repeatModeRef.current !== 'one') {
          setTimeout(() => {
            handleNextTrackRef.current(true);
          }, 600);
        }
      }
    });

    const unsubError = audioEngine.onError((errMsg) => {
      console.warn('audioEngine error listener:', errMsg);
      const q = queueRef.current.length > 0 ? queueRef.current : songsRef.current;
      consecutiveErrorCountRef.current += 1;
      setGlobalError(currentSongRef.current?.isCloud ? "Can't reach JTEC Cloud right now. Check your internet and try again." : "Audio error. Skipping to next song...");
      setTimeout(() => setGlobalError(null), 3000);

      if (q.length <= 1 || repeatModeRef.current === 'one' || consecutiveErrorCountRef.current >= q.length) {
        setIsPlaying(false);
        return;
      }
      setTimeout(() => {
        handleNextTrackRef.current(true);
      }, 600);
    });

    return () => {
      if (precacheTimerRef.current) {
        clearTimeout(precacheTimerRef.current);
        precacheTimerRef.current = null;
      }
      unsubTime();
      unsubPlayState();
      unsubEnded();
      unsubNativeTrackChange();
      unsubNativeQueueEnded();
      unsubNativeSourceNeeded();
      unsubError();
    };
  }, [hydrateSongUriForNative, precacheAdjacentNativeTracks]);

  // Save current playback session (song, position in seconds, queue order, shuffle, repeat, theme)
  const persistSessionNow = useCallback(() => {
    const cur = currentSongRef.current;
    if (!cur) return;
    const pos = Math.round(currentTimeRef.current || 0);
    const q = queueRef.current;
    let qHash = 2166136261;
    const queueSongIds: string[] = new Array(q.length);
    for (let i = 0; i < q.length; i++) {
      const id = q[i].id;
      queueSongIds[i] = id;
      for (let c = 0; c < id.length; c++) {
        qHash ^= id.charCodeAt(c);
        qHash = Math.imul(qHash, 16777619);
      }
    }
    const sig = `${cur.id}|${pos}|${q.length}|${qHash >>> 0}|${isShuffleRef.current}|${repeatModeRef.current}|${settingsRef.current.visualizerMode}`;
    if (sig === lastSavedSessionSigRef.current) {
      return;
    }
    lastSavedSessionSigRef.current = sig;
    const session: PlaybackSessionState = {
      songId: cur.id,
      position: pos,
      queueSongIds,
      isShuffle: isShuffleRef.current,
      repeatMode: repeatModeRef.current,
      visualizerTheme: settingsRef.current.visualizerMode,
      updatedAt: Date.now(),
    };
    StorageService.savePlaybackSession(session);
  }, []);

  // Periodic session saving while playing (every 3 seconds), and immediately on pause / visibilitychange / beforeunload
  useEffect(() => {
    let interval: NodeJS.Timeout | null = null;
    if (isPlaying) {
      interval = setInterval(() => {
        persistSessionNow();
      }, 3000);
    } else {
      // Save on pause immediately
      persistSessionNow();
    }

    const handleVisibilityOrUnload = () => {
      persistSessionNow();
    };

    document.addEventListener('visibilitychange', handleVisibilityOrUnload);
    window.addEventListener('beforeunload', handleVisibilityOrUnload);
    window.addEventListener('pagehide', handleVisibilityOrUnload);

    return () => {
      if (interval) clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibilityOrUnload);
      window.removeEventListener('beforeunload', handleVisibilityOrUnload);
      window.removeEventListener('pagehide', handleVisibilityOrUnload);
    };
  }, [isPlaying, persistSessionNow]);

  // Handle Song Ended Flow (Auto-Next strictly down the queue)
  const handleSongEnded = useCallback(() => {
    handleNextTrackRef.current(true);
  }, []);

  // Play a specific song with optional context queue and optional start position
  const playSong = async (song: Song, contextQueue?: Song[], startPosition?: number) => {
    try {
      setCurrentSong(song);
      currentSongRef.current = song;
      MediaSessionManager.publishNowPlaying(song, {
        position: startPosition || 0,
        duration: song.duration || 0,
        playbackRate: effectsRef.current.playbackRate || 1.0,
      });

      // Cover-based color extraction: check memory/song cache first, or extract once and save to IndexedDB
      if (song.artworkUrl) {
        const cachedPalette = song.palette || paletteCacheRef.current.get(song.id);
        if (cachedPalette) {
          setCurrentPalette({ ...cachedPalette, hasCover: true });
        } else {
          extractPaletteFromImage(song.artworkUrl).then((pal) => {
            paletteCacheRef.current.set(song.id, pal);
            song.palette = pal;
            if (currentSongRef.current?.id === song.id) {
              setCurrentPalette(pal);
            }
            StorageService.updateSongPalette(song.id, pal);
          });
        }
      } else {
        // No cover: visualizer effects use their own original default colors
        setCurrentPalette({
          main: '#00f0ff',
          primary: '#00f0ff',
          secondary: '#a855f7',
          accent: '#ec4899',
          glow: 'rgba(0, 240, 255, 0.45)',
          darkBg: '#070b18',
          hasCover: false,
        });
      }

      // Manage queue synchronously so both React state and native ExoPlayer playlist match exactly
      let resolvedQueue: Song[] = queueRef.current;
      if (contextQueue && contextQueue.length > 0) {
        originalQueueRef.current = contextQueue;
        if (isShuffleRef.current) {
          const others = contextQueue.filter((s) => s.id !== song.id);
          for (let i = others.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [others[i], others[j]] = [others[j], others[i]];
          }
          resolvedQueue = [song, ...others];
        } else {
          resolvedQueue = contextQueue;
        }
        setQueue(resolvedQueue);
        queueRef.current = resolvedQueue;
      } else {
        if (resolvedQueue.length <= 1 && songsRef.current.length > 1) {
          originalQueueRef.current = songsRef.current;
          if (isShuffleRef.current) {
            const others = songsRef.current.filter((s) => s.id !== song.id);
            for (let i = others.length - 1; i > 0; i--) {
              const j = Math.floor(Math.random() * (i + 1));
              [others[i], others[j]] = [others[j], others[i]];
            }
            resolvedQueue = [song, ...others];
          } else {
            resolvedQueue = songsRef.current;
          }
        } else if (!resolvedQueue.some((s) => s.id === song.id)) {
          resolvedQueue = [song, ...resolvedQueue];
          originalQueueRef.current = resolvedQueue;
        }
        setQueue(resolvedQueue);
        queueRef.current = resolvedQueue;
      }

      // Fetch blob from IndexedDB (or stream from cloud audioUrl)
      const blob = await resolveLocalBlobForSong(song);

      if (audioEngine.isAndroidNative()) {
        let activeNativeUri: string | null = null;
        if (blob) {
          activeNativeUri = await audioEngine.cacheLocalTrackForNative(song.id, blob);
        } else if (song.audioUrl && !song.audioUrl.startsWith('blob:')) {
          activeNativeUri = song.audioUrl;
        }

        if (!activeNativeUri) {
          console.warn('Audio data missing for track:', song.title);
          setGlobalError(song.isCloud ? "Can't reach JTEC Cloud right now. Check your internet and try again." : "Audio file unavailable. Skipping to next song...");
          setTimeout(() => setGlobalError(null), 3000);
          setTimeout(() => {
            handleNextTrackRef.current(true);
          }, 600);
          return;
        }

        const effectiveQueue = resolvedQueue.length > 0 ? resolvedQueue : [song];
        const activeIdx = Math.max(0, effectiveQueue.findIndex((s) => s.id === song.id));
        const fastSkipped = await audioEngine.skipToNativeQueueIndex(effectiveQueue, activeIdx, {
          startPosition: startPosition || 0,
          autoPlay: false,
          repeatMode: repeatModeRef.current,
          autoplayNext: settingsRef.current.autoplayNext ?? true,
          resolvedActiveUri: activeNativeUri,
        });

        if (!fastSkipped) {
          const fallbackCover = await buildFallbackCover512Jpeg().catch(() => undefined);
          await audioEngine.syncNativeQueue(effectiveQueue, {
            activeSongId: song.id,
            activeIndex: activeIdx,
            startPosition: startPosition || 0,
            autoPlay: false,
            preservePlaying: false,
            repeatMode: repeatModeRef.current,
            autoplayNext: settingsRef.current.autoplayNext ?? true,
            fallbackArtworkDataUrl: fallbackCover,
            resolvedUris: { [song.id]: activeNativeUri },
          });
        }

        audioEngine.applyEffects(effectsRef.current);
        await audioEngine.play();

        // Pre-cache adjacent local/cloud URIs in background without delaying start
        precacheAdjacentNativeTracks(effectiveQueue, activeIdx);
      } else {
        if (blob) {
          await audioEngine.loadAudio(blob, startPosition);
        } else if (song.audioUrl && !song.audioUrl.startsWith('blob:')) {
          try {
            await audioEngine.loadAudio(song.audioUrl, startPosition);
          } catch (streamErr) {
            console.warn('Direct audio stream failed, falling back to fetch blob:', streamErr);
            try {
              const resp = await fetch(song.audioUrl);
              if (resp.ok) {
                const fetchedBlob = await resp.blob();
                if (fetchedBlob.size > 0) {
                  await audioEngine.loadAudio(fetchedBlob, startPosition);
                } else {
                  throw new Error('Downloaded audio blob was empty');
                }
              } else {
                throw new Error(`Failed to stream audio (HTTP ${resp.status})`);
              }
            } catch (fetchErr) {
              console.warn('Audio fetch fallback error:', fetchErr);
              setGlobalError("Can't reach JTEC Cloud right now. Check your internet and try again.");
              setTimeout(() => setGlobalError(null), 3000);
              setTimeout(() => {
                handleNextTrackRef.current(true);
              }, 600);
              return;
            }
          }
        } else {
          console.warn('Audio data missing for track:', song.title);
          setGlobalError(song.isCloud ? "Can't reach JTEC Cloud right now. Check your internet and try again." : "Audio file unavailable. Skipping to next song...");
          setTimeout(() => setGlobalError(null), 3000);
          setTimeout(() => {
            handleNextTrackRef.current(true);
          }, 600);
          return;
        }

        // Re-apply effects before starting playback to guarantee speed & pitch from first millisecond
        audioEngine.applyEffects(effectsRef.current);
        await audioEngine.play();
      }

      checkNotificationPermissionOnPlay();

      // Record in Recently Played non-blocking
      StorageService.addRecentlyPlayed(song.id)
        .then((updatedRecents) => setRecentlyPlayedIds(updatedRecents))
        .catch(() => {});
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      console.warn('Failed to play song:', err);
      AppLogger.error('Player', 'song_playback_error', `Failed to play "${song.title}"`, {
        isCloud: Boolean(song.isCloud),
        error: err instanceof Error ? err.message : String(err),
      });
      setGlobalError(song.isCloud ? "Can't reach JTEC Cloud right now. Check your internet and try again." : "Audio file unavailable. Skipping to next song...");
      setTimeout(() => setGlobalError(null), 3000);
      setTimeout(() => {
        handleNextTrackRef.current(true);
      }, 600);
    }
  };

  // Toggle Play / Pause
  const handleTogglePlay = async () => {
    if (!currentSong && songs.length > 0) {
      playSong(songs[0]);
      return;
    }

    if (isPlaying) {
      audioEngine.pause();
    } else {
      if (!currentSong) return;

      try {
        if (!audioEngine.hasSource()) {
          await playSong(currentSong, undefined, currentTimeRef.current);
        } else {
          await audioEngine.play();
          checkNotificationPermissionOnPlay();
        }
      } catch (err) {
        console.warn('Direct resume notice, reloading song track:', err);
        try {
          await playSong(currentSong, undefined, currentTimeRef.current);
        } catch (fallbackErr) {
          console.warn('Play reload fallback error:', fallbackErr);
        }
      }
    }
  };

  // Next Track (advances strictly top-to-bottom through the active queue/list)
  const handleNextTrack = useCallback((isAutoAdvance = false) => {
    const cur = currentSongRef.current;
    const q = queueRef.current.length > 0 ? queueRef.current : songsRef.current;
    if (q.length === 0) return;

    if (isAutoAdvance) {
      if (repeatModeRef.current === 'one' && cur) {
        audioEngine.seek(0);
        audioEngine.play().catch((err) => console.warn('Repeat one playback error:', err));
        return;
      }
      const isAutoNextEnabled = settingsRef.current.autoplayNext ?? true;
      if (!isAutoNextEnabled) {
        setIsPlaying(false);
        return;
      }
    }

    if (isShuffleRef.current && q.length > 1) {
      const curIdx = cur ? q.findIndex((item) => item.id === cur.id) : -1;
      let rand = Math.floor(Math.random() * q.length);
      while (rand === curIdx && q.length > 1) {
        rand = Math.floor(Math.random() * q.length);
      }
      playSong(q[rand]);
      return;
    }

    if (!cur) {
      playSong(q[0]);
      return;
    }

    const curIdx = q.findIndex((item) => item.id === cur.id);
    if (!isAutoAdvance && audioEngine.isUsingNativePlaylist()) {
      const nextTarget = curIdx !== -1 && curIdx + 1 < q.length ? q[curIdx + 1] : q[0];
      audioEngine.nativeNext().catch(() => {
        playSong(nextTarget);
      });
      return;
    }

    if (curIdx !== -1 && curIdx + 1 < q.length) {
      // Next goes to the song below in order
      playSong(q[curIdx + 1]);
      return;
    }

    // At the last song in queue:
    if (isAutoAdvance) {
      if (repeatModeRef.current === 'all') {
        // Repeat all (default): loop back to top so playback never stops
        playSong(q[0]);
      } else {
        // Repeat off: stop after the last song
        audioEngine.pause();
        setIsPlaying(false);
      }
    } else {
      // Manual Next button: wrap around to first song
      playSong(q[0]);
    }
  }, []);

  // Previous Track (goes to the song above in top-to-bottom order)
  const handlePreviousTrack = useCallback(() => {
    if (currentTimeRef.current > 3) {
      audioEngine.seek(0);
      currentTimeRef.current = 0;
      audioEngine.currentTime = 0;
      MediaSessionManager.updatePositionState(
        0,
        durationRef.current || currentSongRef.current?.duration || 0,
        effectsRef.current.playbackRate,
        true
      );
      return;
    }

    const cur = currentSongRef.current;
    const q = queueRef.current.length > 0 ? queueRef.current : songsRef.current;
    if (q.length === 0) return;

    if (!cur) {
      playSong(q[0]);
      return;
    }

    const curIdx = q.findIndex((item) => item.id === cur.id);
    if (audioEngine.isUsingNativePlaylist()) {
      const prevTarget = curIdx > 0 ? q[curIdx - 1] : q[q.length - 1];
      audioEngine.nativePrevious().catch(() => {
        playSong(prevTarget);
      });
      return;
    }

    if (curIdx > 0) {
      // Previous goes to the song above
      playSong(q[curIdx - 1]);
      return;
    }

    // At the top song: wrap around to bottom
    playSong(q[q.length - 1]);
  }, []);

  useEffect(() => {
    handleNextTrackRef.current = handleNextTrack;
  }, [handleNextTrack]);

  // Toggle Shuffle with top-to-bottom restoration from current song
  const handleToggleShuffle = () => {
    setIsShuffle((prevShuffle) => {
      const nextShuffle = !prevShuffle;
      let updatedQueue = queueRef.current;
      if (nextShuffle) {
        // Turning shuffle ON: create randomized order with current track first
        const cur = currentSongRef.current;
        const base = queueRef.current.length > 0 ? [...queueRef.current] : [...songsRef.current];
        if (base.length > 1) {
          const others = cur ? base.filter((s) => s.id !== cur.id) : base;
          for (let i = others.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [others[i], others[j]] = [others[j], others[i]];
          }
          const shuffled = cur ? [cur, ...others] : others;
          setQueue(shuffled);
          queueRef.current = shuffled;
          updatedQueue = shuffled;
        }
      } else {
        // Turning shuffle OFF: go back to top-to-bottom from the current song
        const base = originalQueueRef.current.length > 0
          ? originalQueueRef.current
          : songsRef.current;
        if (base.length > 0) {
          setQueue(base);
          queueRef.current = base;
          updatedQueue = base;
        }
      }
      isShuffleRef.current = nextShuffle;
      persistSessionNow();
      PersistentSettingsService.savePlaybackSettings({ isShuffle: nextShuffle });
      syncQueueStructureToNative(updatedQueue);
      return nextShuffle;
    });
  };

  // Seek
  const handleSeek = (seconds: number) => {
    const curDur = durationRef.current;
    const targetSeconds = Math.max(0, curDur > 0 ? Math.min(curDur, seconds) : seconds);
    audioEngine.seek(targetSeconds);
    currentTimeRef.current = targetSeconds;
    audioEngine.currentTime = targetSeconds;
    MediaSessionManager.updatePositionState(targetSeconds, curDur, effectsRef.current.playbackRate, true);
    persistSessionNow();
  };

  handleTogglePlayRef.current = handleTogglePlay;
  handleSeekRef.current = handleSeek;

  // Register Media Session callbacks once on mount (callbacks read latest state via refs)
  useEffect(() => {
    MediaSessionManager.registerActionHandlers({
      onPlay: () => {
        if (!audioEngine.isPlaying) {
          handleTogglePlayRef.current();
        }
      },
      onPause: () => {
        audioEngine.pause();
      },
      onPrevious: () => handlePreviousTrack(),
      onNext: () => handleNextTrack(),
      onSeek: (seconds) => {
        handleSeekRef.current(seconds);
      },
      onSeekBackward: (offset = 10) => {
        handleSeekRef.current(Math.max(0, currentTimeRef.current - offset));
      },
      onSeekForward: (offset = 10) => {
        const maxDur = durationRef.current || audioEngine.duration || 0;
        const target = maxDur > 0 ? Math.min(maxDur, currentTimeRef.current + offset) : currentTimeRef.current + offset;
        handleSeekRef.current(target);
      },
      onStop: () => {
        audioEngine.pause();
        audioEngine.seek(0);
        currentTimeRef.current = 0;
        audioEngine.currentTime = 0;
        MediaSessionManager.updatePlaybackState('none');
      },
      onToggleFavorite: () => {
        if (currentSongRef.current) {
          handleToggleFavoriteRef.current(currentSongRef.current);
        }
      },
    });
  }, []);

  // Sync extra widget metadata (accent color, favorite state, queue bounds)
  useEffect(() => {
    const q = queue.length > 0 ? queue : songs;
    const curIdx = currentSong ? q.findIndex((s) => s.id === currentSong.id) : -1;
    const hasMultiple = q.length > 1;
    const hasPrev = Boolean(currentSong && (hasMultiple || curIdx > 0));
    const hasNext = Boolean(currentSong && (hasMultiple || (curIdx >= 0 && curIdx + 1 < q.length)));

    MediaSessionManager.updateWidgetContext({
      accentColor: currentPalette?.main || '#22D3EE',
      isFavorite: Boolean(currentSong?.isFavorite),
      hasPrev,
      hasNext,
    });
  }, [currentSong, currentPalette?.main, queue, songs]);

  // Effects handler
  const handleEffectsChange = (newEffects: AudioEffectsConfig) => {
    setEffects(newEffects);
    effectsRef.current = newEffects;
    audioEngine.applyEffects(newEffects);
    PersistentSettingsService.saveAudioEffects(newEffects);
    MediaSessionManager.updatePlaybackRate(newEffects.playbackRate);
  };

  // Favorite toggle
  const handleToggleFavorite = async (song: Song) => {
    const newFav = !song.isFavorite;
    await StorageService.toggleFavorite(song.id, newFav);

    setSongs((prev) =>
      prev.map((s) => (s.id === song.id ? { ...s, isFavorite: newFav } : s))
    );

    if (currentSong?.id === song.id) {
      setCurrentSong((prev) => prev ? { ...prev, isFavorite: newFav } : null);
    }

    // Also update "Favorite Songs" playlist
    const favPlaylist = playlists.find((p) => p.name === 'Favorite Songs');
    if (favPlaylist) {
      const updatedSongIds = newFav
        ? [...new Set([...favPlaylist.songIds, song.id])]
        : favPlaylist.songIds.filter((id) => id !== song.id);
      const updatedPl = { ...favPlaylist, songIds: updatedSongIds, updatedAt: Date.now() };
      await StorageService.savePlaylist(updatedPl);
      setPlaylists((prev) => prev.map((p) => (p.id === updatedPl.id ? updatedPl : p)));
    }
  };
  handleToggleFavoriteRef.current = handleToggleFavorite;

  // Cover management
  const handleUpdateSongCover = async (song: Song, artworkUrl: string) => {
    let newPalette: ArtworkPalette | undefined = undefined;
    if (artworkUrl) {
      newPalette = await extractPaletteFromImage(artworkUrl);
    }

    await StorageService.updateSongCover(song.id, artworkUrl, newPalette);

    const updatedSong: Song = { ...song, artworkUrl: artworkUrl || undefined, palette: newPalette };

    setSongs((prev) =>
      prev.map((s) => (s.id === song.id ? { ...s, artworkUrl: artworkUrl || undefined, palette: newPalette } : s))
    );
    setQueue((prev) =>
      prev.map((s) => (s.id === song.id ? { ...s, artworkUrl: artworkUrl || undefined, palette: newPalette } : s))
    );

    if (audioEngine.isAndroidNative()) {
      audioEngine.updateNativeQueueItemMetadata(updatedSong, !artworkUrl).catch(() => {});
    }

    if (currentSong?.id === song.id) {
      const updatedCurrent: Song = { ...currentSong, artworkUrl: artworkUrl || undefined, palette: newPalette };
      setCurrentSong(updatedCurrent);
      MediaSessionManager.publishNowPlaying(updatedCurrent);
      if (newPalette) {
        setCurrentPalette({ ...newPalette, hasCover: true });
      } else {
        setCurrentPalette({
          main: '#00f0ff',
          primary: '#00f0ff',
          secondary: '#a855f7',
          accent: '#ec4899',
          glow: 'rgba(0, 240, 255, 0.45)',
          darkBg: '#070b18',
          hasCover: false,
        });
      }
    }
  };

  const handleRemoveSongCover = async (song: Song) => {
    await handleUpdateSongCover(song, '');
  };

  // Queue actions
  const handlePlayNext = (song: Song) => {
    setQueue((prev) => {
      const filtered = prev.filter((s) => s.id !== song.id);
      const curIdx = currentSong ? filtered.findIndex((s) => s.id === currentSong.id) : -1;
      const nextQ =
        curIdx >= 0
          ? [...filtered.slice(0, curIdx + 1), song, ...filtered.slice(curIdx + 1)]
          : [song, ...filtered];
      queueRef.current = nextQ;
      syncQueueStructureToNative(nextQ);
      return nextQ;
    });
  };

  const handleAddToQueue = (song: Song) => {
    setQueue((prev) => {
      if (prev.some((s) => s.id === song.id)) return prev;
      const nextQ = [...prev, song];
      queueRef.current = nextQ;
      syncQueueStructureToNative(nextQ);
      return nextQ;
    });
  };

  const handleRemoveFromQueue = (index: number) => {
    setQueue((prev) => {
      const nextQ = prev.filter((_, i) => i !== index);
      queueRef.current = nextQ;
      syncQueueStructureToNative(nextQ);
      return nextQ;
    });
  };

  const handleMoveQueueItem = (fromIdx: number, toIdx: number) => {
    setQueue((prev) => {
      const next = [...prev];
      const [item] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, item);
      queueRef.current = next;
      syncQueueStructureToNative(next);
      return next;
    });
  };

  const handleClearQueue = () => {
    const nextQ = currentSong ? [currentSong] : [];
    setQueue(nextQ);
    queueRef.current = nextQ;
    syncQueueStructureToNative(nextQ);
  };

  // Play entire playlist
  const handlePlayPlaylist = (playlist: Playlist) => {
    const plSongs = playlist.songIds
      .map((id) => songs.find((s) => s.id === id))
      .filter((s): s is Song => Boolean(s));

    if (plSongs.length === 0) return;
    playSong(plSongs[0], plSongs);
  };

  // Create playlist
  const handleCreatePlaylist = async (name: string, description: string, coverGradient: string) => {
    const newPlaylist: Playlist = {
      id: `pl_${Date.now()}`,
      name,
      description,
      coverGradient,
      songIds: songToAddPlaylist ? [songToAddPlaylist.id] : [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await StorageService.savePlaylist(newPlaylist);
    setPlaylists((prev) => [newPlaylist, ...prev]);
    setSongToAddPlaylist(null);
  };

  // Add song to existing playlist
  const handleAddSongToPlaylist = async (playlistId: string, songId: string) => {
    const pl = playlists.find((p) => p.id === playlistId);
    if (!pl) return;
    const updatedIds = [...new Set([...pl.songIds, songId])];
    const updatedPl = { ...pl, songIds: updatedIds, updatedAt: Date.now() };
    await StorageService.savePlaylist(updatedPl);
    setPlaylists((prev) => prev.map((p) => (p.id === playlistId ? updatedPl : p)));
    setSongToAddPlaylist(null);
  };

  // Rename playlist
  const handleRenamePlaylist = async (playlistId: string, newName: string) => {
    const pl = playlists.find((p) => p.id === playlistId);
    if (!pl) return;
    const updated = { ...pl, name: newName, updatedAt: Date.now() };
    await StorageService.savePlaylist(updated);
    setPlaylists((prev) => prev.map((p) => (p.id === playlistId ? updated : p)));
  };

  // Delete playlist
  const handleDeletePlaylist = async (playlistId: string) => {
    await StorageService.deletePlaylist(playlistId);
    setPlaylists((prev) => prev.filter((p) => p.id !== playlistId));
  };

  // Remove song from playlist
  const handleRemoveSongFromPlaylist = async (playlistId: string, songId: string) => {
    const pl = playlists.find((p) => p.id === playlistId);
    if (!pl) return;
    const updated = { ...pl, songIds: pl.songIds.filter((id) => id !== songId), updatedAt: Date.now() };
    await StorageService.savePlaylist(updated);
    setPlaylists((prev) => prev.map((p) => (p.id === playlistId ? updated : p)));
  };

  // Reorder songs inside playlist
  const handleReorderPlaylistSongs = async (playlistId: string, fromIdx: number, toIdx: number) => {
    const pl = playlists.find((p) => p.id === playlistId);
    if (!pl) return;
    const nextIds = [...pl.songIds];
    const [moved] = nextIds.splice(fromIdx, 1);
    nextIds.splice(toIdx, 0, moved);
    const updated = { ...pl, songIds: nextIds, updatedAt: Date.now() };
    await StorageService.savePlaylist(updated);
    setPlaylists((prev) => prev.map((p) => (p.id === playlistId ? updated : p)));
  };

  // Remove song from library
  const handleRemoveSongFromLibrary = async (song: Song) => {
    await StorageService.deleteSong(song.id);
    setSongs((prev) => prev.filter((s) => s.id !== song.id));
    setQueue((prev) => prev.filter((s) => s.id !== song.id));
    if (currentSong?.id === song.id) {
      audioEngine.pause();
      setCurrentSong(null);
      MediaSessionManager.updateMetadata(null);
    }
    const stats = await StorageService.getStorageStats();
    setStorageStats(stats);
  };

  // Clear entire library
  const handleClearEntireLibrary = async () => {
    audioEngine.pause();
    await StorageService.clearEntireLibrary();
    setSongs([]);
    setPlaylists([]);
    setQueue([]);
    setCurrentSong(null);
    MediaSessionManager.updateMetadata(null);
    MediaSessionManager.updatePlaybackState('none');
    setRecentlyPlayedIds([]);
    setStorageStats({
      songCount: 0,
      estimatedBytes: 0,
      downloadCount: 0,
      downloadBytes: 0,
      isPersisted: false,
    });
  };

  // Cloud Handlers
  const handleRefreshCloud = async () => {
    const fetched = await SupabaseService.fetchCloudSongs();
    setCloudSongs(fetched);
  };

  const handlePlayCloudSong = async (cloudSong: CloudSong, contextQueue?: Song[]) => {
    // Check if an offline downloaded copy exists
    const match = songs.find(
      (s) => s.cloudId === cloudSong.id || (cloudSong.file_hash && s.fileHash === cloudSong.file_hash)
    );
    if (match && match.hasStoredBlob) {
      await playSong(match, contextQueue);
      return;
    }

    // Stream from public audio_url
    const streamedSong: Song = {
      id: `stream_${cloudSong.id}`,
      title: cloudSong.title,
      artist: cloudSong.artist,
      album: cloudSong.album,
      duration: cloudSong.duration,
      genre: cloudSong.genre,
      artworkUrl: cloudSong.cover_url,
      coverUrl: cloudSong.cover_url,
      format: (cloudSong.file_name.split('.').pop() || 'mp3').toLowerCase(),
      size: cloudSong.file_size,
      dateAdded: Date.now(),
      hasStoredBlob: false,
      cloudId: cloudSong.id,
      isCloud: true,
      audioUrl: cloudSong.audio_url,
      fileHash: cloudSong.file_hash,
    };

    await playSong(streamedSong, contextQueue);
  };

  const handleDownloadCloudSong = async (
    cloudSong: CloudSong,
    onProgress?: (percent: number) => void
  ) => {
    try {
      const { song, blob } = await SupabaseService.downloadForOffline(cloudSong, onProgress);
      await StorageService.saveSong(song, blob);

      setSongs((prev) => {
        const existingIdx = prev.findIndex(
          (s) => s.cloudId === cloudSong.id || (cloudSong.file_hash && s.fileHash === cloudSong.file_hash)
        );
        if (existingIdx >= 0) {
          const next = [...prev];
          next[existingIdx] = song;
          return next;
        }
        return [song, ...prev];
      });

      const stats = await StorageService.getStorageStats();
      setStorageStats(stats);
    } catch (err: unknown) {
      console.warn('Failed to download cloud song:', err);
      throw new Error("Can't reach JTEC Cloud right now. Check your internet and try again.");
    }
  };

  const handleSaveDownloadedSong = async (song: Song, blob: Blob) => {
    await StorageService.saveSong(song, blob);
    setSongs((prev) => {
      const existingIdx = prev.findIndex(
        (s) => s.id === song.id || (song.cloudId && s.cloudId === song.cloudId)
      );
      if (existingIdx >= 0) {
        const next = [...prev];
        next[existingIdx] = song;
        return next;
      }
      return [song, ...prev];
    });
    const stats = await StorageService.getStorageStats();
    setStorageStats(stats);
  };

  const handleRemoveOfflineSong = async (songId: string) => {
    await StorageService.removeOfflineBlobOnly(songId);
    setSongs((prev) =>
      prev.map((s) => (s.id === songId ? { ...s, hasStoredBlob: false } : s))
    );
    const stats = await StorageService.getStorageStats();
    setStorageStats(stats);
  };

  const handleDeleteDownloadedSong = async (songId: string) => {
    await StorageService.deleteSong(songId);
    setSongs((prev) => prev.filter((s) => s.id !== songId));
    setQueue((prev) => prev.filter((s) => s.id !== songId));
    setPlaylists((prev) =>
      prev.map((pl) => ({ ...pl, songIds: pl.songIds.filter((id) => id !== songId) }))
    );
    setRecentlyPlayedIds((prev) => prev.filter((id) => id !== songId));
    if (currentSong?.id === songId) {
      audioEngine.pause();
      setCurrentSong(null);
      MediaSessionManager.publishNowPlaying(null);
      MediaSessionManager.updatePlaybackState('none');
    }
    const stats = await StorageService.getStorageStats();
    setStorageStats(stats);
  };

  const handleDeleteMultipleDownloadedSongs = async (songIds: string[]) => {
    const idSet = new Set(songIds);
    await StorageService.deleteMultipleSongs(songIds);
    setSongs((prev) => prev.filter((s) => !idSet.has(s.id)));
    setQueue((prev) => prev.filter((s) => !idSet.has(s.id)));
    setPlaylists((prev) =>
      prev.map((pl) => ({ ...pl, songIds: pl.songIds.filter((id) => !idSet.has(id)) }))
    );
    setRecentlyPlayedIds((prev) => prev.filter((id) => !idSet.has(id)));
    if (currentSong && idSet.has(currentSong.id)) {
      audioEngine.pause();
      setCurrentSong(null);
      MediaSessionManager.publishNowPlaying(null);
      MediaSessionManager.updatePlaybackState('none');
    }
    const stats = await StorageService.getStorageStats();
    setStorageStats(stats);
  };

  const handleDeleteCloudSong = async (cloudSong: CloudSong, deleteOfflineCopy = false) => {
    try {
      await SupabaseService.deleteSongFromCloud(cloudSong);
      setCloudSongs((prev) => prev.filter((s) => s.id !== cloudSong.id));

      if (deleteOfflineCopy) {
        const match = songs.find(
          (s) => s.cloudId === cloudSong.id || (cloudSong.file_hash && s.fileHash === cloudSong.file_hash)
        );
        if (match) {
          await StorageService.deleteSong(match.id);
          setSongs((prev) => prev.filter((s) => s.id !== match.id));
          setQueue((prev) => prev.filter((s) => s.id !== match.id));
          if (currentSong?.id === match.id) {
            audioEngine.pause();
            setCurrentSong(null);
            MediaSessionManager.publishNowPlaying(null);
            MediaSessionManager.updatePlaybackState('none');
          }
        }
      }

      const stats = await StorageService.getStorageStats();
      setStorageStats(stats);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Could not delete song';
      setGlobalError(msg);
      setTimeout(() => setGlobalError(null), 5000);
    }
  };

  const handleClearOfflineDownloads = async () => {
    await StorageService.clearOfflineDownloadsOnly();
    const allSongs = await StorageService.getAllSongs();
    setSongs(allSongs);
    const stats = await StorageService.getStorageStats();
    setStorageStats(stats);
  };

  // Import completion callback
  const handleImportComplete = async (newSongs: Song[]) => {
    setSongs((prev) => [...newSongs, ...prev]);
    setQueue((prev) => [...newSongs, ...prev]);
    setIsImportOpen(false);

    if (!currentSong && newSongs.length > 0) {
      playSong(newSongs[0]);
    }

    const stats = await StorageService.getStorageStats();
    setStorageStats(stats);
  };

  // Update settings
  const handleUpdateSettings = async (newSettings: AppSettings) => {
    setSettings(newSettings);
    settingsRef.current = newSettings;
    await StorageService.saveSettings(newSettings);
    await PersistentSettingsService.saveVisualizerSettings({
      visualizerMode: newSettings.visualizerMode,
      performanceMode: newSettings.performanceMode,
      reactionStrength: newSettings.reactionStrength,
    });
    await PersistentSettingsService.savePlaybackSettings({
      autoplayNext: newSettings.autoplayNext,
    });
    if (typeof newSettings.downloadOnWifiOnly === 'boolean') {
      await PersistentSettingsService.saveDownloadSettings({
        downloadOnWifiOnly: newSettings.downloadOnWifiOnly,
      });
    }
  };

  // Reset sound and visual settings to defaults
  const handleResetSoundAndVisualSettings = async () => {
    const { effects: defEffects, visualizer: defVis } = await PersistentSettingsService.resetSoundAndVisualSettings();
    setEffects(defEffects);
    effectsRef.current = defEffects;
    audioEngine.applyEffects(defEffects);
    setSettings((prev) => ({
      ...prev,
      visualizerMode: defVis.visualizerMode,
      performanceMode: defVis.performanceMode,
      reactionStrength: defVis.reactionStrength,
    }));
  };

  playSongRef.current = playSong;

  // Derived memoized lists and stable UI callbacks (preserve React.memo boundaries)
  const offlineSongs = useMemo(() => songs.filter((s) => s.hasStoredBlob), [songs]);

  const recentlyPlayedSongs = useMemo(() => {
    const byId = new Map<string, Song>();
    for (const s of songs) {
      byId.set(s.id, s);
    }
    return recentlyPlayedIds
      .map((id) => byId.get(id))
      .filter((s): s is Song => Boolean(s));
  }, [recentlyPlayedIds, songs]);

  const handleOpenSearch = useCallback(() => handleSelectTab('search'), [handleSelectTab]);
  const handleOpenCloudTab = useCallback(() => handleSelectTab('cloud'), [handleSelectTab]);
  const handleLogoClick = useCallback(() => handleSelectTab('home'), [handleSelectTab]);
  const handleOpenPlaylistsTab = useCallback(() => handleSelectTab('playlists'), [handleSelectTab]);
  const handleOpenEffectsModal = useCallback(() => setIsEffectsModalOpen(true), []);
  const handleCloseEffectsModal = useCallback(() => setIsEffectsModalOpen(false), []);
  const handleOpenFullPlayer = useCallback(() => setIsFullPlayerOpen(true), []);
  const handleCloseFullPlayer = useCallback(() => setIsFullPlayerOpen(false), []);
  const handleOpenQueueDrawer = useCallback(() => setIsQueueOpen(true), []);
  const handleCloseQueueDrawer = useCallback(() => setIsQueueOpen(false), []);
  const handleOpenImportModal = useCallback(() => setIsImportOpen(true), []);
  const handleOpenCreatePlaylist = useCallback(() => {
    setSongToAddPlaylist(null);
    setIsPlaylistModalOpen(true);
  }, []);
  const handleOpenSongOptions = useCallback((song: Song) => setOptionsMenuSong(song), []);
  const handleOpenAddToPlaylist = useCallback((song: Song) => {
    setSongToAddPlaylist(song);
    setIsPlaylistModalOpen(true);
  }, []);
  const handlePlayFromList = useCallback((song: Song, contextQueue?: Song[]) => {
    playSongRef.current(song, contextQueue || songsRef.current);
  }, []);
  const handlePlayDirect = useCallback((song: Song, contextQueue?: Song[]) => {
    playSongRef.current(song, contextQueue);
  }, []);
  const handleSelectQueueSong = useCallback((song: Song) => {
    playSongRef.current(song);
  }, []);
  const handlePauseMainPlayer = useCallback(() => audioEngine.pause(), []);
  const handleTogglePlayStable = useCallback(() => handleTogglePlayRef.current(), []);
  const handleSeekStable = useCallback((seconds: number) => handleSeekRef.current(seconds), []);
  const handleToggleFavoriteStable = useCallback((song: Song) => handleToggleFavoriteRef.current(song), []);
  const handleCycleRepeat = useCallback(() => {
    setRepeatMode((prev) => {
      const next = prev === 'off' ? 'all' : prev === 'all' ? 'one' : 'off';
      repeatModeRef.current = next;
      persistSessionNow();
      PersistentSettingsService.savePlaybackSettings({ repeatMode: next });
      return next;
    });
  }, [persistSessionNow]);
  const handleToggleAutoplayNext = useCallback(() => {
    handleUpdateSettings({ ...settingsRef.current, autoplayNext: !settingsRef.current.autoplayNext });
  }, []);

  return (
    <div className="h-[100dvh] min-h-[100dvh] w-full overflow-hidden bg-[#060810] text-slate-100 flex flex-col font-sans relative selection:bg-cyan-500/30">
      {/* Toast Error Alert */}
      {globalError && (
        <div className="fixed top-16 left-4 right-4 z-50 max-w-md mx-auto p-3.5 rounded-2xl bg-rose-950/95 border border-rose-500/40 text-rose-200 text-xs shadow-2xl animate-in slide-in-from-top-4 flex items-center justify-between">
          <span>{globalError}</span>
          <button onClick={() => setGlobalError(null)} className="ml-2 font-bold text-rose-400">✕</button>
        </div>
      )}

      {/* Header */}
      <Header
        onOpenSearch={handleOpenSearch}
        onOpenSettings={handleOpenSettings}
        onOpenEffects={handleOpenEffectsModal}
        onOpenCloud={handleOpenCloudTab}
        onLogoClick={handleLogoClick}
        isSettingsView={isSettingsView}
        onBackFromSettings={handleBackFromSettings}
      />

      {/* JTEC Party Top Invite Banner */}
      <PartyInviteBanner onOpenPartyScreen={handleOpenPartyScreen} />

      {/* JTEC Party Persistent Room Banner */}
      <PartyBanner
        partyState={partyState}
        onOpenPartyScreen={handleOpenPartyScreen}
      />

      {/* Main Body Content Router (lazy-mounted on first visit, then preserved with display:none) */}
      <main ref={mainContainerRef} className="flex-1 w-full overflow-y-auto overflow-x-hidden min-h-0">
        {visitedSettings && (
          <div style={{ display: isSettingsView ? 'block' : 'none' }}>
            <SettingsScreen
              settings={settings}
              storageStats={storageStats}
              songs={songs}
              onDeleteSong={handleDeleteDownloadedSong}
              onDeleteMultipleSongs={handleDeleteMultipleDownloadedSongs}
              onUpdateSettings={handleUpdateSettings}
              onResetSoundAndVisual={handleResetSoundAndVisualSettings}
              onClearLibrary={handleClearEntireLibrary}
              onNavigateToCloud={handleOpenCloudTab}
              initialSubView={settingsSubView}
              onSubViewChange={setSettingsSubView}
              isActive={isSettingsView}
            />
          </div>
        )}

        {visitedTabs.has('home') && (
          <div style={{ display: (!isSettingsView && currentTab === 'home') ? 'block' : 'none' }}>
            <HomeScreen
              songs={songs}
              playlists={playlists}
              recentlyPlayed={recentlyPlayedSongs}
              currentSong={currentSong}
              isPlaying={isPlaying}
              onPlaySong={handlePlayFromList}
              onTogglePlay={handleTogglePlayStable}
              onOpenFullPlayer={handleOpenFullPlayer}
              onOpenImport={handleOpenImportModal}
              onOpenPlaylists={handleOpenPlaylistsTab}
              onSelectPlaylist={handlePlayPlaylist}
              onOpenSongOptions={handleOpenSongOptions}
              onToggleFavorite={handleToggleFavoriteStable}
              onOpenCloud={handleOpenCloudTab}
              onOpenParty={handleOpenPartyScreen}
              partyRoomCode={partyState.roomCode}
              partyMemberCount={partyState.members.length}
              nativeUpdateInfo={isNativeAndroid() ? nativeUpdateInfo : null}
              isDownloadingUpdate={isDownloadingNativeUpdate}
              updateDownloadProgress={nativeDownloadProgress}
              isUpdateDownloaded={isNativeUpdateDownloaded}
              updateDownloadError={nativeDownloadError}
              onTriggerUpdate={() => {
                handleTriggerNativeUpdate();
              }}
              onOpenBrowserDownload={() => {
                NativeUpdateService.openBrowserDownload();
              }}
              isPWAUpdateAvailable={!isNativeAndroid() && updateAvailable}
              isPWAUpdating={isPWAUpdating}
              onReloadPWA={handleUpdateApp}
            />
          </div>
        )}

        {visitedTabs.has('library') && (
          <div style={{ display: (!isSettingsView && currentTab === 'library') ? 'block' : 'none' }}>
            <LibraryScreen
              songs={songs}
              playlists={playlists}
              recentlyPlayed={recentlyPlayedSongs}
              currentSong={currentSong}
              isPlaying={isPlaying}
              onPlaySong={handlePlayFromList}
              onOpenSongOptions={handleOpenSongOptions}
              onToggleFavorite={handleToggleFavoriteStable}
              onOpenImport={handleOpenImportModal}
              onOpenCloud={handleOpenCloudTab}
              onOpenCreatePlaylist={handleOpenCreatePlaylist}
              onSelectPlaylist={handlePlayPlaylist}
              isActive={!isSettingsView && currentTab === 'library'}
            />
          </div>
        )}

        {visitedTabs.has('cloud') && (
          <div style={{ display: (!isSettingsView && currentTab === 'cloud') ? 'block' : 'none' }}>
            <CloudScreen
              offlineSongs={offlineSongs}
              currentSong={currentSong}
              isPlaying={isPlaying}
              onPlaySong={handlePlayDirect}
              onPlayCloudSong={handlePlayCloudSong}
              onDownloadSong={handleDownloadCloudSong}
              downloadOnWifiOnly={settings.downloadOnWifiOnly}
              onPauseMainPlayer={handlePauseMainPlayer}
              onSaveDownloadedSong={handleSaveDownloadedSong}
              isActive={!isSettingsView && currentTab === 'cloud'}
            />
          </div>
        )}

        {visitedTabs.has('playlists') && (
          <div style={{ display: (!isSettingsView && currentTab === 'playlists') ? 'block' : 'none' }}>
            <PlaylistsScreen
              playlists={playlists}
              songs={songs}
              currentSong={currentSong}
              isPlaying={isPlaying}
              onPlaySong={handlePlayDirect}
              onPlayPlaylist={handlePlayPlaylist}
              onOpenCreatePlaylist={handleOpenCreatePlaylist}
              onRenamePlaylist={handleRenamePlaylist}
              onDeletePlaylist={handleDeletePlaylist}
              onRemoveSongFromPlaylist={handleRemoveSongFromPlaylist}
              onReorderPlaylistSongs={handleReorderPlaylistSongs}
              onOpenSongOptions={handleOpenSongOptions}
            />
          </div>
        )}

        {visitedTabs.has('search') && (
          <div style={{ display: (!isSettingsView && currentTab === 'search') ? 'block' : 'none' }}>
            <SearchScreen
              songs={songs}
              playlists={playlists}
              currentSong={currentSong}
              isPlaying={isPlaying}
              onPlaySong={handlePlayFromList}
              onSelectPlaylist={handlePlayPlaylist}
              onOpenSongOptions={handleOpenSongOptions}
              onToggleFavorite={handleToggleFavoriteStable}
              isActive={!isSettingsView && currentTab === 'search'}
            />
          </div>
        )}
      </main>

      {/* Bottom dimming gradient backdrop so content smoothly fades behind mini-player & navbar */}
      <div className="fixed bottom-0 left-0 right-0 h-36 bg-gradient-to-t from-[#060810] via-[#060810]/80 to-transparent pointer-events-none z-20" />

      {/* Floating Mini Player (visible whenever a song exists) */}
      <MiniPlayer
        currentSong={currentSong}
        isPlaying={isPlaying}
        effects={effects}
        onTogglePlay={handleTogglePlayStable}
        onNext={handleNextTrack}
        onOpenFullPlayer={handleOpenFullPlayer}
        onOpenEffects={handleOpenEffectsModal}
      />

      {/* Bottom Navigation */}
      <Navbar
        currentTab={currentTab}
        onSelectTab={handleSelectTab}
      />

      {/* FULL PLAYER MODAL */}
      <FullPlayer
        isOpen={isFullPlayerOpen}
        onClose={handleCloseFullPlayer}
        currentSong={currentSong}
        isPlaying={isPlaying}
        effects={effects}
        neonGlow={settings.neonGlow}
        repeatMode={repeatMode}
        isShuffle={isShuffle}
        palette={currentPalette}
        onSeek={handleSeekStable}
        onTogglePlay={handleTogglePlayStable}
        onPrevious={handlePreviousTrack}
        onNext={handleNextTrack}
        onToggleFavorite={handleToggleFavoriteStable}
        onToggleShuffle={handleToggleShuffle}
        onCycleRepeat={handleCycleRepeat}
        onOpenEffects={handleOpenEffectsModal}
        onOpenQueue={handleOpenQueueDrawer}
        onOpenSongOptions={handleOpenSongOptions}
        onAddToPlaylist={handleOpenAddToPlaylist}
      />

      {/* SLOW + REVERB AUDIO EFFECTS MODAL */}
      <AudioEffectsModal
        isOpen={isEffectsModalOpen}
        onClose={handleCloseEffectsModal}
        effects={effects}
        onChange={handleEffectsChange}
      />

      {/* QUEUE DRAWER */}
      <QueueDrawer
        isOpen={isQueueOpen}
        onClose={handleCloseQueueDrawer}
        queue={queue}
        currentSong={currentSong}
        autoplayNext={settings.autoplayNext}
        onToggleAutoplayNext={handleToggleAutoplayNext}
        onSelectSong={handleSelectQueueSong}
        onRemoveFromQueue={handleRemoveFromQueue}
        onClearQueue={handleClearQueue}
        onMoveQueueItem={handleMoveQueueItem}
      />

      {/* IMPORT MUSIC MODAL */}
      <ImportModal
        isOpen={isImportOpen}
        onClose={() => setIsImportOpen(false)}
        onImportComplete={handleImportComplete}
      />

      {/* PLAYLIST MODAL */}
      <PlaylistModal
        isOpen={isPlaylistModalOpen}
        onClose={() => {
          setIsPlaylistModalOpen(false);
          setSongToAddPlaylist(null);
        }}
        playlists={playlists}
        songToAdd={songToAddPlaylist}
        onCreatePlaylist={handleCreatePlaylist}
        onAddSongToPlaylist={handleAddSongToPlaylist}
      />

      {/* SONG DETAILS MODAL */}
      <SongDetailsModal
        isOpen={Boolean(detailsSong)}
        onClose={() => setDetailsSong(null)}
        song={detailsSong}
      />

      {/* SONG OPTIONS MENU */}
      <SongOptionsMenu
        isOpen={Boolean(optionsMenuSong)}
        onClose={() => setOptionsMenuSong(null)}
        song={optionsMenuSong}
        onPlay={(song) => playSong(song)}
        onPlayNext={handlePlayNext}
        onAddToQueue={handleAddToQueue}
        onAddToPlaylist={(song) => {
          setSongToAddPlaylist(song);
          setIsPlaylistModalOpen(true);
        }}
        onToggleFavorite={handleToggleFavorite}
        onViewDetails={(song) => setDetailsSong(song)}
        onRemoveFromLibrary={handleRemoveSongFromLibrary}
        onUpdateCover={handleUpdateSongCover}
        onRemoveCover={handleRemoveSongCover}
      />

      {/* STARTUP / SPLASH SCREEN */}
      {showStartup && <StartupScreen onComplete={() => setShowStartup(false)} />}

      {/* WHAT'S NEW MODAL (POST-UPDATE - NATIVE ANDROID ONLY) */}
      {isNativeAndroid() && (
        <WhatsNewModal
          isOpen={whatsNewData.isOpen}
          versionName={whatsNewData.versionName}
          notesBullets={whatsNewData.bullets}
          onAcknowledge={handleAcknowledgeWhatsNew}
        />
      )}

      {/* CELLULAR DATA CONFIRMATION MODAL (NATIVE ANDROID ONLY) */}
      {isNativeAndroid() && (
        <CellularDataConfirmModal
          isOpen={showCellularConfirm}
          formattedSize={nativeUpdateInfo?.formattedSize || ''}
          onConfirm={handleConfirmCellularDownload}
          onCancel={() => setShowCellularConfirm(false)}
        />
      )}

      {/* FULL-SCREEN REQUIRED UPDATE OVERLAY (NATIVE ANDROID ONLY) */}
      {(() => {
        if (!isNativeAndroid()) return null;

        // Safety rule: the required-update screen must never trap the user.
        // If the installed build is already equal to or higher than the latest known build, it must never appear.
        const currentInstalledBuild = getInstalledBuildSync();
        const targetRequiredBuild = Math.max(
          minVersionStatus?.minBuild || 0,
          nativeUpdateInfo?.isRequired ? (nativeUpdateInfo.latestBuild || 0) : 0,
          NativeUpdateService.getCachedPendingUpdateSync()?.isRequired
            ? (NativeUpdateService.getCachedPendingUpdateSync()!.latestBuild || 0)
            : 0
        );

        const isRequiredUpdateActive =
          isOnline &&
          targetRequiredBuild > 0 &&
          currentInstalledBuild < targetRequiredBuild &&
          Boolean(minVersionStatus?.isBlocked || (nativeUpdateInfo?.hasUpdate && nativeUpdateInfo?.isRequired));

        if (!isRequiredUpdateActive) return null;

        const resolvedApkUrl = resolveApkDownloadUrl(
          minVersionStatus?.apkUrl || nativeUpdateInfo?.downloadUrl
        );

        // Requirement 4: A blocked phone shows the Update required screen for the LATEST version
        const latestDisplayVersion =
          nativeUpdateInfo?.versionName ||
          (() => {
            try {
              return localStorage.getItem('jtec_saved_release_version') || '';
            } catch {
              return '';
            }
          })() ||
          (nativeUpdateInfo?.latestBuild ? `Build ${nativeUpdateInfo.latestBuild}` : '') ||
          (minVersionStatus?.minBuild ? `Build ${minVersionStatus.minBuild}` : `Build ${targetRequiredBuild}`);

        return (
          <RequiredUpdateOverlay
            versionName={latestDisplayVersion}
            notesBullets={
              minVersionStatus?.notesBullets && minVersionStatus.notesBullets.length > 0
                ? minVersionStatus.notesBullets
                : (nativeUpdateInfo?.notesBullets || [])
            }
            formattedSize={nativeUpdateInfo?.formattedSize || ''}
            minBuild={targetRequiredBuild}
            isDownloading={isDownloadingNativeUpdate}
            downloadProgress={nativeDownloadProgress}
            isDownloaded={isNativeUpdateDownloaded}
            isInstalling={isInstallingNativeUpdate}
            isInstallerOpened={isInstallerOpened}
            downloadError={nativeDownloadError}
            reasonCode={nativeDownloadReasonCode}
            apkUrl={resolvedApkUrl}
            onUpdateNow={() => {
              handleTriggerNativeUpdate(resolvedApkUrl, true);
            }}
            onTryAgain={() => {
              setNativeDownloadError(null);
              setNativeDownloadReasonCode(null);
              handleTriggerNativeUpdate(resolvedApkUrl, true);
            }}
            onBrowserDownload={() => {
              NativeUpdateService.openBrowserDownload(resolvedApkUrl);
            }}
            customMessage={minVersionStatus?.message}
          />
        );
      })()}

      {/* NATIVE ANDROID UPDATE BOTTOM SHEET (For manual check from Settings) */}
      {isNativeAndroid() && (
        <NativeUpdateBottomSheet
          isOpen={isSettingsUpdateSheetOpen}
          versionName={nativeUpdateInfo?.versionName || ''}
          onUpdateNow={() => {
            setIsSettingsUpdateSheetOpen(false);
            handleTriggerNativeUpdate();
          }}
          onLater={handleDismissSettingsUpdateSheet}
        />
      )}
    </div>
  );
}
