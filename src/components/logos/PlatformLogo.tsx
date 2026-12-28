import React from 'react';
import { isNativeAndroid } from '../../services/appConfig';
import { AndroidApkLogo, type BrandLogoProps } from './AndroidApkLogo';
import { WebsiteLogo } from './WebsiteLogo';
import { PwaLogo } from './PwaLogo';

export type BrandPlatform = 'android-apk' | 'pwa' | 'website';

export function detectBrandPlatform(): BrandPlatform {
  if (isNativeAndroid()) {
    return 'android-apk';
  }
  if (typeof window !== 'undefined') {
    const nav = window.navigator as Navigator & { standalone?: boolean };
    const isStandaloneDisplay =
      typeof window.matchMedia === 'function' &&
      (window.matchMedia('(display-mode: standalone)').matches ||
        window.matchMedia('(display-mode: fullscreen)').matches ||
        window.matchMedia('(display-mode: minimal-ui)').matches);
    if (isStandaloneDisplay || nav.standalone === true) {
      return 'pwa';
    }
  }
  return 'website';
}

export interface PlatformLogoProps extends BrandLogoProps {
  platform?: BrandPlatform;
}

export const PlatformLogo: React.FC<PlatformLogoProps> = ({ platform, ...props }) => {
  const resolved = platform ?? detectBrandPlatform();

  if (resolved === 'android-apk') {
    return <AndroidApkLogo {...props} />;
  }
  if (resolved === 'pwa') {
    return <PwaLogo {...props} />;
  }
  return <WebsiteLogo {...props} />;
};

export { AndroidApkLogo, WebsiteLogo, PwaLogo };
export { JtecMusicLogo, type JtecMusicLogoProps } from './JtecMusicLogo';
export type { BrandLogoProps };
