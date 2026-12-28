import React, { useId } from 'react';

export interface JtecMusicLogoProps {
  className?: string;
  /** Keep prop compatibility with existing BrandLogoProps consumers. */
  iconOnly?: boolean;
  /** Show the dark charcoal rounded-square app icon tile. */
  withBackground?: boolean;
  /** Show the full 1024x1024 deep obsidian outer backdrop matching the reference presentation. */
  withOuterCanvas?: boolean;
  ariaLabel?: string;
}

const DISC_CX = 512;
const DISC_CY = 558;

interface RibSpec {
  key: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  opacity: number;
  width: number;
}

/** Smooth linear RGB interpolation between two hex colors. */
function lerpColor(a: string, b: string, t: number): string {
  const clamped = Math.max(0, Math.min(1, t));
  const ah = parseInt(a.slice(1), 16);
  const bh = parseInt(b.slice(1), 16);
  const ar = (ah >> 16) & 255;
  const ag = (ah >> 8) & 255;
  const ab = ah & 255;
  const br = (bh >> 16) & 255;
  const bg = (bh >> 8) & 255;
  const bb = bh & 255;
  const rr = Math.round(ar + (br - ar) * clamped);
  const rg = Math.round(ag + (bg - ag) * clamped);
  const rb = Math.round(ab + (bb - ab) * clamped);
  return `#${((1 << 24) + (rr << 16) + (rg << 8) + rb).toString(16).slice(1)}`;
}

/**
 * Deterministic radial ribs for the central speaker/music disc cone.
 * Transitions seamlessly from warm bronze/gold on the left to cool lavender/violet on the right.
 */
const DISC_RIBS: RibSpec[] = Array.from({ length: 72 }, (_, i) => {
  const angleDeg = i * 5;
  const rad = (angleDeg * Math.PI) / 180;
  const rInner = 72;
  const rOuter = 125;
  const x1 = DISC_CX + Math.cos(rad) * rInner;
  const y1 = DISC_CY + Math.sin(rad) * rInner;
  const x2 = DISC_CX + Math.cos(rad) * rOuter;
  const y2 = DISC_CY + Math.sin(rad) * rOuter;

  // xFactor: 0 on far left (warm bronze/gold), 1 on far right (cool lavender/violet)
  const xFactor = (Math.cos(rad) + 1) / 2;
  // yFactor: 0 at top, 1 at bottom (brighter catchlights toward upper-left & lower-right)
  const yFactor = (Math.sin(rad) + 1) / 2;

  const isRidge = i % 2 === 0;
  let color: string;
  if (xFactor < 0.48) {
    const t = xFactor / 0.48;
    color = isRidge
      ? lerpColor('#E2AC7E', '#C9A49A', t)
      : lerpColor('#3A261B', '#2C2228', t);
  } else {
    const t = (xFactor - 0.48) / 0.52;
    color = isRidge
      ? lerpColor('#C9A49A', '#BDA4F7', t)
      : lerpColor('#2C2228', '#221B3A', t);
  }

  // Slight specular emphasis around top-left amber and lower-right violet
  const topLeftBoost = Math.max(0, 1 - xFactor * 1.4) * Math.max(0, 1 - yFactor * 1.2);
  const bottomRightBoost = Math.max(0, (xFactor - 0.35) * 1.5) * Math.max(0, (yFactor - 0.2) * 1.2);
  const opacity = isRidge
    ? Math.min(0.95, 0.58 + topLeftBoost * 0.28 + bottomRightBoost * 0.28)
    : 0.72;

  return {
    key: i,
    x1: Number(x1.toFixed(1)),
    y1: Number(y1.toFixed(1)),
    x2: Number(x2.toFixed(1)),
    y2: Number(y2.toFixed(1)),
    color,
    opacity: Number(opacity.toFixed(2)),
    width: isRidge ? 2.4 : 2.1,
  };
});

/**
 * Pure inline SVG recreation of the JTEC Music 3D app icon logo.
 * Contains zero raster assets, zero base64 data URLs, and zero external images.
 */
