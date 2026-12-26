import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { SupabaseClient } from '@supabase/supabase-js';
import {
  Sparkles,
  Image as ImageIcon,
  Wand2,
  CopyCheck,
  ShieldCheck,
  Disc3,
  Search,
  RefreshCw,
  Check,
  AlertCircle,
  CheckCircle2,
  Eye,
  EyeOff,
  Trash2,
  ExternalLink,
  Music,
  Lock,
  Radio,
  FileWarning,
  Globe,
  Play,
  RotateCcw,
  Clock,
  Cloud,
  Power,
  ChevronLeft,
  ChevronRight,
  Bell,
  X,
  CheckCheck,
  ThumbsUp,
  ThumbsDown,
  LayoutGrid,
  ListOrdered,
  Square,
} from 'lucide-react';
import {
  SupabaseService,
  CloudCategoryKey,
  CLOUD_CATEGORIES,
  sanitizeSecretText,
} from '../../services/supabase';
import { isManagedCatalogProject } from '../../services/musicAdminCore';
import {
  MusicAdminError,
  updateSongMetadataAdmin,
} from '../../services/musicAdminApi';
import {
  CloudflareConfigStatus,
  CloudflareConnectionTestResult,
  GeminiKeyStatus,
  GeminiConnectionTestResult,
  ArtworkQueueStatusResponse,
  ArtworkGalleryResponse,
  ArtworkNotification,
  ArtworkReviewStatus,
  ArtworkAnalysisSource,
  AiArtworkJob,
  AiMetadataSuggestion,
  CharacterResearchRecord,
  getCloudflareConfigStatus,
  saveCloudflareConfig,
  removeCloudflareConfig,
  testCloudflareConnection,
  getArtworkQueueStatus,
  getArtworkGallery,
  reviewArtworkJob,
  reuseExistingArtworkForSong,
  markArtworkNotificationsRead,
  setArtworkAutoEnabled,
  scanMissingCoversForQueue,
  processArtworkQueueBatch,
  retryFailedArtworkJobs,
  enqueueSongArtworkJob,
  researchArtworkCharacter,
  loadAllCatalogSongsPaginated,
  getGeminiKeyStatus,
  saveGeminiKey,
  removeGeminiKey,
  testGeminiConnection,
  suggestSongMetadataWithAi,
} from '../../services/aiMusicManagerApi';
import {
  scanCatalogDuplicates,
  auditCatalogQuality,
  DuplicateScanReport,
  QualityAuditReport,
  QualityIssueCategory,
} from '../../services/aiMusicDiagnostics';
import {
  hasValidRealCoverUrl,
  inspectSongCoverFields,
  NARUTO_CHARACTER_NAMES,
  parseArtworkJobMeta,
  resolveResearchDisplayLabel,
} from '../../services/artworkPipelineCore';
import {
  MusicBrainzCandidate,
  searchMusicBrainzRecordings,
} from '../../services/musicBrainz';
import { CloudSong } from '../../types/music';
import { ArtworkLibraryBrowser } from './ArtworkLibraryBrowser';

interface AiMusicManagerPanelProps {
  adminClient: SupabaseClient | null;
  onUnauthorized: () => void;
}

type AiManagerSubTab =
  | 'artwork_pipeline'
  | 'metadata_assistant'
  | 'duplicate_scanner'
  | 'quality_checker'
  | 'provider_settings';

type ArtworkViewTab = 'library' | 'gallery' | 'queue' | 'alerts';
type GalleryFilterType = 'all' | ArtworkReviewStatus;
type QualityFilterType = 'all_issues' | QualityIssueCategory | 'healthy';
type JobFilterType = 'all' | 'pending' | 'processing' | 'retry_wait' | 'completed' | 'failed';

export type CloudflareLifecycleState =
  | 'CHECKING'
  | 'SERVER_ERROR'
  | 'NOT_CONFIGURED'
  | 'SAVING'
  | 'SAVED'
  | 'TESTING'
  | 'CONNECTED'
  | 'CONNECTION_FAILED';

const DIAGNOSTICS_PAGE_SIZE = 20;
const QUEUE_PAGE_SIZE = 20;
const GALLERY_PAGE_SIZE = 16;
const PICKER_MAX_OPTIONS = 80;

const AI_MANAGER_CATALOGS: ReadonlyArray<{
  key: CloudCategoryKey;
  title: string;
  badge: string;
}> = [
  { key: 'jtec_main', title: 'JTEC MAIN', badge: 'Primary Catalog' },
  ...CLOUD_CATEGORIES.map((c) => ({ key: c.key, title: c.title, badge: c.badge })),
];

const AI_MANAGER_NAV_ITEMS: ReadonlyArray<{
  id: AiManagerSubTab;
  label: string;
  shortLabel: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'artwork_pipeline', label: 'Artwork Queue', shortLabel: 'Artwork', icon: ImageIcon },
  { id: 'metadata_assistant', label: 'Metadata & MusicBrainz', shortLabel: 'Metadata', icon: Wand2 },
  { id: 'duplicate_scanner', label: 'Duplicate Scanner', shortLabel: 'Dupes', icon: CopyCheck },
  { id: 'quality_checker', label: 'Quality Checker', shortLabel: 'Quality', icon: ShieldCheck },
  { id: 'provider_settings', label: 'AI Providers', shortLabel: 'AI', icon: Cloud },
];

