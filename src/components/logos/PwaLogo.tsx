import React, { useId } from 'react';
import type { BrandLogoProps } from './AndroidApkLogo';

/**
 * PWA Logo (Design 3):
 * Open-bottom cloud-shaped music waveform symbol with integrated hollow download arrow
 * and outer angular rounded brackets framing the cloud.
 */
export const PwaLogo: React.FC<BrandLogoProps> = ({
  className = 'w-32 h-32',
  iconOnly = false,
  withBackground = true,
  ariaLabel = 'JTEC MUSIC PWA Logo',
}) => {
  const uid = useId().replace(/:/g, '');
  const bgId = `jtec-pwa-bg-${uid}`;
  const neonId = `jtec-pwa-neon-${uid}`;
  const textGradId = `jtec-pwa-text-${uid}`;
  const glowId = `jtec-pwa-glow-${uid}`;

  const viewBox = iconOnly ? '0 0 256 256' : '0 0 320 320';

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={viewBox}
      fill="none"
      role="img"
      aria-label={ariaLabel}
      className={className}
    >
      <defs>
        <radialGradient id={bgId} cx="50%" cy="40%" r="72%">
          <stop offset="0%" stopColor="#141C30" />
          <stop offset="65%" stopColor="#0C101C" />
          <stop offset="100%" stopColor="#070A12" />
        </radialGradient>
        <linearGradient id={neonId} x1="34" y1="82" x2="222" y2="188" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#00F0FF" />
          <stop offset="32%" stopColor="#298BFF" />
          <stop offset="65%" stopColor="#9A38FF" />
          <stop offset="100%" stopColor="#FF1E7A" />
        </linearGradient>
        <linearGradient id={textGradId} x1="145" y1="272" x2="264" y2="272" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#00F0FF" />
          <stop offset="35%" stopColor="#3585FF" />
          <stop offset="68%" stopColor="#963DFF" />
          <stop offset="100%" stopColor="#FF1E7A" />
        </linearGradient>
        <filter id={glowId} x="-25%" y="-25%" width="150%" height="150%">
          <feGaussianBlur stdDeviation="5" result="blur" />
          <feColorMatrix
            in="blur"
            type="matrix"
            values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 0.72 0"
            result="softBlur"
          />
          <feMerge>
            <feMergeNode in="softBlur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      {withBackground && (
        <rect
          width={iconOnly ? 256 : 320}
          height={iconOnly ? 256 : 320}
          rx={iconOnly ? 52 : 56}
          fill={`url(#${bgId})`}
        />
      )}

      <g
        transform={iconOnly ? undefined : 'translate(32, 10)'}
        filter={`url(#${glowId})`}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path
          d="M 67 148 C 47 147 35 133 35 116 C 35 100 47 86 64 84 C 68 68 83 58 99 61 C 110 45 132 40 151 49 C 168 57 179 73 180 91 C 204 93 221 111 221 132 C 221 144 211 149 195 149"
          stroke={`url(#${neonId})`}
          strokeWidth="7.2"
        />
        <path d="M 171 58 L 182 58 Q 194 58 194 70 L 194 87" stroke={`url(#${neonId})`} strokeWidth="6.4" />
        <path d="M 63 158 L 63 172 Q 63 184 75 184 L 103 184" stroke={`url(#${neonId})`} strokeWidth="6.5" />
        <path d="M 153 184 L 181 184 Q 193 184 193 172 L 193 159" stroke={`url(#${neonId})`} strokeWidth="6.5" />

        <line x1="56" y1="124" x2="67" y2="124" stroke={`url(#${neonId})`} strokeWidth="6.6" />
        <line x1="78" y1="115" x2="78" y2="133" stroke={`url(#${neonId})`} strokeWidth="6.6" />
        <line x1="90" y1="103" x2="90" y2="145" stroke={`url(#${neonId})`} strokeWidth="6.6" />
        <line x1="102" y1="88" x2="102" y2="149" stroke={`url(#${neonId})`} strokeWidth="6.6" />
        <line x1="128" y1="73" x2="128" y2="152" stroke={`url(#${neonId})`} strokeWidth="6.6" />
        <path
          d="M 115 95 L 115 168 L 99 168 L 128 204 L 157 168 L 141 168 L 141 106"
          stroke={`url(#${neonId})`}
          strokeWidth="6.6"
        />
        <line x1="154" y1="98" x2="154" y2="148" stroke={`url(#${neonId})`} strokeWidth="6.6" />
        <line x1="166" y1="105" x2="166" y2="143" stroke={`url(#${neonId})`} strokeWidth="6.6" />
        <line x1="178" y1="115" x2="178" y2="133" stroke={`url(#${neonId})`} strokeWidth="6.6" />
        <line x1="190" y1="124" x2="201" y2="124" stroke={`url(#${neonId})`} strokeWidth="6.6" />
      </g>

      {!iconOnly && (
        <text
          x="160"
          y="272"
          textAnchor="middle"
          fontFamily="'Inter', 'Segoe UI', system-ui, -apple-system, Roboto, sans-serif"
          fontSize="36"
          fontWeight="800"
          letterSpacing="1.5"
        >
          <tspan fill="#F8FAFC">JTEC </tspan>
          <tspan fill={`url(#${textGradId})`}>MUSIC</tspan>
        </text>
      )}
    </svg>
  );
};