export const JtecMusicLogo: React.FC<JtecMusicLogoProps> = ({
  className = 'w-32 h-32',
  iconOnly = true,
  withBackground = true,
  withOuterCanvas = false,
  ariaLabel = 'JTEC MUSIC Logo',
}) => {
  const uid = useId().replace(/:/g, '');
  const id = (name: string) => `jm-${name}-${uid}`;

  // Slightly inset tile when outer obsidian canvas is rendered; edge-to-edge squircle otherwise.
  const tileTransform = withOuterCanvas
    ? 'translate(142 142) scale(0.72265625)'
    : undefined;

  const contentTransform = iconOnly
    ? undefined
    : 'translate(110 26) scale(0.785)';

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 1024 1024"
      preserveAspectRatio="xMidYMid meet"
      fill="none"
      role="img"
      aria-label={ariaLabel}
      className={className}
    >
      <defs>
        {/* Outer canvas backdrop */}
        <radialGradient id={id('outer-bg')} cx="50%" cy="44%" r="72%">
          <stop offset="0%" stopColor="#17191E" />
          <stop offset="65%" stopColor="#0E1014" />
          <stop offset="100%" stopColor="#080A0D" />
        </radialGradient>

        {/* Rounded-square dark charcoal satin tile */}
        <linearGradient id={id('tile-bg')} x1="120" y1="60" x2="900" y2="960" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#35383F" />
          <stop offset="28%" stopColor="#262930" />
          <stop offset="68%" stopColor="#181A20" />
          <stop offset="100%" stopColor="#111318" />
        </linearGradient>

        <radialGradient id={id('tile-sheen')} cx="46%" cy="22%" r="70%">
          <stop offset="0%" stopColor="#4A4E57" stopOpacity="0.34" />
          <stop offset="48%" stopColor="#23262C" stopOpacity="0.08" />
          <stop offset="100%" stopColor="#090A0D" stopOpacity="0.28" />
        </radialGradient>

        <linearGradient id={id('tile-rim')} x1="512" y1="24" x2="512" y2="1000" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#9DA1A8" stopOpacity="0.82" />
          <stop offset="14%" stopColor="#5C6068" stopOpacity="0.48" />
          <stop offset="55%" stopColor="#363940" stopOpacity="0.35" />
          <stop offset="100%" stopColor="#1B1D22" stopOpacity="0.65" />
        </linearGradient>

        {/* Ambient color lighting */}
        <radialGradient id={id('glow-amber')} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#FFBA66" stopOpacity="0.88" />
          <stop offset="40%" stopColor="#C97334" stopOpacity="0.44" />
          <stop offset="100%" stopColor="#C97334" stopOpacity="0" />
        </radialGradient>

        <radialGradient id={id('glow-purple')} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#C06BFF" stopOpacity="0.92" />
          <stop offset="42%" stopColor="#7C3BFF" stopOpacity="0.46" />
          <stop offset="100%" stopColor="#4C1D95" stopOpacity="0" />
        </radialGradient>

        <radialGradient id={id('glow-blue')} cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#5BA4FF" stopOpacity="0.72" />
          <stop offset="48%" stopColor="#2A58B8" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#1E3A8A" stopOpacity="0" />
        </radialGradient>

        {/* Metallic headband gradients */}
        <linearGradient id={id('band-outer')} x1="220" y1="420" x2="804" y2="420" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4B4C52" />
          <stop offset="18%" stopColor="#9FA1A6" />
          <stop offset="42%" stopColor="#E6DDD3" />
          <stop offset="52%" stopColor="#FAF5EF" />
          <stop offset="68%" stopColor="#B8B6B4" />
          <stop offset="86%" stopColor="#6E7077" />
          <stop offset="100%" stopColor="#3B3D44" />
        </linearGradient>

        <linearGradient id={id('band-mid')} x1="230" y1="220" x2="794" y2="480" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#303238" />
          <stop offset="22%" stopColor="#606166" />
          <stop offset="48%" stopColor="#2A2D34" />
          <stop offset="76%" stopColor="#4C4F57" />
          <stop offset="100%" stopColor="#1F2127" />
        </linearGradient>

        <linearGradient id={id('band-pad')} x1="512" y1="208" x2="512" y2="338" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#383B42" />
          <stop offset="38%" stopColor="#222429" />
          <stop offset="78%" stopColor="#14161B" />
          <stop offset="100%" stopColor="#090B0E" />
        </linearGradient>

        {/* Rose-gold / brushed bronze hinge & trim */}
        <linearGradient id={id('bronze-h')} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#3A2318" />
          <stop offset="24%" stopColor="#9A6949" />
          <stop offset="52%" stopColor="#E6B994" />
          <stop offset="72%" stopColor="#F4D7BC" />
          <stop offset="90%" stopColor="#8A5B3F" />
          <stop offset="100%" stopColor="#362116" />
        </linearGradient>

        <linearGradient id={id('bronze-v')} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#5D3E2D" />
          <stop offset="20%" stopColor="#D7A782" />
          <stop offset="38%" stopColor="#F5DAC0" />
          <stop offset="60%" stopColor="#9D6A49" />
          <stop offset="86%" stopColor="#4A2E20" />
          <stop offset="100%" stopColor="#7C5138" />
        </linearGradient>

        {/* Left & right earcup outer metal */}
        <linearGradient id={id('cup-metal-l')} x1="200" y1="470" x2="262" y2="710" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#8F8D8B" />
          <stop offset="18%" stopColor="#C8C4BE" />
          <stop offset="40%" stopColor="#595B61" />
          <stop offset="66%" stopColor="#7A6558" />
          <stop offset="88%" stopColor="#323338" />
          <stop offset="100%" stopColor="#1C1D22" />
        </linearGradient>

        <linearGradient id={id('cup-metal-r')} x1="824" y1="470" x2="762" y2="710" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#8B8D96" />
          <stop offset="20%" stopColor="#B8BCC9" />
          <stop offset="44%" stopColor="#4C4F59" />
          <stop offset="68%" stopColor="#6B5E86" />
          <stop offset="90%" stopColor="#282A33" />
          <stop offset="100%" stopColor="#171920" />
        </linearGradient>

        {/* Plush leather ear cushions */}
        <radialGradient id={id('cushion-l')} cx="62%" cy="40%" r="72%">
          <stop offset="0%" stopColor="#42454C" />
          <stop offset="38%" stopColor="#23252B" />
          <stop offset="76%" stopColor="#111318" />
          <stop offset="100%" stopColor="#090A0D" />
        </radialGradient>

        <radialGradient id={id('cushion-r')} cx="38%" cy="40%" r="72%">
          <stop offset="0%" stopColor="#464852" />
          <stop offset="38%" stopColor="#23252C" />
          <stop offset="76%" stopColor="#111319" />
          <stop offset="100%" stopColor="#090A0E" />
        </radialGradient>

        {/* Outer smoked glass sphere around disc */}
        <radialGradient id={id('glass-dome')} cx="45%" cy="38%" r="60%">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.14" />
          <stop offset="42%" stopColor="#484C5C" stopOpacity="0.12" />
          <stop offset="78%" stopColor="#1B1E28" stopOpacity="0.48" />
          <stop offset="94%" stopColor="#8F94AA" stopOpacity="0.34" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.52" />
        </radialGradient>

        <linearGradient id={id('glass-rim')} x1="330" y1="382" x2="694" y2="734" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFE1B0" stopOpacity="0.95" />
          <stop offset="22%" stopColor="#E7EDF8" stopOpacity="0.62" />
          <stop offset="48%" stopColor="#66A6FF" stopOpacity="0.45" />
          <stop offset="74%" stopColor="#B86BFF" stopOpacity="0.9" />
          <stop offset="100%" stopColor="#EEBCFF" stopOpacity="0.88" />
        </linearGradient>

        {/* Concentric bronze-to-purple disc rings */}
        <linearGradient id={id('disc-bronze-purple')} x1="364" y1="440" x2="660" y2="676" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFD29B" />
          <stop offset="24%" stopColor="#C48554" />
          <stop offset="50%" stopColor="#665864" />
          <stop offset="76%" stopColor="#A97CF2" />
          <stop offset="100%" stopColor="#DEC8FF" />
        </linearGradient>

        <linearGradient id={id('disc-inner-bezel')} x1="388" y1="480" x2="636" y2="636" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#E8AF7E" />
          <stop offset="32%" stopColor="#7C5338" />
          <stop offset="56%" stopColor="#463B57" />
          <stop offset="82%" stopColor="#B184F0" />
          <stop offset="100%" stopColor="#E2D2FF" />
        </linearGradient>

        <radialGradient id={id('disc-well')} cx="50%" cy="50%" r="54%">
          <stop offset="0%" stopColor="#14111D" />
          <stop offset="68%" stopColor="#1E1826" />
          <stop offset="100%" stopColor="#0C0A10" />
        </radialGradient>

        <radialGradient id={id('disc-hub')} cx="36%" cy="38%" r="68%">
          <stop offset="0%" stopColor="#7D6960" />
          <stop offset="40%" stopColor="#262432" />
          <stop offset="78%" stopColor="#3B2E5C" />
          <stop offset="100%" stopColor="#111018" />
        </radialGradient>

        {/* Translucent sound-wave ribbons */}
        <linearGradient id={id('wave-left')} x1="296" y1="540" x2="496" y2="758" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#E8B98E" stopOpacity="0.48" />
          <stop offset="28%" stopColor="#C4D4EE" stopOpacity="0.32" />
          <stop offset="62%" stopColor="#739BD9" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#B79FF2" stopOpacity="0.42" />
        </linearGradient>

        <linearGradient id={id('wave-left-edge')} x1="294" y1="556" x2="482" y2="764" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F5CFA4" stopOpacity="0.92" />
          <stop offset="32%" stopColor="#F3EFEA" stopOpacity="0.82" />
          <stop offset="68%" stopColor="#9DC2F5" stopOpacity="0.68" />
          <stop offset="100%" stopColor="#D6CCFF" stopOpacity="0.88" />
        </linearGradient>

        <linearGradient id={id('wave-right')} x1="726" y1="566" x2="556" y2="420" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#E8B88C" stopOpacity="0.44" />
          <stop offset="34%" stopColor="#CEC4ED" stopOpacity="0.28" />
          <stop offset="72%" stopColor="#A6B7F2" stopOpacity="0.32" />
          <stop offset="100%" stopColor="#E8ECF7" stopOpacity="0.54" />
        </linearGradient>

        <linearGradient id={id('wave-right-edge')} x1="724" y1="572" x2="564" y2="412" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F5C9A0" stopOpacity="0.86" />
          <stop offset="40%" stopColor="#D9CCE8" stopOpacity="0.7" />
          <stop offset="76%" stopColor="#A9C8FA" stopOpacity="0.84" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.9" />
        </linearGradient>

        {/* Frosted glass musical note gradients */}
        <linearGradient id={id('note-glass')} x1="388" y1="306" x2="646" y2="792" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.56" />
          <stop offset="22%" stopColor="#C9D3E6" stopOpacity="0.3" />
          <stop offset="48%" stopColor="#8DA0D6" stopOpacity="0.24" />
          <stop offset="72%" stopColor="#7A94CF" stopOpacity="0.3" />
          <stop offset="100%" stopColor="#D2CCEC" stopOpacity="0.5" />
        </linearGradient>

        <linearGradient id={id('note-rim')} x1="392" y1="290" x2="642" y2="808" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.96" />
          <stop offset="26%" stopColor="#C2D5FA" stopOpacity="0.86" />
          <stop offset="52%" stopColor="#F5D9BC" stopOpacity="0.8" />
          <stop offset="76%" stopColor="#A68FF5" stopOpacity="0.86" />
          <stop offset="100%" stopColor="#F2F0FF" stopOpacity="0.95" />
        </linearGradient>

        <radialGradient id={id('note-head-fill')} cx="36%" cy="32%" r="72%">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.9" />
          <stop offset="28%" stopColor="#CCD2E8" stopOpacity="0.58" />
          <stop offset="62%" stopColor="#5D4C8A" stopOpacity="0.52" />
          <stop offset="100%" stopColor="#9B72F2" stopOpacity="0.82" />
        </radialGradient>

        <linearGradient id={id('wordmark')} x1="380" y1="900" x2="720" y2="900" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F2C89C" />
          <stop offset="50%" stopColor="#E4D7F5" />
          <stop offset="100%" stopColor="#A985FF" />
        </linearGradient>

        {/* Clip paths */}
        <clipPath id={id('tile-clip')}>
          <rect x="24" y="24" width="976" height="976" rx="224" />
        </clipPath>

        <clipPath id={id('disc-clip')}>
          <circle cx={DISC_CX} cy={DISC_CY} r="126" />
        </clipPath>

        {/* Subtle concave shadow vignette over the radial speaker cone */}
        <radialGradient id={id('cone-depth')} cx="50%" cy="50%" r="50%">
          <stop offset="56%" stopColor="#08070C" stopOpacity="0.68" />
          <stop offset="72%" stopColor="#08070C" stopOpacity="0.04" />
          <stop offset="88%" stopColor="#FFFFFF" stopOpacity="0.08" />
          <stop offset="100%" stopColor="#060509" stopOpacity="0.62" />
        </radialGradient>

        {/* Lightweight filters (kept minimal for smooth mobile/WebView rendering) */}
        <filter id={id('tile-shadow')} x="-18%" y="-14%" width="136%" height="140%">
          <feDropShadow dx="0" dy="26" stdDeviation="24" floodColor="#000000" floodOpacity="0.72" />
        </filter>

        <filter id={id('ambient-blur')} x="-40%" y="-40%" width="180%" height="180%">
          <feGaussianBlur stdDeviation="28" />
        </filter>

        <filter id={id('soft-shadow')} x="-24%" y="-24%" width="148%" height="148%">
          <feDropShadow dx="0" dy="14" stdDeviation="14" floodColor="#000000" floodOpacity="0.65" />
        </filter>
      </defs>

      {/* Optional deep obsidian presentation canvas */}
      {withOuterCanvas && (
        <rect width="1024" height="1024" fill={`url(#${id('outer-bg')})`} />
      )}

      <g transform={tileTransform}>
        {/* App Icon Rounded-Square Tile */}
        {withBackground && (
          <g filter={withOuterCanvas ? `url(#${id('tile-shadow')})` : undefined}>
            <rect
              x="24"
              y="24"
              width="976"
              height="976"
              rx="224"
              fill={`url(#${id('tile-bg')})`}
            />
            <rect
              x="24"
              y="24"
              width="976"
              height="976"
              rx="224"
              fill={`url(#${id('tile-sheen')})`}
            />
            <rect
              x="28"
              y="28"
              width="968"
              height="968"
              rx="220"
              stroke={`url(#${id('tile-rim')})`}
              strokeWidth="6"
            />
          </g>
        )}

        {/* Main Artwork */}
        <g transform={contentTransform} clipPath={withBackground ? `url(#${id('tile-clip')})` : undefined}>
          {/* Layer 1: Warm amber, purple & blue ambient backlighting */}
          <g filter={`url(#${id('ambient-blur')})`} opacity="0.88">
            <ellipse cx="394" cy="442" rx="92" ry="64" transform="rotate(-32 394 442)" fill={`url(#${id('glow-amber')})`} />
            <ellipse cx="606" cy="672" rx="116" ry="74" transform="rotate(-28 606 672)" fill={`url(#${id('glow-purple')})`} />
            <ellipse cx="406" cy="680" rx="84" ry="52" transform="rotate(26 406 680)" fill={`url(#${id('glow-blue')})`} />
            <ellipse cx="818" cy="614" rx="54" ry="86" fill={`url(#${id('glow-purple')})`} opacity="0.62" />
            <ellipse cx="206" cy="606" rx="50" ry="82" fill={`url(#${id('glow-amber')})`} opacity="0.45" />
          </g>

          {/* Layer 2: Over-Ear Headphones */}
          <g filter={`url(#${id('soft-shadow')})`}>
            {/* Headband inner underside dark cushion */}
            <path
              d="M 278 326 C 350 182 674 182 746 326 C 688 232 336 232 278 326 Z"
              fill={`url(#${id('band-pad')})`}
              stroke="#0C0E12"
              strokeWidth="3"
            />
            {/* Cushion subtle ridge catchlight */}
            <path
              d="M 304 294 C 378 214 646 214 720 294"
              stroke="#4C5059"
              strokeWidth="4"
              strokeLinecap="round"
              opacity="0.58"
            />

            {/* Headband main gunmetal arch */}
            <path
              d="M 222 464 C 242 260 356 172 512 172 C 668 172 782 260 802 464 L 766 472 C 748 292 648 212 512 212 C 376 212 276 292 258 472 Z"
              fill={`url(#${id('band-mid')})`}
            />

            {/* Headband outer brushed silver rim */}
            <path
              d="M 220 462 C 240 250 352 162 512 162 C 672 162 784 250 804 462 L 788 466 C 768 268 662 184 512 184 C 362 184 256 268 236 466 Z"
              fill={`url(#${id('band-outer')})`}
            />
            {/* Crown specular glint */}
            <path
              d="M 378 188 C 424 168 600 168 646 188"
              stroke="#FFF8EE"
              strokeWidth="5"
              strokeLinecap="round"
              opacity="0.72"
            />

            {/* Left bronze hinge collar */}
            <g transform="rotate(14 238 446)">
              <rect x="212" y="426" width="52" height="38" rx="6" fill={`url(#${id('bronze-h')})`} />
              <line x1="214" y1="436" x2="262" y2="436" stroke="#362015" strokeWidth="2.5" opacity="0.75" />
              <line x1="214" y1="454" x2="262" y2="454" stroke="#F8E2C8" strokeWidth="2" opacity="0.52" />
            </g>

            {/* Right bronze hinge collar */}
            <g transform="rotate(-14 786 446)">
              <rect x="760" y="426" width="52" height="38" rx="6" fill={`url(#${id('bronze-h')})`} />
              <line x1="762" y1="436" x2="810" y2="436" stroke="#362015" strokeWidth="2.5" opacity="0.75" />
              <line x1="762" y1="454" x2="810" y2="454" stroke="#F8E2C8" strokeWidth="2" opacity="0.52" />
            </g>

            {/* Left Yoke Arm & Earcup Assembly */}
            <path
              d="M 216 466 L 246 472 C 234 524 234 554 236 604 L 204 598 C 202 544 206 508 216 466 Z"
              fill={`url(#${id('cup-metal-l')})`}
            />
            {/* Left outer rear cap */}
            <ellipse cx="198" cy="596" rx="22" ry="78" transform="rotate(-6 198 596)" fill={`url(#${id('cup-metal-l')})`} />
            <path
              d="M 184 532 C 174 576 174 624 188 666"
              stroke="#FFB56E"
              strokeWidth="4"
              strokeLinecap="round"
              opacity="0.65"
            />
            {/* Left main gunmetal earcup shell */}
            <path
              d="M 244 484 C 212 496 192 542 194 598 C 196 658 220 704 256 710 C 266 712 278 708 282 696 L 274 488 C 264 480 254 480 244 484 Z"
              fill={`url(#${id('cup-metal-l')})`}
            />
            {/* Left bronze trim bezel */}
            <path
              d="M 272 478 C 250 492 238 544 240 598 C 242 658 258 706 286 718 C 296 722 302 712 300 700 L 292 486 C 288 474 280 474 272 478 Z"
              fill={`url(#${id('bronze-v')})`}
            />
            {/* Left dark seam groove */}
            <path
              d="M 284 482 C 266 508 258 552 260 600 C 262 650 274 692 294 714"
              stroke="#0E0D10"
              strokeWidth="7"
              strokeLinecap="round"
            />
            {/* Left plush pleated leather ear cushion */}
            <ellipse
              cx="314"
              cy="596"
              rx="42"
              ry="136"
              transform="rotate(-4 314 596)"
              fill={`url(#${id('cushion-l')})`}
              stroke="#080A0D"
              strokeWidth="4"
            />
            <path
              d="M 332 486 C 344 548 346 644 334 704"
              stroke="#525660"
              strokeWidth="3.5"
              strokeLinecap="round"
              opacity="0.45"
            />
            <path
              d="M 294 510 C 284 560 284 636 296 686"
              stroke="#090B0E"
              strokeWidth="4"
              opacity="0.7"
            />
            <path
              d="M 308 498 C 300 548 302 640 310 692"
              stroke="#34373E"
              strokeWidth="2.5"
              opacity="0.5"
            />

            {/* Right Yoke Arm & Earcup Assembly */}
            <path
              d="M 808 466 L 778 472 C 790 524 790 554 788 604 L 820 598 C 822 544 818 508 808 466 Z"
              fill={`url(#${id('cup-metal-r')})`}
            />
            {/* Right outer rear cap */}
            <ellipse cx="826" cy="596" rx="22" ry="78" transform="rotate(6 826 596)" fill={`url(#${id('cup-metal-r')})`} />
            <path
              d="M 840 532 C 850 576 850 624 836 666"
              stroke="#BA7BFF"
              strokeWidth="4.5"
              strokeLinecap="round"
              opacity="0.78"
            />
            {/* Right main gunmetal earcup shell */}
            <path
              d="M 780 484 C 812 496 832 542 830 598 C 828 658 804 704 768 710 C 758 712 746 708 742 696 L 750 488 C 760 480 770 480 780 484 Z"
              fill={`url(#${id('cup-metal-r')})`}
            />
            {/* Right bronze trim bezel */}
            <path
              d="M 752 478 C 774 492 786 544 784 598 C 782 658 766 706 738 718 C 728 722 722 712 724 700 L 732 486 C 736 474 744 474 752 478 Z"
              fill={`url(#${id('bronze-v')})`}
            />
            {/* Right dark seam groove */}
            <path
              d="M 740 482 C 758 508 766 552 764 600 C 762 650 750 692 730 714"
              stroke="#0E0D10"
              strokeWidth="7"
              strokeLinecap="round"
            />
            {/* Right plush pleated leather ear cushion */}
            <ellipse
              cx="710"
              cy="596"
              rx="42"
              ry="136"
              transform="rotate(4 710 596)"
              fill={`url(#${id('cushion-r')})`}
              stroke="#080A0D"
              strokeWidth="4"
            />
            <path
              d="M 692 486 C 680 548 678 644 690 704"
              stroke="#5A5E6C"
              strokeWidth="3.5"
              strokeLinecap="round"
              opacity="0.48"
            />
            <path
              d="M 730 510 C 740 560 740 636 728 686"
              stroke="#090B0E"
              strokeWidth="4"
              opacity="0.7"
            />
            <path
              d="M 716 498 C 724 548 722 640 714 692"
              stroke="#3B3D4A"
              strokeWidth="2.5"
              opacity="0.5"
            />
          </g>

          {/* Layer 3: Central Circular Music/Speaker Disc & Outer Smoked-Glass Dome */}
          <g>
            {/* Outer smoked glass shadow halo */}
            <circle cx={DISC_CX} cy={DISC_CY + 8} r="204" fill="#050608" opacity="0.55" />

            {/* Smoked translucent glass dome */}
            <circle
              cx={DISC_CX}
              cy={DISC_CY}
              r="202"
              fill={`url(#${id('glass-dome')})`}
              stroke={`url(#${id('glass-rim')})`}
              strokeWidth="4.5"
            />
            {/* Inner double glass ring refraction */}
            <circle
              cx={DISC_CX}
              cy={DISC_CY}
              r="188"
              stroke="#FFFFFF"
              strokeWidth="2"
              opacity="0.22"
            />
            {/* Upper-left warm amber curved glass highlight */}
            <path
              d="M 332 486 A 196 196 0 0 1 482 364"
              stroke="#FFE3B3"
              strokeWidth="7"
              strokeLinecap="round"
              opacity="0.9"
            />
            {/* Lower-right violet-magenta glowing glass rim */}
            <path
              d="M 676 664 A 196 196 0 0 1 516 756"
              stroke="#CB7BFF"
              strokeWidth="8"
              strokeLinecap="round"
              opacity="0.88"
            />
            {/* Lower-left cool blue glass arc */}
            <path
              d="M 412 728 A 196 196 0 0 1 344 654"
              stroke="#67AEFF"
              strokeWidth="5.5"
              strokeLinecap="round"
              opacity="0.72"
            />

            {/* Concentric bronze-to-purple outer ring */}
            <circle
              cx={DISC_CX}
              cy={DISC_CY}
              r="146"
              fill="#121118"
              stroke={`url(#${id('disc-bronze-purple')})`}
              strokeWidth="12"
            />
            <circle
              cx={DISC_CX}
              cy={DISC_CY}
              r="136"
              stroke="#0B0A10"
              strokeWidth="5"
            />
            <circle
              cx={DISC_CX}
              cy={DISC_CY}
              r="128"
              fill={`url(#${id('disc-well')})`}
              stroke={`url(#${id('disc-inner-bezel')})`}
              strokeWidth="7"
            />

            {/* Radial grooved speaker/vinyl cone ribs (bronze left -> lavender/violet right) */}
            <g clipPath={`url(#${id('disc-clip')})`}>
              {DISC_RIBS.map((rib) => (
                <line
                  key={rib.key}
                  x1={rib.x1}
                  y1={rib.y1}
                  x2={rib.x2}
                  y2={rib.y2}
                  stroke={rib.color}
                  strokeWidth={rib.width}
                  strokeLinecap="round"
                  opacity={rib.opacity}
                />
              ))}
              <circle cx={DISC_CX} cy={DISC_CY} r="125" fill={`url(#${id('cone-depth')})`} />
            </g>

            {/* Inner hub collar & glossy recessed dome */}
            <circle
              cx={DISC_CX}
              cy={DISC_CY}
              r="72"
              fill="#0D0C14"
              stroke={`url(#${id('disc-bronze-purple')})`}
              strokeWidth="5.5"
            />
            <circle cx={DISC_CX} cy={DISC_CY} r="60" fill={`url(#${id('disc-hub')})`} />
            <circle cx={DISC_CX} cy={DISC_CY} r="60" stroke="#FFFFFF" strokeWidth="1.5" opacity="0.22" />
          </g>

          {/* Layer 4: Flowing Translucent Sound-Wave Ribbons */}
          <g strokeLinecap="round" strokeLinejoin="round">
            {/* Left wave ribbon sweeping from left ear cushion under the disc */}
            <path
              d="M 294 568 C 336 568 352 518 394 514 C 438 510 448 566 472 622 C 492 670 486 732 456 756 C 424 720 422 652 406 616 C 386 572 346 574 294 576 Z"
              fill={`url(#${id('wave-left')})`}
              stroke={`url(#${id('wave-left-edge')})`}
              strokeWidth="3.2"
            />
            {/* Secondary inner warm bronze crest ribbon on left */}
            <path
              d="M 296 568 C 344 556 376 502 418 524 C 454 542 458 614 484 656"
              stroke="#F3CFA7"
              strokeWidth="3.5"
              opacity="0.72"
            />
            <path
              d="M 298 584 C 348 584 374 606 396 656"
              stroke="#89C0FF"
              strokeWidth="2.4"
              opacity="0.62"
            />

            {/* Right wave ribbon flowing from right ear cushion upward toward the note flag */}
            <path
              d="M 730 568 C 686 568 672 528 634 494 C 594 458 580 492 598 548 C 614 598 636 636 672 624 C 698 616 706 588 730 578 Z"
              fill={`url(#${id('wave-right')})`}
              stroke={`url(#${id('wave-right-edge')})`}
              strokeWidth="3"
            />
            <path
              d="M 728 570 C 674 574 636 532 618 486 C 602 444 636 420 644 458 C 652 496 634 554 676 584"
              stroke="#F4CFA4"
              strokeWidth="2.8"
              opacity="0.74"
            />
            {/* Soft cool blue outer wave echo on upper-right */}
            <path
              d="M 624 446 C 650 486 646 558 616 610"
              stroke="#C9DCFF"
              strokeWidth="2.4"
              opacity="0.62"
            />
          </g>

          {/* Layer 5: Floating Translucent Frosted-Glass Musical Note (Vertical Centerpiece) */}
          <g filter={`url(#${id('soft-shadow')})`}>
            {/* Unified S-curved frosted glass note silhouette: bold vertical stem + sweeping right flag + lower-left mirrored tail */}
            <path
              d="M 540 294 C 540 278 558 272 570 286 C 602 324 640 356 664 408 C 684 452 672 518 634 554 C 620 568 606 552 616 532 C 636 494 640 452 622 420 C 606 392 580 376 566 368 L 566 558 C 566 606 524 638 486 644 L 486 806 C 486 822 468 828 456 818 C 406 782 372 726 364 650 C 360 612 378 580 396 600 C 412 618 408 660 426 692 C 436 710 450 726 462 736 L 462 558 C 462 510 502 478 540 472 Z"
              fill={`url(#${id('note-glass')})`}
              stroke={`url(#${id('note-rim')})`}
              strokeWidth="5"
              strokeLinejoin="round"
            />

            {/* Beveled glass inner specular line along upper flag & stem */}
            <path
              d="M 550 296 C 584 338 626 366 650 416 C 666 448 658 500 630 536"
              stroke="#FFFFFF"
              strokeWidth="3.5"
              strokeLinecap="round"
              opacity="0.86"
            />
            <path
              d="M 554 366 L 554 528"
              stroke="#FFFFFF"
              strokeWidth="3.2"
              strokeLinecap="round"
              opacity="0.68"
            />

            {/* Beveled glass inner specular line along lower tail */}
            <path
              d="M 476 806 C 424 770 392 720 382 650 C 380 634 384 618 392 612"
              stroke="#D8E5FF"
              strokeWidth="3.2"
              strokeLinecap="round"
              opacity="0.76"
            />
            <path
              d="M 474 630 L 474 756"
              stroke="#FFE4C2"
              strokeWidth="3"
              strokeLinecap="round"
              opacity="0.7"
            />

            {/* Sculpted frosted-glass tilted note head at center of disc */}
            <g transform="rotate(-24 514 558)">
              <ellipse
                cx="514"
                cy="558"
                rx="49"
                ry="36"
                fill={`url(#${id('note-head-fill')})`}
                stroke="#FFFFFF"
                strokeWidth="3.8"
                strokeOpacity="0.88"
              />
              {/* Top-left glossy glass catchlight */}
              <path
                d="M 475 552 C 480 532 504 526 530 530"
                stroke="#FFFFFF"
                strokeWidth="5.2"
                strokeLinecap="round"
                opacity="0.86"
              />
              {/* Lower-right purple-violet inner refraction bounce */}
              <path
                d="M 500 586 C 524 588 546 578 552 562"
                stroke="#D19EFF"
                strokeWidth="4.8"
                strokeLinecap="round"
                opacity="0.8"
              />
            </g>
          </g>
        </g>

        {/* Optional wordmark when iconOnly is false */}
        {!iconOnly && (
          <text
            x="512"
            y="912"
            textAnchor="middle"
            fontFamily="'Inter', 'Segoe UI', system-ui, -apple-system, Roboto, sans-serif"
            fontSize="78"
            fontWeight="800"
            letterSpacing="4"
          >
            <tspan fill="#F4F5F8">JTEC </tspan>
            <tspan fill={`url(#${id('wordmark')})`}>MUSIC</tspan>
          </text>
        )}
      </g>
    </svg>
  );
};
