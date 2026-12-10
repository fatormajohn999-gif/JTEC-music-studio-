import React, { useId } from 'react';

export interface BrandLogoProps {
  className?: string;
  iconOnly?: boolean;
  withBackground?: boolean;
  ariaLabel?: string;
}

/**
 * Android APK Logo (Design 1):
 * Cloud outline with glossy upper-right arc, internal music waveform,
 * hollow downward download arrow extending below the cloud, cyan->blue->purple->pink gradient.
 */
export const AndroidApkLogo: React.FC<BrandLogoProps> = ({
  className = 'w-32 h-32',
  iconOnly = false,
  withBackground = true,
  ariaLabel = 'JTEC MUSIC Android APK Logo',
}) => {
  const uid = useId().replace(/:/g, '');
  const bgId = `jtec-apk-bg-${uid}`;
  const neonId = `jtec-apk-neon-${uid}`;
  const shineId = `jtec-apk-shine-${uid}`;
  const textGradId = `jtec-apk-text-${uid}`;
  const glowId = `jtec-apk-glow-${uid}`;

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
          <stop offset="0%" stopColor="#131B2F" />
          <stop offset="65%" stopColor="#0B0F1B" />
          <stop offset="100%" stopColor="#070A12" />
        </radialGradient>
        <linearGradient id={neonId} x1="34" y1="82" x2="222" y2="188" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#00F0FF" />
          <stop offset="32%" stopColor="#298BFF" />
          <stop offset="65%" stopColor="#9A38FF" />
          <stop offset="100%" stopColor="#FF1E7A" />
        </linearGradient>
        <linearGradient id={shineId} x1="138" y1="62" x2="168" y2="92" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#66F5FF" />
          <stop offset="100%" stopColor="#8F3BFF" />
        </linearGradient>
        <linearGradient id={textGradId} x1="145" y1="262" x2="264" y2="262" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#00F0FF" />
          <stop offset="35%" stopColor="#358BFF" />
          <stop offset="68%" stopColor="#9A3DFF" />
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
        transform={iconOnly ? undefined : 'translate(32, 8)'}
        filter={`url(#${glowId})`}
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path
          d="M 103 158 L 72 158 C 48 158 34 140 34 120 C 34 102 47 88 64 86 C 68 70 83 60 99 63 C 110 47 132 42 151 50 C 169 57 180 74 181 93 C 204 95 222 113 222 135 C 222 149 211 158 193 158 L 153 158"
          stroke={`url(#${neonId})`}
          strokeWidth="7.5"
        />
        <path
          d="M 139 63 A 26 26 0 0 1 165 89"
          stroke={`url(#${shineId})`}
          strokeWidth="4.5"
        />

        <line x1="56" y1="126" x2="67" y2="126" stroke={`url(#${neonId})`} strokeWidth="6.8" />
        <line x1="79" y1="118" x2="79" y2="134" stroke={`url(#${neonId})`} strokeWidth="6.8" />
        <line x1="91" y1="107" x2="91" y2="145" stroke={`url(#${neonId})`} strokeWidth="6.8" />
        <line x1="103" y1="95" x2="103" y2="147" stroke={`url(#${neonId})`} strokeWidth="6.8" />

        <line x1="128" y1="81" x2="128" y2="152" stroke={`url(#${neonId})`} strokeWidth="6.8" />

        <path
          d="M 115 110 L 115 170 L 99 170 L 128 205 L 157 170 L 141 170 L 141 116"
          stroke={`url(#${neonId})`}
          strokeWidth="6.8"
        />

        <line x1="153" y1="98" x2="153" y2="147" stroke={`url(#${neonId})`} strokeWidth="6.8" />
        <line x1="165" y1="108" x2="165" y2="144" stroke={`url(#${neonId})`} strokeWidth="6.8" />
        <line x1="177" y1="118" x2="177" y2="134" stroke={`url(#${neonId})`} strokeWidth="6.8" />
        <line x1="189" y1="126" x2="200" y2="126" stroke={`url(#${neonId})`} strokeWidth="6.8" />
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