export const AiMusicManagerPanel: React.FC<AiMusicManagerPanelProps> = ({
  adminClient,
  onUnauthorized,
}) => {
  const [subTab, setSubTab] = useState<AiManagerSubTab>('artwork_pipeline');
  const [activeCategory, setActiveCategory] = useState<CloudCategoryKey>('love_chill');

  const isMountedRef = useRef(true);
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;

  const catalogAbortRef = useRef<AbortController | null>(null);
  const auditAbortRef = useRef<AbortController | null>(null);
  const workerRunningRef = useRef(false);
  const stopDrainRef = useRef(false);

  // Catalog song state (strictly isolated per selected canonical category)
  const [songs, setSongs] = useState<CloudSong[]>([]);
  const [isLoadingSongs, setIsLoadingSongs] = useState(false);
  const [catalogLoadProgress, setCatalogLoadProgress] = useState<{ loaded: number; total: number | null } | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [selectedSongId, setSelectedSongId] = useState<string>('');
  const [songPickerSearch, setSongPickerSearch] = useState('');

  // Status banner messages
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);

  // Cloudflare Workers AI (primary artwork generator) state
  const [cfStatus, setCfStatus] = useState<CloudflareConfigStatus | null>(null);
  const [isLoadingCfStatus, setIsLoadingCfStatus] = useState(false);
  const [cfLoadError, setCfLoadError] = useState<string | null>(null);
  const [cfAccountInput, setCfAccountInput] = useState('');
  const [cfTokenInput, setCfTokenInput] = useState('');
  const [showCfToken, setShowCfToken] = useState(false);
  const [isSavingCf, setIsSavingCf] = useState(false);
  const [isTestingCf, setIsTestingCf] = useState(false);
  const [isRemovingCf, setIsRemovingCf] = useState(false);
  const [confirmRemoveCf, setConfirmRemoveCf] = useState(false);
  const [cfTestResult, setCfTestResult] = useState<CloudflareConnectionTestResult | null>(null);
  const [cfTestError, setCfTestError] = useState<string | null>(null);

  // Automatic Artwork Queue, Library, Gallery, Stats & Notifications state
  const [artworkView, setArtworkView] = useState<ArtworkViewTab>('library');
  const [queueStatus, setQueueStatus] = useState<ArtworkQueueStatusResponse | null>(null);
  const [isLoadingQueue, setIsLoadingQueue] = useState(false);
  const [isTogglingAuto, setIsTogglingAuto] = useState(false);
  const [isScanningCovers, setIsScanningCovers] = useState(false);
  const [isProcessingQueue, setIsProcessingQueue] = useState(false);
  const [isDrainingQueue, setIsDrainingQueue] = useState(false);
  const [drainProgress, setDrainProgress] = useState<{
    processed: number;
    completed: number;
    failed: number;
    retryWait: number;
    remaining: number;
  } | null>(null);
  const [isRetryingFailed, setIsRetryingFailed] = useState(false);
  const [jobFilter, setJobFilter] = useState<JobFilterType>('all');
  const [queuePage, setQueuePage] = useState(0);
  const [characterHint, setCharacterHint] = useState<string>('auto');
  const [isQueueingSingle, setIsQueueingSingle] = useState(false);
  const [queueingSongId, setQueueingSongId] = useState<string | null>(null);
  const [songJobStatusById, setSongJobStatusById] = useState<
    Record<
      string,
      {
        status: 'queued' | 'generating' | 'completed' | 'retry_wait' | 'failed';
        message: string;
        coverUrl?: string | null;
      }
    >
  >({});

  const [galleryData, setGalleryData] = useState<ArtworkGalleryResponse | null>(null);
  const [isLoadingGallery, setIsLoadingGallery] = useState(false);
  const [galleryFilter, setGalleryFilter] = useState<GalleryFilterType>('all');
  const [galleryPage, setGalleryPage] = useState(0);
  const [galleryPageSize, setGalleryPageSize] = useState<number>(GALLERY_PAGE_SIZE);

  const [notifications, setNotifications] = useState<ArtworkNotification[]>([]);
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const [liveToast, setLiveToast] = useState<ArtworkNotification | null>(null);
  const seenNotifIdsRef = useRef<Set<string>>(new Set());
  const notifsInitializedRef = useRef(false);
  const [isMarkingRead, setIsMarkingRead] = useState(false);

  const [previewJob, setPreviewJob] = useState<AiArtworkJob | null>(null);
  const [isReviewingJob, setIsReviewingJob] = useState(false);
  const [reviewNoteInput, setReviewNoteInput] = useState('');
  const [reuseTargetSongId, setReuseTargetSongId] = useState('');
  const [isReusingCover, setIsReusingCover] = useState(false);

  // Pre-queue Character Research Verification state
  const [researchingChar, setResearchingChar] = useState<string | null>(null);
  const [researchResultsByChar, setResearchResultsByChar] = useState<
    Record<string, { record: CharacterResearchRecord; visualDescription: string }>
  >({});
  const [researchErrorsByChar, setResearchErrorsByChar] = useState<Record<string, string>>({});
  const [selectedResearchChar, setSelectedResearchChar] = useState<string>('Naruto Uzumaki');

  // Optional Gemini Text Settings state
  const [geminiStatus, setGeminiStatus] = useState<GeminiKeyStatus | null>(null);
  const [isLoadingGeminiStatus, setIsLoadingGeminiStatus] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [showApiKeyInput, setShowApiKeyInput] = useState(false);
  const [isSavingKey, setIsSavingKey] = useState(false);
  const [isTestingKey, setIsTestingKey] = useState(false);
  const [isRemovingKey, setIsRemovingKey] = useState(false);
  const [confirmRemoveKey, setConfirmRemoveKey] = useState(false);
  const [testResult, setTestResult] = useState<GeminiConnectionTestResult | null>(null);

  // AI Metadata Assistant & MusicBrainz states
  const [isAnalyzingMetadata, setIsAnalyzingMetadata] = useState(false);
  const [aiSuggestion, setAiSuggestion] = useState<AiMetadataSuggestion | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editArtist, setEditArtist] = useState('');
  const [editGenre, setEditGenre] = useState('');
  const [editAlbum, setEditAlbum] = useState('');
  const [editMood, setEditMood] = useState('');
  const [isSavingMetadata, setIsSavingMetadata] = useState(false);

  // MusicBrainz states
  const [mbQueryTitle, setMbQueryTitle] = useState('');
  const [mbQueryArtist, setMbQueryArtist] = useState('');
  const [isSearchingMb, setIsSearchingMb] = useState(false);
  const [mbError, setMbError] = useState<string | null>(null);
  const [mbResults, setMbResults] = useState<MusicBrainzCandidate[]>([]);
  const [selectedMbMatch, setSelectedMbMatch] = useState<MusicBrainzCandidate | null>(null);

  // Duplicate Scanner & Quality Checker paginated states
  const [duplicateReport, setDuplicateReport] = useState<DuplicateScanReport | null>(null);
  const [duplicatePage, setDuplicatePage] = useState(0);
  const [checkLiveAudioUrls, setCheckLiveAudioUrls] = useState(false);
  const [isAuditingQuality, setIsAuditingQuality] = useState(false);
  const [qualityProgress, setQualityProgress] = useState<{ done: number; total: number } | null>(null);
  const [qualityReport, setQualityReport] = useState<QualityAuditReport | null>(null);
  const [qualityFilter, setQualityFilter] = useState<QualityFilterType>('all_issues');
  const [qualityPage, setQualityPage] = useState(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      stopDrainRef.current = true;
      catalogAbortRef.current?.abort();
      auditAbortRef.current?.abort();
    };
  }, []);

  const activeCategoryMeta = useMemo(
    () => AI_MANAGER_CATALOGS.find((c) => c.key === activeCategory) || AI_MANAGER_CATALOGS[0],
    [activeCategory]
  );

  const activeNavMeta = useMemo(
    () => AI_MANAGER_NAV_ITEMS.find((item) => item.id === subTab) || AI_MANAGER_NAV_ITEMS[0],
    [subTab]
  );

  const selectedSong = useMemo(
    () => songs.find((s) => s.id === selectedSongId) || songs[0] || null,
    [songs, selectedSongId]
  );

  const filteredPickerSongs = useMemo(() => {
    const q = songPickerSearch.trim().toLowerCase();
    return !q
      ? songs
      : songs.filter(
          (s) =>
            s.title.toLowerCase().includes(q) ||
            s.artist.toLowerCase().includes(q) ||
            (s.genre || '').toLowerCase().includes(q) ||
            (s.album || '').toLowerCase().includes(q) ||
            s.file_name.toLowerCase().includes(q)
        );
  }, [songs, songPickerSearch]);

  const pickerDisplaySongs = useMemo(
    () => filteredPickerSongs.slice(0, PICKER_MAX_OPTIONS),
    [filteredPickerSongs]
  );

  const missingCoversInSelectedCatalog = useMemo(
    () => songs.reduce((acc, s) => (inspectSongCoverFields(s).hasValidCover ? acc : acc + 1), 0),
    [songs]
  );

  const handleFailure = useCallback((err: unknown, fallback: string) => {
    if (!isMountedRef.current) return;
    if (err instanceof MusicAdminError && err.code === 'cancelled') return;
    if (err instanceof MusicAdminError && err.code === 'unauthorized') {
      onUnauthorizedRef.current();
    }
    setBannerError(sanitizeSecretText(err instanceof Error ? err.message : fallback));
  }, []);

  const refreshProviderStatuses = useCallback(async () => {
    setIsLoadingCfStatus(true);
    setIsLoadingGeminiStatus(true);
    setCfLoadError(null);
    try {
      const [cfRes, gemRes] = await Promise.allSettled([
        getCloudflareConfigStatus(adminClient),
        getGeminiKeyStatus(adminClient),
      ]);
      if (!isMountedRef.current) return;

      if (cfRes.status === 'fulfilled') {
        setCfStatus(cfRes.value);
        setCfLoadError(null);
        if (!cfRes.value.configured) {
          setCfTestResult(null);
        }
      } else {
        const err = cfRes.reason;
        if (err instanceof MusicAdminError && err.code === 'unauthorized') {
          onUnauthorizedRef.current();
        }
        setCfLoadError(
          sanitizeSecretText(
            err instanceof Error ? err.message : 'Unable to reach Cloudflare server configuration.'
          )
        );
      }

      if (gemRes.status === 'fulfilled') {
        setGeminiStatus(gemRes.value);
      }
    } finally {
      if (isMountedRef.current) {
        setIsLoadingCfStatus(false);
        setIsLoadingGeminiStatus(false);
      }
    }
  }, [adminClient]);

  const syncNotificationsFromPayload = useCallback(
    (
      nextList?: ArtworkNotification[],
      nextUnread?: number,
      emitLiveToast = false
    ) => {
      if (!Array.isArray(nextList)) return;
      setNotifications(nextList);
      const computedUnread =
        typeof nextUnread === 'number'
          ? nextUnread
          : nextList.reduce((acc, n) => (n.read ? acc : acc + 1), 0);
      setUnreadNotifications(computedUnread);

      if (!notifsInitializedRef.current) {
        notifsInitializedRef.current = true;
        for (const n of nextList) {
          seenNotifIdsRef.current.add(n.id);
        }
        return;
      }

      if (emitLiveToast) {
        const newestUnread = nextList.find((n) => !n.read && !seenNotifIdsRef.current.has(n.id));
        if (newestUnread) {
          setLiveToast(newestUnread);
        }
      }
      for (const n of nextList) {
        seenNotifIdsRef.current.add(n.id);
      }
    },
    []
  );

  const refreshQueueStatus = useCallback(
    async (silent = false, emitToast = false) => {
      if (!silent) setIsLoadingQueue(true);
      try {
        const res = await getArtworkQueueStatus(adminClient, {
          limit: QUEUE_PAGE_SIZE,
          offset: queuePage * QUEUE_PAGE_SIZE,
          statusFilter: jobFilter,
        });
        if (isMountedRef.current) {
          setQueueStatus(res);
          syncNotificationsFromPayload(res.notifications, res.unreadNotifications, emitToast);
        }
      } catch (err) {
        if (!silent) {
          handleFailure(err, 'Unable to load artwork job queue.');
        }
      } finally {
        if (isMountedRef.current && !silent) {
          setIsLoadingQueue(false);
        }
      }
    },
    [adminClient, handleFailure, jobFilter, queuePage, syncNotificationsFromPayload]
  );

  const refreshGallery = useCallback(
    async (silent = false, emitToast = false) => {
      if (!silent) setIsLoadingGallery(true);
      try {
        const res = await getArtworkGallery(adminClient, {
          limit: galleryPageSize,
          offset: galleryPage * galleryPageSize,
          reviewFilter: galleryFilter,
        });
        if (isMountedRef.current) {
          setGalleryData(res);
          syncNotificationsFromPayload(res.notifications, res.unreadNotifications, emitToast);
        }
      } catch (err) {
        if (!silent) {
          handleFailure(err, 'Unable to load generated artwork gallery.');
        }
      } finally {
        if (isMountedRef.current && !silent) {
          setIsLoadingGallery(false);
        }
      }
    },
    [adminClient, galleryFilter, galleryPage, galleryPageSize, handleFailure, syncNotificationsFromPayload]
  );

  const loadCatalogSongs = useCallback(async () => {
    if (!isManagedCatalogProject(activeCategory)) {
      setCatalogError(`Unsupported catalog "${String(activeCategory)}".`);
      return;
    }

    catalogAbortRef.current?.abort();
    const ctrl = new AbortController();
    catalogAbortRef.current = ctrl;

    setIsLoadingSongs(true);
    setCatalogLoadProgress({ loaded: 0, total: null });
    setCatalogError(null);
    setDuplicateReport(null);
    setQualityReport(null);
    setDuplicatePage(0);
    setQualityPage(0);

    try {
      const res = await loadAllCatalogSongsPaginated(adminClient, activeCategory, {
        pageSize: 200,
        signal: ctrl.signal,
        onProgress: (loaded, total) => {
          if (isMountedRef.current && !ctrl.signal.aborted) {
            setCatalogLoadProgress({ loaded, total });
          }
        },
      });
      if (!isMountedRef.current || ctrl.signal.aborted) return;
      setSongs(res.songs);
      if (res.songs.length > 0) {
        setSelectedSongId((prev) =>
          res.songs.some((s) => s.id === prev) ? prev : res.songs[0].id
        );
      } else {
        setSelectedSongId('');
      }
    } catch (err) {
      if (!isMountedRef.current || (err instanceof MusicAdminError && err.code === 'cancelled')) {
        return;
      }
      if (err instanceof MusicAdminError && err.code === 'unauthorized') {
        onUnauthorizedRef.current();
      }
      setSongs([]);
      setSelectedSongId('');
      setCatalogError(
        sanitizeSecretText(
          err instanceof Error
            ? err.message
            : `Failed to load ${activeCategoryMeta.title} catalog.`
        )
      );
    } finally {
      if (isMountedRef.current && !ctrl.signal.aborted) {
        setIsLoadingSongs(false);
        setCatalogLoadProgress(null);
      }
    }
  }, [adminClient, activeCategory, activeCategoryMeta.title]);

  const loadCatalogSongsRef = useRef(loadCatalogSongs);
  loadCatalogSongsRef.current = loadCatalogSongs;
  const refreshQueueStatusRef = useRef(refreshQueueStatus);
  refreshQueueStatusRef.current = refreshQueueStatus;
  const refreshGalleryRef = useRef(refreshGallery);
  refreshGalleryRef.current = refreshGallery;

  // Global provider statuses load independently of catalog selection or tab navigation
  useEffect(() => {
    void refreshProviderStatuses();
  }, [refreshProviderStatuses]);

  // Queue status loads on mount and when filter/page changes
  useEffect(() => {
    void refreshQueueStatus(false, false);
  }, [refreshQueueStatus]);

  // Artwork gallery & daily stats load on mount and when filter/page changes
  useEffect(() => {
    void refreshGallery(false, false);
  }, [refreshGallery]);

  // Catalog songs load strictly when adminClient or activeCategory changes (never on sub-tab switches)
  useEffect(() => {
    void loadCatalogSongs();
  }, [loadCatalogSongs]);

  // Synchronize editor state cleanly when selectedSong changes
  useEffect(() => {
    setAiSuggestion(null);
    setMbResults([]);
    setMbError(null);
    setSelectedMbMatch(null);

    if (selectedSong) {
      setEditTitle(selectedSong.title || '');
      setEditArtist(selectedSong.artist || '');
      setEditGenre(selectedSong.genre || '');
      setEditAlbum(selectedSong.album || 'Single');
      setEditMood(selectedSong.mood || '');
      setMbQueryTitle(selectedSong.title || '');
      setMbQueryArtist(selectedSong.artist || '');
    } else {
      setEditTitle('');
      setEditArtist('');
      setEditGenre('');
      setEditAlbum('');
      setEditMood('');
      setMbQueryTitle('');
      setMbQueryArtist('');
    }
  }, [selectedSong]);

  // Gentle low-memory background worker tick only when auto-generation is ON and ready jobs exist
  useEffect(() => {
    const autoOn = queueStatus?.autoEnabled ?? cfStatus?.autoEnabled ?? false;
    const cfReady = queueStatus?.cloudflareConfigured ?? cfStatus?.configured ?? false;
    const blockedUntil = queueStatus?.quota?.blockedUntil;
    const isQuotaBlocked = Boolean(blockedUntil && Date.parse(blockedUntil) > Date.now());
    const hasPendingWork =
      (queueStatus?.counts?.pending || 0) > 0 || (queueStatus?.counts?.retry_wait || 0) > 0;

    if (!autoOn || !cfReady || isQuotaBlocked || !hasPendingWork) return;

    const timer = setInterval(async () => {
      if (!isMountedRef.current || workerRunningRef.current || isDrainingQueue) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

      workerRunningRef.current = true;
      try {
        const res = await processArtworkQueueBatch(adminClient, { batchSize: 1 });
        if (isMountedRef.current && !res.busy) {
          await Promise.all([
            refreshQueueStatusRef.current(true, true),
            refreshGalleryRef.current(true, true),
          ]);
          if (res.completed > 0) {
            void loadCatalogSongsRef.current();
          }
        }
      } catch {
        // Silent background loop never crashes UI
      } finally {
        workerRunningRef.current = false;
      }
    }, 6500);

    return () => clearInterval(timer);
  }, [
    adminClient,
    cfStatus?.autoEnabled,
    cfStatus?.configured,
    queueStatus?.autoEnabled,
    queueStatus?.cloudflareConfigured,
    queueStatus?.counts?.pending,
    queueStatus?.counts?.retry_wait,
    queueStatus?.quota?.blockedUntil,
    isDrainingQueue,
  ]);

  // --- Handlers: Cloudflare Workers AI Config ---
  const handleSaveCloudflareConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setBannerError(null);
    setBannerSuccess(null);
    setCfTestError(null);
    setCfTestResult(null);
    setCfLoadError(null);
    setIsSavingCf(true);
    try {
      const updated = await saveCloudflareConfig(adminClient, cfAccountInput, cfTokenInput);
      if (!isMountedRef.current) return;
      setCfAccountInput('');
      setCfTokenInput('');
      setShowCfToken(false);
      setCfStatus(updated);
      setBannerSuccess(
        'Cloudflare Account ID and API Token saved and verified on the server (public.admin_server_secrets).'
      );
      await refreshQueueStatus(true);
    } catch (err) {
      handleFailure(err, 'Could not save Cloudflare Workers AI credentials.');
    } finally {
      if (isMountedRef.current) setIsSavingCf(false);
    }
  };

  const handleTestCloudflareConnection = async () => {
    setBannerError(null);
    setBannerSuccess(null);
    setCfTestError(null);
    setCfTestResult(null);
    setIsTestingCf(true);
    try {
      const res = await testCloudflareConnection(adminClient);
      if (!isMountedRef.current) return;
      setCfTestResult(res);
      setCfTestError(null);
      setBannerSuccess(`Cloudflare FLUX.1 schnell connected (${res.latencyMs} ms).`);
      await refreshProviderStatuses();
    } catch (err) {
      if (!isMountedRef.current) return;
      if (err instanceof MusicAdminError && err.code === 'unauthorized') {
        onUnauthorizedRef.current();
      }
      const msg = sanitizeSecretText(
        err instanceof Error ? err.message : 'Cloudflare Workers AI connection test failed.'
      );
      // Preserve saved credential state (`cfStatus`) while displaying exact failure reason
      setCfTestError(msg);
      setBannerError(msg);
    } finally {
      if (isMountedRef.current) setIsTestingCf(false);
    }
  };

  const handleRemoveCloudflareConfig = async () => {
    setBannerError(null);
    setBannerSuccess(null);
    setCfTestResult(null);
    setCfTestError(null);
    setCfLoadError(null);
    setIsRemovingCf(true);
    try {
      const updated = await removeCloudflareConfig(adminClient);
      if (!isMountedRef.current) return;
      setCfStatus(updated);
      setConfirmRemoveCf(false);
      setBannerSuccess('Stored Cloudflare Workers AI credentials removed from server.');
      await refreshQueueStatus(true);
    } catch (err) {
      handleFailure(err, 'Failed to remove Cloudflare credentials.');
    } finally {
      if (isMountedRef.current) setIsRemovingCf(false);
    }
  };

  // --- Handlers: Automatic Artwork Queue ---
  const handleToggleAutoGeneration = async () => {
    const nextValue = !(queueStatus?.autoEnabled ?? cfStatus?.autoEnabled ?? true);
    setBannerError(null);
    setBannerSuccess(null);
    setIsTogglingAuto(true);
    try {
      const res = await setArtworkAutoEnabled(adminClient, nextValue);
      setBannerSuccess(
        res.autoEnabled
          ? 'Automatic Cover Generation turned ON for new uploads and background queue.'
          : 'Automatic Cover Generation paused (OFF). Queued jobs remain safely saved.'
      );
      await refreshQueueStatus(true);
    } catch (err) {
      handleFailure(err, 'Could not update automatic artwork toggle.');
    } finally {
      if (isMountedRef.current) setIsTogglingAuto(false);
    }
  };

  const handleScanExistingSongs = async (scope: 'current' | 'all') => {
    setBannerError(null);
    setBannerSuccess(null);
    setIsScanningCovers(true);
    try {
      const res = await scanMissingCoversForQueue(
        adminClient,
        scope === 'all' ? 'all' : activeCategory
      );
      setBannerSuccess(
        res.totalQueued > 0
          ? `Found ${res.totalMissing} track(s) missing real artwork and queued ${res.totalQueued} new job(s).`
          : res.totalMissing > 0
          ? `${res.totalMissing} track(s) missing artwork are already in the background queue.`
          : 'All scanned songs already have valid cover artwork.'
      );
      setQueuePage(0);
      await refreshQueueStatus(true);
    } catch (err) {
      handleFailure(err, 'Failed to scan catalogs for missing covers.');
    } finally {
      if (isMountedRef.current) setIsScanningCovers(false);
    }
  };

  const handleProcessQueueBatch = async () => {
    if (workerRunningRef.current) {
      setBannerSuccess('Another artwork job is currently processing. Please wait a moment.');
      return;
    }
    setBannerError(null);
    setBannerSuccess(null);
    setIsProcessingQueue(true);
    workerRunningRef.current = true;
    try {
      const res = await processArtworkQueueBatch(adminClient, { batchSize: 1 });
      if (res.busy) {
        setBannerSuccess('Another artwork job is currently processing. Please wait a moment and try again.');
      } else if (res.throttled) {
        setBannerError(
          res.reason ||
            `Cloudflare quota pause active until ${res.blockedUntil ? new Date(res.blockedUntil).toLocaleString() : 'reset'}.`
        );
      } else if (res.processed === 0) {
        setBannerSuccess('No eligible artwork jobs waiting right now.');
      } else {
        const rem =
          typeof res.remainingPending === 'number' || typeof res.remainingDueRetryWait === 'number'
            ? (res.remainingPending || 0) + (res.remainingDueRetryWait || 0)
            : null;
        setBannerSuccess(
          `Processed ${res.processed} job: ${res.completed} completed, ${res.retryWait} waiting retry, ${res.failed} failed.${rem !== null ? ` Remaining: ${rem}.` : ''}`
        );
        if (res.completed > 0) {
          void loadCatalogSongs();
        }
      }
      await Promise.all([refreshQueueStatus(true, true), refreshGallery(true, true)]);
    } catch (err) {
      handleFailure(err, 'Queue run failed.');
    } finally {
      workerRunningRef.current = false;
      if (isMountedRef.current) setIsProcessingQueue(false);
    }
  };

  const RESEARCH_VERIFICATION_TARGETS = [
    'Naruto Uzumaki',
    'Itachi Uchiha',
    'Minato Namikaze',
    'Sakura Haruno',
  ] as const;

  const handleVerifyCharacterResearch = async (character: string, forceRefresh = false) => {
    setSelectedResearchChar(character);
    setResearchingChar(character);
    setResearchErrorsByChar((prev) => {
      const next = { ...prev };
      delete next[character];
      return next;
    });
    try {
      const res = await researchArtworkCharacter(adminClient, { character, forceRefresh });
      if (!isMountedRef.current) return;
      setResearchResultsByChar((prev) => ({
        ...prev,
        [character]: {
          record: res.research,
          visualDescription: res.visualDescription || res.research.visualSummary,
        },
      }));
    } catch (err) {
      if (!isMountedRef.current) return;
      const msg = sanitizeSecretText(err instanceof Error ? err.message : String(err));
      setResearchErrorsByChar((prev) => ({ ...prev, [character]: msg }));
    } finally {
      if (isMountedRef.current) setResearchingChar(null);
    }
  };

  const handleStopDrain = () => {
    stopDrainRef.current = true;
  };

  const handleDrainFullQueue = async () => {
    if (isDrainingQueue || workerRunningRef.current) {
      setBannerSuccess('Queue worker is already running.');
      return;
    }
    setBannerError(null);
    setBannerSuccess(null);
    stopDrainRef.current = false;
    setIsDrainingQueue(true);
    setIsProcessingQueue(true);
    workerRunningRef.current = true;

    const initialRemaining = (queueStatus?.counts?.pending || 0) + (queueStatus?.counts?.retry_wait || 0);
    let processedTotal = 0;
    let completedTotal = 0;
    let failedTotal = 0;
    let retryWaitTotal = 0;
    let remaining = initialRemaining;
    let consecutiveBusy = 0;

    setDrainProgress({ processed: 0, completed: 0, failed: 0, retryWait: 0, remaining });

    try {
      while (isMountedRef.current && !stopDrainRef.current) {
        const res = await processArtworkQueueBatch(adminClient, { batchSize: 1 });
        if (!isMountedRef.current) break;

        if (res.throttled) {
          setBannerError(
            res.reason ||
              `Cloudflare quota pause active until ${res.blockedUntil ? new Date(res.blockedUntil).toLocaleString() : 'reset'}. Remaining jobs are safely preserved in retry_wait.`
          );
          await Promise.all([refreshQueueStatus(true, true), refreshGallery(true, true)]);
          break;
        }

        if (res.busy) {
          consecutiveBusy += 1;
          if (consecutiveBusy >= 6) {
            setBannerSuccess('Another worker is actively processing the queue. Check back shortly for live progress.');
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 2000));
          continue;
        }
        consecutiveBusy = 0;

        processedTotal += res.processed || 0;
        completedTotal += res.completed || 0;
        failedTotal += res.failed || 0;
        retryWaitTotal += res.retryWait || 0;

        if (typeof res.remainingPending === 'number' || typeof res.remainingDueRetryWait === 'number') {
          remaining = (res.remainingPending || 0) + (res.remainingDueRetryWait || 0);
        } else {
          remaining = Math.max(0, remaining - (res.processed || 0));
        }

        setDrainProgress({
          processed: processedTotal,
          completed: completedTotal,
          failed: failedTotal,
          retryWait: retryWaitTotal,
          remaining,
        });

        await Promise.all([refreshQueueStatus(true, true), refreshGallery(true, true)]);
        if (res.completed > 0) {
          void loadCatalogSongs();
        }

        if (res.processed === 0 || res.hasMoreWork === false) {
          break;
        }

        // Brief pause keeps rate limits gentle and allows the UI to paint cleanly on mobile
        await new Promise((resolve) => setTimeout(resolve, 450));
      }

      if (isMountedRef.current) {
        if (stopDrainRef.current) {
          setBannerSuccess(
            `Stopped queue run after ${processedTotal} job(s): ${completedTotal} completed, ${retryWaitTotal} retry wait, ${failedTotal} failed. ${remaining} remaining.`
          );
        } else if (processedTotal > 0) {
          setBannerSuccess(
            `Queue run finished: ${processedTotal} processed (${completedTotal} completed, ${retryWaitTotal} retry wait, ${failedTotal} failed). ${remaining} remaining.`
          );
        } else {
          setBannerSuccess('No eligible artwork jobs waiting in the queue.');
        }
      }
    } catch (err) {
      handleFailure(err, 'Full queue run stopped due to an error. Remaining jobs stay safely queued.');
    } finally {
      workerRunningRef.current = false;
      if (isMountedRef.current) {
        setIsDrainingQueue(false);
        setIsProcessingQueue(false);
      }
    }
  };

  const handleRetryFailedJobs = async () => {
    setBannerError(null);
    setBannerSuccess(null);
    setIsRetryingFailed(true);
    try {
      const res = await retryFailedArtworkJobs(adminClient, { includeRetryWait: true });
      setBannerSuccess(`Reset ${res.resetCount} failed / waiting job(s) back to Pending.`);
      await refreshQueueStatus(true, false);
    } catch (err) {
      handleFailure(err, 'Could not retry failed artwork jobs.');
    } finally {
      if (isMountedRef.current) setIsRetryingFailed(false);
    }
  };

  const handleQueueOrRegenerateSong = async (
    song: CloudSong,
    options: {
      forceRegenerate?: boolean;
      characterHint?: string;
      analysisSource?: ArtworkAnalysisSource;
      analysisSummary?: string;
    } = {}
  ) => {
    const hasReal = inspectSongCoverFields(song).hasValidCover;
    const shouldForce = Boolean(options.forceRegenerate) || hasReal;

    const setSongFeedback = (
      status: 'queued' | 'generating' | 'completed' | 'retry_wait' | 'failed',
      message: string,
      coverUrl?: string | null
    ) => {
      if (!isMountedRef.current) return;
      setSongJobStatusById((prev) => ({
        ...prev,
        [song.id]: { status, message, coverUrl: coverUrl ?? null },
      }));
    };

    setBannerError(null);
    setBannerSuccess(null);
    setIsQueueingSingle(true);
    setQueueingSongId(song.id);
    setSongFeedback('generating', 'Queueing artwork job...');

    try {
      const enqueueRes = await enqueueSongArtworkJob(adminClient, {
        targetProject: activeCategory,
        songId: song.id,
        forceRegenerate: shouldForce,
        characterHint:
          (options.characterHint ?? characterHint) !== 'auto'
            ? options.characterHint ?? characterHint
            : undefined,
        analysisSource: options.analysisSource,
        analysisSummary: options.analysisSummary,
      });

      const jobId = enqueueRes.job?.id;
      await refreshQueueStatus(true, false);

      if (!enqueueRes.queued && !jobId) {
        const msg = enqueueRes.reason || 'Artwork job could not be queued.';
        setSongFeedback('queued', msg);
        setBannerError(msg);
        return;
      }

      if (workerRunningRef.current) {
        const queuedMsg = hasReal
          ? `Job queued for "${song.title}". Another cover is currently generating; existing cover stays untouched until approved.`
          : `Job queued for "${song.title}". Another cover is currently generating.`;
        setSongFeedback('queued', queuedMsg);
        setBannerSuccess(queuedMsg);
        return;
      }

      setSongFeedback('generating', 'Generating cover with Cloudflare FLUX.1 schnell...');
      workerRunningRef.current = true;
      let proc;
      try {
        proc = await processArtworkQueueBatch(adminClient, {
          batchSize: 1,
          targetProject: activeCategory,
          jobId,
          forceRunRetryWait: true,
        });
      } finally {
        workerRunningRef.current = false;
      }

      if (!isMountedRef.current) return;

      await Promise.all([refreshQueueStatus(true, true), refreshGallery(true, true)]);

      const lastJob = proc.lastJob || null;
      if (proc.busy) {
        const msg = 'Another artwork job is running right now. This track remains queued.';
        setSongFeedback('queued', msg);
        setBannerSuccess(msg);
      } else if (proc.throttled) {
        const msg = sanitizeSecretText(
          proc.reason ||
            `Cloudflare quota pause active until ${proc.blockedUntil ? new Date(proc.blockedUntil).toLocaleString() : 'reset'}.`
        );
        setSongFeedback('retry_wait', msg);
        setBannerError(msg);
      } else if (lastJob?.status === 'completed' && lastJob.generated_cover_url) {
        if (lastJob.staged_for_review || (hasReal && !lastJob.applied)) {
          const msg = `New cover generated and staged in Gallery for review. Existing cover for "${song.title}" stays untouched until approved.`;
          setSongFeedback('completed', msg, lastJob.generated_cover_url);
          setBannerSuccess(msg);
        } else if (lastJob.applied) {
          const msg = `Cover generated and applied to "${song.title}".`;
          setSongFeedback('completed', msg, lastJob.generated_cover_url);
          setBannerSuccess(msg);
          void loadCatalogSongs();
        } else {
          const msg = `Cover generated for "${song.title}" and saved to the artwork bucket.`;
          setSongFeedback('completed', msg, lastJob.generated_cover_url);
          setBannerSuccess(msg);
        }
      } else if (lastJob?.status === 'failed' || proc.failed > 0) {
        const msg = sanitizeSecretText(
          lastJob?.error_message || proc.lastError || `Cover generation failed for "${song.title}".`
        );
        setSongFeedback('failed', msg);
        setBannerError(msg);
      } else if (lastJob?.status === 'retry_wait' || proc.retryWait > 0) {
        const msg = sanitizeSecretText(
          lastJob?.error_message ||
            proc.lastError ||
            `Cover generation paused for retry on "${song.title}".`
        );
        setSongFeedback('retry_wait', msg);
        setBannerError(msg);
      } else {
        const msg = sanitizeSecretText(
          proc.reason ||
            proc.lastError ||
            `Job is queued for "${song.title}" — waiting for the next worker run.`
        );
        setSongFeedback('queued', msg);
        if (proc.lastError) {
          setBannerError(msg);
        } else {
          setBannerSuccess(msg);
        }
      }
    } catch (err) {
      const msg = sanitizeSecretText(
        err instanceof Error ? err.message : 'Failed to generate song artwork.'
      );
      setSongFeedback('failed', msg);
      handleFailure(err, msg);
    } finally {
      if (isMountedRef.current) {
        setIsQueueingSingle(false);
        setQueueingSongId(null);
      }
    }
  };

  const handleEnqueueSelectedSong = async () => {
    if (!selectedSong) return;
    await handleQueueOrRegenerateSong(selectedSong);
  };

  const handleOpenPreview = (job: AiArtworkJob) => {
    setPreviewJob(job);
    setReviewNoteInput(job.meta?.reviewNote || '');
    setReuseTargetSongId('');
  };

  const handleReuseExistingArtwork = async (job: AiArtworkJob) => {
    if (!reuseTargetSongId) return;
    setBannerError(null);
    setBannerSuccess(null);
    setIsReusingCover(true);
    try {
      const res = await reuseExistingArtworkForSong(adminClient, {
        sourceJobId: job.id,
        targetProject: job.target_project,
        songId: reuseTargetSongId,
        note: reviewNoteInput.trim() || undefined,
      });
      if (!isMountedRef.current) return;
      syncNotificationsFromPayload(res.notifications, res.unreadNotifications, false);
      const targetSong = songs.find((s) => s.id === reuseTargetSongId);
      setBannerSuccess(
        `Manually reused cover for "${targetSong?.title || reuseTargetSongId}" in ${job.target_project}.`
      );
      setReuseTargetSongId('');
      await Promise.all([refreshGallery(true, false), refreshQueueStatus(true, false)]);
      if (job.target_project === activeCategory || (job.target_project === 'love_chill' && activeCategory === 'love_chill')) {
        void loadCatalogSongs();
      }
    } catch (err) {
      handleFailure(err, 'Could not reuse existing cover for selected song.');
    } finally {
      if (isMountedRef.current) setIsReusingCover(false);
    }
  };

  const handleReviewArtwork = async (job: AiArtworkJob, decision: 'approve' | 'reject') => {
    setBannerError(null);
    setBannerSuccess(null);
    setIsReviewingJob(true);
    try {
      const res = await reviewArtworkJob(adminClient, {
        jobId: job.id,
        decision,
        note: reviewNoteInput.trim() || undefined,
      });
      if (!isMountedRef.current) return;
      setPreviewJob(res.job);
      syncNotificationsFromPayload(res.notifications, res.unreadNotifications, false);
      setBannerSuccess(
        decision === 'approve'
          ? `Approved & applied cover to "${job.song_title || 'track'}" in ${job.target_project}.`
          : `Rejected cover candidate for "${job.song_title || 'track'}". Existing song cover left untouched.`
      );
      await Promise.all([refreshGallery(true, false), refreshQueueStatus(true, false)]);
      if (decision === 'approve') {
        void loadCatalogSongs();
      }
    } catch (err) {
      handleFailure(err, `Failed to ${decision} artwork cover.`);
    } finally {
      if (isMountedRef.current) setIsReviewingJob(false);
    }
  };

  const handleRegenerateFromPreview = async (job: AiArtworkJob) => {
    setBannerError(null);
    setBannerSuccess(null);
    setIsReviewingJob(true);
    try {
      const res = await enqueueSongArtworkJob(adminClient, {
        targetProject: job.target_project,
        songId: job.song_id,
        forceRegenerate: true,
        characterHint: characterHint !== 'auto' ? characterHint : undefined,
      });
      if (!isMountedRef.current) return;
      if (res.queued) {
        setBannerSuccess(
          `Queued fresh cover regeneration for "${job.song_title || 'track'}". Current cover remains protected until you approve.`
        );
        setPreviewJob(null);
        setArtworkView('queue');
      } else {
        setBannerSuccess(res.reason || 'A regeneration job is already queued for this track.');
      }
      await refreshQueueStatus(true, false);
    } catch (err) {
      handleFailure(err, 'Failed to queue cover regeneration.');
    } finally {
      if (isMountedRef.current) setIsReviewingJob(false);
    }
  };

  const handleMarkNotificationRead = async (notificationId: string) => {
    try {
      const res = await markArtworkNotificationsRead(adminClient, { notificationId });
      if (isMountedRef.current) {
        syncNotificationsFromPayload(res.notifications, res.unreadNotifications, false);
      }
    } catch {
      // Non-blocking
    }
  };

  const handleMarkAllNotificationsRead = async () => {
    setIsMarkingRead(true);
    try {
      const res = await markArtworkNotificationsRead(adminClient, { markAll: true });
      if (isMountedRef.current) {
        syncNotificationsFromPayload(res.notifications, res.unreadNotifications, false);
      }
    } catch (err) {
      handleFailure(err, 'Could not mark notifications as read.');
    } finally {
      if (isMountedRef.current) setIsMarkingRead(false);
    }
  };

  const handleNotificationClick = (notif: ArtworkNotification) => {
    setLiveToast(null);
    if (!notif.read) {
      void handleMarkNotificationRead(notif.id);
    }
    setSubTab('artwork_pipeline');

    const match =
      galleryData?.items.find((j) => j.id === notif.jobId) ||
      queueStatus?.jobs.find((j) => j.id === notif.jobId) ||
      null;

    if (match && match.generated_cover_url) {
      handleOpenPreview(match);
      return;
    }
    if (notif.coverUrl && notif.jobId) {
      handleOpenPreview({
        id: notif.jobId,
        target_project: notif.targetProject || activeCategory,
        song_id: notif.songId || '',
        song_title: notif.songTitle || notif.title,
        song_artist: '',
        song_genre: '',
        file_name: null,
        status: 'completed',
        attempts: 1,
        max_attempts: 5,
        next_retry_at: null,
        error_message: null,
        generated_cover_path: null,
        generated_cover_url: notif.coverUrl,
        analyzed_genre: null,
        analyzed_mood: null,
        prompt_summary: notif.message,
        force_regenerate: false,
        created_at: notif.createdAt,
        started_at: null,
        updated_at: notif.createdAt,
        completed_at: notif.createdAt,
        meta: parseArtworkJobMeta(null, 'completed', true),
      });
      return;
    }
    setArtworkView('queue');
  };

  // --- Handlers: Optional Gemini Settings ---
  const handleSaveGeminiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setBannerError(null);
    setBannerSuccess(null);
    setTestResult(null);
    setIsSavingKey(true);
    try {
      const updated = await saveGeminiKey(adminClient, apiKeyInput);
      setApiKeyInput('');
      setShowApiKeyInput(false);
      setGeminiStatus(updated);
      setBannerSuccess('Gemini API key saved securely on the server for optional metadata enrichment.');
    } catch (err) {
      handleFailure(err, 'Could not save Gemini API key on server.');
    } finally {
      if (isMountedRef.current) setIsSavingKey(false);
    }
  };

  const handleTestGeminiConnection = async () => {
    setBannerError(null);
    setBannerSuccess(null);
    setTestResult(null);
    setIsTestingKey(true);
    try {
      const res = await testGeminiConnection(adminClient);
      setTestResult(res);
      setBannerSuccess(`Gemini API connected (${res.model}, ${res.latencyMs} ms).`);
      await refreshProviderStatuses();
    } catch (err) {
      handleFailure(err, 'Gemini API connection test failed.');
    } finally {
      if (isMountedRef.current) setIsTestingKey(false);
    }
  };

  const handleRemoveGeminiKey = async () => {
    setBannerError(null);
    setBannerSuccess(null);
    setTestResult(null);
    setIsRemovingKey(true);
    try {
      const updated = await removeGeminiKey(adminClient);
      setGeminiStatus(updated);
      setConfirmRemoveKey(false);
      setBannerSuccess('Stored server Gemini API key removed.');
    } catch (err) {
      handleFailure(err, 'Failed to remove Gemini API key.');
    } finally {
      if (isMountedRef.current) setIsRemovingKey(false);
    }
  };

  // --- Handlers: MusicBrainz & Gemini Text Metadata Assistant ---
  const handleMusicBrainzSearch = async () => {
    if (!selectedSong) return;
    setMbError(null);
    setIsSearchingMb(true);
    try {
      const matches = await searchMusicBrainzRecordings({
        title: mbQueryTitle.trim() || selectedSong.title,
        artist: mbQueryArtist.trim() || selectedSong.artist,
        album: selectedSong.album,
        fileName: selectedSong.file_name,
        durationSeconds: selectedSong.duration,
        limit: 6,
      });
      if (!isMountedRef.current) return;
      setMbResults(matches);
      if (matches.length === 0) {
        setMbError('No matching MusicBrainz recordings found for this query.');
      }
    } catch (err) {
      if (isMountedRef.current) {
        setMbError(err instanceof Error ? err.message : 'MusicBrainz lookup failed.');
      }
    } finally {
      if (isMountedRef.current) setIsSearchingMb(false);
    }
  };

  const handleApplyMusicBrainzCandidate = (candidate: MusicBrainzCandidate) => {
    setSelectedMbMatch(candidate);
    setEditTitle(candidate.title || editTitle);
    setEditArtist(candidate.artist || editArtist);
    setEditAlbum(candidate.album || editAlbum || 'Single');
    if (candidate.suggestedGenre) {
      setEditGenre(candidate.suggestedGenre);
    }
    setBannerSuccess(`Loaded MusicBrainz match "${candidate.title}" into the editor for review.`);
  };

  const handleAnalyzeWithAi = async () => {
    if (!selectedSong) return;
    setBannerError(null);
    setBannerSuccess(null);
    setIsAnalyzingMetadata(true);
    try {
      const { suggestion } = await suggestSongMetadataWithAi(adminClient, {
        catalog: activeCategory,
        song: selectedSong,
        musicBrainzMatch: selectedMbMatch,
      });
      if (!isMountedRef.current) return;
      setAiSuggestion(suggestion);
      setEditTitle(suggestion.title);
      setEditArtist(suggestion.artist);
      setEditGenre(suggestion.genre);
      setEditAlbum(suggestion.album);
      setEditMood(suggestion.mood);
    } catch (err) {
      handleFailure(err, 'AI metadata analysis failed.');
    } finally {
      if (isMountedRef.current) setIsAnalyzingMetadata(false);
    }
  };

  const handleSaveApprovedMetadata = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSong) return;
    if (!editTitle.trim()) {
      setBannerError('Track title cannot be empty.');
      return;
    }

    setBannerError(null);
    setBannerSuccess(null);
    setIsSavingMetadata(true);
    try {
      await updateSongMetadataAdmin(adminClient, activeCategory, selectedSong.id, {
        title: editTitle.trim(),
        artist: editArtist.trim() || 'Unknown Artist',
        album: editAlbum.trim() || 'Single',
        genre: editGenre.trim() || 'Music',
        mood: editMood.trim(),
      });
      setBannerSuccess(`Saved metadata updates for "${editTitle.trim()}" in ${activeCategoryMeta.title}.`);
      setAiSuggestion(null);
      await loadCatalogSongs();
    } catch (err) {
      handleFailure(err, 'Failed to save track metadata.');
    } finally {
      if (isMountedRef.current) setIsSavingMetadata(false);
    }
  };

  // --- Handlers: Duplicate Scanner & Quality Checker ---
  const handleRunDuplicateScan = () => {
    setBannerError(null);
    setBannerSuccess(null);
    setDuplicatePage(0);
    const report = scanCatalogDuplicates(songs);
    setDuplicateReport(report);
  };

  const handleRunQualityAudit = async () => {
    auditAbortRef.current?.abort();
    const ctrl = new AbortController();
    auditAbortRef.current = ctrl;

    setBannerError(null);
    setBannerSuccess(null);
    setIsAuditingQuality(true);
    setQualityPage(0);
    setQualityProgress(checkLiveAudioUrls ? { done: 0, total: songs.length } : null);
    try {
      const report = await auditCatalogQuality(songs, {
        checkAudioReachability: checkLiveAudioUrls,
        concurrency: 3,
        signal: ctrl.signal,
        onProgress: (done, total) => {
          if (isMountedRef.current) setQualityProgress({ done, total });
        },
      });
      if (isMountedRef.current && !ctrl.signal.aborted) {
        setQualityReport(report);
      }
    } catch (err) {
      handleFailure(err, 'Catalog quality check encountered an error.');
    } finally {
      if (isMountedRef.current) {
        setIsAuditingQuality(false);
        setQualityProgress(null);
      }
    }
  };

  const paginatedDuplicateGroups = useMemo(() => {
    if (!duplicateReport) return [];
    const start = duplicatePage * DIAGNOSTICS_PAGE_SIZE;
    return duplicateReport.groups.slice(start, start + DIAGNOSTICS_PAGE_SIZE);
  }, [duplicateReport, duplicatePage]);

  const filteredQualityItems = useMemo(() => {
    if (!qualityReport) return [];
    if (qualityFilter === 'all_issues') {
      return qualityReport.items.filter((i) => i.issues.length > 0);
    }
    if (qualityFilter === 'healthy') {
      return qualityReport.items.filter((i) => i.issues.length === 0);
    }
    return qualityReport.items.filter((i) =>
      i.issues.some((iss) => iss.category === qualityFilter)
    );
  }, [qualityReport, qualityFilter]);

  const paginatedQualityItems = useMemo(() => {
    const start = qualityPage * DIAGNOSTICS_PAGE_SIZE;
    return filteredQualityItems.slice(start, start + DIAGNOSTICS_PAGE_SIZE);
  }, [filteredQualityItems, qualityPage]);

  const isCfConfigured = Boolean(cfStatus?.configured);
  const isCfAccountConfigured = Boolean(cfStatus?.accountIdConfigured);
  const isCfTokenConfigured = Boolean(cfStatus?.apiTokenConfigured);
  const isGeminiConfigured = Boolean(geminiStatus?.configured);
  const autoEnabled = queueStatus?.autoEnabled ?? cfStatus?.autoEnabled ?? true;
  const quotaBlockedUntil = queueStatus?.quota?.blockedUntil || null;
  const isQuotaBlocked = Boolean(quotaBlockedUntil && Date.parse(quotaBlockedUntil) > Date.now());
  const totalQueuePages = Math.max(1, Math.ceil((queueStatus?.totalJobs || 0) / QUEUE_PAGE_SIZE));
  const totalGalleryItems = galleryData?.totalItems ?? 0;
  const totalGalleryPages = Math.max(1, Math.ceil(totalGalleryItems / galleryPageSize));
  const galleryRangeStart = totalGalleryItems === 0 ? 0 : galleryPage * galleryPageSize + 1;
  const galleryRangeEnd =
    totalGalleryItems === 0
      ? 0
      : Math.min(totalGalleryItems, galleryPage * galleryPageSize + (galleryData?.items?.length || 0));
  const dailyStats = galleryData?.dailyStats ?? queueStatus?.dailyStats ?? {
    generatedToday: 0,
    pendingReview: 0,
    applied: 0,
    failed: queueStatus?.counts?.failed ?? 0,
    totalGenerated: 0,
    rejected: 0,
    pending: queueStatus?.counts?.pending ?? 0,
    processing: queueStatus?.counts?.processing ?? 0,
    retryWait: queueStatus?.counts?.retry_wait ?? 0,
  };

  const cfLifecycleState: CloudflareLifecycleState = useMemo(() => {
    if (isSavingCf) return 'SAVING';
    if (isTestingCf) return 'TESTING';
    if (isLoadingCfStatus && !cfStatus && !cfLoadError) return 'CHECKING';
    if (cfLoadError && !cfStatus) return 'SERVER_ERROR';
    if (!isCfConfigured) return 'NOT_CONFIGURED';
    if (cfTestError) return 'CONNECTION_FAILED';
    if (cfTestResult?.ok) return 'CONNECTED';
    return 'SAVED';
  }, [
    isSavingCf,
    isTestingCf,
    isLoadingCfStatus,
    cfStatus,
    cfLoadError,
    isCfConfigured,
    cfTestError,
    cfTestResult?.ok,
  ]);

  const cfLifecycleBadge = useMemo(() => {
    switch (cfLifecycleState) {
      case 'SAVING':
        return {
          label: 'SAVING',
          dot: 'bg-cyan-400 animate-pulse',
          tone: 'bg-cyan-950/60 border-cyan-500/40 text-cyan-200',
        };
      case 'TESTING':
        return {
          label: 'TESTING',
          dot: 'bg-sky-400 animate-pulse',
          tone: 'bg-sky-950/60 border-sky-500/40 text-sky-200',
        };
      case 'CHECKING':
        return {
          label: 'CHECKING',
          dot: 'bg-slate-400 animate-pulse',
          tone: 'bg-slate-950 border-slate-800 text-slate-300',
        };
      case 'SERVER_ERROR':
        return {
          label: 'SERVER ERROR',
          dot: 'bg-rose-400',
          tone: 'bg-rose-950/60 border-rose-500/40 text-rose-200',
        };
      case 'CONNECTED':
        return {
          label: 'CONNECTED',
          dot: 'bg-emerald-400',
          tone: 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300',
        };
      case 'CONNECTION_FAILED':
        return {
          label: 'CONNECTION FAILED',
          dot: 'bg-rose-400',
          tone: 'bg-rose-950/60 border-rose-500/40 text-rose-200',
        };
      case 'SAVED':
        return {
          label: 'SAVED',
          dot: 'bg-emerald-400',
          tone: 'bg-emerald-950/60 border-emerald-500/40 text-emerald-300',
        };
      case 'NOT_CONFIGURED':
      default:
        return {
          label: 'NOT CONFIGURED',
          dot: 'bg-amber-400',
          tone: 'bg-amber-950/45 border-amber-500/35 text-amber-200',
        };
    }
  }, [cfLifecycleState]);

  const renderSongSelectorCard = () => (
    <div className="p-3.5 sm:p-4 rounded-xl bg-slate-900/85 border border-slate-800 space-y-3 min-w-0">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 min-w-0">
        <label htmlFor="ai-song-select" className="text-xs font-semibold text-slate-300 truncate">
          Selected Track ({activeCategoryMeta.title})
        </label>
        <span className="text-xs font-mono tabular-nums text-slate-400 shrink-0">
          {filteredPickerSongs.length > PICKER_MAX_OPTIONS
            ? `Showing ${PICKER_MAX_OPTIONS} of ${filteredPickerSongs.length}`
            : `${filteredPickerSongs.length} / ${songs.length} tracks`}
        </span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 min-w-0">
        <div className="md:col-span-5 relative min-w-0">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={songPickerSearch}
            onChange={(e) => setSongPickerSearch(e.target.value)}
            placeholder="Filter by title, artist, filename..."
            className="w-full min-h-[42px] pl-9 pr-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400"
          />
        </div>

        <div className="md:col-span-7 min-w-0">
          <select
            id="ai-song-select"
            value={selectedSong?.id || ''}
            onChange={(e) => setSelectedSongId(e.target.value)}
            disabled={isLoadingSongs || pickerDisplaySongs.length === 0}
            className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-cyan-400 disabled:opacity-50"
          >
            {pickerDisplaySongs.length === 0 ? (
              <option value="">No tracks available in {activeCategoryMeta.title}</option>
            ) : (
              pickerDisplaySongs.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title} — {s.artist} ({s.genre || 'Music'})
                </option>
              ))
            )}
          </select>
        </div>
      </div>

      {selectedSong && (
        <div className="pt-2 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 min-w-0">
          <span className="min-w-0 break-all">
            File: <span className="font-mono text-slate-200">{selectedSong.file_name}</span>
          </span>
          <div className="flex items-center gap-3 font-mono tabular-nums shrink-0">
            <span>
              {Math.floor((selectedSong.duration || 0) / 60)}:
              {String(Math.floor((selectedSong.duration || 0) % 60)).padStart(2, '0')}
            </span>
            <span className={inspectSongCoverFields(selectedSong).hasValidCover ? 'text-emerald-300' : 'text-amber-300'}>
              Cover: {inspectSongCoverFields(selectedSong).hasValidCover ? 'Valid' : 'Missing'}
            </span>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div className="max-w-6xl w-full mx-auto flex-1 min-h-0 flex flex-col overflow-x-hidden">
      {/* Scrollable Body Inside Panel (extra bottom padding keeps cards clear of compact bottom nav) */}
      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden space-y-4 pb-6">
        {/* Compact Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-slate-900/90 border border-slate-800 p-3.5 sm:p-4 rounded-xl min-w-0">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-cyan-500/15 border border-cyan-500/30 flex items-center justify-center text-cyan-300 shrink-0">
              <Sparkles className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm sm:text-base font-bold text-white leading-tight">
                  AI Music Manager
                </h2>
                <span className="text-[11px] font-medium px-2 py-0.5 rounded bg-slate-950 border border-slate-800 text-cyan-300">
                  {activeNavMeta.label}
                </span>
              </div>
              <p className="text-xs text-slate-400 mt-0.5 leading-snug">
                FLUX.1 schnell auto-artwork, metadata tools, catalog diagnostics, and server AI settings.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                setSubTab('artwork_pipeline');
                setArtworkView('alerts');
                setLiveToast(null);
              }}
              className="relative min-h-[36px] px-2.5 py-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-800 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 cursor-pointer transition"
              aria-label="Artwork Notifications"
              title="Open Artwork Notifications"
            >
              <Bell className={`w-3.5 h-3.5 ${unreadNotifications > 0 ? 'text-cyan-400' : 'text-slate-400'}`} />
              {unreadNotifications > 0 && (
                <span className="px-1.5 py-0.5 rounded bg-cyan-500 text-slate-950 text-[10px] font-bold font-mono tabular-nums leading-none">
                  {unreadNotifications > 99 ? '99+' : unreadNotifications}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setSubTab('provider_settings')}
              className={`min-h-[36px] px-2.5 py-1.5 rounded-lg border text-[11px] font-mono font-semibold inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition ${cfLifecycleBadge.tone}`}
              title="Open AI Providers & Cloudflare Settings"
            >
              <span className={`w-2 h-2 rounded-full shrink-0 ${cfLifecycleBadge.dot}`} />
              <span>CF: {cfLifecycleBadge.label}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                void refreshProviderStatuses();
                void loadCatalogSongs();
                void refreshQueueStatus(false, false);
                void refreshGallery(false, false);
              }}
              disabled={isLoadingSongs || isLoadingQueue || isLoadingGallery || isLoadingCfStatus}
              className="min-h-[36px] px-3 py-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-800 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 cursor-pointer transition"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${
                  isLoadingSongs || isLoadingQueue || isLoadingGallery || isLoadingCfStatus ? 'animate-spin text-cyan-400' : ''
                }`}
              />
              <span>Reload</span>
            </button>
          </div>
        </div>

        {/* Isolated Catalog Switcher (all 4 canonical managed catalogs — never JTEC Party) */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
          {AI_MANAGER_CATALOGS.map((cat) => {
            const isActive = activeCategory === cat.key;
            const cfg = SupabaseService.getCategoryConfig(cat.key);
            return (
              <button
                key={cat.key}
                type="button"
                onClick={() => setActiveCategory(cat.key)}
                className={`min-h-[52px] px-3 py-2 rounded-xl border text-left transition cursor-pointer flex items-center justify-between gap-2 min-w-0 ${
                  isActive
                    ? 'bg-slate-900 border-cyan-400/80'
                    : 'bg-slate-950/80 border-slate-800 hover:border-slate-700'
                }`}
              >
                <div className="min-w-0">
                  <span className="text-[10px] font-medium text-slate-400 block truncate">{cat.badge}</span>
                  <span className="text-xs sm:text-sm font-bold text-white truncate block">{cat.title}</span>
                </div>
                <span
                  className={`text-[10px] font-mono shrink-0 ${
                    cfg.isConfigured ? 'text-emerald-400' : 'text-amber-400'
                  }`}
                >
                  {cfg.isConfigured ? 'Isolated' : 'Unset'}
                </span>
              </button>
            );
          })}
        </div>

        {/* Global notifications */}
        {bannerSuccess && (
          <div className="p-3 rounded-xl bg-emerald-950/50 border border-emerald-500/35 text-xs text-emerald-200 flex items-start gap-2.5 min-w-0">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            <span className="flex-1 break-words min-w-0">{bannerSuccess}</span>
            <button
              type="button"
              onClick={() => setBannerSuccess(null)}
              className="text-emerald-300 hover:text-white px-1 cursor-pointer shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        {(bannerError || catalogError || cfLoadError) && (
          <div className="p-3 rounded-xl bg-rose-950/45 border border-rose-500/35 text-xs text-rose-200 flex items-start gap-2.5 min-w-0">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <span className="flex-1 break-words min-w-0">
              {bannerError || catalogError || cfLoadError}
            </span>
            <button
              type="button"
              onClick={() => {
                setBannerError(null);
                setCatalogError(null);
                setCfLoadError(null);
              }}
              className="text-rose-300 hover:text-white px-1 cursor-pointer shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Clickable Live Artwork Notification Banner */}
        {liveToast && (
          <div className="p-3 rounded-xl bg-cyan-950/60 border border-cyan-500/45 text-xs text-cyan-100 flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => handleNotificationClick(liveToast)}
              className="flex-1 min-w-0 flex items-center gap-2.5 text-left cursor-pointer"
            >
              {liveToast.coverUrl ? (
                <img
                  src={liveToast.coverUrl}
                  alt={liveToast.songTitle || 'Generated cover'}
                  className="w-9 h-9 rounded-md object-cover border border-cyan-500/40 shrink-0"
                />
              ) : (
                <Bell className="w-4 h-4 text-cyan-300 shrink-0" />
              )}
              <div className="min-w-0">
                <p className="font-semibold text-white truncate">{liveToast.title}</p>
                <p className="text-[11px] text-cyan-200/85 truncate">{liveToast.message} — Tap to view</p>
              </div>
            </button>
            <button
              type="button"
              onClick={() => setLiveToast(null)}
              aria-label="Dismiss notification"
              className="p-1 text-cyan-300 hover:text-white cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* =========================================================================
            TOOL 1: AUTOMATIC AI ARTWORK PIPELINE, GALLERY, STATS & NOTIFICATIONS
           ========================================================================= */}
        {subTab === 'artwork_pipeline' && (
          <div className="space-y-4 min-w-0">
            {!isLoadingCfStatus && !cfLoadError && !isCfConfigured && (
              <div className="p-3.5 sm:p-4 rounded-xl bg-amber-950/35 border border-amber-500/35 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start gap-2.5 min-w-0">
                  <Cloud className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
                  <div className="text-xs space-y-1 min-w-0">
                    <p className="font-semibold text-amber-100">
                      Cloudflare Workers AI: NOT CONFIGURED
                    </p>
                    <p className="text-amber-200/80 leading-relaxed">
                      Add your Cloudflare Account ID and API Token under AI Providers to enable FLUX.1 schnell automatic cover generation.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSubTab('provider_settings')}
                  className="min-h-[40px] px-3.5 py-2 rounded-lg bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs shrink-0 cursor-pointer transition"
                >
                  Open AI Providers
                </button>
              </div>
            )}

            {cfStatus && !cfStatus.queueTablesReady && (
              <div className="p-3.5 rounded-xl bg-rose-950/40 border border-rose-500/35 text-xs text-rose-200 space-y-1">
                <p className="font-semibold">Artwork Queue Database Migration Needed</p>
                <p className="break-words">
                  Run <code className="font-mono text-rose-100 break-all">supabase/migrations/005_ai_artwork_pipeline.sql</code> on JTEC Main SQL Editor and redeploy <code className="font-mono text-rose-100">music-admin</code>.
                </p>
              </div>
            )}

            {isQuotaBlocked && (
              <div className="p-3.5 rounded-xl bg-amber-950/45 border border-amber-500/40 text-xs text-amber-100 flex items-start gap-3">
                <Clock className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
                <div className="space-y-1 min-w-0">
                  <p className="font-bold">Cloudflare Rate / Daily Quota Cooldown Active</p>
                  <p className="text-amber-200/85 break-words">
                    {queueStatus?.quota?.lastError || 'Workers AI limit reached.'} Waiting jobs are preserved safely in <span className="font-mono">retry_wait</span> and will resume automatically after{' '}
                    <span className="font-mono font-semibold">{new Date(quotaBlockedUntil!).toLocaleString()}</span>.
                  </p>
                </div>
              </div>
            )}

            {/* Automation Master Switch & Scan Controls */}
            <div className="p-3.5 sm:p-5 rounded-xl bg-slate-900/90 border border-slate-800 space-y-4 min-w-0">
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-bold text-white">Automatic Cover Artwork Engine</h3>
                    <span
                      className={`px-2 py-0.5 rounded text-[11px] font-mono font-bold ${
                        autoEnabled
                          ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/35'
                          : 'bg-slate-800 text-slate-300 border border-slate-700'
                      }`}
                    >
                      {autoEnabled ? 'AUTO ON' : 'AUTO OFF'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 leading-relaxed">
                    Uploads missing real artwork are illustrated as 1:1 anime art via{' '}
                    <span className="font-mono text-slate-300 break-all">@cf/black-forest-labs/flux-1-schnell</span> and saved to each catalog&apos;s own artwork bucket.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={handleToggleAutoGeneration}
                  disabled={isTogglingAuto}
                  className={`min-h-[42px] px-4 py-2 rounded-lg font-bold text-xs flex items-center justify-center gap-2 shrink-0 cursor-pointer transition ${
                    autoEnabled
                      ? 'bg-emerald-500 hover:bg-emerald-400 text-slate-950'
                      : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700'
                  }`}
                >
                  <Power className="w-4 h-4" />
                  <span>{isTogglingAuto ? 'Updating...' : autoEnabled ? 'Auto Generation: ON' : 'Auto Generation: OFF'}</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => handleScanExistingSongs('current')}
                  disabled={isScanningCovers}
                  className="min-h-[40px] px-3 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center gap-1.5 disabled:opacity-50 cursor-pointer transition"
                >
                  <Search className={`w-3.5 h-3.5 shrink-0 ${isScanningCovers ? 'animate-spin' : ''}`} />
                  <span>
                    Scan {activeCategoryMeta.title} ({missingCoversInSelectedCatalog} missing)
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => handleScanExistingSongs('all')}
                  disabled={isScanningCovers}
                  className="min-h-[40px] px-3 py-2 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700 text-xs font-semibold text-white flex items-center gap-1.5 disabled:opacity-50 cursor-pointer transition"
                >
                  <Sparkles className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                  <span>Scan All Catalogs</span>
                </button>

                {!isDrainingQueue ? (
                  <button
                    type="button"
                    onClick={handleDrainFullQueue}
                    disabled={isProcessingQueue || !isCfConfigured}
                    className="min-h-[40px] px-3 py-2 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-400/50 text-xs font-bold text-cyan-100 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer transition"
                  >
                    <Play className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      Process Full Queue
                      {((queueStatus?.counts?.pending || 0) + (queueStatus?.counts?.retry_wait || 0)) > 0
                        ? ` (${(queueStatus?.counts?.pending || 0) + (queueStatus?.counts?.retry_wait || 0)})`
                        : ''}
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleStopDrain}
                    className="min-h-[40px] px-3 py-2 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/50 text-xs font-bold text-rose-100 flex items-center gap-1.5 cursor-pointer transition"
                  >
                    <Square className="w-3.5 h-3.5 shrink-0" />
                    <span>Stop Queue</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleProcessQueueBatch}
                  disabled={isProcessingQueue || isDrainingQueue || !isCfConfigured}
                  className="min-h-[40px] px-3 py-2 rounded-lg bg-slate-950 hover:bg-slate-800 border border-cyan-500/40 text-xs font-semibold text-cyan-200 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer transition"
                >
                  <Play className={`w-3.5 h-3.5 shrink-0 ${isProcessingQueue && !isDrainingQueue ? 'animate-pulse' : ''}`} />
                  <span>{isProcessingQueue && !isDrainingQueue ? 'Processing...' : 'Run Queue Batch'}</span>
                </button>

                {((queueStatus?.counts?.failed || 0) + (queueStatus?.counts?.retry_wait || 0)) > 0 && (
                  <button
                    type="button"
                    onClick={handleRetryFailedJobs}
                    disabled={isRetryingFailed || isDrainingQueue}
                    className="min-h-[40px] px-3 py-2 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/35 text-xs font-semibold text-amber-200 flex items-center gap-1.5 disabled:opacity-50 cursor-pointer transition"
                  >
                    <RotateCcw className={`w-3.5 h-3.5 shrink-0 ${isRetryingFailed ? 'animate-spin' : ''}`} />
                    <span>Retry Failed / Waiting</span>
                  </button>
                )}
              </div>

              {drainProgress && (isDrainingQueue || drainProgress.processed > 0) && (
                <div className="p-2.5 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono tabular-nums text-slate-300 flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {isDrainingQueue ? 'Running sequentially...' : 'Last full run:'} Processed{' '}
                    <strong className="text-white">{drainProgress.processed}</strong> · Completed{' '}
                    <strong className="text-emerald-400">{drainProgress.completed}</strong> · Retry{' '}
                    <strong className="text-amber-300">{drainProgress.retryWait}</strong> · Failed{' '}
                    <strong className="text-rose-400">{drainProgress.failed}</strong>
                  </span>
                  <span className="text-cyan-300">Remaining: {drainProgress.remaining}</span>
                </div>
              )}

              {/* Pre-Queue Character Research Verification */}
              <div className="pt-3 border-t border-slate-800/90 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-xs font-semibold text-white">Character Research Verification</p>
                    <p className="text-[11px] text-slate-400">
                      Every queued track researches its selected character before generating artwork. Test key characters here or refresh cached references.
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {RESEARCH_VERIFICATION_TARGETS.map((charName) => {
                    const isBusy = researchingChar === charName;
                    const verified = Boolean(researchResultsByChar[charName]);
                    const failed = Boolean(researchErrorsByChar[charName]);
                    const isSelected = selectedResearchChar === charName;
                    return (
                      <button
                        key={charName}
                        type="button"
                        onClick={() => handleVerifyCharacterResearch(charName, false)}
                        disabled={Boolean(researchingChar)}
                        className={`min-h-[34px] px-2.5 py-1.5 rounded-lg border text-[11px] font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-60 transition ${
                          isSelected
                            ? 'bg-cyan-500/15 border-cyan-400/60 text-cyan-100'
                            : 'bg-slate-950 border-slate-800 text-slate-300 hover:border-slate-700'
                        }`}
                      >
                        {isBusy ? (
                          <RefreshCw className="w-3 h-3 animate-spin shrink-0" />
                        ) : verified ? (
                          <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />
                        ) : failed ? (
                          <AlertCircle className="w-3 h-3 text-rose-400 shrink-0" />
                        ) : (
                          <Search className="w-3 h-3 text-slate-400 shrink-0" />
                        )}
                        <span>{charName}</span>
                      </button>
                    );
                  })}
                  {selectedResearchChar && (
                    <button
                      type="button"
                      onClick={() => handleVerifyCharacterResearch(selectedResearchChar, true)}
                      disabled={Boolean(researchingChar)}
                      className="min-h-[34px] px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 hover:border-slate-700 text-[11px] text-slate-300 flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                      title="Bypass cache and fetch fresh references"
                    >
                      <RefreshCw className={`w-3 h-3 ${researchingChar === selectedResearchChar ? 'animate-spin' : ''}`} />
                      <span>Refresh</span>
                    </button>
                  )}
                </div>

                {researchErrorsByChar[selectedResearchChar] && (
                  <div className="p-2.5 rounded-lg bg-rose-950/40 border border-rose-500/35 text-[11px] text-rose-200 break-words">
                    <span className="font-mono font-semibold mr-1.5">RESEARCH FAILED:</span>
                    {researchErrorsByChar[selectedResearchChar]}
                  </div>
                )}

                {researchResultsByChar[selectedResearchChar] && (() => {
                  const item = researchResultsByChar[selectedResearchChar];
                  const methodLabel =
                    item.record.researchMethod === 'gemini_google_search'
                      ? 'Google Search Grounded'
                      : 'Reference Web Lookup';
                  return (
                    <div className="p-2.5 rounded-lg bg-slate-950 border border-emerald-500/30 text-[11px] space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-emerald-300">
                          CHARACTER VERIFIED · {item.record.character}
                        </span>
                        <span className="font-mono text-slate-400">
                          {methodLabel}
                          {item.record.cached ? ' · Cached' : ' · Live'}
                        </span>
                      </div>
                      <p className="text-slate-300 leading-relaxed break-words">{item.visualDescription}</p>
                      {item.record.sources.length > 0 && (
                        <div className="flex flex-wrap gap-x-3 gap-y-1 pt-1">
                          {item.record.sources.map((src) => (
                            <a
                              key={src.url}
                              href={src.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-cyan-300 hover:text-cyan-200 underline underline-offset-2"
                            >
                              <span>
                                {src.domain || src.title} ({src.trustTier})
                              </span>
                              <ExternalLink className="w-3 h-3 shrink-0" />
                            </a>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            </div>

            {/* Daily Artwork Statistics (excludes failed & skipped duplicate jobs) */}
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                <span className="text-[11px] text-slate-400 block">Today</span>
                <strong className="text-lg font-bold text-cyan-300 font-mono tabular-nums">
                  {dailyStats.generatedToday}
                </strong>
              </div>
              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                <span className="text-[11px] text-slate-400 block">Review</span>
                <strong className="text-lg font-bold text-amber-300 font-mono tabular-nums">
                  {dailyStats.pendingReview}
                </strong>
              </div>
              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                <span className="text-[11px] text-slate-400 block">Applied</span>
                <strong className="text-lg font-bold text-emerald-400 font-mono tabular-nums">
                  {dailyStats.applied}
                </strong>
              </div>
              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                <span className="text-[11px] text-slate-400 block">Failed</span>
                <strong className="text-lg font-bold text-rose-400 font-mono tabular-nums">
                  {dailyStats.failed}
                </strong>
              </div>
              <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 col-span-2 sm:col-span-1">
                <span className="text-[11px] text-slate-400 block">Total Generated</span>
                <strong className="text-lg font-bold text-white font-mono tabular-nums">
                  {dailyStats.totalGenerated}
                </strong>
              </div>
            </div>

            {/* Compact Sub-View Segmented Toggle */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 p-1 rounded-xl bg-slate-900 border border-slate-800">
              <button
                type="button"
                onClick={() => setArtworkView('library')}
                className={`min-h-[38px] rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition ${
                  artworkView === 'library'
                    ? 'bg-cyan-500 text-slate-950'
                    : 'text-slate-300 hover:bg-slate-800'
                }`}
              >
                <Disc3 className="w-3.5 h-3.5 shrink-0" />
                <span>Library ({songs.length})</span>
              </button>
              <button
                type="button"
                onClick={() => setArtworkView('gallery')}
                className={`min-h-[38px] rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition ${
                  artworkView === 'gallery'
                    ? 'bg-cyan-500 text-slate-950'
                    : 'text-slate-300 hover:bg-slate-800'
                }`}
              >
                <LayoutGrid className="w-3.5 h-3.5 shrink-0" />
                <span>Gallery</span>
              </button>
              <button
                type="button"
                onClick={() => setArtworkView('queue')}
                className={`min-h-[38px] rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition ${
                  artworkView === 'queue'
                    ? 'bg-cyan-500 text-slate-950'
                    : 'text-slate-300 hover:bg-slate-800'
                }`}
              >
                <ListOrdered className="w-3.5 h-3.5 shrink-0" />
                <span>Queue ({(queueStatus?.counts?.pending ?? 0) + (queueStatus?.counts?.processing ?? 0)})</span>
              </button>
              <button
                type="button"
                onClick={() => setArtworkView('alerts')}
                className={`min-h-[38px] rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition ${
                  artworkView === 'alerts'
                    ? 'bg-cyan-500 text-slate-950'
                    : 'text-slate-300 hover:bg-slate-800'
                }`}
              >
                <Bell className="w-3.5 h-3.5 shrink-0" />
                <span>Alerts{unreadNotifications > 0 ? ` (${unreadNotifications})` : ''}</span>
              </button>
            </div>

            {/* SUB-VIEW 0: COMPLETE MUSIC LIBRARY & ARTWORK BROWSER */}
            {artworkView === 'library' && (
              <ArtworkLibraryBrowser
                songs={songs}
                activeCategory={activeCategory}
                catalogLabel={activeCategoryMeta.title}
                isLoadingSongs={isLoadingSongs}
                loadProgress={catalogLoadProgress}
                catalogError={catalogError}
                onRetryLoadCatalog={() => void loadCatalogSongs()}
                queueingSongId={queueingSongId}
                songJobStatusById={songJobStatusById}
                characterHint={characterHint}
                onCharacterHintChange={setCharacterHint}
                onGenerateOrRegenerate={handleQueueOrRegenerateSong}
                onSelectSong={(s) => setSelectedSongId(s.id)}
              />
            )}

            {/* SUB-VIEW A: ARTWORK GALLERY & HISTORY */}
            {artworkView === 'gallery' && (
              <div className="p-3.5 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 space-y-4 min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        { id: 'all', label: 'All' },
                        { id: 'pending_review', label: `Pending Review (${dailyStats.pendingReview})` },
                        { id: 'applied', label: 'Applied' },
                        { id: 'approved', label: 'Approved' },
                        { id: 'rejected', label: 'Rejected' },
                      ] as const
                    ).map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => {
                          setGalleryFilter(f.id);
                          setGalleryPage(0);
                        }}
                        className={`min-h-[34px] px-2.5 py-1 rounded-lg border text-xs font-medium cursor-pointer transition ${
                          galleryFilter === f.id
                            ? 'bg-slate-800 border-cyan-400/70 text-cyan-200'
                            : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-mono tabular-nums text-slate-300">
                      Showing {galleryRangeStart}–{galleryRangeEnd} of {totalGalleryItems} total generated
                    </span>
                    <select
                      aria-label="Gallery items per page"
                      value={galleryPageSize}
                      onChange={(e) => {
                        setGalleryPageSize(Number(e.target.value) || GALLERY_PAGE_SIZE);
                        setGalleryPage(0);
                      }}
                      className="min-h-[32px] px-2 py-1 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 font-mono cursor-pointer"
                    >
                      <option value={16}>16 / page</option>
                      <option value={48}>48 / page</option>
                      <option value={100}>100 / page</option>
                    </select>
                  </div>
                </div>

                {!galleryData || galleryData.items.length === 0 ? (
                  <div className="p-8 text-center rounded-lg bg-slate-950 border border-dashed border-slate-800 text-xs text-slate-400 space-y-1.5">
                    <ImageIcon className="w-7 h-7 text-slate-600 mx-auto" />
                    <p className="font-semibold text-slate-200">No Generated Covers Here Yet</p>
                    <p>Scan catalogs or queue a track to generate Naruto Shippuden-inspired 1:1 album artwork.</p>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
                    {galleryData.items.map((item) => {
                      const meta =
                        item.meta ||
                        parseArtworkJobMeta(
                          item.prompt_summary,
                          item.status,
                          Boolean(item.generated_cover_url),
                          item.analyzed_genre,
                          item.analyzed_mood
                        );
                      const statusLabel =
                        meta.reviewStatus === 'rejected'
                          ? 'REJECTED'
                          : meta.reviewStatus === 'approved'
                          ? 'APPROVED'
                          : meta.applied || meta.reviewStatus === 'applied'
                          ? 'APPLIED'
                          : 'PENDING REVIEW';
                      const badgeTone =
                        statusLabel === 'REJECTED'
                          ? 'bg-rose-950/85 border-rose-500/40 text-rose-200'
                          : statusLabel === 'APPLIED' || statusLabel === 'APPROVED'
                          ? 'bg-emerald-950/85 border-emerald-500/40 text-emerald-200'
                          : 'bg-amber-950/85 border-amber-500/40 text-amber-200';

                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => handleOpenPreview(item)}
                          className="group rounded-xl bg-slate-950 border border-slate-800 hover:border-cyan-400/70 overflow-hidden text-left transition cursor-pointer flex flex-col min-w-0"
                        >
                          <div className="relative aspect-square w-full bg-slate-900 overflow-hidden">
                            {item.generated_cover_url ? (
                              <img
                                src={item.generated_cover_url}
                                alt={item.song_title || 'Generated cover'}
                                loading="lazy"
                                decoding="async"
                                className="w-full h-full object-cover group-hover:scale-[1.03] transition duration-200"
                              />
                            ) : (
                              <div className="w-full h-full flex items-center justify-center">
                                <ImageIcon className="w-6 h-6 text-slate-600" />
                              </div>
                            )}
                            <span
                              className={`absolute top-2 left-2 px-1.5 py-0.5 rounded border text-[9px] font-mono font-bold uppercase ${badgeTone}`}
                            >
                              {statusLabel}
                            </span>
                            {meta.character && (
                              <span className="absolute bottom-2 left-2 right-2 px-1.5 py-0.5 rounded bg-slate-950/85 border border-slate-700/80 text-[10px] font-medium text-cyan-200 truncate">
                                {meta.character}{meta.scenarioType ? ` · ${meta.scenarioType}` : ''}
                              </span>
                            )}
                          </div>
                          <div className="p-2.5 space-y-0.5 min-w-0">
                            <p className="text-xs font-semibold text-white truncate">
                              {item.song_title || 'Untitled'}
                            </p>
                            <p className="text-[11px] text-slate-400 truncate">
                              {item.song_artist || 'Unknown'} · {item.target_project}
                            </p>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}

                {totalGalleryPages > 1 && (
                  <div className="flex items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setGalleryPage((p) => Math.max(0, p - 1))}
                      disabled={galleryPage === 0}
                      className="min-h-[34px] px-3 py-1 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300 disabled:opacity-40 flex items-center gap-1 cursor-pointer"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                      <span>Prev</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setGalleryPage((p) => Math.min(totalGalleryPages - 1, p + 1))}
                      disabled={galleryPage >= totalGalleryPages - 1}
                      className="min-h-[34px] px-3 py-1 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300 disabled:opacity-40 flex items-center gap-1 cursor-pointer"
                    >
                      <span>Next</span>
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* SUB-VIEW B: JOB QUEUE & SINGLE-TRACK OVERRIDE */}
            {artworkView === 'queue' && (
              <div className="space-y-4 min-w-0">
                {/* Live Job Queue Counts */}
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <span className="text-[11px] text-slate-400 block">Pending Jobs</span>
                    <strong className="text-lg font-bold text-cyan-300 font-mono tabular-nums">
                      {queueStatus?.counts?.pending ?? 0}
                    </strong>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <span className="text-[11px] text-slate-400 block">Processing</span>
                    <strong className="text-lg font-bold text-sky-300 font-mono tabular-nums">
                      {queueStatus?.counts?.processing ?? 0}
                    </strong>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <span className="text-[11px] text-slate-400 block">Retry Wait</span>
                    <strong className="text-lg font-bold text-amber-300 font-mono tabular-nums">
                      {queueStatus?.counts?.retry_wait ?? 0}
                    </strong>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <span className="text-[11px] text-slate-400 block">Completed</span>
                    <strong className="text-lg font-bold text-emerald-400 font-mono tabular-nums">
                      {queueStatus?.counts?.completed ?? 0}
                    </strong>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 col-span-2 sm:col-span-1">
                    <span className="text-[11px] text-slate-400 block">Failed Jobs</span>
                    <strong className="text-lg font-bold text-rose-400 font-mono tabular-nums">
                      {queueStatus?.counts?.failed ?? 0}
                    </strong>
                  </div>
                </div>

                {/* Queue Filter & Paginated List */}
                <div className="p-3.5 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 space-y-3 min-w-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(
                        [
                          { id: 'all', label: 'All Jobs' },
                          { id: 'pending', label: 'Pending' },
                          { id: 'processing', label: 'Processing' },
                          { id: 'retry_wait', label: 'Retry Wait' },
                          { id: 'completed', label: 'Completed' },
                          { id: 'failed', label: 'Failed' },
                        ] as const
                      ).map((f) => (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => {
                            setJobFilter(f.id);
                            setQueuePage(0);
                          }}
                          className={`min-h-[34px] px-2.5 py-1 rounded-lg border text-xs font-medium cursor-pointer transition ${
                            jobFilter === f.id
                              ? 'bg-slate-800 border-cyan-400/70 text-cyan-200'
                              : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {f.label}
                        </button>
                      ))}
                    </div>

                    <span className="text-xs font-mono tabular-nums text-slate-400">
                      Page {queuePage + 1} / {totalQueuePages} ({queueStatus?.totalJobs ?? 0} total)
                    </span>
                  </div>

                  {!queueStatus || queueStatus.jobs.length === 0 ? (
                    <div className="p-6 text-center rounded-lg bg-slate-950 border border-dashed border-slate-800 text-xs text-slate-400 space-y-1.5">
                      <p className="font-semibold text-slate-200">No Artwork Jobs in This View</p>
                      <p>New music uploads without a cover enqueue automatically, or click &quot;Scan&quot; above to recover existing songs.</p>
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg bg-slate-950">
                      {queueStatus.jobs.map((job) => {
                        const meta =
                          job.meta ||
                          parseArtworkJobMeta(
                            job.prompt_summary,
                            job.status,
                            Boolean(job.generated_cover_url),
                            job.analyzed_genre,
                            job.analyzed_mood
                          );
                        const statusTone =
                          job.status === 'completed'
                            ? 'text-emerald-300 bg-emerald-500/15 border-emerald-500/30'
                            : job.status === 'failed'
                            ? 'text-rose-300 bg-rose-500/15 border-rose-500/30'
                            : job.status === 'retry_wait'
                            ? 'text-amber-200 bg-amber-500/15 border-amber-500/30'
                            : job.status === 'pending'
                            ? 'text-cyan-200 bg-cyan-500/15 border-cyan-500/30'
                            : 'text-sky-200 bg-sky-500/15 border-sky-500/30';

                        return (
                          <div
                            key={job.id}
                            className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs min-w-0"
                          >
                            <div className="flex items-center gap-3 min-w-0">
                              <button
                                type="button"
                                onClick={() => job.generated_cover_url && handleOpenPreview(job)}
                                disabled={!job.generated_cover_url}
                                className="w-10 h-10 rounded-lg bg-slate-900 border border-slate-800 overflow-hidden shrink-0 flex items-center justify-center cursor-pointer disabled:cursor-default"
                                title={job.generated_cover_url ? 'Preview artwork' : undefined}
                              >
                                {job.generated_cover_url ? (
                                  <img
                                    src={job.generated_cover_url}
                                    alt={job.song_title || 'Cover'}
                                    loading="lazy"
                                    decoding="async"
                                    className="w-full h-full object-cover"
                                  />
                                ) : (
                                  <ImageIcon className="w-4 h-4 text-slate-600" />
                                )}
                              </button>
                              <div className="min-w-0 space-y-0.5">
                                <p className="font-semibold text-white truncate">
                                  {job.song_title || 'Untitled'}{' '}
                                  <span className="font-normal text-slate-400">· {job.song_artist || 'Unknown'}</span>
                                </p>
                                <p className="text-[11px] font-mono text-slate-400 truncate">
                                  {job.target_project}
                                  {meta.character ? ` · ${meta.character}` : ''}
                                  {meta.summary ? ` · ${meta.summary}` : ''}
                                  {job.attempts > 0 ? ` · Attempt ${job.attempts}/${job.max_attempts}` : ''}
                                </p>
                                {(job.error_message || meta.researchError) && (
                                  <p className="text-[11px] text-amber-300/90 break-words">
                                    {job.error_message || meta.researchError}
                                  </p>
                                )}
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-2 shrink-0">
                              {job.next_retry_at && job.status === 'retry_wait' && (
                                <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                                  Retry: {new Date(job.next_retry_at).toLocaleTimeString()}
                                </span>
                              )}
                              {meta.researchStatus && meta.researchStatus !== 'idle' && (
                                <span
                                  className={`px-2 py-0.5 rounded border text-[10px] font-mono uppercase ${
                                    meta.researchStatus === 'RESEARCH_FAILED' ||
                                    meta.researchStatus === 'GENERATION_FAILED' ||
                                    meta.researchStatus === 'UPLOAD_FAILED'
                                      ? 'text-rose-300 bg-rose-500/15 border-rose-500/35'
                                      : meta.researchStatus === 'CHARACTER_VERIFIED' ||
                                        meta.researchStatus === 'COMPLETED'
                                      ? 'text-emerald-300 bg-emerald-500/10 border-emerald-500/30'
                                      : 'text-cyan-200 bg-cyan-500/10 border-cyan-500/30'
                                  }`}
                                >
                                  {resolveResearchDisplayLabel(meta.researchStatus)}
                                </span>
                              )}
                              {job.generated_cover_url && (
                                <button
                                  type="button"
                                  onClick={() => handleOpenPreview(job)}
                                  className="px-2 py-0.5 rounded border border-cyan-500/35 bg-cyan-500/10 text-cyan-200 text-[11px] font-medium cursor-pointer"
                                >
                                  Preview
                                </button>
                              )}
                              <span className={`px-2 py-0.5 rounded border text-[11px] font-mono uppercase ${statusTone}`}>
                                {job.status}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {totalQueuePages > 1 && (
                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setQueuePage((p) => Math.max(0, p - 1))}
                        disabled={queuePage === 0}
                        className="min-h-[34px] px-3 py-1 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300 disabled:opacity-40 flex items-center gap-1 cursor-pointer"
                      >
                        <ChevronLeft className="w-3.5 h-3.5" />
                        <span>Prev</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setQueuePage((p) => Math.min(totalQueuePages - 1, p + 1))}
                        disabled={queuePage >= totalQueuePages - 1}
                        className="min-h-[34px] px-3 py-1 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300 disabled:opacity-40 flex items-center gap-1 cursor-pointer"
                      >
                        <span>Next</span>
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>

                {/* Single-Track Queue Override & Naruto Character Picker */}
                <div className="space-y-3 min-w-0">
                  {renderSongSelectorCard()}
                  {selectedSong && (
                    <div className="p-3.5 sm:p-4 rounded-xl bg-slate-900/85 border border-slate-800 space-y-3 text-xs min-w-0">
                      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
                        <div className="space-y-1.5 flex-1 min-w-0">
                          <label htmlFor="naruto-character-select" className="font-semibold text-white block">
                            Naruto Shippuden-Inspired Character Direction
                          </label>
                          <select
                            id="naruto-character-select"
                            value={characterHint}
                            onChange={(e) => setCharacterHint(e.target.value)}
                            className="w-full sm:max-w-xs min-h-[40px] px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-cyan-400"
                          >
                            <option value="auto">Auto (varied by mood, no repeats)</option>
                            {NARUTO_CHARACTER_NAMES.map((charName) => (
                              <option key={charName} value={charName}>
                                {charName}
                              </option>
                            ))}
                          </select>
                        </div>

                        <button
                          type="button"
                          onClick={handleEnqueueSelectedSong}
                          disabled={isQueueingSingle}
                          className="min-h-[40px] px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center justify-center gap-2 disabled:opacity-45 shrink-0 cursor-pointer transition"
                        >
                          {inspectSongCoverFields(selectedSong).hasValidCover ? (
                            <RotateCcw className="w-3.5 h-3.5" />
                          ) : (
                            <Sparkles className="w-3.5 h-3.5" />
                          )}
                          <span>
                            {isQueueingSingle
                              ? 'Queueing...'
                              : inspectSongCoverFields(selectedSong).hasValidCover
                              ? 'Regenerate Cover'
                              : 'Generate Cover'}
                          </span>
                        </button>
                      </div>

                      <div className="pt-2 border-t border-slate-800/80 space-y-1">
                        <p className="text-slate-400">
                          {inspectSongCoverFields(selectedSong).hasValidCover
                            ? 'Existing valid cover stays protected. Clicking Regenerate stages a separate candidate in the Gallery until you explicitly approve it.'
                            : 'Missing/fallback cover will be generated via FLUX.1 schnell and saved to this catalog’s artwork bucket.'}
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* SUB-VIEW C: PERSISTENT NOTIFICATIONS HISTORY */}
            {artworkView === 'alerts' && (
              <div className="p-3.5 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 space-y-3 min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-bold text-white">Artwork Notification History</h3>
                    <p className="text-xs text-slate-400">
                      Tap any notification to preview the generated artwork and review details.
                    </p>
                  </div>
                  {unreadNotifications > 0 && (
                    <button
                      type="button"
                      onClick={handleMarkAllNotificationsRead}
                      disabled={isMarkingRead}
                      className="min-h-[34px] px-3 py-1 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700 text-xs font-medium text-cyan-200 flex items-center gap-1.5 cursor-pointer"
                    >
                      <CheckCheck className="w-3.5 h-3.5" />
                      <span>{isMarkingRead ? 'Updating...' : 'Mark All Read'}</span>
                    </button>
                  )}
                </div>

                {notifications.length === 0 ? (
                  <div className="p-8 text-center rounded-lg bg-slate-950 border border-dashed border-slate-800 text-xs text-slate-400 space-y-1.5">
                    <Bell className="w-7 h-7 text-slate-600 mx-auto" />
                    <p className="font-semibold text-slate-200">No Notifications Yet</p>
                    <p>Generated, saved, applied, rejected, quota-paused, and failed artwork events will appear here.</p>
                  </div>
                ) : (
                  <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg bg-slate-950">
                    {notifications.map((notif) => {
                      const tone =
                        notif.type === 'failed'
                          ? 'text-rose-300'
                          : notif.type === 'quota_paused' || notif.type === 'rejected'
                          ? 'text-amber-300'
                          : notif.type === 'applied' || notif.type === 'approved'
                          ? 'text-emerald-300'
                          : 'text-cyan-300';

                      return (
                        <button
                          key={notif.id}
                          type="button"
                          onClick={() => handleNotificationClick(notif)}
                          className={`w-full p-3 text-left flex items-start gap-3 hover:bg-slate-900/70 transition cursor-pointer min-w-0 ${
                            notif.read ? 'opacity-75' : 'bg-cyan-950/15'
                          }`}
                        >
                          <div className="w-10 h-10 rounded-lg bg-slate-900 border border-slate-800 overflow-hidden shrink-0 flex items-center justify-center">
                            {notif.coverUrl ? (
                              <img
                                src={notif.coverUrl}
                                alt={notif.songTitle || notif.title}
                                loading="lazy"
                                className="w-full h-full object-cover"
                              />
                            ) : (
                              <Bell className={`w-4 h-4 ${tone}`} />
                            )}
                          </div>
                          <div className="flex-1 min-w-0 space-y-0.5">
                            <div className="flex items-center justify-between gap-2 min-w-0">
                              <p className={`text-xs font-semibold truncate ${notif.read ? 'text-slate-200' : 'text-white'}`}>
                                {notif.title}
                              </p>
                              <span className="text-[10px] font-mono text-slate-400 shrink-0 tabular-nums">
                                {new Date(notif.createdAt).toLocaleString()}
                              </span>
                            </div>
                            <p className="text-xs text-slate-400 break-words">{notif.message}</p>
                          </div>
                          {!notif.read && (
                            <span
                              aria-label="Unread"
                              className="w-2 h-2 rounded-full bg-cyan-400 shrink-0 mt-1.5"
                            />
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* =========================================================================
            TOOL 2: AI METADATA ASSISTANT & MUSICBRAINZ INTEGRATION
           ========================================================================= */}
        {subTab === 'metadata_assistant' && (
          <div className="space-y-4 min-w-0">
            {!isLoadingGeminiStatus && !isGeminiConfigured && (
              <div className="p-3.5 sm:p-4 rounded-xl bg-slate-900 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <p className="font-semibold text-slate-200">Gemini Text Assistant Optional</p>
                  <p className="text-slate-400 mt-0.5">
                    MusicBrainz lookup and manual metadata saving work immediately. Add a Gemini API key under AI Providers only if you want optional AI title/mood suggestions.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSubTab('provider_settings')}
                  className="min-h-[38px] px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 font-semibold shrink-0 cursor-pointer"
                >
                  Open AI Providers
                </button>
              </div>
            )}

            {renderSongSelectorCard()}

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 min-w-0">
              {/* Editable Metadata Approval Form */}
              <form
                onSubmit={handleSaveApprovedMetadata}
                className="lg:col-span-6 p-3.5 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 space-y-4 min-w-0"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="text-sm font-bold text-white">Metadata Editor &amp; Approval</h3>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Review, edit, and approve changes before writing to Supabase.
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={handleAnalyzeWithAi}
                    disabled={!selectedSong || isAnalyzingMetadata || isSavingMetadata}
                    className="min-h-[40px] px-3.5 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center gap-2 disabled:opacity-50 cursor-pointer transition shrink-0"
                  >
                    <Wand2 className={`w-3.5 h-3.5 ${isAnalyzingMetadata ? 'animate-spin' : ''}`} />
                    <span>{isAnalyzingMetadata ? 'Analyzing...' : 'Analyze with Gemini AI'}</span>
                  </button>
                </div>

                {aiSuggestion && (
                  <div className="p-3 rounded-lg bg-cyan-950/35 border border-cyan-500/30 text-xs space-y-1">
                    <span className="font-semibold text-cyan-300 block">Gemini AI Suggestion Loaded</span>
                    <p className="text-slate-300 break-words">{aiSuggestion.reasoning}</p>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="sm:col-span-2 space-y-1">
                    <label className="text-xs font-medium text-slate-300 block">Title</label>
                    <input
                      type="text"
                      required
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      className="w-full min-h-[40px] px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-cyan-400"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-medium text-slate-300 block">Artist</label>
                    <input
                      type="text"
                      value={editArtist}
                      onChange={(e) => setEditArtist(e.target.value)}
                      className="w-full min-h-[40px] px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-cyan-400"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-medium text-slate-300 block">Genre</label>
                    <input
                      type="text"
                      value={editGenre}
                      onChange={(e) => setEditGenre(e.target.value)}
                      className="w-full min-h-[40px] px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-cyan-400"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-medium text-slate-300 block">Album</label>
                    <input
                      type="text"
                      value={editAlbum}
                      onChange={(e) => setEditAlbum(e.target.value)}
                      className="w-full min-h-[40px] px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-cyan-400"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-medium text-slate-300 block">Mood</label>
                    <input
                      type="text"
                      value={editMood}
                      onChange={(e) => setEditMood(e.target.value)}
                      placeholder="e.g. Warm Acoustic, Electric Groove"
                      className="w-full min-h-[40px] px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white placeholder:text-slate-600 focus:outline-none focus:border-cyan-400"
                    />
                  </div>
                </div>

                <div className="pt-2 flex flex-wrap items-center gap-2.5">
                  <button
                    type="submit"
                    disabled={!selectedSong || isSavingMetadata}
                    className="min-h-[42px] px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs flex items-center gap-2 disabled:opacity-50 cursor-pointer transition"
                  >
                    <Check className="w-4 h-4" />
                    <span>{isSavingMetadata ? 'Saving...' : 'Approve & Save Changes'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      if (!selectedSong) return;
                      setEditTitle(selectedSong.title || '');
                      setEditArtist(selectedSong.artist || '');
                      setEditGenre(selectedSong.genre || '');
                      setEditAlbum(selectedSong.album || 'Single');
                      setEditMood(selectedSong.mood || '');
                      setAiSuggestion(null);
                    }}
                    disabled={!selectedSong || isSavingMetadata}
                    className="min-h-[42px] px-3.5 py-2 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-800 text-xs font-medium text-slate-300 cursor-pointer"
                  >
                    Reset
                  </button>
                </div>
              </form>

              {/* MusicBrainz Identification Panel */}
              <div className="lg:col-span-6 p-3.5 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 space-y-4 min-w-0">
                <div>
                  <h3 className="text-sm font-bold text-white flex items-center gap-2">
                    <Disc3 className="w-4 h-4 text-cyan-400 shrink-0" />
                    <span>MusicBrainz Track Identification</span>
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Look up canonical recording metadata and release tags directly via MusicBrainz API.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input
                    type="text"
                    value={mbQueryTitle}
                    onChange={(e) => setMbQueryTitle(e.target.value)}
                    placeholder="Recording title query..."
                    className="min-h-[40px] px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400"
                  />
                  <input
                    type="text"
                    value={mbQueryArtist}
                    onChange={(e) => setMbQueryArtist(e.target.value)}
                    placeholder="Artist query..."
                    className="min-h-[40px] px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400"
                  />
                </div>

                <button
                  type="button"
                  onClick={handleMusicBrainzSearch}
                  disabled={!selectedSong || isSearchingMb}
                  className="min-h-[40px] px-4 py-2 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700 text-xs font-semibold text-white flex items-center gap-2 disabled:opacity-50 cursor-pointer transition"
                >
                  <Globe className={`w-3.5 h-3.5 text-cyan-400 ${isSearchingMb ? 'animate-spin' : ''}`} />
                  <span>{isSearchingMb ? 'Querying MusicBrainz...' : 'Search MusicBrainz'}</span>
                </button>

                {mbError && (
                  <div className="p-3 rounded-lg bg-rose-950/35 border border-rose-500/30 text-xs text-rose-200 break-words">
                    {mbError}
                  </div>
                )}

                <div className="space-y-2.5">
                  {mbResults.length === 0 && !isSearchingMb && !mbError && (
                    <p className="text-xs text-slate-500 py-6 text-center border border-dashed border-slate-800 rounded-lg">
                      Run a MusicBrainz lookup to compare official recording matches.
                    </p>
                  )}

                  {mbResults.map((cand) => {
                    const isPicked = selectedMbMatch?.recordingId === cand.recordingId;
                    return (
                      <div
                        key={cand.recordingId}
                        className={`p-3 rounded-lg border space-y-2 min-w-0 ${
                          isPicked
                            ? 'bg-cyan-950/30 border-cyan-500/45'
                            : 'bg-slate-950 border-slate-800'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2 min-w-0">
                          <div className="min-w-0">
                            <p className="text-xs font-bold text-white truncate">{cand.title}</p>
                            <p className="text-xs text-slate-300 truncate">{cand.artist}</p>
                            <p className="text-[11px] text-slate-400 truncate">
                              {cand.album} {cand.releaseDate ? `· ${cand.releaseDate}` : ''}
                              {cand.suggestedGenre ? ` · ${cand.suggestedGenre}` : ''}
                            </p>
                          </div>
                          <span className="text-[11px] font-mono tabular-nums text-cyan-300 shrink-0">
                            {cand.score}% match
                          </span>
                        </div>

                        <div className="flex items-center justify-between gap-2 pt-1">
                          <a
                            href={cand.musicBrainzUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-[11px] text-slate-400 hover:text-cyan-300 inline-flex items-center gap-1"
                          >
                            <span>MusicBrainz</span>
                            <ExternalLink className="w-3 h-3" />
                          </a>

                          <button
                            type="button"
                            onClick={() => handleApplyMusicBrainzCandidate(cand)}
                            className="min-h-[32px] px-3 py-1 rounded-md bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/35 text-[11px] font-semibold text-cyan-200 cursor-pointer"
                          >
                            Apply to Editor
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* =========================================================================
            TOOL 3: INDEXED DUPLICATE SCANNER
           ========================================================================= */}
        {subTab === 'duplicate_scanner' && (
          <div className="space-y-4 min-w-0">
            <div className="p-3.5 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-1 min-w-0">
                <h3 className="text-sm font-bold text-white">Catalog Duplicate Scanner ({activeCategoryMeta.title})</h3>
                <p className="text-xs text-slate-400">
                  Uses indexed SHA-256 hashes, inverted title-token matching, and exact filename+size buckets. Read-only: never deletes tracks automatically.
                </p>
              </div>
              <button
                type="button"
                onClick={handleRunDuplicateScan}
                disabled={isLoadingSongs || songs.length === 0}
                className="min-h-[42px] px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center justify-center gap-2 disabled:opacity-50 cursor-pointer shrink-0 transition"
              >
                <CopyCheck className="w-4 h-4" />
                <span>Scan for Duplicates</span>
              </button>
            </div>

            {duplicateReport && (
              <>
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <span className="text-[11px] text-slate-400 block">Tracks Scanned</span>
                    <strong className="text-lg font-bold text-white font-mono tabular-nums">
                      {duplicateReport.totalTracks}
                    </strong>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <span className="text-[11px] text-slate-400 block">Duplicate Groups</span>
                    <strong className="text-lg font-bold text-white font-mono tabular-nums">
                      {duplicateReport.duplicateGroupCount}
                    </strong>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <span className="text-[11px] text-slate-400 block">Exact SHA-256</span>
                    <strong className="text-lg font-bold text-amber-300 font-mono tabular-nums">
                      {duplicateReport.exactHashGroupCount}
                    </strong>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <span className="text-[11px] text-slate-400 block">Metadata / File</span>
                    <strong className="text-lg font-bold text-cyan-300 font-mono tabular-nums">
                      {duplicateReport.metadataGroupCount + duplicateReport.fileMatchGroupCount}
                    </strong>
                  </div>
                </div>

                {duplicateReport.groups.length === 0 ? (
                  <div className="p-8 text-center rounded-xl bg-slate-900/60 border border-slate-800 space-y-2">
                    <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
                    <p className="text-sm font-bold text-white">No Duplicate Songs Detected</p>
                    <p className="text-xs text-slate-400">
                      All {duplicateReport.totalTracks} tracks in {activeCategoryMeta.title} have unique hashes and distinct metadata.
                    </p>
                  </div>
                ) : (
                  <div className="space-y-3">
                    {paginatedDuplicateGroups.map((group) => (
                      <div
                        key={group.id}
                        className="p-3.5 sm:p-4 rounded-xl bg-slate-900/90 border border-slate-800 space-y-3 min-w-0"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
                          <div className="min-w-0">
                            <span className="text-xs font-bold text-amber-300">{group.reasonLabel}</span>
                            <p className="text-xs text-slate-400 mt-0.5 break-words">{group.details}</p>
                          </div>
                          <span className="text-[11px] font-mono tabular-nums text-slate-300 shrink-0">
                            {group.tracks.length} tracks ({group.confidence})
                          </span>
                        </div>

                        <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg bg-slate-950">
                          {group.tracks.map((track) => (
                            <div
                              key={track.id}
                              className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs min-w-0"
                            >
                              <div className="min-w-0 space-y-0.5">
                                <p className="font-semibold text-white truncate">
                                  {track.title} — <span className="text-slate-300 font-normal">{track.artist}</span>
                                </p>
                                <p className="text-[11px] font-mono text-slate-400 break-all">
                                  {track.file_name} · ID: {track.id}
                                  {track.file_hash ? ` · Hash: ${track.file_hash.slice(0, 18)}...` : ''}
                                </p>
                              </div>
                              <div className="flex items-center gap-3 shrink-0 font-mono tabular-nums text-[11px] text-slate-400">
                                <span>
                                  {track.file_size
                                    ? `${(track.file_size / (1024 * 1024)).toFixed(2)} MB`
                                    : 'N/A'}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedSongId(track.id);
                                    setSubTab('metadata_assistant');
                                  }}
                                  className="px-2.5 py-1 rounded-md bg-slate-900 hover:bg-slate-800 border border-slate-700 text-cyan-300 font-sans font-semibold cursor-pointer"
                                >
                                  Inspect
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}

                    {duplicateReport.groups.length > DIAGNOSTICS_PAGE_SIZE && (
                      <div className="flex items-center justify-between pt-2 text-xs text-slate-400">
                        <span className="font-mono">
                          Page {duplicatePage + 1} / {Math.ceil(duplicateReport.groups.length / DIAGNOSTICS_PAGE_SIZE)}
                        </span>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={() => setDuplicatePage((p) => Math.max(0, p - 1))}
                            disabled={duplicatePage === 0}
                            className="min-h-[34px] px-3 py-1 rounded-lg bg-slate-900 border border-slate-800 disabled:opacity-40 cursor-pointer"
                          >
                            Prev
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setDuplicatePage((p) =>
                                Math.min(Math.ceil(duplicateReport.groups.length / DIAGNOSTICS_PAGE_SIZE) - 1, p + 1)
                              )
                            }
                            disabled={(duplicatePage + 1) * DIAGNOSTICS_PAGE_SIZE >= duplicateReport.groups.length}
                            className="min-h-[34px] px-3 py-1 rounded-lg bg-slate-900 border border-slate-800 disabled:opacity-40 cursor-pointer"
                          >
                            Next
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* =========================================================================
            TOOL 4: PAGINATED MUSIC QUALITY CHECKER
           ========================================================================= */}
        {subTab === 'quality_checker' && (
          <div className="space-y-4 min-w-0">
            <div className="p-3.5 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div className="space-y-2 min-w-0">
                <div>
                  <h3 className="text-sm font-bold text-white">Catalog Music Quality Checker ({activeCategoryMeta.title})</h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Detects missing artwork, incomplete or messy metadata, invalid audio formats, and broken audio URLs.
                  </p>
                </div>
                <label className="inline-flex items-start sm:items-center gap-2 text-xs text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={checkLiveAudioUrls}
                    onChange={(e) => setCheckLiveAudioUrls(e.target.checked)}
                    disabled={isAuditingQuality}
                    className="rounded border-slate-600 bg-slate-950 text-cyan-500 mt-0.5 sm:mt-0"
                  />
                  <span>Probe live audio file URL reachability (HTTP HEAD/Range)</span>
                </label>
              </div>

              <button
                type="button"
                onClick={handleRunQualityAudit}
                disabled={isLoadingSongs || isAuditingQuality || songs.length === 0}
                className="min-h-[42px] px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center justify-center gap-2 disabled:opacity-50 cursor-pointer shrink-0 transition"
              >
                <ShieldCheck className={`w-4 h-4 ${isAuditingQuality ? 'animate-pulse' : ''}`} />
                <span>
                  {isAuditingQuality
                    ? qualityProgress
                      ? `Checking Audio (${qualityProgress.done}/${qualityProgress.total})...`
                      : 'Running Audit...'
                    : 'Run Quality Check'}
                </span>
              </button>
            </div>

            {qualityReport && (
              <>
                <div className="grid grid-cols-2 lg:grid-cols-5 gap-2.5">
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <span className="text-[11px] text-slate-400 block">Healthy Tracks</span>
                    <strong className="text-lg font-bold text-emerald-400 font-mono tabular-nums">
                      {qualityReport.healthyTracks} / {qualityReport.totalTracks}
                    </strong>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <span className="text-[11px] text-slate-400 block">Missing Covers</span>
                    <strong className="text-lg font-bold text-amber-300 font-mono tabular-nums">
                      {qualityReport.countsByCategory.missing_cover}
                    </strong>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <span className="text-[11px] text-slate-400 block">Metadata Issues</span>
                    <strong className="text-lg font-bold text-amber-300 font-mono tabular-nums">
                      {qualityReport.countsByCategory.missing_metadata}
                    </strong>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <span className="text-[11px] text-slate-400 block">Broken Audio</span>
                    <strong className="text-lg font-bold text-rose-400 font-mono tabular-nums">
                      {qualityReport.countsByCategory.inaccessible_audio}
                    </strong>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800 col-span-2 lg:col-span-1">
                    <span className="text-[11px] text-slate-400 block">Invalid Formats</span>
                    <strong className="text-lg font-bold text-rose-400 font-mono tabular-nums">
                      {qualityReport.countsByCategory.invalid_format}
                    </strong>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        { id: 'all_issues', label: `All Issues (${qualityReport.tracksWithIssuesCount})` },
                        { id: 'missing_cover', label: `Missing Cover (${qualityReport.countsByCategory.missing_cover})` },
                        { id: 'missing_metadata', label: `Metadata (${qualityReport.countsByCategory.missing_metadata})` },
                        { id: 'inaccessible_audio', label: `Audio (${qualityReport.countsByCategory.inaccessible_audio})` },
                        { id: 'invalid_format', label: `Format (${qualityReport.countsByCategory.invalid_format})` },
                        { id: 'healthy', label: `Healthy (${qualityReport.healthyTracks})` },
                      ] as const
                    ).map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => {
                          setQualityFilter(f.id);
                          setQualityPage(0);
                        }}
                        className={`min-h-[34px] px-2.5 py-1.5 rounded-lg border text-xs font-medium cursor-pointer transition ${
                          qualityFilter === f.id
                            ? 'bg-slate-800 border-cyan-400/70 text-cyan-200'
                            : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>

                  {qualityReport.countsByCategory.missing_cover > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        void handleScanExistingSongs('current');
                        setSubTab('artwork_pipeline');
                      }}
                      className="min-h-[36px] px-3 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs cursor-pointer"
                    >
                      Queue Missing Covers
                    </button>
                  )}
                </div>

                {filteredQualityItems.length === 0 ? (
                  <div className="p-8 text-center rounded-xl bg-slate-900/60 border border-slate-800 space-y-2">
                    <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
                    <p className="text-sm font-bold text-white">No Tracks Match This Filter</p>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {paginatedQualityItems.map((entry) => (
                      <div
                        key={entry.song.id}
                        className="p-3.5 sm:p-4 rounded-xl bg-slate-900/90 border border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-3 min-w-0"
                      >
                        <div className="min-w-0 space-y-1.5">
                          <div className="flex items-center gap-2 min-w-0">
                            <Music className="w-4 h-4 text-slate-400 shrink-0" />
                            <p className="text-xs font-bold text-white truncate">
                              {entry.song.title} — <span className="font-normal text-slate-300">{entry.song.artist}</span>
                            </p>
                          </div>

                          {entry.issues.length === 0 ? (
                            <p className="text-xs text-emerald-400">All quality checks passed.</p>
                          ) : (
                            <ul className="space-y-1">
                              {entry.issues.map((iss, idx) => (
                                <li
                                  key={`${iss.code}_${idx}`}
                                  className={`text-xs flex items-start gap-1.5 break-words ${
                                    iss.severity === 'error' ? 'text-rose-300' : 'text-amber-200'
                                  }`}
                                >
                                  <FileWarning className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                                  <span>{iss.message}</span>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedSongId(entry.song.id);
                              setSubTab('metadata_assistant');
                            }}
                            className="min-h-[34px] px-3 py-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700 text-xs font-medium text-cyan-300 cursor-pointer"
                          >
                            Edit Metadata
                          </button>
                        </div>
                      </div>
                    ))}

                    {filteredQualityItems.length > DIAGNOSTICS_PAGE_SIZE && (
                      <div className="flex items-center justify-between pt-2 text-xs text-slate-400">
                        <span className="font-mono">
                          Page {qualityPage + 1} / {Math.ceil(filteredQualityItems.length / DIAGNOSTICS_PAGE_SIZE)} ({filteredQualityItems.length} tracks)
                        </span>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={() => setQualityPage((p) => Math.max(0, p - 1))}
                            disabled={qualityPage === 0}
                            className="min-h-[34px] px-3 py-1 rounded-lg bg-slate-900 border border-slate-800 disabled:opacity-40 cursor-pointer"
                          >
                            Prev
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setQualityPage((p) =>
                                Math.min(Math.ceil(filteredQualityItems.length / DIAGNOSTICS_PAGE_SIZE) - 1, p + 1)
                              )
                            }
                            disabled={(qualityPage + 1) * DIAGNOSTICS_PAGE_SIZE >= filteredQualityItems.length}
                            className="min-h-[34px] px-3 py-1 rounded-lg bg-slate-900 border border-slate-800 disabled:opacity-40 cursor-pointer"
                          >
                            Next
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* =========================================================================
            TOOL 5: AI PROVIDERS & SERVER API SETTINGS (CLOUDFLARE + OPTIONAL GEMINI)
           ========================================================================= */}
        {subTab === 'provider_settings' && (
          <div className="space-y-5 min-w-0">
            {/* Primary Artwork Provider: Cloudflare Workers AI */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 min-w-0">
              <div className="lg:col-span-7 p-3.5 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 space-y-4 min-w-0">
                <div className="flex flex-wrap items-start justify-between gap-2 min-w-0">
                  <div className="min-w-0 flex-1">
                    <h3 className="text-sm font-bold text-white flex items-center gap-2">
                      <Cloud className="w-4 h-4 text-cyan-400 shrink-0" />
                      <span className="break-words">Cloudflare Workers AI — Cover Generation</span>
                    </h3>
                    <p className="text-[11px] font-mono text-cyan-300/90 mt-1 break-all">
                      @cf/black-forest-labs/flux-1-schnell
                    </p>
                  </div>

                  <span
                    data-testid="cloudflare-lifecycle-badge"
                    className={`px-2.5 py-1 rounded-md border text-[11px] font-mono font-bold inline-flex items-center gap-1.5 shrink-0 ${cfLifecycleBadge.tone}`}
                  >
                    <span className={`w-2 h-2 rounded-full ${cfLifecycleBadge.dot}`} />
                    <span>{cfLifecycleBadge.label}</span>
                  </span>
                </div>

                <p className="text-xs text-slate-400 leading-relaxed">
                  Primary square cover generator using Cloudflare&apos;s free Neurons tier (no Google billing required). Credentials are stored strictly server-side inside <code className="font-mono text-slate-300">jtec_main</code> (<code className="font-mono text-slate-300">public.admin_server_secrets</code>).
                </p>

                {cfLoadError && (
                  <div className="p-3.5 rounded-lg bg-rose-950/45 border border-rose-500/40 text-xs text-rose-200 space-y-1">
                    <p className="font-semibold text-rose-100">Unable to verify server status</p>
                    <p className="break-words">{cfLoadError}</p>
                  </div>
                )}

                {cfStatus && (!cfStatus.secretsTableReady || !cfStatus.queueTablesReady) && (
                  <div className="p-3.5 rounded-lg bg-amber-950/40 border border-amber-500/35 text-xs text-amber-200 space-y-1">
                    <p className="font-semibold">Database Migration Required Before Saving</p>
                    <p className="text-amber-200/85 break-words">
                      Run <code className="font-mono text-amber-100 break-all">supabase/migrations/004_ai_music_manager_secrets.sql</code> and{' '}
                      <code className="font-mono text-amber-100 break-all">supabase/migrations/005_ai_artwork_pipeline.sql</code> in JTEC Main SQL Editor and redeploy <code className="font-mono text-amber-100">music-admin</code>.
                    </p>
                  </div>
                )}

                <form onSubmit={handleSaveCloudflareConfig} className="space-y-3">
                  <div className="space-y-1.5">
                    <label htmlFor="cf-account-id-input" className="text-xs font-medium text-slate-300 block">
                      CLOUDFLARE_ACCOUNT_ID
                    </label>
                    <input
                      id="cf-account-id-input"
                      type="text"
                      value={cfAccountInput}
                      onChange={(e) => setCfAccountInput(e.target.value)}
                      placeholder={
                        cfStatus?.accountIdHint
                          ? `Replace saved Account ID (${cfStatus.accountIdHint})`
                          : 'Paste Cloudflare Account ID (32-char hex)...'
                      }
                      autoComplete="off"
                      spellCheck={false}
                      className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="cf-api-token-input" className="text-xs font-medium text-slate-300 block">
                      CLOUDFLARE_API_TOKEN
                    </label>
                    <div className="relative flex items-center">
                      <input
                        id="cf-api-token-input"
                        type={showCfToken ? 'text' : 'password'}
                        value={cfTokenInput}
                        onChange={(e) => setCfTokenInput(e.target.value)}
                        placeholder={
                          cfStatus?.tokenHint
                            ? `Replace saved API Token (${cfStatus.tokenHint})`
                            : 'Paste Workers AI API Token...'
                        }
                        autoComplete="off"
                        spellCheck={false}
                        className="w-full min-h-[42px] pl-3 pr-10 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400"
                      />
                      <button
                        type="button"
                        onClick={() => setShowCfToken((v) => !v)}
                        className="absolute right-2.5 p-1.5 text-slate-400 hover:text-white cursor-pointer"
                        aria-label={showCfToken ? 'Hide token' : 'Show token'}
                      >
                        {showCfToken ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="submit"
                      disabled={!cfAccountInput.trim() || !cfTokenInput.trim() || isSavingCf || isTestingCf || isRemovingCf}
                      className="min-h-[42px] px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center gap-2 disabled:opacity-50 cursor-pointer transition"
                    >
                      <Check className="w-4 h-4" />
                      <span>{isSavingCf ? 'Saving...' : 'Save Cloudflare Config'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleTestCloudflareConnection}
                      disabled={isTestingCf || isSavingCf || isRemovingCf}
                      className="min-h-[42px] px-4 py-2 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700 text-xs font-semibold text-white flex items-center gap-2 disabled:opacity-50 cursor-pointer transition"
                    >
                      <Radio className={`w-4 h-4 text-cyan-400 ${isTestingCf ? 'animate-pulse' : ''}`} />
                      <span>{isTestingCf ? 'Testing...' : 'Test Connection'}</span>
                    </button>

                    {cfStatus?.hasDatabaseConfig && !confirmRemoveCf && (
                      <button
                        type="button"
                        onClick={() => setConfirmRemoveCf(true)}
                        disabled={isRemovingCf || isSavingCf}
                        className="min-h-[42px] px-3.5 py-2 rounded-lg bg-rose-950/50 hover:bg-rose-900/60 border border-rose-500/35 text-xs font-semibold text-rose-200 flex items-center gap-1.5 cursor-pointer transition"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Remove</span>
                      </button>
                    )}

                    {confirmRemoveCf && (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={handleRemoveCloudflareConfig}
                          disabled={isRemovingCf}
                          className="min-h-[40px] px-3.5 py-2 rounded-lg bg-rose-500 hover:bg-rose-400 text-slate-950 font-bold text-xs cursor-pointer"
                        >
                          {isRemovingCf ? 'Removing...' : 'Confirm Remove'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRemoveCf(false)}
                          className="min-h-[40px] px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-300 cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                </form>

                {cfTestResult && !cfTestError && (
                  <div className="p-3.5 rounded-lg bg-emerald-950/40 border border-emerald-500/35 text-xs text-emerald-200 space-y-1">
                    <p className="font-semibold text-emerald-300">CONNECTED — FLUX.1 schnell Live Check Passed</p>
                    <p className="font-mono text-[11px] text-emerald-100/90 tabular-nums break-all">
                      Model: {cfTestResult.model} · Latency: {cfTestResult.latencyMs} ms
                    </p>
                  </div>
                )}

                {cfTestError && (
                  <div className="p-3.5 rounded-lg bg-rose-950/45 border border-rose-500/40 text-xs text-rose-200 space-y-1">
                    <p className="font-semibold text-rose-100">CONNECTION FAILED</p>
                    <p className="break-words">{cfTestError}</p>
                    {isCfConfigured && (
                      <p className="text-[11px] text-rose-200/80">
                        Your saved credentials remain preserved on the server until you replace or remove them.
                      </p>
                    )}
                  </div>
                )}
              </div>

              {/* Authoritative Cloudflare Server Status Panel */}
              <div className="lg:col-span-5 p-3.5 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 space-y-3 text-xs min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="font-bold text-white">Cloudflare Server Status</h4>
                  <button
                    type="button"
                    onClick={refreshProviderStatuses}
                    disabled={isLoadingCfStatus}
                    className="text-cyan-300 hover:text-cyan-200 flex items-center gap-1 cursor-pointer shrink-0"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isLoadingCfStatus ? 'animate-spin' : ''}`} />
                    <span>Refresh</span>
                  </button>
                </div>

                <div className="space-y-2 pt-2 border-t border-slate-800">
                  <div className="flex items-center justify-between gap-2 py-1">
                    <span className="text-slate-400">Overall State</span>
                    <span className={`font-mono font-bold px-2 py-0.5 rounded border text-[11px] ${cfLifecycleBadge.tone}`}>
                      {cfLifecycleBadge.label}
                    </span>
                  </div>

                  {/* Separate Account ID State */}
                  <div className="p-2.5 rounded-lg bg-slate-950 border border-slate-800 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-300 font-medium">Account ID</span>
                      <span
                        className={`font-mono font-semibold text-[11px] ${
                          isCfAccountConfigured ? 'text-emerald-300' : 'text-amber-300'
                        }`}
                      >
                        {isCfAccountConfigured ? 'SAVED' : 'NOT CONFIGURED'}
                      </span>
                    </div>
                    <p className="font-mono text-[11px] text-slate-400 break-all">
                      {isCfAccountConfigured && cfStatus?.accountIdHint
                        ? `${cfStatus.accountIdHint} (${cfStatus.accountIdSource || cfStatus.source})`
                        : 'Not added'}
                    </p>
                  </div>

                  {/* Separate API Token State */}
                  <div className="p-2.5 rounded-lg bg-slate-950 border border-slate-800 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-300 font-medium">API Token</span>
                      <span
                        className={`font-mono font-semibold text-[11px] ${
                          isCfTokenConfigured ? 'text-emerald-300' : 'text-amber-300'
                        }`}
                      >
                        {isCfTokenConfigured ? 'SAVED' : 'NOT CONFIGURED'}
                      </span>
                    </div>
                    <p className="font-mono text-[11px] text-slate-400 break-all">
                      {isCfTokenConfigured && cfStatus?.tokenHint
                        ? `${cfStatus.tokenHint} (${cfStatus.apiTokenSource || cfStatus.source})`
                        : 'Not added'}
                    </p>
                  </div>

                  <div className="flex flex-col gap-0.5 py-1">
                    <span className="text-slate-400">Model</span>
                    <span className="font-mono text-slate-200 break-all">@cf/black-forest-labs/flux-1-schnell</span>
                  </div>

                  {cfStatus?.updatedAt && (
                    <div className="flex items-center justify-between gap-2 py-1">
                      <span className="text-slate-400">Last Saved</span>
                      <span className="font-mono text-[11px] text-slate-300 tabular-nums text-right">
                        {new Date(cfStatus.updatedAt).toLocaleString()}
                      </span>
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2 py-1">
                    <span className="text-slate-400">Storage Location</span>
                    <span className="font-mono text-[11px] text-slate-200 text-right">
                      {cfStatus?.hasDatabaseConfig ? 'Server DB (admin_server_secrets)' : cfStatus?.hasEnvConfig ? 'Edge Env Secret' : 'Server DB'}
                    </span>
                  </div>
                </div>

                <div className="p-3 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-slate-400 space-y-1.5 leading-relaxed">
                  <p className="font-semibold text-slate-200">Security Isolation</p>
                  <p>• Always fetched fresh from the server on portal load; never cached in browser storage.</p>
                  <p>• Stored strictly in <code className="text-slate-300 break-all">public.admin_server_secrets</code> on <code className="text-slate-300">jtec_main</code>.</p>
                </div>
              </div>
            </div>

            {/* Optional Gemini Text Analysis Settings */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 min-w-0">
              <div className="lg:col-span-7 p-3.5 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 space-y-4 min-w-0">
                <div>
                  <h3 className="text-sm font-bold text-white flex items-center gap-2">
                    <Lock className="w-4 h-4 text-cyan-400 shrink-0" />
                    <span>Gemini API Settings (Optional Text Metadata &amp; Mood)</span>
                  </h3>
                  <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                    Used strictly for optional text metadata enrichment during song analysis. Cover generation uses Cloudflare FLUX.1 schnell and never requires Gemini or Google billing.
                  </p>
                </div>

                <form onSubmit={handleSaveGeminiKey} className="space-y-3">
                  <div className="space-y-1.5">
                    <label htmlFor="gemini-api-key-input" className="text-xs font-medium text-slate-300 block">
                      Gemini API Key (Optional)
                    </label>
                    <div className="relative flex items-center">
                      <input
                        id="gemini-api-key-input"
                        type={showApiKeyInput ? 'text' : 'password'}
                        value={apiKeyInput}
                        onChange={(e) => setApiKeyInput(e.target.value)}
                        placeholder={
                          geminiStatus?.hasDatabaseKey
                            ? `Replace saved key (${geminiStatus.keyHint || 'saved'})`
                            : 'Paste optional Gemini API key (server-side only)...'
                        }
                        autoComplete="off"
                        spellCheck={false}
                        className="w-full min-h-[42px] pl-3 pr-10 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400"
                      />
                      <button
                        type="button"
                        onClick={() => setShowApiKeyInput((v) => !v)}
                        className="absolute right-2.5 p-1.5 text-slate-400 hover:text-white cursor-pointer"
                        aria-label={showApiKeyInput ? 'Hide API key' : 'Show API key'}
                      >
                        {showApiKeyInput ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="submit"
                      disabled={!apiKeyInput.trim() || isSavingKey || isTestingKey || isRemovingKey}
                      className="min-h-[42px] px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center gap-2 disabled:opacity-50 cursor-pointer transition"
                    >
                      <Check className="w-4 h-4" />
                      <span>{isSavingKey ? 'Saving...' : 'Save Gemini Key'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleTestGeminiConnection}
                      disabled={isTestingKey || isSavingKey || isRemovingKey}
                      className="min-h-[42px] px-4 py-2 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700 text-xs font-semibold text-white flex items-center gap-2 disabled:opacity-50 cursor-pointer transition"
                    >
                      <Radio className={`w-4 h-4 text-cyan-400 ${isTestingKey ? 'animate-pulse' : ''}`} />
                      <span>{isTestingKey ? 'Testing...' : 'Test Gemini'}</span>
                    </button>

                    {geminiStatus?.hasDatabaseKey && !confirmRemoveKey && (
                      <button
                        type="button"
                        onClick={() => setConfirmRemoveKey(true)}
                        disabled={isRemovingKey || isSavingKey}
                        className="min-h-[42px] px-3.5 py-2 rounded-lg bg-rose-950/50 hover:bg-rose-900/60 border border-rose-500/35 text-xs font-semibold text-rose-200 flex items-center gap-1.5 cursor-pointer transition"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Remove Key</span>
                      </button>
                    )}

                    {confirmRemoveKey && (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={handleRemoveGeminiKey}
                          disabled={isRemovingKey}
                          className="min-h-[40px] px-3.5 py-2 rounded-lg bg-rose-500 hover:bg-rose-400 text-slate-950 font-bold text-xs cursor-pointer"
                        >
                          {isRemovingKey ? 'Removing...' : 'Confirm Remove'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRemoveKey(false)}
                          className="min-h-[40px] px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-slate-300 cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                </form>

                {testResult && (
                  <div className="p-3.5 rounded-lg bg-emerald-950/40 border border-emerald-500/30 text-xs text-emerald-200 space-y-1">
                    <p className="font-semibold text-emerald-300">Gemini Connection Test Succeeded</p>
                    <p className="font-mono text-[11px] text-emerald-100/90 tabular-nums break-all">
                      Model: {testResult.model} · Source: {testResult.source} · Latency: {testResult.latencyMs} ms
                    </p>
                  </div>
                )}
              </div>

              <div className="lg:col-span-5 p-3.5 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 space-y-3 text-xs min-w-0">
                <h4 className="font-bold text-white">Gemini Text Server Status</h4>
                <div className="space-y-2 pt-1 border-t border-slate-800">
                  <div className="flex items-center justify-between py-1">
                    <span className="text-slate-400">Status</span>
                    <span className={isGeminiConfigured ? 'text-emerald-300 font-semibold' : 'text-amber-300 font-semibold'}>
                      {isGeminiConfigured ? 'SAVED' : 'NOT CONFIGURED (Optional)'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between py-1">
                    <span className="text-slate-400">Source</span>
                    <span className="font-mono text-slate-200">{geminiStatus?.source || 'none'}</span>
                  </div>
                  <div className="flex items-center justify-between py-1">
                    <span className="text-slate-400">Masked Hint</span>
                    <span className="font-mono text-slate-200">{geminiStatus?.keyHint || 'Not added'}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Compact Fixed Bottom 5-Icon Navigation Bar INSIDE AI Music Manager Panel */}
      <nav
        aria-label="AI Music Manager tools"
        className="shrink-0 sticky bottom-0 z-20 rounded-t-xl sm:rounded-xl border border-slate-800 bg-slate-950/95 backdrop-blur-md px-1 pt-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))] grid grid-cols-5 gap-0.5 sm:gap-1"
      >
        {AI_MANAGER_NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = subTab === item.id;
          const showAlertDot =
            (item.id === 'provider_settings' &&
              !isLoadingCfStatus &&
              (!isCfConfigured || Boolean(cfLoadError) || Boolean(cfTestError))) ||
            (item.id === 'artwork_pipeline' && unreadNotifications > 0);

          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setSubTab(item.id);
                setBannerError(null);
              }}
              aria-label={item.label}
              aria-current={active ? 'page' : undefined}
              aria-pressed={active}
              title={item.label}
              className={`relative w-full min-w-0 min-h-[48px] py-1.5 px-0.5 rounded-lg border transition flex flex-col items-center justify-center gap-1 cursor-pointer active:scale-95 ${
                active
                  ? 'bg-cyan-500/15 border-cyan-500/45 text-cyan-300'
                  : 'bg-transparent border-transparent text-slate-400 hover:text-slate-100 hover:bg-slate-900/70'
              }`}
            >
              <Icon className="w-4 h-4 sm:w-5 sm:h-5 shrink-0" />
              <span className="text-[10px] leading-none font-medium truncate max-w-full">
                {item.shortLabel}
              </span>
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute bottom-0.5 left-1/2 -translate-x-1/2 w-4 h-0.5 rounded-full bg-cyan-400"
                />
              )}
              {showAlertDot && (
                <span
                  aria-hidden="true"
                  className={`absolute top-1 right-1.5 w-2 h-2 rounded-full ${
                    item.id === 'artwork_pipeline'
                      ? 'bg-cyan-400'
                      : cfLoadError || cfTestError
                      ? 'bg-rose-400'
                      : 'bg-amber-400'
                  }`}
                />
              )}
            </button>
          );
        })}
      </nav>

      {/* Artwork Preview & Approval Modal */}
      {previewJob && (() => {
        const meta =
          previewJob.meta ||
          parseArtworkJobMeta(
            previewJob.prompt_summary,
            previewJob.status,
            Boolean(previewJob.generated_cover_url),
            previewJob.analyzed_genre,
            previewJob.analyzed_mood
          );
        const isApplied = meta.applied || meta.reviewStatus === 'applied' || meta.reviewStatus === 'approved';
        const isRejected = meta.reviewStatus === 'rejected';
        const statusLabel = isRejected ? 'REJECTED' : isApplied ? 'APPLIED' : 'PENDING REVIEW';
        const statusTone = isRejected
          ? 'bg-rose-950/70 border-rose-500/40 text-rose-200'
          : isApplied
          ? 'bg-emerald-950/70 border-emerald-500/40 text-emerald-200'
          : 'bg-amber-950/70 border-amber-500/40 text-amber-200';

        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Artwork Cover Preview"
            className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4"
          >
            <div className="w-full sm:max-w-2xl max-h-[92vh] overflow-y-auto rounded-t-2xl sm:rounded-2xl bg-slate-900 border border-slate-700 p-4 sm:p-5 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm sm:text-base font-bold text-white truncate">
                      {previewJob.song_title || 'Generated Cover'}
                    </h3>
                    <span className={`px-2 py-0.5 rounded border text-[10px] font-mono font-bold uppercase ${statusTone}`}>
                      {statusLabel}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 truncate mt-0.5">
                    {previewJob.song_artist || 'Unknown Artist'} · {previewJob.target_project}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setPreviewJob(null)}
                  aria-label="Close preview"
                  className="p-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-300 hover:text-white cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className={`grid grid-cols-1 sm:grid-cols-2 gap-3`}>
                <div className="space-y-1.5">
                  <span className="text-[11px] font-medium text-cyan-300 block">
                    Generated Cover (1:1)
                  </span>
                  <div className="aspect-square w-full rounded-xl overflow-hidden bg-slate-950 border border-slate-800">
                    {previewJob.generated_cover_url ? (
                      <img
                        src={previewJob.generated_cover_url}
                        alt={previewJob.song_title || 'Generated cover'}
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center">
                        <ImageIcon className="w-8 h-8 text-slate-600" />
                      </div>
                    )}
                  </div>
                </div>

                {meta.previousCoverUrl && hasValidRealCoverUrl(meta.previousCoverUrl) ? (
                  <div className="space-y-1.5">
                    <span className="text-[11px] font-medium text-slate-400 block">
                      Existing Song Cover (Protected)
                    </span>
                    <div className="aspect-square w-full rounded-xl overflow-hidden bg-slate-950 border border-slate-800">
                      <img
                        src={meta.previousCoverUrl}
                        alt="Existing song cover"
                        className="w-full h-full object-cover"
                      />
                    </div>
                  </div>
                ) : (
                  <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 text-xs space-y-2 flex flex-col justify-between">
                    <div className="space-y-1.5">
                      <p className="text-[11px] uppercase font-mono text-slate-400">Artwork Details</p>
                      <p className="text-slate-200">
                        <span className="text-slate-400">Character:</span> {meta.character || 'Auto'}
                        {meta.scenarioType ? ` · ${meta.scenarioType}` : ''}
                      </p>
                      <p className="text-slate-200"><span className="text-slate-400">Style:</span> {meta.style}</p>
                      {previewJob.analyzed_mood && (
                        <p className="text-slate-200"><span className="text-slate-400">Mood:</span> {previewJob.analyzed_mood}</p>
                      )}
                      {meta.expression && (
                        <p className="text-slate-200"><span className="text-slate-400">Expression:</span> {meta.expression}</p>
                      )}
                      {meta.pose && (
                        <p className="text-slate-200"><span className="text-slate-400">Pose:</span> {meta.pose}</p>
                      )}
                      {meta.cameraAngle && (
                        <p className="text-slate-200"><span className="text-slate-400">Camera:</span> {meta.cameraAngle}</p>
                      )}
                      {meta.scene && (
                        <p className="text-slate-200"><span className="text-slate-400">Scene:</span> {meta.scene}</p>
                      )}
                      {meta.lighting && (
                        <p className="text-slate-200"><span className="text-slate-400">Lighting:</span> {meta.lighting}</p>
                      )}
                      {meta.composition && (
                        <p className="text-slate-200"><span className="text-slate-400">Composition:</span> {meta.composition}</p>
                      )}
                      {meta.reusedFromJobId && (
                        <p className="text-amber-300 text-[11px]">Explicitly reused from job {meta.reusedFromJobId}</p>
                      )}
                      {meta.analysisSummary && (
                        <p className="text-cyan-300/90 text-[11px]">{meta.analysisSummary}</p>
                      )}
                    </div>
                    <p className="text-[11px] font-mono text-slate-400 pt-2 border-t border-slate-800">
                      Generated: {new Date(previewJob.completed_at || previewJob.updated_at).toLocaleString()}
                    </p>
                  </div>
                )}
              </div>

              {meta.previousCoverUrl && hasValidRealCoverUrl(meta.previousCoverUrl) && (
                <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 text-xs space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-[11px] uppercase font-mono text-slate-400">Artwork Details</p>
                    <p className="text-[11px] font-mono text-slate-400">
                      {new Date(previewJob.completed_at || previewJob.updated_at).toLocaleString()}
                    </p>
                  </div>
                  <p className="text-slate-200">
                    <span className="text-slate-400">Character:</span> {meta.character || 'Auto'}
                    {meta.scenarioType ? ` (${meta.scenarioType})` : ''} · <span className="text-slate-400">Style:</span> {meta.style}
                  </p>
                  {(previewJob.analyzed_mood || meta.expression) && (
                    <p className="text-slate-200">
                      {previewJob.analyzed_mood ? <><span className="text-slate-400">Mood:</span> {previewJob.analyzed_mood} </> : null}
                      {meta.expression ? <><span className="text-slate-400">· Expression:</span> {meta.expression}</> : null}
                    </p>
                  )}
                  {meta.pose && <p className="text-slate-200"><span className="text-slate-400">Pose:</span> {meta.pose}</p>}
                  {meta.cameraAngle && <p className="text-slate-200"><span className="text-slate-400">Camera:</span> {meta.cameraAngle}</p>}
                  {meta.scene && <p className="text-slate-200"><span className="text-slate-400">Scene:</span> {meta.scene}</p>}
                  {meta.lighting && <p className="text-slate-200"><span className="text-slate-400">Lighting:</span> {meta.lighting}</p>}
                  {meta.composition && <p className="text-slate-200"><span className="text-slate-400">Composition:</span> {meta.composition}</p>}
                  {meta.reusedFromJobId && (
                    <p className="text-amber-300 text-[11px]">Explicitly reused from job {meta.reusedFromJobId}</p>
                  )}
                  {meta.analysisSummary && <p className="text-cyan-300/90 text-[11px]">{meta.analysisSummary}</p>}
                </div>
              )}

              {(meta.researchStatus || meta.researchSummary || (meta.researchSources && meta.researchSources.length > 0) || meta.researchError) && (
                <div className="p-3 rounded-xl bg-slate-950 border border-emerald-500/25 space-y-1.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-[11px] font-mono uppercase text-emerald-300">Character Research</p>
                    <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono">
                      {meta.researchMethod && (
                        <span className="text-slate-400">
                          {meta.researchMethod === 'gemini_google_search'
                            ? 'Google Search Grounded'
                            : 'Reference Web Lookup'}
                          {meta.researchCached ? ' · Cached' : ''}
                        </span>
                      )}
                      {meta.researchStatus && meta.researchStatus !== 'idle' && (
                        <span
                          className={`px-1.5 py-0.5 rounded border ${
                            meta.researchStatus === 'RESEARCH_FAILED' ||
                            meta.researchStatus === 'GENERATION_FAILED' ||
                            meta.researchStatus === 'UPLOAD_FAILED'
                              ? 'text-rose-300 border-rose-500/40 bg-rose-500/10'
                              : 'text-emerald-300 border-emerald-500/35 bg-emerald-500/10'
                          }`}
                        >
                          {resolveResearchDisplayLabel(meta.researchStatus)}
                        </span>
                      )}
                    </div>
                  </div>
                  {meta.researchSummary && (
                    <p className="text-slate-300 leading-relaxed break-words">{meta.researchSummary}</p>
                  )}
                  {meta.researchError && (
                    <p className="text-rose-300 leading-relaxed break-words">{meta.researchError}</p>
                  )}
                  {meta.researchSources && meta.researchSources.length > 0 && (
                    <div className="flex flex-wrap gap-x-3 gap-y-1 pt-1">
                      {meta.researchSources.map((src) => (
                        <a
                          key={src.url}
                          href={src.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[11px] text-cyan-300 hover:text-cyan-200 underline underline-offset-2"
                        >
                          <span>
                            {src.domain || src.title} ({src.trustTier})
                          </span>
                          <ExternalLink className="w-3 h-3 shrink-0" />
                        </a>
                      ))}
                    </div>
                  )}
                  {meta.researchedAt && (
                    <p className="text-[10px] font-mono text-slate-500">
                      Researched: {new Date(meta.researchedAt).toLocaleString()}
                    </p>
                  )}
                </div>
              )}

              {meta.prompt && (
                <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-1 text-xs">
                  <p className="text-[11px] font-mono uppercase text-slate-400">Final Image Prompt</p>
                  <p className="text-slate-300 leading-relaxed break-words">{meta.prompt}</p>
                </div>
              )}

              <div className="space-y-1.5">
                <label htmlFor="artwork-review-note" className="text-xs font-medium text-slate-300 block">
                  Review Note (optional)
                </label>
                <input
                  id="artwork-review-note"
                  type="text"
                  value={reviewNoteInput}
                  onChange={(e) => setReviewNoteInput(e.target.value)}
                  placeholder="Optional note for approval or rejection..."
                  className="w-full min-h-[38px] px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400"
                />
              </div>

              {previewJob.target_project === activeCategory && songs.length > 1 && previewJob.generated_cover_url && (
                <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 space-y-2 text-xs">
                  <label htmlFor="artwork-manual-reuse-select" className="text-[11px] font-medium text-slate-300 block">
                    Manual Reuse (only assign this image to another track if you choose)
                  </label>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <select
                      id="artwork-manual-reuse-select"
                      value={reuseTargetSongId}
                      onChange={(e) => setReuseTargetSongId(e.target.value)}
                      className="flex-1 min-h-[38px] px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-cyan-400"
                    >
                      <option value="">Select another track in {activeCategoryMeta.title}...</option>
                      {songs
                        .filter((s) => s.id !== previewJob.song_id)
                        .map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.title} — {s.artist || 'Unknown'}
                          </option>
                        ))}
                    </select>
                    <button
                      type="button"
                      onClick={() => handleReuseExistingArtwork(previewJob)}
                      disabled={!reuseTargetSongId || isReusingCover || isReviewingJob}
                      className="min-h-[38px] px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 font-semibold text-xs disabled:opacity-45 cursor-pointer transition shrink-0"
                    >
                      {isReusingCover ? 'Assigning...' : 'Reuse for Song'}
                    </button>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => handleReviewArtwork(previewJob, 'approve')}
                  disabled={isReviewingJob || !previewJob.generated_cover_url}
                  className="min-h-[42px] flex-1 sm:flex-none px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer transition"
                >
                  <ThumbsUp className="w-3.5 h-3.5" />
                  <span>{isApplied ? 'Re-Apply Cover' : 'Approve & Apply'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => handleReviewArtwork(previewJob, 'reject')}
                  disabled={isReviewingJob}
                  className="min-h-[42px] flex-1 sm:flex-none px-4 py-2 rounded-lg bg-rose-950/70 hover:bg-rose-900/70 border border-rose-500/40 text-rose-200 font-semibold text-xs flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer transition"
                >
                  <ThumbsDown className="w-3.5 h-3.5" />
                  <span>Reject</span>
                </button>

                <button
                  type="button"
                  onClick={() => handleRegenerateFromPreview(previewJob)}
                  disabled={isReviewingJob}
                  className="min-h-[42px] w-full sm:w-auto sm:ml-auto px-4 py-2 rounded-lg bg-slate-950 hover:bg-slate-800 border border-cyan-500/40 text-cyan-200 font-semibold text-xs flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer transition"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Regenerate</span>
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};
