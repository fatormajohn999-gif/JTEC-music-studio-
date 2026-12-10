import React, { useId } from 'react';
import type { BrandLogoProps } from './AndroidApkLogo';

/**
 * Website Logo (Design 2):
 * Rounded-square dark glass icon with glowing cyan-to-magenta border,
 * music waveform with central lightning download arrow and rounded U-shaped tray.
 */
export const WebsiteLogo: React.FC<BrandLogoProps> = ({
  className = 'w-32 h-32',
  iconOnly = false,
  withBackground = true,
  ariaLabel = 'JTEC MUSIC Website Logo',
}) => {
  const uid = useId().replace(/:/g, '');
  const bgId = `jtec-web-bg-${uid}`;
  const borderId = `jtec-web-border-${uid}`;
  const waveId = `jtec-web-wave-${uid}`;
  const glassId = `jtec-web-glass-${uid}`;
  const sheenId = `jtec-web-sheen-${uid}`;
  const textGradId = `jtec-web-text-${uid}`;
  const glowId = `jtec-web-glow-${uid}`;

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
        <radialGradient id={bgId} cx="50%" cy="38%" r="72%">
          <stop offset="0%" stopColor="#141C30" />
          <stop offset="65%" stopColor="#0C101C" />
          <stop offset="100%" stopColor="#070A12" />
        </radialGradient>
        <linearGradient id={borderId} x1="16" y1="16" x2="240" y2="240" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#00E8FF" />
          <stop offset="35%" stopColor="#3585FF" />
          <stop offset="68%" stopColor="#963DFF" />
          <stop offset="100%" stopColor="#FF1E7A" />
        </linearGradient>
        <linearGradient id={waveId} x1="40" y1="128" x2="216" y2="128" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#00E8FF" />
          <stop offset="35%" stopColor="#3585FF" />
          <stop offset="68%" stopColor="#963DFF" />
          <stop offset="100%" stopColor="#FF1E7A" />
        </linearGradient>
        <linearGradient id={glassId} x1="14" y1="14" x2="242" y2="242" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1A2945" stopOpacity="0.78" />
          <stop offset="52%" stopColor="#0E1424" stopOpacity="0.90" />
          <stop offset="100%" stopColor="#271436" stopOpacity="0.80" />
        </linearGradient>
        <linearGradient id={sheenId} x1="18" y1="18" x2="155" y2="145" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.14" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={textGradId} x1="145" y1="268" x2="264" y2="268" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#00E8FF" />
          <stop offset="35%" stopColor="#3585FF" />
          <stop offset="68%" stopColor="#963DFF" />
          <stop offset="100%" stopColor="#FF1E7A" />
        </linearGradient>
        <filter id={glowId} x="-25%" y="-25%" width="150%" height="150%">
          <feGaussianBlur stdDeviation="4.8" result="blur" />
          <feColorMatrix
            in="blur"
            type="matrix"
            values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 0.7 0"
            result="softBlur"
          />
          <feMerge>
            <feMergeNode in="softBlur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      {withBackground && !iconOnly && (
        <rect width="320" height="320" rx="56" fill={`url(#${bgId})`} />
      )}

      <g transform={iconOnly ? undefined : 'translate(54, 26) scale(0.83)'}>
        {/* Rounded-square dark frosted glass icon */}
        <rect x="14" y="14" width="228" height="228" rx="52" fill={`url(#${glassId})`} />
        <rect x="14" y="14" width="228" height="228" rx="52" fill={`url(#${sheenId})`} />
        <rect x="14" y="14" width="228" height="228" rx="52" stroke={`url(#${borderId})`} strokeWidth="5" />

        <g filter={`url(#${glowId})`} strokeLinecap="round" strokeLinejoin="round">
          <line x1="40" y1="112" x2="50" y2="112" stroke={`url(#${waveId})`} strokeWidth="7.2" />
          <line x1="62" y1="101" x2="62" y2="123" stroke={`url(#${waveId})`} strokeWidth="7.2" />
          <line x1="76" y1="88" x2="76" y2="136" stroke={`url(#${waveId})`} strokeWidth="7.2" />
          <line x1="90" y1="73" x2="90" y2="151" stroke={`url(#${waveId})`} strokeWidth="7.2" />
          <line x1="104" y1="89" x2="104" y2="135" stroke={`url(#${waveId})`} strokeWidth="7.2" />

          <path
            d="M 114 128 L 114 108 L 136 56 L 136 146 L 154 146 L 128 176 L 102 146 L 120 146 L 120 116"
            stroke={`url(#${waveId})`}
            strokeWidth="7"
          />
          <path
            d="M 136 130 L 148 106 L 148 128"
            stroke={`url(#${waveId})`}
            strokeWidth="6.5"
          />

          <line x1="162" y1="76" x2="162" y2="148" stroke={`url(#${waveId})`} strokeWidth="7.2" />
          <line x1="176" y1="89" x2="176" y2="135" stroke={`url(#${waveId})`} strokeWidth="7.2" />
          <line x1="190" y1="101" x2="190" y2="123" stroke={`url(#${waveId})`} strokeWidth="7.2" />
          <line x1="204" y1="112" x2="214" y2="112" stroke={`url(#${waveId})`} strokeWidth="7.2" />

          <path
            d="M 92 178 L 92 190 Q 92 200 102 200 L 154 200 Q 164 200 164 190 L 164 178"
            stroke={`url(#${waveId})`}
            strokeWidth="7.2"
          />
        </g>
      </g>

      {!iconOnly && (
        <text
          x="160"
          y="276"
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
