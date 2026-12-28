import React, { useState, useEffect } from 'react';
import { PlatformLogo } from './logos/PlatformLogo';

interface StartupScreenProps {
  onComplete: () => void;
}

export const StartupScreen: React.FC<StartupScreenProps> = ({ onComplete }) => {
  const [isFading, setIsFading] = useState(false);

  useEffect(() => {
    // Show splash animation smoothly then fade out
    const timer = setTimeout(() => {
      setIsFading(true);
    }, 900);

    const finishTimer = setTimeout(() => {
      onComplete();
    }, 1300);

    return () => {
      clearTimeout(timer);
      clearTimeout(finishTimer);
    };
  }, [onComplete]);

  return (
    <div
      className={`fixed inset-0 z-50 flex flex-col items-center justify-center bg-[#050711] transition-opacity duration-500 pointer-events-none select-none ${
        isFading ? 'opacity-0' : 'opacity-100'
      }`}
      aria-hidden="true"
    >
      {/* Ambient background glow matching logo lighting */}
      <div className="absolute w-72 h-72 rounded-full bg-gradient-to-tr from-amber-500/15 via-purple-600/25 to-blue-500/20 blur-3xl" />

      {/* Pure-SVG 3D JTEC Music app icon */}
      <div className="relative flex items-center justify-center mb-6">
        <div className="absolute -inset-3 rounded-[34px] bg-gradient-to-tr from-amber-500/25 via-purple-600/35 to-blue-500/25 opacity-75 blur-xl" />
        <div className="relative w-36 h-36 flex items-center justify-center">
          <PlatformLogo iconOnly withBackground className="w-full h-full drop-shadow-2xl" />
        </div>
      </div>

      {/* Brand title */}
      <div className="text-center z-10 space-y-1 mb-6">
        <h1 className="text-2xl font-black tracking-wider text-white">
          JTEC <span className="text-transparent bg-clip-text bg-gradient-to-r from-cyan-400 via-purple-400 to-pink-400">MUSIC</span>
        </h1>
        <p className="text-xs font-mono uppercase tracking-widest text-cyan-300/80">
          Your Music • Your Vibe • Offline
        </p>
      </div>

      {/* Restrained audio-wave equalizer bars */}
      <div className="flex items-center gap-1.5 h-6 z-10">
        {[0.4, 0.8, 0.6, 1.0, 0.7, 0.5, 0.9, 0.3].map((heightRatio, idx) => (
          <span
            key={idx}
            className="w-1 rounded-full bg-gradient-to-t from-cyan-400 to-purple-500 animate-pulse"
            style={{
              height: `${heightRatio * 20}px`,
              animationDelay: `${idx * 100}ms`,
              animationDuration: '700ms',
            }}
          />
        ))}
      </div>
    </div>
  );
};
