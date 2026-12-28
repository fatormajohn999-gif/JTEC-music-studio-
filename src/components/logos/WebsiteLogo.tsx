import React, { useId } from 'react';
import type { BrandLogoProps } from './AndroidApkLogo';
import { JtecMusicLogo } from './JtecMusicLogo';

/**
 * Website Logo wrapper — renders the unified pure-SVG JTEC Music 3D app logo.
 */
export const WebsiteLogo: React.FC<BrandLogoProps> = ({
  className = 'w-32 h-32',
  iconOnly = false,
  withBackground = true,
  withOuterCanvas = false,
  ariaLabel = 'JTEC MUSIC Website Logo',
}) => {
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
