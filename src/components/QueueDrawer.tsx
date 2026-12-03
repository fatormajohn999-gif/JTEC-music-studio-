import React, { useState, useMemo, useRef, useEffect } from 'react';
import { X, Trash2, Play, ArrowDown, ArrowUp } from 'lucide-react';
import { Song } from '../types/music';
import { computeVirtualWindow } from '../utils/virtualWindow';

// 62px fixed row + 8px space-y-2 gap = 70px stride
const QUEUE_ROW_STRIDE = 70;

interface QueueDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  queue: Song[];
  currentSong: Song | null;
  autoplayNext?: boolean;
  onToggleAutoplayNext?: () => void;
  onSelectSong: (song: Song, index: number) => void;
  onRemoveFromQueue: (index: number) => void;
  onClearQueue: () => void;
  onMoveQueueItem: (fromIndex: number, toIndex: number) => void;
}

interface QueueRowProps {
  song: Song;
  index: number;
  totalLength: number;
  isCurrent: boolean;
  onSelectSong: (song: Song, index: number) => void;
  onRemoveFromQueue: (index: number) => void;
  onMoveQueueItem: (fromIndex: number, toIndex: number) => void;
}

const QueueRow: React.FC<QueueRowProps> = React.memo(({
  song,
  index,
  totalLength,
  isCurrent,
  onSelectSong,
  onRemoveFromQueue,
  onMoveQueueItem,
}) => {
  return (
    <div
      className={`song-row-perf h-[62px] flex items-center gap-2.5 p-2.5 rounded-xl border transition-colors ${
        isCurrent
          ? 'bg-cyan-500/15 border-cyan-400/50'
          : 'bg-slate-900/40 border-white/5 hover:border-white/15'
      }`}
    >
      {/* Reorder Buttons */}
      <div className="flex flex-col gap-0.5 text-slate-500">
        <button
          onClick={() => index > 0 && onMoveQueueItem(index, index - 1)}
          disabled={index === 0}
          className="p-0.5 hover:text-cyan-300 disabled:opacity-20"
          title="Move up"
        >
          <ArrowUp className="w-3.5 h-3.5" />
        </button>
        <button
          onClick={() => index < totalLength - 1 && onMoveQueueItem(index, index + 1)}
          disabled={index === totalLength - 1}
          className="p-0.5 hover:text-cyan-300 disabled:opacity-20"
          title="Move down"
        >
          <ArrowDown className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Artwork */}
      <div
        onClick={() => onSelectSong(song, index)}
        className="relative cursor-pointer shrink-0"
      >
        <img
          src={song.artworkUrl || './pwa-192x192.png'}
          alt={song.title}
          loading="lazy"
          decoding="async"
          className="w-10 h-10 rounded-lg object-cover bg-slate-950"
        />
        <div className="absolute inset-0 bg-black/40 opacity-0 hover:opacity-100 rounded-lg flex items-center justify-center transition-opacity">
          <Play className="w-4 h-4 text-white" />
        </div>
      </div>

      {/* Info */}
      <div
        onClick={() => onSelectSong(song, index)}
        className="flex-1 min-w-0 cursor-pointer"
      >
        <div className={`text-xs font-semibold truncate ${isCurrent ? 'text-cyan-300' : 'text-white'}`}>
          {song.title}
        </div>
        <div className="text-[11px] text-slate-400 truncate">
          {song.artist}
        </div>
      </div>

      {/* Remove */}
      <button
        onClick={() => onRemoveFromQueue(index)}
        className="p-1.5 text-slate-400 hover:text-rose-400 transition-colors"
        title="Remove from queue"
      >
        <X className="w-4 h-4" />
      </button>
    </div>
  );
});

