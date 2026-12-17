import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { SupabaseClient } from '@supabase/supabase-js';
import {
  Sparkles,
  Image as ImageIcon,
  Wand2,
  CopyCheck,
  ShieldCheck,
  KeyRound,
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
} from 'lucide-react';
import {
  SupabaseService,
  CloudCategoryKey,
  CLOUD_CATEGORIES,
  sanitizeSecretText,
} from '../../services/supabase';
import {
  MusicAdminError,
  listProjectSongsAdmin,
  updateSongMetadataAdmin,
  replaceSongCoverAdmin,
} from '../../services/musicAdminApi';
import {
  GeminiKeyStatus,
  GeminiConnectionTestResult,
  AiMetadataSuggestion,
  getGeminiKeyStatus,
  saveGeminiKey,
  removeGeminiKey,
  testGeminiConnection,
  suggestSongMetadataWithAi,
  generateSongCoverPreviewWithAi,
} from '../../services/aiMusicManagerApi';
import {
  scanCatalogDuplicates,
  auditCatalogQuality,
  DuplicateScanReport,
  QualityAuditReport,
  QualityIssueCategory,
} from '../../services/aiMusicDiagnostics';
import {
  MusicBrainzCandidate,
  searchMusicBrainzRecordings,
} from '../../services/musicBrainz';
import { resizeImageToJpegDataUrl } from '../../services/imageUtils';
import { CloudSong } from '../../types/music';

interface AiMusicManagerPanelProps {
  adminClient: SupabaseClient | null;
  onUnauthorized: () => void;
}

type AiManagerSubTab =
  | 'cover_generator'
  | 'metadata_assistant'
  | 'duplicate_scanner'
  | 'quality_checker'
  | 'gemini_settings';

type QualityFilterType = 'all_issues' | QualityIssueCategory | 'healthy';

