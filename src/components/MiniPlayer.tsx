import React from 'react';
import { Play, Pause, SkipForward, Sliders } from 'lucide-react';
import { Song, AudioEffectsConfig } from '../types/music';

interface MiniPlayerProps {
  currentSong: Song | null;
  isPlaying: boolean;
  effects: AudioEffectsConfig;
  onTogglePlay: () => void;
  onNext: () => void;
  onOpenFullPlayer: () => void;
  onOpenEffects: () => void;
  isPartyGuest?: boolean;
}

export const MiniPlayer: React.FC<MiniPlayerProps> = React.memo(({
  currentSong,
  isPlaying,
  effects,
  onTogglePlay,
  onNext,
  onOpenFullPlayer,
  onOpenEffects,
  isPartyGuest = false,
}) => {
  if (!currentSong) return null;

  const isEffectsActive = Boolean(
    effects.isEnabled ?? (effects.presetName !== 'Normal' || effects.playbackRate !== 1.0 || effects.reverbWet > 0)
  );

  return (
    <div
      className="fixed left-0 right-0 z-30 px-3 sm:px-4 max-w-xl sm:max-w-2xl mx-auto pointer-events-none"
      style={{
        bottom: 'calc(62px + max(0.5rem, env(safe-area-inset-bottom, 0px)))',
        paddingLeft: 'max(0.75rem, env(safe-area-inset-left, 0px))',
        paddingRight: 'max(0.75rem, env(safe-area-inset-right, 0px))',
      }}
    >
      <div 
        onClick={onOpenFullPlayer}
        className="pointer-events-auto relative overflow-hidden rounded-2xl glass-panel-elevated bg-[#0a0f24]/[0.98] border border-cyan-500/30 p-2.5 flex items-center gap-3 cursor-pointer shadow-2xl active:scale-[0.99] transition duration-200 group"
      >
        {/* Circular Artwork Profile / Default Cover */}
        <div className="relative shrink-0">
          <img
            src={currentSong.artworkUrl || './pwa-192x192.png'}
            alt={currentSong.title}
            decoding="async"
            className={`w-11 h-11 rounded-full object-cover border transition-colors duration-200 ${
              isPlaying ? 'border-cyan-400 shadow-md shadow-cyan-500/30' : 'border-white/15'
            }`}
          />
          {isPlaying && (
            <div className="absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 rounded-full bg-cyan-400 border-2 border-slate-900 flex items-center justify-center">
              <span className="w-1.5 h-1.5 rounded-full bg-black" />
            </div>
          )}
        </div>

        {/* Track Info */}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-bold text-white truncate group-hover:text-cyan-300 transition">
              {currentSong.title}
            </span>
            {isEffectsActive && (
              <span className="shrink-0 text-[10px] font-mono px-1.5 py-0.2 rounded-full bg-purple-500/25 border border-purple-500/40 text-purple-300 font-semibold">
                {effects.presetName === 'Custom' ? `${effects.playbackRate}x` : effects.presetName}
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-400 truncate mt-0.5">
            {isPartyGuest ? (
              <span className="text-cyan-300 font-medium">Party • Controlled by host</span>
            ) : (
              currentSong.artist
            )}
          </p>
        </div>

        {/* Controls */}
        <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
          {/* Quick Audio Effects */}
          <button
            onClick={onOpenEffects}
            title={`Slow + Reverb: ${effects.presetName || 'Normal'}${isEffectsActive ? ' (Active)' : ''}`}
            className={`p-2 rounded-xl transition ${
              isEffectsActive
                ? 'text-cyan-300 bg-cyan-500/20 border border-cyan-500/40 shadow-sm shadow-cyan-500/30'
                : 'text-slate-400 hover:text-white hover:bg-white/5 border border-transparent'
            }`}
          >
            <Sliders className="w-4 h-4" />
          </button>

          {/* Play / Pause with subtle neon glow */}
          <button
            onClick={onTogglePlay}
            className={`w-9 h-9 rounded-xl bg-gradient-to-tr from-cyan-500 to-purple-600 flex items-center justify-center text-white shadow-md shadow-cyan-500/30 active:scale-90 transition hover:brightness-110 ${
              isPartyGuest ? 'opacity-60 cursor-not-allowed' : ''
            }`}
            title={isPartyGuest ? 'Controlled by the host' : isPlaying ? 'Pause' : 'Play'}
          >
            {isPlaying ? (
              <Pause className="w-4 h-4 fill-white" />
            ) : (
              <Play className="w-4 h-4 fill-white ml-0.5" />
            )}
          </button>

          {/* Next */}
          <button
            onClick={onNext}
            title={isPartyGuest ? 'Controlled by the host' : 'Next Track'}
            className={`p-2 rounded-xl text-slate-400 hover:text-white hover:bg-white/5 transition ${
              isPartyGuest ? 'opacity-40 cursor-not-allowed' : ''
            }`}
          >
            <SkipForward className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
});
