import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  Sparkles,
  X,
} from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { AppPromotion, getVisiblePromotions } from '../config/appPromotions';
import {
  AppPromotionsService,
  INITIAL_PROMO_DOWNLOAD_STATE,
  PromoDownloadState,
} from '../services/appPromotions';
import { isNativeAndroid } from '../services/appConfig';
import { registerBackHandler } from '../services/navigation';

export function getNextSlideIndex(currentIndex: number, total: number): number {
  if (total <= 1) return 0;
  return (currentIndex + 1 + total) % total;
}

export function getPrevSlideIndex(currentIndex: number, total: number): number {
  if (total <= 1) return 0;
  return (currentIndex - 1 + total) % total;
}

export function resolveSwipeSlideChange(deltaX: number, threshold = 42): -1 | 0 | 1 {
  if (Math.abs(deltaX) < threshold) return 0;
  return deltaX < 0 ? 1 : -1;
}

export function shouldPauseAutoAdvance(params: {
  totalSlides: number;
  isUserInteracting: boolean;
  isModalOpen: boolean;
  isDownloadingAny: boolean;
}): boolean {
  if (params.totalSlides <= 1) return true;
  return params.isUserInteracting || params.isModalOpen || params.isDownloadingAny;
}

interface AppPromotionsCarouselProps {
  /** Optional explicit promotions override (useful for previews or testing) */
  initialPromotions?: AppPromotion[];
}