export const AiMusicManagerPanel: React.FC<AiMusicManagerPanelProps> = ({
  adminClient,
  onUnauthorized,
}) => {
  const [subTab, setSubTab] = useState<AiManagerSubTab>('cover_generator');
  const [activeCategory, setActiveCategory] = useState<CloudCategoryKey>('love_chill');

  // Catalog song state (strictly isolated per selected category)
  const [songs, setSongs] = useState<CloudSong[]>([]);
  const [isLoadingSongs, setIsLoadingSongs] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [selectedSongId, setSelectedSongId] = useState<string>('');
  const [songPickerSearch, setSongPickerSearch] = useState('');

  // Status banner messages
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);

  // Server-side Gemini configuration status (raw keys NEVER stored on client)
  const [geminiStatus, setGeminiStatus] = useState<GeminiKeyStatus | null>(null);
  const [isLoadingGeminiStatus, setIsLoadingGeminiStatus] = useState(false);
  const [geminiStatusError, setGeminiStatusError] = useState<string | null>(null);

  // Gemini Settings form states
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [showApiKeyInput, setShowApiKeyInput] = useState(false);
  const [isSavingKey, setIsSavingKey] = useState(false);
  const [isTestingKey, setIsTestingKey] = useState(false);
  const [isRemovingKey, setIsRemovingKey] = useState(false);
  const [confirmRemoveKey, setConfirmRemoveKey] = useState(false);
  const [testResult, setTestResult] = useState<GeminiConnectionTestResult | null>(null);

  // AI Cover Generator states
  const [coverStylePrompt, setCoverStylePrompt] = useState('');
  const [isGeneratingCover, setIsGeneratingCover] = useState(false);
  const [generatedCoverPreview, setGeneratedCoverPreview] = useState<string | null>(null);
  const [confirmOverwriteExistingCover, setConfirmOverwriteExistingCover] = useState(false);
  const [isSavingCover, setIsSavingCover] = useState(false);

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

  // Duplicate Scanner states
  const [duplicateReport, setDuplicateReport] = useState<DuplicateScanReport | null>(null);

  // Quality Checker states
  const [checkLiveAudioUrls, setCheckLiveAudioUrls] = useState(false);
  const [isAuditingQuality, setIsAuditingQuality] = useState(false);
  const [qualityProgress, setQualityProgress] = useState<{ done: number; total: number } | null>(null);
  const [qualityReport, setQualityReport] = useState<QualityAuditReport | null>(null);
  const [qualityFilter, setQualityFilter] = useState<QualityFilterType>('all_issues');

  const activeCategoryMeta = useMemo(
    () => CLOUD_CATEGORIES.find((c) => c.key === activeCategory) || CLOUD_CATEGORIES[0],
    [activeCategory]
  );

  const selectedSong = useMemo(
    () => songs.find((s) => s.id === selectedSongId) || songs[0] || null,
    [songs, selectedSongId]
  );

  const filteredPickerSongs = useMemo(() => {
    const q = songPickerSearch.trim().toLowerCase();
    if (!q) return songs;
    return songs.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.artist.toLowerCase().includes(q) ||
        (s.genre || '').toLowerCase().includes(q) ||
        (s.album || '').toLowerCase().includes(q) ||
        s.file_name.toLowerCase().includes(q)
    );
  }, [songs, songPickerSearch]);

  const handleFailure = useCallback(
    (err: unknown, fallback: string) => {
      if (err instanceof MusicAdminError && err.code === 'unauthorized') {
        onUnauthorized();
      }
      setBannerError(sanitizeSecretText(err instanceof Error ? err.message : fallback));
    },
    [onUnauthorized]
  );

  const refreshGeminiStatus = useCallback(async () => {
    setIsLoadingGeminiStatus(true);
    setGeminiStatusError(null);
    try {
      const status = await getGeminiKeyStatus(adminClient);
      setGeminiStatus(status);
    } catch (err) {
      if (err instanceof MusicAdminError && err.code === 'unauthorized') {
        onUnauthorized();
      } else {
        setGeminiStatusError(
          sanitizeSecretText(
            err instanceof Error ? err.message : 'Unable to check server Gemini configuration status.'
          )
        );
      }
    } finally {
      setIsLoadingGeminiStatus(false);
    }
  }, [adminClient, onUnauthorized]);

  const loadCatalogSongs = useCallback(async () => {
    setIsLoadingSongs(true);
    setCatalogError(null);
    setDuplicateReport(null);
    setQualityReport(null);
    try {
      const res = await listProjectSongsAdmin(adminClient, activeCategory);
      setSongs(res.songs);
      if (res.songs.length > 0) {
        setSelectedSongId((prev) =>
          res.songs.some((s) => s.id === prev) ? prev : res.songs[0].id
        );
      } else {
        setSelectedSongId('');
      }
    } catch (err) {
      if (err instanceof MusicAdminError && err.code === 'unauthorized') {
        onUnauthorized();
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
      setIsLoadingSongs(false);
    }
  }, [adminClient, activeCategory, activeCategoryMeta.title, onUnauthorized]);

  useEffect(() => {
    refreshGeminiStatus();
  }, [refreshGeminiStatus]);

  useEffect(() => {
    loadCatalogSongs();
  }, [loadCatalogSongs]);

  // Synchronize editor & generator state cleanly whenever selectedSong changes
  useEffect(() => {
    setGeneratedCoverPreview(null);
    setConfirmOverwriteExistingCover(false);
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

  // --- Handlers: Gemini API Settings ---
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
      setBannerSuccess('Gemini API key saved securely on the server.');
    } catch (err) {
      handleFailure(err, 'Could not save Gemini API key on server.');
    } finally {
      setIsSavingKey(false);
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
      await refreshGeminiStatus();
    } catch (err) {
      handleFailure(err, 'Gemini API connection test failed.');
    } finally {
      setIsTestingKey(false);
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
      setIsRemovingKey(false);
    }
  };

  // --- Handlers: AI Cover Generator ---
  const handleGenerateCover = async () => {
    if (!selectedSong) return;
    setBannerError(null);
    setBannerSuccess(null);
    setIsGeneratingCover(true);
    try {
      const result = await generateSongCoverPreviewWithAi(adminClient, {
        song: selectedSong,
        stylePrompt: coverStylePrompt.trim(),
        variationHint: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      });
      setGeneratedCoverPreview(result.imageDataUrl);
      setConfirmOverwriteExistingCover(false);
    } catch (err) {
      handleFailure(err, 'Could not generate cover artwork preview.');
    } finally {
      setIsGeneratingCover(false);
    }
  };

  const handleApproveAndSaveCover = async () => {
    if (!selectedSong || !generatedCoverPreview) return;
    if (selectedSong.cover_url && !confirmOverwriteExistingCover) {
      setBannerError('Confirm overwriting existing cover artwork before saving.');
      return;
    }

    setBannerError(null);
    setBannerSuccess(null);
    setIsSavingCover(true);
    try {
      const normalizedJpeg = await resizeImageToJpegDataUrl(generatedCoverPreview, 900, 0.9);
      await replaceSongCoverAdmin(adminClient, activeCategory, selectedSong, normalizedJpeg);
      setBannerSuccess(`Saved approved artwork for "${selectedSong.title}" to ${activeCategoryMeta.title}.`);
      setGeneratedCoverPreview(null);
      setConfirmOverwriteExistingCover(false);
      await loadCatalogSongs();
    } catch (err) {
      handleFailure(err, 'Failed to save generated cover artwork to Supabase.');
    } finally {
      setIsSavingCover(false);
    }
  };

  // --- Handlers: MusicBrainz Lookup & AI Metadata Assistant ---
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
      setMbResults(matches);
      if (matches.length === 0) {
        setMbError('No matching MusicBrainz recordings found for this query.');
      }
    } catch (err) {
      setMbError(err instanceof Error ? err.message : 'MusicBrainz lookup failed.');
    } finally {
      setIsSearchingMb(false);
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
      setAiSuggestion(suggestion);
      setEditTitle(suggestion.title);
      setEditArtist(suggestion.artist);
      setEditGenre(suggestion.genre);
      setEditAlbum(suggestion.album);
      setEditMood(suggestion.mood);
    } catch (err) {
      handleFailure(err, 'AI metadata analysis failed.');
    } finally {
      setIsAnalyzingMetadata(false);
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
      setIsSavingMetadata(false);
    }
  };

  // --- Handlers: Duplicate Scanner & Quality Checker ---
  const handleRunDuplicateScan = () => {
    setBannerError(null);
    setBannerSuccess(null);
    const report = scanCatalogDuplicates(songs);
    setDuplicateReport(report);
  };

  const handleRunQualityAudit = async () => {
    setBannerError(null);
    setBannerSuccess(null);
    setIsAuditingQuality(true);
    setQualityProgress(checkLiveAudioUrls ? { done: 0, total: songs.length } : null);
    try {
      const report = await auditCatalogQuality(songs, {
        checkAudioReachability: checkLiveAudioUrls,
        concurrency: 4,
        onProgress: (done, total) => setQualityProgress({ done, total }),
      });
      setQualityReport(report);
    } catch (err) {
      handleFailure(err, 'Catalog quality check encountered an error.');
    } finally {
      setIsAuditingQuality(false);
      setQualityProgress(null);
    }
  };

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

  const isGeminiConfigured = Boolean(geminiStatus?.configured);

  const renderGeminiUnconfiguredBanner = (featureName: string) => (
    <div className="p-4 rounded-xl bg-amber-950/35 border border-amber-500/35 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
      <div className="flex items-start gap-3">
        <KeyRound className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
        <div className="text-xs space-y-1">
          <p className="font-semibold text-amber-100">
            Gemini API not configured — {featureName} requires a server key
          </p>
          <p className="text-amber-200/80 leading-relaxed">
            Configure your Gemini API key securely on the server under Gemini API Settings to enable AI generation. Duplicate Scanner, Quality Checker, and MusicBrainz remain available immediately.
          </p>
        </div>
      </div>
      <button
        type="button"
        onClick={() => setSubTab('gemini_settings')}
        className="min-h-[40px] px-3.5 py-2 rounded-lg bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs shrink-0 cursor-pointer transition"
      >
        Open Gemini API Settings
      </button>
    </div>
  );

  const renderSongSelectorCard = () => (
    <div className="p-4 rounded-xl bg-slate-900/85 border border-slate-800 space-y-3">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <label htmlFor="ai-song-select" className="text-xs font-semibold text-slate-300">
          Selected Track ({activeCategoryMeta.title})
        </label>
        <span className="text-xs font-mono tabular-nums text-slate-400">
          {filteredPickerSongs.length} / {songs.length} tracks
        </span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
        <div className="md:col-span-5 relative">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={songPickerSearch}
            onChange={(e) => setSongPickerSearch(e.target.value)}
            placeholder="Filter tracks by title, artist, filename..."
            className="w-full min-h-[42px] pl-9 pr-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400"
          />
        </div>

        <div className="md:col-span-7">
          <select
            id="ai-song-select"
            value={selectedSong?.id || ''}
            onChange={(e) => setSelectedSongId(e.target.value)}
            disabled={isLoadingSongs || filteredPickerSongs.length === 0}
            className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white focus:outline-none focus:border-cyan-400 disabled:opacity-50"
          >
            {filteredPickerSongs.length === 0 ? (
              <option value="">No tracks available in {activeCategoryMeta.title}</option>
            ) : (
              filteredPickerSongs.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title} — {s.artist} ({s.genre || 'Music'})
                </option>
              ))
            )}
          </select>
        </div>
      </div>

      {selectedSong && (
        <div className="pt-2 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
          <span className="truncate">
            File: <span className="font-mono text-slate-200">{selectedSong.file_name}</span>
          </span>
          <div className="flex items-center gap-4 font-mono tabular-nums shrink-0">
            <span>
              Duration: {Math.floor((selectedSong.duration || 0) / 60)}:
              {String(Math.floor((selectedSong.duration || 0) % 60)).padStart(2, '0')}
            </span>
            <span>
              Cover: {selectedSong.cover_url ? 'Present' : 'Missing'}
            </span>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div className="space-y-5">
      {/* Top Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 bg-slate-900/90 border border-slate-800 p-4 sm:p-5 rounded-xl">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-lg bg-cyan-500/15 border border-cyan-500/30 flex items-center justify-center text-cyan-300 shrink-0">
            <Sparkles className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base sm:text-lg font-bold text-white">AI Music Manager</h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Cover generation, metadata enrichment, MusicBrainz matching, duplicate scanning, quality audits, and server-side Gemini settings.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <span
            className={`px-3 py-1.5 rounded-lg border text-xs font-medium flex items-center gap-2 ${
              isLoadingGeminiStatus
                ? 'bg-slate-950 border-slate-800 text-slate-400'
                : isGeminiConfigured
                ? 'bg-emerald-950/50 border-emerald-500/30 text-emerald-300'
                : 'bg-amber-950/40 border-amber-500/30 text-amber-200'
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${
                isGeminiConfigured ? 'bg-emerald-400' : 'bg-amber-400'
              }`}
            />
            {isLoadingGeminiStatus
              ? 'Checking Gemini API...'
              : isGeminiConfigured
              ? `Gemini API Ready (${geminiStatus?.keyHint || 'Server'})`
              : 'Gemini API Not Configured'}
          </span>

          <button
            type="button"
            onClick={loadCatalogSongs}
            disabled={isLoadingSongs}
            className="min-h-[38px] px-3 py-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-800 text-xs font-medium text-slate-200 flex items-center gap-1.5 cursor-pointer transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoadingSongs ? 'animate-spin text-cyan-400' : ''}`} />
            <span>Reload Catalog</span>
          </button>
        </div>
      </div>

      {/* Isolated Catalog Switcher */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        {CLOUD_CATEGORIES.map((cat) => {
          const isActive = activeCategory === cat.key;
          const cfg = SupabaseService.getCategoryConfig(cat.key);
          return (
            <button
              key={cat.key}
              type="button"
              onClick={() => setActiveCategory(cat.key)}
              className={`min-h-[56px] px-4 py-3 rounded-xl border text-left transition cursor-pointer flex items-center justify-between gap-3 ${
                isActive
                  ? 'bg-slate-900 border-cyan-400/80'
                  : 'bg-slate-950/80 border-slate-800 hover:border-slate-700'
              }`}
            >
              <div className="min-w-0">
                <span className="text-[11px] font-medium text-slate-400 block">{cat.badge}</span>
                <span className="text-sm font-bold text-white truncate block">{cat.title}</span>
              </div>
              <span
                className={`text-[11px] font-mono ${
                  cfg.isConfigured ? 'text-emerald-400' : 'text-amber-400'
                }`}
              >
                {cfg.isConfigured ? 'Ready' : 'Unset'}
              </span>
            </button>
          );
        })}
      </div>

      {/* Sub-navigation tabs */}
      <div className="flex items-center gap-1.5 overflow-x-auto border-b border-slate-800 pb-0.5">
        {[
          { id: 'cover_generator' as const, label: 'AI Cover Generator', icon: ImageIcon },
          { id: 'metadata_assistant' as const, label: 'AI Metadata & MusicBrainz', icon: Wand2 },
          { id: 'duplicate_scanner' as const, label: 'Duplicate Scanner', icon: CopyCheck },
          { id: 'quality_checker' as const, label: 'Music Quality Checker', icon: ShieldCheck },
          { id: 'gemini_settings' as const, label: 'Gemini API Settings', icon: KeyRound },
        ].map((item) => {
          const Icon = item.icon;
          const active = subTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setSubTab(item.id);
                setBannerError(null);
              }}
              className={`min-h-[42px] px-3.5 py-2 text-xs font-semibold border-b-2 transition flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer ${
                active
                  ? 'border-cyan-400 text-cyan-300 bg-cyan-500/8'
                  : 'border-transparent text-slate-400 hover:text-slate-200'
              }`}
            >
              <Icon className="w-3.5 h-3.5 shrink-0" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      {/* Global notifications */}
      {bannerSuccess && (
        <div className="p-3.5 rounded-xl bg-emerald-950/50 border border-emerald-500/35 text-xs text-emerald-200 flex items-center gap-2.5">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span className="flex-1">{bannerSuccess}</span>
          <button
            type="button"
            onClick={() => setBannerSuccess(null)}
            className="text-emerald-300 hover:text-white px-1 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {(bannerError || catalogError || geminiStatusError) && (
        <div className="p-3.5 rounded-xl bg-rose-950/45 border border-rose-500/35 text-xs text-rose-200 flex items-center gap-2.5">
          <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
          <span className="flex-1">{bannerError || catalogError || geminiStatusError}</span>
          <button
            type="button"
            onClick={() => {
              setBannerError(null);
              setCatalogError(null);
              setGeminiStatusError(null);
            }}
            className="text-rose-300 hover:text-white px-1 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* =========================================================================
          TOOL 1: AI COVER GENERATOR
         ========================================================================= */}
      {subTab === 'cover_generator' && (
        <div className="space-y-4">
          {!isLoadingGeminiStatus && !isGeminiConfigured && renderGeminiUnconfiguredBanner('AI Cover Generator')}
          {renderSongSelectorCard()}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* Controls & Prompt */}
            <div className="lg:col-span-5 p-4 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 space-y-4">
              <div>
                <h3 className="text-sm font-bold text-white">Generate Original Cover Artwork</h3>
                <p className="text-xs text-slate-400 mt-1">
                  Generates a square artwork preview from track title, artist, and genre. Saved artwork is never overwritten without explicit approval.
                </p>
              </div>

              {selectedSong && (
                <div className="p-3 rounded-lg bg-slate-950 border border-slate-800 text-xs space-y-1">
                  <p className="text-slate-200 font-semibold truncate">{selectedSong.title}</p>
                  <p className="text-slate-400 truncate">
                    {selectedSong.artist} · {selectedSong.genre || 'Music'}
                  </p>
                </div>
              )}

              <div className="space-y-1.5">
                <label htmlFor="cover-style-note" className="text-xs font-medium text-slate-300 block">
                  Optional Visual Direction
                </label>
                <textarea
                  id="cover-style-note"
                  rows={3}
                  value={coverStylePrompt}
                  onChange={(e) => setCoverStylePrompt(e.target.value)}
                  placeholder="Optional mood/palette notes (e.g. warm sunset vinyl texture, minimalist twilight ocean, vibrant neon Lagos night)..."
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400"
                />
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleGenerateCover}
                  disabled={!selectedSong || isGeneratingCover || isSavingCover}
                  className="min-h-[42px] px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center gap-2 disabled:opacity-50 cursor-pointer transition"
                >
                  <Sparkles className={`w-4 h-4 ${isGeneratingCover ? 'animate-spin' : ''}`} />
                  <span>
                    {isGeneratingCover
                      ? 'Generating...'
                      : generatedCoverPreview
                      ? 'Regenerate Preview'
                      : 'Generate Cover Preview'}
                  </span>
                </button>
              </div>
            </div>

            {/* Side-by-side Preview & Explicit Approval */}
            <div className="lg:col-span-7 p-4 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <span className="text-xs font-semibold text-slate-400 block">Current Artwork</span>
                  <div className="aspect-square rounded-xl bg-slate-950 border border-slate-800 overflow-hidden flex items-center justify-center">
                    {selectedSong?.cover_url ? (
                      <img
                        src={selectedSong.cover_url}
                        alt={selectedSong.title}
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <div className="text-center p-4 space-y-1.5">
                        <ImageIcon className="w-8 h-8 text-slate-600 mx-auto" />
                        <p className="text-xs text-slate-500">No saved cover</p>
                      </div>
                    )}
                  </div>
                </div>

                <div className="space-y-2">
                  <span className="text-xs font-semibold text-slate-400 block">Generated Preview</span>
                  <div className="aspect-square rounded-xl bg-slate-950 border border-slate-800 overflow-hidden flex items-center justify-center">
                    {isGeneratingCover ? (
                      <div className="text-center p-4 space-y-2">
                        <RefreshCw className="w-7 h-7 text-cyan-400 animate-spin mx-auto" />
                        <p className="text-xs text-slate-400">Creating cover artwork...</p>
                      </div>
                    ) : generatedCoverPreview ? (
                      <img
                        src={generatedCoverPreview}
                        alt="AI generated cover preview"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <div className="text-center p-4 space-y-1.5">
                        <Sparkles className="w-8 h-8 text-slate-600 mx-auto" />
                        <p className="text-xs text-slate-500">Preview appears here before saving</p>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {generatedCoverPreview && selectedSong && (
                <div className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 space-y-3">
                  {selectedSong.cover_url && (
                    <label className="flex items-start gap-2.5 text-xs text-amber-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={confirmOverwriteExistingCover}
                        onChange={(e) => setConfirmOverwriteExistingCover(e.target.checked)}
                        className="mt-0.5 rounded border-slate-600 bg-slate-900 text-cyan-500 focus:ring-cyan-400"
                      />
                      <span>
                        This song already has cover artwork. I approve overwriting the existing artwork in {activeCategoryMeta.title} storage.
                      </span>
                    </label>
                  )}

                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      type="button"
                      onClick={handleApproveAndSaveCover}
                      disabled={
                        isSavingCover ||
                        (Boolean(selectedSong.cover_url) && !confirmOverwriteExistingCover)
                      }
                      className="min-h-[42px] px-4 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs flex items-center gap-2 disabled:opacity-50 cursor-pointer transition"
                    >
                      <Check className="w-4 h-4" />
                      <span>{isSavingCover ? 'Saving to Bucket...' : 'Approve & Save Cover'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setGeneratedCoverPreview(null);
                        setConfirmOverwriteExistingCover(false);
                      }}
                      disabled={isSavingCover}
                      className="min-h-[42px] px-3.5 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs font-medium text-slate-300 cursor-pointer"
                    >
                      Discard Preview
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* =========================================================================
          TOOL 2: AI METADATA ASSISTANT & MUSICBRAINZ INTEGRATION
         ========================================================================= */}
      {subTab === 'metadata_assistant' && (
        <div className="space-y-4">
          {!isLoadingGeminiStatus && !isGeminiConfigured && renderGeminiUnconfiguredBanner('AI Metadata Assistant')}
          {renderSongSelectorCard()}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* Editable Metadata Approval Form */}
            <form
              onSubmit={handleSaveApprovedMetadata}
              className="lg:col-span-6 p-4 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-bold text-white">Metadata Editor &amp; Approval</h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Review, edit, and approve changes before writing to Supabase.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={handleAnalyzeWithAi}
                  disabled={!selectedSong || isAnalyzingMetadata || isSavingMetadata}
                  className="min-h-[40px] px-3.5 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center gap-2 disabled:opacity-50 cursor-pointer transition"
                >
                  <Wand2 className={`w-3.5 h-3.5 ${isAnalyzingMetadata ? 'animate-spin' : ''}`} />
                  <span>{isAnalyzingMetadata ? 'Analyzing...' : 'Analyze with Gemini AI'}</span>
                </button>
              </div>

              {aiSuggestion && (
                <div className="p-3 rounded-lg bg-cyan-950/35 border border-cyan-500/30 text-xs space-y-1">
                  <span className="font-semibold text-cyan-300 block">Gemini AI Suggestion Loaded</span>
                  <p className="text-slate-300">{aiSuggestion.reasoning}</p>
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
                    placeholder="e.g. Warm Acoustic, Upbeat Groove"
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
            <div className="lg:col-span-6 p-4 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-bold text-white flex items-center gap-2">
                    <Disc3 className="w-4 h-4 text-cyan-400" />
                    <span>MusicBrainz Track Identification</span>
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Look up canonical recording metadata and release tags directly via MusicBrainz API.
                  </p>
                </div>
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
                <div className="p-3 rounded-lg bg-rose-950/35 border border-rose-500/30 text-xs text-rose-200">
                  {mbError}
                </div>
              )}

              <div className="space-y-2.5 max-h-[340px] overflow-y-auto pr-1">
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
                      className={`p-3 rounded-lg border space-y-2 ${
                        isPicked
                          ? 'bg-cyan-950/30 border-cyan-500/45'
                          : 'bg-slate-950 border-slate-800'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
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
          TOOL 3: DUPLICATE SCANNER (SHA-256 + METADATA)
         ========================================================================= */}
      {subTab === 'duplicate_scanner' && (
        <div className="space-y-4">
          <div className="p-4 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <h3 className="text-sm font-bold text-white">Catalog Duplicate Scanner ({activeCategoryMeta.title})</h3>
              <p className="text-xs text-slate-400">
                Inspects SHA-256 file hashes, normalized track titles, artists, filenames, and file sizes. Read-only: never deletes tracks automatically.
              </p>
            </div>
            <button
              type="button"
              onClick={handleRunDuplicateScan}
              disabled={isLoadingSongs || songs.length === 0}
              className="min-h-[42px] px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center gap-2 disabled:opacity-50 cursor-pointer shrink-0 transition"
            >
              <CopyCheck className="w-4 h-4" />
              <span>Scan for Duplicates</span>
            </button>
          </div>

          {duplicateReport && (
            <>
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800">
                  <span className="text-[11px] text-slate-400 block">Tracks Scanned</span>
                  <strong className="text-lg font-bold text-white font-mono tabular-nums">
                    {duplicateReport.totalTracks}
                  </strong>
                </div>
                <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800">
                  <span className="text-[11px] text-slate-400 block">Duplicate Groups</span>
                  <strong className="text-lg font-bold text-white font-mono tabular-nums">
                    {duplicateReport.duplicateGroupCount}
                  </strong>
                </div>
                <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800">
                  <span className="text-[11px] text-slate-400 block">Exact SHA-256 Groups</span>
                  <strong className="text-lg font-bold text-amber-300 font-mono tabular-nums">
                    {duplicateReport.exactHashGroupCount}
                  </strong>
                </div>
                <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800">
                  <span className="text-[11px] text-slate-400 block">Metadata / File Groups</span>
                  <strong className="text-lg font-bold text-cyan-300 font-mono tabular-nums">
                    {duplicateReport.metadataGroupCount + duplicateReport.fileMatchGroupCount}
                  </strong>
                </div>
              </div>

              {duplicateReport.groups.length === 0 ? (
                <div className="p-10 text-center rounded-xl bg-slate-900/60 border border-slate-800 space-y-2">
                  <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
                  <p className="text-sm font-bold text-white">No Duplicate Songs Detected</p>
                  <p className="text-xs text-slate-400">
                    All {duplicateReport.totalTracks} tracks in {activeCategoryMeta.title} have unique hashes and distinct metadata.
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {duplicateReport.groups.map((group) => (
                    <div
                      key={group.id}
                      className="p-4 rounded-xl bg-slate-900/90 border border-slate-800 space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="text-xs font-bold text-amber-300">{group.reasonLabel}</span>
                          <p className="text-xs text-slate-400 mt-0.5">{group.details}</p>
                        </div>
                        <span className="text-[11px] font-mono tabular-nums text-slate-300">
                          {group.tracks.length} tracks ({group.confidence} confidence)
                        </span>
                      </div>

                      <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg bg-slate-950">
                        {group.tracks.map((track) => (
                          <div
                            key={track.id}
                            className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                          >
                            <div className="min-w-0 space-y-0.5">
                              <p className="font-semibold text-white truncate">
                                {track.title} — <span className="text-slate-300 font-normal">{track.artist}</span>
                              </p>
                              <p className="text-[11px] font-mono text-slate-400 truncate">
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
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* =========================================================================
          TOOL 4: MUSIC QUALITY CHECKER
         ========================================================================= */}
      {subTab === 'quality_checker' && (
        <div className="space-y-4">
          <div className="p-4 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="space-y-2">
              <div>
                <h3 className="text-sm font-bold text-white">Catalog Music Quality Checker ({activeCategoryMeta.title})</h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  Detects missing artwork, incomplete or messy metadata, invalid audio formats, and broken audio URLs.
                </p>
              </div>
              <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={checkLiveAudioUrls}
                  onChange={(e) => setCheckLiveAudioUrls(e.target.checked)}
                  disabled={isAuditingQuality}
                  className="rounded border-slate-600 bg-slate-950 text-cyan-500"
                />
                <span>Probe live audio file URL reachability (HTTP HEAD/Range)</span>
              </label>
            </div>

            <button
              type="button"
              onClick={handleRunQualityAudit}
              disabled={isLoadingSongs || isAuditingQuality || songs.length === 0}
              className="min-h-[42px] px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center gap-2 disabled:opacity-50 cursor-pointer shrink-0 transition"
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
              <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
                <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800">
                  <span className="text-[11px] text-slate-400 block">Healthy Tracks</span>
                  <strong className="text-lg font-bold text-emerald-400 font-mono tabular-nums">
                    {qualityReport.healthyTracks} / {qualityReport.totalTracks}
                  </strong>
                </div>
                <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800">
                  <span className="text-[11px] text-slate-400 block">Missing Covers</span>
                  <strong className="text-lg font-bold text-amber-300 font-mono tabular-nums">
                    {qualityReport.countsByCategory.missing_cover}
                  </strong>
                </div>
                <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800">
                  <span className="text-[11px] text-slate-400 block">Metadata Issues</span>
                  <strong className="text-lg font-bold text-amber-300 font-mono tabular-nums">
                    {qualityReport.countsByCategory.missing_metadata}
                  </strong>
                </div>
                <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800">
                  <span className="text-[11px] text-slate-400 block">Inaccessible Audio</span>
                  <strong className="text-lg font-bold text-rose-400 font-mono tabular-nums">
                    {qualityReport.countsByCategory.inaccessible_audio}
                  </strong>
                </div>
                <div className="p-3.5 rounded-xl bg-slate-900 border border-slate-800">
                  <span className="text-[11px] text-slate-400 block">Invalid Formats</span>
                  <strong className="text-lg font-bold text-rose-400 font-mono tabular-nums">
                    {qualityReport.countsByCategory.invalid_format}
                  </strong>
                </div>
              </div>

              {/* Category Filter Strip */}
              <div className="flex flex-wrap items-center gap-2">
                {(
                  [
                    { id: 'all_issues', label: `All With Issues (${qualityReport.tracksWithIssuesCount})` },
                    { id: 'missing_cover', label: `Missing Cover (${qualityReport.countsByCategory.missing_cover})` },
                    { id: 'missing_metadata', label: `Missing Metadata (${qualityReport.countsByCategory.missing_metadata})` },
                    { id: 'inaccessible_audio', label: `Inaccessible Audio (${qualityReport.countsByCategory.inaccessible_audio})` },
                    { id: 'invalid_format', label: `Invalid Format (${qualityReport.countsByCategory.invalid_format})` },
                    { id: 'healthy', label: `Healthy (${qualityReport.healthyTracks})` },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setQualityFilter(f.id)}
                    className={`min-h-[34px] px-3 py-1.5 rounded-lg border text-xs font-medium cursor-pointer transition ${
                      qualityFilter === f.id
                        ? 'bg-slate-800 border-cyan-400/70 text-cyan-200'
                        : 'bg-slate-950 border-slate-800 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              {filteredQualityItems.length === 0 ? (
                <div className="p-10 text-center rounded-xl bg-slate-900/60 border border-slate-800 space-y-2">
                  <CheckCircle2 className="w-8 h-8 text-emerald-400 mx-auto" />
                  <p className="text-sm font-bold text-white">No Tracks Match This Filter</p>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {filteredQualityItems.map((entry) => (
                    <div
                      key={entry.song.id}
                      className="p-4 rounded-xl bg-slate-900/90 border border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-3"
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
                                className={`text-xs flex items-center gap-1.5 ${
                                  iss.severity === 'error' ? 'text-rose-300' : 'text-amber-200'
                                }`}
                              >
                                <FileWarning className="w-3.5 h-3.5 shrink-0" />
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
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedSongId(entry.song.id);
                            setSubTab('cover_generator');
                          }}
                          className="min-h-[34px] px-3 py-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700 text-xs font-medium text-slate-200 cursor-pointer"
                        >
                          Generate Cover
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* =========================================================================
          TOOL 5: GEMINI API SETTINGS (STRICTLY SERVER-SIDE)
         ========================================================================= */}
      {subTab === 'gemini_settings' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-7 p-4 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-white flex items-center gap-2">
                  <Lock className="w-4 h-4 text-cyan-400" />
                  <span>Server-Side Gemini API Configuration</span>
                </h3>
                <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                  Enter a Gemini API key when ready. The key is transmitted over HTTPS with your verified AAL2 owner session and stored strictly server-side inside JTEC Main. It is never stored in browser storage, APK bundles, logs, or commits.
                </p>
              </div>
            </div>

            {geminiStatus && !geminiStatus.secretsTableReady && (
              <div className="p-3.5 rounded-lg bg-amber-950/40 border border-amber-500/35 text-xs text-amber-200 space-y-1">
                <p className="font-semibold">Database Setup Required Before Saving Key</p>
                <p className="text-amber-200/85">
                  Run <code className="font-mono text-amber-100">supabase/migrations/004_ai_music_manager_secrets.sql</code> in the JTEC Main Supabase SQL Editor and redeploy <code className="font-mono text-amber-100">music-admin</code>.
                </p>
              </div>
            )}

            <form onSubmit={handleSaveGeminiKey} className="space-y-3">
              <div className="space-y-1.5">
                <label htmlFor="gemini-api-key-input" className="text-xs font-medium text-slate-300 block">
                  Gemini API Key
                </label>
                <div className="relative flex items-center">
                  <input
                    id="gemini-api-key-input"
                    type={showApiKeyInput ? 'text' : 'password'}
                    value={apiKeyInput}
                    onChange={(e) => setApiKeyInput(e.target.value)}
                    placeholder={
                      geminiStatus?.hasDatabaseKey
                        ? `Enter new key to replace (${geminiStatus.keyHint || 'saved'})`
                        : 'Paste Gemini API key (stored server-side only)...'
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

              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="submit"
                  disabled={!apiKeyInput.trim() || isSavingKey || isTestingKey || isRemovingKey}
                  className="min-h-[42px] px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs flex items-center gap-2 disabled:opacity-50 cursor-pointer transition"
                >
                  <Check className="w-4 h-4" />
                  <span>{isSavingKey ? 'Saving...' : 'Save Key'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleTestGeminiConnection}
                  disabled={isTestingKey || isSavingKey || isRemovingKey}
                  className="min-h-[42px] px-4 py-2 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700 text-xs font-semibold text-white flex items-center gap-2 disabled:opacity-50 cursor-pointer transition"
                >
                  <Radio className={`w-4 h-4 text-cyan-400 ${isTestingKey ? 'animate-pulse' : ''}`} />
                  <span>{isTestingKey ? 'Testing Connection...' : 'Test Connection'}</span>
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
                  <div className="flex items-center gap-2">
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
                <p className="font-semibold text-emerald-300">Connection Test Succeeded</p>
                <p className="font-mono text-[11px] text-emerald-100/90 tabular-nums">
                  Model: {testResult.model} · Source: {testResult.source} · Latency: {testResult.latencyMs} ms
                </p>
              </div>
            )}
          </div>

          <div className="lg:col-span-5 p-4 sm:p-5 rounded-xl bg-slate-900/85 border border-slate-800 space-y-3 text-xs">
            <div className="flex items-center justify-between">
              <h4 className="font-bold text-white">Server Key Status</h4>
              <button
                type="button"
                onClick={refreshGeminiStatus}
                disabled={isLoadingGeminiStatus}
                className="text-cyan-300 hover:text-cyan-200 flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoadingGeminiStatus ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
            </div>

            <div className="space-y-2 pt-1 border-t border-slate-800">
              <div className="flex items-center justify-between py-1">
                <span className="text-slate-400">Status</span>
                <span className={isGeminiConfigured ? 'text-emerald-300 font-semibold' : 'text-amber-300 font-semibold'}>
                  {isGeminiConfigured ? 'Configured' : 'Not Configured'}
                </span>
              </div>
              <div className="flex items-center justify-between py-1">
                <span className="text-slate-400">Server Source</span>
                <span className="font-mono text-slate-200">{geminiStatus?.source || 'none'}</span>
              </div>
              <div className="flex items-center justify-between py-1">
                <span className="text-slate-400">Masked Hint</span>
                <span className="font-mono text-slate-200">{geminiStatus?.keyHint || 'None'}</span>
              </div>
              <div className="flex items-center justify-between py-1">
                <span className="text-slate-400">Last Updated</span>
                <span className="font-mono text-slate-300 tabular-nums">
                  {geminiStatus?.updatedAt ? new Date(geminiStatus.updatedAt).toLocaleString() : 'Never'}
                </span>
              </div>
            </div>

            <div className="p-3 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-slate-400 space-y-1.5 leading-relaxed">
              <p className="font-semibold text-slate-200">Security Isolation</p>
              <p>• Stored in `public.admin_server_secrets` with RLS blocking all client roles (`anon` and `authenticated`).</p>
              <p>• Readable solely by `service_role` inside the AAL2-protected `music-admin` Edge Function.</p>
              <p>• Raw keys are never returned after saving and never bundled in frontend builds or Android APKs.</p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
