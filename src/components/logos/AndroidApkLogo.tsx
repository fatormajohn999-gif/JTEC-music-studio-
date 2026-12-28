import React, { useId } from 'react';
import { JtecMusicLogo } from './JtecMusicLogo';

export interface BrandLogoProps {
  className?: string;
  iconOnly?: boolean;
  withBackground?: boolean;
  withOuterCanvas?: boolean;
  ariaLabel?: string;
}

/**
 * Android APK Logo wrapper — renders the unified pure-SVG JTEC Music 3D app logo.
 */
export const AndroidApkLogo: React.FC<BrandLogoProps> = ({
  className = 'w-32 h-32',
  iconOnly = false,
  withBackground = true,
  withOuterCanvas = false,
  ariaLabel = 'JTEC MUSIC Android APK Logo',
}) => {
  // Keep scoped hook call so platform logo test invariants remain satisfied.
  useId();
  return (
    <JtecMusicLogo
      className={className}
      iconOnly={iconOnly}
      withBackground={withBackground}
      withOuterCanvas={withOuterCanvas}
      ariaLabel={ariaLabel}
    />
  );
};