export const AppPromotionsCarousel: React.FC<AppPromotionsCarouselProps> = React.memo(
  ({ initialPromotions }) => {
    const [allPromotions, setAllPromotions] = useState<AppPromotion[]>(() =>
      initialPromotions ?? AppPromotionsService.getInitialVisiblePromotions()
    );
    const visiblePromotions = useMemo(() => getVisiblePromotions(allPromotions), [allPromotions]);

    const [activeIndex, setActiveIndex] = useState(0);
    const [isUserInteracting, setIsUserInteracting] = useState(false);
    const [selectedPromoId, setSelectedPromoId] = useState<string | null>(null);
    const [promoStates, setPromoStates] = useState<Record<string, PromoDownloadState>>({});
    const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});

    const touchStartXRef = useRef<number | null>(null);
    const touchDeltaXRef = useRef<number>(0);
    const resumePauseTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    // Clamp activeIndex if visible list shrinks
    useEffect(() => {
      if (visiblePromotions.length === 0) {
        setActiveIndex(0);
        return;
      }
      if (activeIndex >= visiblePromotions.length) {
        setActiveIndex(0);
      }
    }, [visiblePromotions.length, activeIndex]);

    // Sync live promotion catalog if Supabase table is configured
    useEffect(() => {
      if (initialPromotions) return;
      let mounted = true;
      AppPromotionsService.loadVisiblePromotions()
        .then((loaded) => {
          if (mounted && Array.isArray(loaded)) {
            setAllPromotions(loaded);
          }
        })
        .catch(() => {});
      return () => {
        mounted = false;
      };
    }, [initialPromotions]);

    // Restore persistent promo APK states from Capacitor Preferences + Filesystem
    const restorePromoStates = useCallback(async () => {
      if (!isNativeAndroid() || visiblePromotions.length === 0) return;
      try {
        const restoredMap = await AppPromotionsService.restoreAllPromoDownloads(visiblePromotions);
        setPromoStates((prev) => {
          const next = { ...prev };
          for (const promo of visiblePromotions) {
            const current = prev[promo.id];
            // Never overwrite an active live download in progress
            if (current && (current.phase === 'downloading' || current.phase === 'installing')) {
              continue;
            }
            if (restoredMap[promo.id]) {
              next[promo.id] = restoredMap[promo.id];
            }
          }
          return next;
        });
      } catch {
        // ignore restore read issues cleanly
      }
    }, [visiblePromotions]);

    useEffect(() => {
      restorePromoStates();

      if (!Capacitor.isNativePlatform()) return;
      let appHandle: { remove: () => Promise<void> } | null = null;
      CapApp.addListener('appStateChange', (state: { isActive: boolean }) => {
        if (state.isActive) {
          restorePromoStates();
        }
      })
        .then((handle) => {
          appHandle = handle;
        })
        .catch(() => {});

      return () => {
        if (appHandle) {
          appHandle.remove().catch(() => {});
        }
      };
    }, [restorePromoStates]);

    const activePromo = useMemo(
      () => visiblePromotions.find((p) => p.id === selectedPromoId) || null,
      [visiblePromotions, selectedPromoId]
    );

    const isDownloadingAny = useMemo(
      () => Object.values(promoStates).some((s) => s.phase === 'downloading' || s.phase === 'installing'),
      [promoStates]
    );

    // Hardware back button dismisses modal when open
    useEffect(() => {
      if (!activePromo) return;
      return registerBackHandler('promo_app_modal', 90, () => {
        setSelectedPromoId(null);
        return true;
      });
    }, [activePromo]);

    // Automatic slide advance (pauses during interaction, modal, or downloads)
    useEffect(() => {
      const paused = shouldPauseAutoAdvance({
        totalSlides: visiblePromotions.length,
        isUserInteracting,
        isModalOpen: Boolean(activePromo),
        isDownloadingAny,
      });
      if (paused) return;

      const timer = setInterval(() => {
        setActiveIndex((prev) => getNextSlideIndex(prev, visiblePromotions.length));
      }, 5500);

      return () => clearInterval(timer);
    }, [visiblePromotions.length, isUserInteracting, activePromo, isDownloadingAny]);

    useEffect(() => {
      return () => {
        if (resumePauseTimeoutRef.current) {
          clearTimeout(resumePauseTimeoutRef.current);
        }
      };
    }, []);

    const bumpInteractionPause = useCallback((durationMs = 4500) => {
      setIsUserInteracting(true);
      if (resumePauseTimeoutRef.current) {
        clearTimeout(resumePauseTimeoutRef.current);
      }
      resumePauseTimeoutRef.current = setTimeout(() => {
        setIsUserInteracting(false);
      }, durationMs);
    }, []);

    const handleNextSlide = useCallback(() => {
      bumpInteractionPause();
      setActiveIndex((prev) => getNextSlideIndex(prev, visiblePromotions.length));
    }, [bumpInteractionPause, visiblePromotions.length]);

    const handlePrevSlide = useCallback(() => {
      bumpInteractionPause();
      setActiveIndex((prev) => getPrevSlideIndex(prev, visiblePromotions.length));
    }, [bumpInteractionPause, visiblePromotions.length]);

    const handleTouchStart = useCallback((e: React.TouchEvent) => {
      if (e.touches.length !== 1) return;
      touchStartXRef.current = e.touches[0].clientX;
      touchDeltaXRef.current = 0;
      setIsUserInteracting(true);
    }, []);

    const handleTouchMove = useCallback((e: React.TouchEvent) => {
      if (touchStartXRef.current === null || e.touches.length !== 1) return;
      touchDeltaXRef.current = e.touches[0].clientX - touchStartXRef.current;
    }, []);

    const handleTouchEnd = useCallback(() => {
      const delta = touchDeltaXRef.current;
      touchStartXRef.current = null;
      touchDeltaXRef.current = 0;

      const step = resolveSwipeSlideChange(delta);
      if (step === 1) {
        setActiveIndex((prev) => getNextSlideIndex(prev, visiblePromotions.length));
      } else if (step === -1) {
        setActiveIndex((prev) => getPrevSlideIndex(prev, visiblePromotions.length));
      }
      bumpInteractionPause();
    }, [visiblePromotions.length, bumpInteractionPause]);

    const updatePromoState = useCallback(
      (promoId: string, updater: (prev: PromoDownloadState) => PromoDownloadState) => {
        setPromoStates((prev) => ({
          ...prev,
          [promoId]: updater(prev[promoId] || { ...INITIAL_PROMO_DOWNLOAD_STATE }),
        }));
      },
      []
    );

    const handlePromoAction = useCallback(
      async (promo: AppPromotion, forceRedownload = false) => {
        if (!isNativeAndroid()) {
          await AppPromotionsService.openBrowserPromoDownload(promo);
          return;
        }

        const currentState = promoStates[promo.id] || INITIAL_PROMO_DOWNLOAD_STATE;

        // If verified APK is already stored and we're not forcing a retry, launch package installer directly
        if (
          !forceRedownload &&
          (currentState.phase === 'downloaded' || currentState.phase === 'installer_opened') &&
          currentState.record
        ) {
          updatePromoState(promo.id, (prev) => ({
            ...prev,
            phase: 'installing',
            errorMessage: null,
          }));
          try {
            const verified = await AppPromotionsService.installPromoApk(promo, currentState.record);
            updatePromoState(promo.id, (prev) => ({
              ...prev,
              phase: 'installer_opened',
              record: verified,
              errorMessage: null,
            }));
          } catch (err: unknown) {
            const refreshed = await AppPromotionsService.restorePromoDownload(promo);
            updatePromoState(promo.id, () => ({
              ...refreshed,
              errorMessage:
                err instanceof Error
                  ? err.message
                  : refreshed.errorMessage || 'Could not open Android installer.',
            }));
          }
          return;
        }

        // Download to persistent app-private Directory.Data/promos/{id}/
        updatePromoState(promo.id, (prev) => ({
          ...prev,
          phase: 'downloading',
          progressPct: 0,
          downloadedBytes: 0,
          totalBytes: promo.expectedSizeBytes || 0,
          errorMessage: null,
        }));

        try {
          const { record } = await AppPromotionsService.downloadPromoApk(promo, {
            forceRedownload,
            onProgress: (pct, downloadedBytes, totalBytes) => {
              updatePromoState(promo.id, (prev) => ({
                ...prev,
                phase: 'downloading',
                progressPct: pct,
                downloadedBytes,
                totalBytes,
              }));
            },
          });

          updatePromoState(promo.id, () => ({
            phase: 'installing',
            progressPct: 100,
            downloadedBytes: record.actualSizeBytes,
            totalBytes: record.actualSizeBytes,
            record,
            errorMessage: null,
          }));

          await AppPromotionsService.installPromoApk(promo, record);

          updatePromoState(promo.id, (prev) => ({
            ...prev,
            phase: 'installer_opened',
            progressPct: 100,
            record,
            errorMessage: null,
          }));
        } catch (err: unknown) {
          const restored = await AppPromotionsService.restorePromoDownload(promo).catch(() => null);
          const msg =
            err instanceof Error && err.message
              ? err.message
              : 'Download could not complete. Check your connection and tap Retry.';

          if (restored && restored.phase === 'downloaded') {
            updatePromoState(promo.id, () => ({
              ...restored,
              errorMessage: msg,
            }));
          } else {
            updatePromoState(promo.id, (prev) => ({
              ...(restored || prev),
              phase: restored?.phase === 'corrupted' ? 'corrupted' : 'error',
              errorMessage: msg,
            }));
          }
        }
      },
      [promoStates, updatePromoState]
    );

    if (visiblePromotions.length === 0) {
      return null;
    }

    const activeSlideState = activePromo
      ? promoStates[activePromo.id] || INITIAL_PROMO_DOWNLOAD_STATE
      : INITIAL_PROMO_DOWNLOAD_STATE;

    return (
      <>
        <section
          aria-label="Featured Apps"
          className="space-y-3"
          onPointerEnter={() => setIsUserInteracting(true)}
          onPointerLeave={() => setIsUserInteracting(false)}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
        >
          {/* Section Header */}
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-extrabold uppercase tracking-wider text-slate-300 flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-cyan-400" />
              <span>Featured Apps</span>
            </h3>

            {visiblePromotions.length > 1 && (
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-mono text-slate-400 mr-1">
                  {activeIndex + 1}/{visiblePromotions.length}
                </span>
                <button
                  type="button"
                  onClick={handlePrevSlide}
                  aria-label="Previous featured app"
                  className="min-w-[36px] min-h-[36px] rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-slate-300 hover:text-white flex items-center justify-center transition cursor-pointer"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  onClick={handleNextSlide}
                  aria-label="Next featured app"
                  className="min-w-[36px] min-h-[36px] rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-slate-300 hover:text-white flex items-center justify-center transition cursor-pointer"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            )}
          </div>

          {/* Sliding Viewport */}
          <div className="relative overflow-hidden rounded-3xl border border-cyan-400/20 bg-gradient-to-br from-[#12192C] via-[#0B101D] to-[#171029] shadow-2xl">
            <div
              className="flex transition-transform duration-500 ease-out"
              style={{ transform: `translate3d(-${activeIndex * 100}%, 0, 0)` }}
            >
              {visiblePromotions.map((promo) => {
                const state = promoStates[promo.id] || INITIAL_PROMO_DOWNLOAD_STATE;
                const isReady = state.phase === 'downloaded' || state.phase === 'installer_opened';
                const isBusy = state.phase === 'downloading' || state.phase === 'installing';
                const hasIssue =
                  state.phase === 'interrupted' ||
                  state.phase === 'corrupted' ||
                  state.phase === 'error';
                const imageFailed = Boolean(failedImages[promo.id]);

                return (
                  <div
                    key={promo.id}
                    className="w-full shrink-0 p-4 sm:p-5"
                    onClick={() => {
                      bumpInteractionPause(8000);
                      setSelectedPromoId(promo.id);
                    }}
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center gap-4">
                      {/* App Preview Image */}
                      <div className="relative w-full sm:w-32 h-36 sm:h-32 rounded-2xl overflow-hidden bg-[#080C18] border border-white/10 shrink-0">
                        {!imageFailed && promo.imageUrl ? (
                          <img
                            src={promo.imageUrl}
                            alt={`${promo.appName} preview`}
                            referrerPolicy="no-referrer"
                            loading="lazy"
                            onError={() =>
                              setFailedImages((prev) => ({ ...prev, [promo.id]: true }))
                            }
                            className="w-full h-full object-cover object-center"
                          />
                        ) : (
                          <div className="w-full h-full bg-gradient-to-br from-cyan-500/25 via-purple-600/25 to-pink-500/25 flex items-center justify-center">
                            <Smartphone className="w-9 h-9 text-cyan-300" />
                          </div>
                        )}
                      </div>

                      {/* Text & Action */}
                      <div className="flex-1 min-w-0 space-y-2.5">
                        <div className="space-y-1">
                          <div className="text-[11px] font-bold uppercase tracking-widest text-cyan-400">
                            {promo.categoryLabel || 'Featured App'}
                            {promo.tagline ? ` · ${promo.tagline}` : ''}
                          </div>
                          <h4 className="text-lg sm:text-xl font-extrabold text-white tracking-tight truncate">
                            {promo.appName}
                          </h4>
                          <p className="text-xs sm:text-sm text-slate-300 leading-relaxed line-clamp-2">
                            {promo.description}
                          </p>
                        </div>

                        {state.phase === 'downloading' && (
                          <div className="space-y-1">
                            <div className="flex items-center justify-between text-[11px] font-semibold">
                              <span className="text-cyan-300">Downloading APK...</span>
                              <span className="text-white font-mono">{state.progressPct}%</span>
                            </div>
                            <div className="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
                              <div
                                className="h-full bg-gradient-to-r from-cyan-400 via-purple-500 to-pink-500 transition-all duration-200"
                                style={{ width: `${state.progressPct}%` }}
                              />
                            </div>
                          </div>
                        )}

                        {isReady && (
                          <p className="text-[11px] font-semibold text-emerald-300 flex items-center gap-1.5">
                            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                            <span>
                              APK saved on device · Tap to open Android installer
                            </span>
                          </p>
                        )}

                        {hasIssue && state.errorMessage && (
                          <p className="text-[11px] font-medium text-amber-300 line-clamp-1">
                            {state.errorMessage}
                          </p>
                        )}

                        <div className="flex flex-wrap items-center gap-2.5 pt-0.5">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              bumpInteractionPause(8000);
                              setSelectedPromoId(promo.id);
                              if (!isBusy) {
                                handlePromoAction(promo, hasIssue);
                              }
                            }}
                            disabled={isBusy}
                            className={`min-h-[42px] px-4 py-2 rounded-xl font-bold text-xs shadow-lg active:scale-95 transition inline-flex items-center justify-center gap-2 cursor-pointer ${
                              isBusy
                                ? 'bg-slate-800 text-slate-300 cursor-wait'
                                : isReady
                                ? 'bg-gradient-to-r from-emerald-500 to-teal-500 text-white shadow-emerald-500/20'
                                : hasIssue
                                ? 'bg-gradient-to-r from-amber-500 to-rose-500 text-white shadow-amber-500/20'
                                : 'bg-gradient-to-r from-cyan-500 via-purple-600 to-pink-500 text-white shadow-cyan-500/20 hover:brightness-110'
                            }`}
                          >
                            {isBusy ? (
                              <>
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                <span>
                                  {state.phase === 'installing'
                                    ? 'Opening installer...'
                                    : `Downloading ${state.progressPct}%`}
                                </span>
                              </>
                            ) : isReady ? (
                              <>
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                <span>{promo.buttonText || `Install ${promo.appName}`}</span>
                              </>
                            ) : hasIssue ? (
                              <>
                                <RefreshCw className="w-3.5 h-3.5" />
                                <span>Retry Download</span>
                              </>
                            ) : (
                              <>
                                <Download className="w-3.5 h-3.5" />
                                <span>{promo.buttonText || `Install ${promo.appName}`}</span>
                              </>
                            )}
                          </button>

                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              bumpInteractionPause(8000);
                              setSelectedPromoId(promo.id);
                            }}
                            className="min-h-[42px] px-3.5 py-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.11] border border-white/10 text-slate-200 font-semibold text-xs transition cursor-pointer"
                          >
                            Details
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Slide Dot Indicators */}
          {visiblePromotions.length > 1 && (
            <div className="flex items-center justify-center gap-1.5 pt-0.5">
              {visiblePromotions.map((promo, idx) => (
                <button
                  key={promo.id}
                  type="button"
                  aria-label={`Show ${promo.appName} slide`}
                  onClick={() => {
                    bumpInteractionPause();
                    setActiveIndex(idx);
                  }}
                  className="p-1.5 cursor-pointer flex items-center justify-center"
                >
                  <span
                    className={`block h-1.5 rounded-full transition-all duration-300 ${
                      idx === activeIndex
                        ? 'w-6 bg-cyan-400'
                        : 'w-1.5 bg-slate-600 hover:bg-slate-400'
                    }`}
                  />
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Dedicated App Promotion Install Drawer / Modal */}
        {activePromo && (
          <div
            className="fixed inset-0 z-[95] flex items-end sm:items-center justify-center bg-black/80 backdrop-blur-sm p-0 sm:p-4 animate-in fade-in duration-200"
            onClick={() => setSelectedPromoId(null)}
          >
            <div
              className="relative w-full max-w-md rounded-t-3xl sm:rounded-3xl bg-gradient-to-b from-[#131B31] via-[#0B101E] to-[#080B14] border border-cyan-500/30 p-5 sm:p-6 shadow-2xl space-y-4 max-h-[90dvh] overflow-y-auto"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <span className="text-[11px] font-bold uppercase tracking-widest text-cyan-400 block">
                    {activePromo.categoryLabel || 'Featured App'}
                  </span>
                  <h3 className="text-xl font-extrabold text-white tracking-tight mt-0.5">
                    {activePromo.appName}
                  </h3>
                  {activePromo.tagline && (
                    <p className="text-xs text-slate-300 font-medium">{activePromo.tagline}</p>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => setSelectedPromoId(null)}
                  aria-label="Close app promotion modal"
                  className="min-w-[38px] min-h-[38px] rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 text-slate-300 hover:text-white flex items-center justify-center cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="w-full h-44 rounded-2xl overflow-hidden bg-[#070A13] border border-white/10">
                {!failedImages[activePromo.id] && activePromo.imageUrl ? (
                  <img
                    src={activePromo.imageUrl}
                    alt={`${activePromo.appName} artwork`}
                    referrerPolicy="no-referrer"
                    onError={() =>
                      setFailedImages((prev) => ({ ...prev, [activePromo.id]: true }))
                    }
                    className="w-full h-full object-cover object-center"
                  />
                ) : (
                  <div className="w-full h-full bg-gradient-to-br from-cyan-500/25 via-purple-600/25 to-pink-500/25 flex items-center justify-center">
                    <Smartphone className="w-12 h-12 text-cyan-300" />
                  </div>
                )}
              </div>

              <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
                {activePromo.description}
              </p>

              {/* Progress / Persistent Storage Status */}
              {activeSlideState.phase === 'downloading' && (
                <div className="p-3.5 rounded-2xl bg-slate-950/80 border border-cyan-500/30 space-y-2">
                  <div className="flex items-center justify-between text-xs font-semibold">
                    <span className="text-cyan-300">Saving {activePromo.appName} APK...</span>
                    <span className="text-white font-mono">{activeSlideState.progressPct}%</span>
                  </div>
                  <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-gradient-to-r from-cyan-400 via-purple-500 to-pink-500 transition-all duration-200"
                      style={{ width: `${activeSlideState.progressPct}%` }}
                    />
                  </div>
                </div>
              )}

              {(activeSlideState.phase === 'downloaded' ||
                activeSlideState.phase === 'installer_opened') && (
                <div className="p-3.5 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-200 space-y-1">
                  <div className="flex items-center gap-2 font-bold text-emerald-300">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>APK Downloaded &amp; Verified</span>
                  </div>
                  <p className="text-[11px] text-slate-300 leading-relaxed">
                    {activeSlideState.phase === 'installer_opened'
                      ? `Android's installer was opened for ${activePromo.appName}. Complete installation on the system prompt to finish.`
                      : `Saved in device storage so you can tap Install ${activePromo.appName} anytime without downloading again.`}
                  </p>
                </div>
              )}

              {activeSlideState.errorMessage && (
                <div className="p-3.5 rounded-2xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200 flex items-start gap-2">
                  <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <span>{activeSlideState.errorMessage}</span>
                </div>
              )}

              <div className="space-y-2.5 pt-1">
                <button
                  type="button"
                  onClick={() =>
                    handlePromoAction(
                      activePromo,
                      activeSlideState.phase === 'interrupted' ||
                        activeSlideState.phase === 'corrupted' ||
                        activeSlideState.phase === 'error'
                    )
                  }
                  disabled={
                    activeSlideState.phase === 'downloading' ||
                    activeSlideState.phase === 'installing'
                  }
                  className={`w-full min-h-[46px] px-5 py-3 rounded-2xl font-bold text-sm shadow-xl active:scale-95 transition flex items-center justify-center gap-2 cursor-pointer ${
                    activeSlideState.phase === 'downloading' ||
                    activeSlideState.phase === 'installing'
                      ? 'bg-slate-800 text-slate-300 cursor-wait'
                      : activeSlideState.phase === 'downloaded' ||
                        activeSlideState.phase === 'installer_opened'
                      ? 'bg-gradient-to-r from-emerald-500 to-teal-500 text-white shadow-emerald-500/25'
                      : activeSlideState.phase === 'interrupted' ||
                        activeSlideState.phase === 'corrupted' ||
                        activeSlideState.phase === 'error'
                      ? 'bg-gradient-to-r from-amber-500 to-rose-500 text-white'
                      : 'bg-gradient-to-r from-cyan-500 via-purple-600 to-pink-500 text-white shadow-cyan-500/25'
                  }`}
                >
                  {activeSlideState.phase === 'downloading' ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Downloading ({activeSlideState.progressPct}%)...</span>
                    </>
                  ) : activeSlideState.phase === 'installing' ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Opening Android installer...</span>
                    </>
                  ) : activeSlideState.phase === 'installer_opened' ? (
                    <>
                      <CheckCircle2 className="w-4 h-4" />
                      <span>Tap Install on Android screen (Open again)</span>
                    </>
                  ) : activeSlideState.phase === 'downloaded' ? (
                    <>
                      <CheckCircle2 className="w-4 h-4" />
                      <span>Install {activePromo.appName}</span>
                    </>
                  ) : activeSlideState.phase === 'interrupted' ||
                    activeSlideState.phase === 'corrupted' ||
                    activeSlideState.phase === 'error' ? (
                    <>
                      <RefreshCw className="w-4 h-4" />
                      <span>Retry {activePromo.appName} Download</span>
                    </>
                  ) : (
                    <>
                      <Download className="w-4 h-4" />
                      <span>{activePromo.buttonText || `Install ${activePromo.appName}`}</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => AppPromotionsService.openBrowserPromoDownload(activePromo)}
                  className="w-full min-h-[42px] px-4 py-2.5 rounded-2xl bg-slate-900/90 hover:bg-slate-800 border border-white/10 text-cyan-300 font-semibold text-xs transition flex items-center justify-center gap-2 cursor-pointer"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Download in browser instead</span>
                </button>
              </div>

              {isNativeAndroid() && (
                <p className="text-[11px] text-slate-400 text-center leading-relaxed">
                  Android may ask to allow installs from JTEC MUSIC before completing installation.
                </p>
              )}
            </div>
          </div>
        )}
      </>
    );
  }
);