export const QueueDrawer: React.FC<QueueDrawerProps> = React.memo(({
  isOpen,
  onClose,
  queue,
  currentSong,
  onSelectSong,
  onRemoveFromQueue,
  onClearQueue,
  onMoveQueueItem,
}) => {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const [scrollMetrics, setScrollMetrics] = useState<{ scrollTop: number; viewportHeight: number }>({
    scrollTop: 0,
    viewportHeight: 600,
  });

  useEffect(() => {
    if (!isOpen || queue.length <= 60) return;
    const el = scrollContainerRef.current;
    if (!el) return;

    let rafId = 0;
    const measure = () => {
      rafId = 0;
      const scrollTop = el.scrollTop || 0;
      const viewportHeight = el.clientHeight || 600;
      setScrollMetrics((prev) => {
        if (
          Math.abs(prev.scrollTop - scrollTop) < QUEUE_ROW_STRIDE &&
          Math.abs(prev.viewportHeight - viewportHeight) < 32
        ) {
          return prev;
        }
        return { scrollTop, viewportHeight };
      });
    };

    const scheduleMeasure = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(measure);
    };

    measure();
    el.addEventListener('scroll', scheduleMeasure, { passive: true });
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      el.removeEventListener('scroll', scheduleMeasure);
    };
  }, [isOpen, queue.length]);

  const virtualRange = useMemo(
    () =>
      computeVirtualWindow({
        itemCount: queue.length,
        scrollOffset: scrollMetrics.scrollTop,
        viewportHeight: scrollMetrics.viewportHeight,
        itemStride: QUEUE_ROW_STRIDE,
        overscan: 10,
        virtualizeThreshold: 60,
      }),
    [queue.length, scrollMetrics.scrollTop, scrollMetrics.viewportHeight]
  );

  if (!isOpen) return null;

  const visibleSlice = queue.slice(virtualRange.startIndex, virtualRange.endIndex);

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-end bg-black/80 animate-in fade-in duration-200">
      <div 
        className="w-full sm:max-w-md h-[85vh] flex flex-col rounded-t-3xl sm:rounded-l-3xl sm:rounded-r-none bg-[#090d20] border-t sm:border-l border-cyan-500/25 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-white/10 bg-slate-900/60">
          <div>
            <h2 className="text-base font-bold text-white tracking-wide">Playing Queue</h2>
            <p className="text-xs text-cyan-400 font-medium">
              {queue.length} track{queue.length === 1 ? '' : 's'} queued
            </p>
          </div>

          <div className="flex items-center gap-2">
            {queue.length > 0 && (
              <button
                onClick={onClearQueue}
                title="Clear all tracks in queue"
                className="p-2 rounded-lg text-slate-400 hover:text-rose-400 hover:bg-white/5 transition text-xs flex items-center gap-1"
              >
                <Trash2 className="w-4 h-4" />
                <span className="hidden sm:inline">Clear</span>
              </button>
            )}
            <button
              onClick={onClose}
              className="p-2 rounded-full text-slate-400 hover:text-white hover:bg-white/10 transition"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Current Song Section */}
        {currentSong && (
          <div className="px-6 py-3.5 bg-cyan-950/20 border-b border-cyan-500/20">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-cyan-400">
              Now Playing
            </span>
            <div className="flex items-center gap-3 mt-1.5">
              <img
                src={currentSong.artworkUrl || './pwa-192x192.png'}
                alt={currentSong.title}
                decoding="async"
                className="w-12 h-12 rounded-xl object-cover border border-cyan-500/30"
              />
              <div className="flex-1 min-w-0">
                <div className="text-sm font-semibold text-white truncate">{currentSong.title}</div>
                <div className="text-xs text-slate-400 truncate">{currentSong.artist}</div>
              </div>
              <div className="w-2.5 h-2.5 rounded-full bg-cyan-400" />
            </div>
          </div>
        )}

        {/* Queue List */}
        <div ref={scrollContainerRef} className="flex-1 overflow-y-auto px-4 py-3 space-y-2 no-scrollbar">
          {queue.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-center p-6 text-slate-400">
              <p className="text-sm font-medium">The queue is empty</p>
              <p className="text-xs text-slate-500 mt-1">
                Tap &apos;Play Next&apos; or &apos;Add to Queue&apos; on any song to queue it up.
              </p>
            </div>
          ) : (
            <div
              className="space-y-2"
              style={
                queue.length > 60
                  ? {
                      paddingTop: `${virtualRange.paddingTop}px`,
                      paddingBottom: `${virtualRange.paddingBottom}px`,
                    }
                  : undefined
              }
            >
              {visibleSlice.map((song, localIdx) => {
                const index = virtualRange.startIndex + localIdx;
                return (
                  <QueueRow
                    key={`${song.id}-${index}`}
                    song={song}
                    index={index}
                    totalLength={queue.length}
                    isCurrent={currentSong?.id === song.id}
                    onSelectSong={onSelectSong}
                    onRemoveFromQueue={onRemoveFromQueue}
                    onMoveQueueItem={onMoveQueueItem}
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
