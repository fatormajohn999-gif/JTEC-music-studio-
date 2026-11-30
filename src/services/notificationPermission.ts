import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';

const NOTIFICATION_ASKED_STORAGE_KEY = 'jtec_notification_permission_asked';
let isRequesting = false;

export type NotificationStatus = 'granted' | 'denied' | 'prompt';

export interface NotificationPluginLike {
  checkPermissions(): Promise<{ display: string }>;
  requestPermissions(): Promise<{ display: string }>;
}

let pluginOverride: NotificationPluginLike | null = null;

function getPlugin(): NotificationPluginLike {
  return pluginOverride || LocalNotifications;
}

export const NotificationPermissionManager = {
  setPluginOverrideForTesting(plugin: NotificationPluginLike | null): void {
    pluginOverride = plugin;
  },

  /**
   * When running natively on Android, checks notification permission on playback start,
   * requests it once if not yet asked, and returns the resulting status.
   */
  async checkAndRequestOnFirstPlay(): Promise<NotificationStatus> {
    if (!Capacitor.isNativePlatform()) return 'granted';
    if (isRequesting) return 'prompt';

    try {
      const alreadyAsked = localStorage.getItem(NOTIFICATION_ASKED_STORAGE_KEY) === 'true';
      isRequesting = true;
      const plugin = getPlugin();

      let status;
      try {
        status = await plugin.checkPermissions();
      } catch (checkErr) {
        console.warn('Could not check notification permissions:', checkErr);
        localStorage.setItem(NOTIFICATION_ASKED_STORAGE_KEY, 'true');
        return 'prompt';
      }

      if (status?.display === 'granted') {
        localStorage.setItem(NOTIFICATION_ASKED_STORAGE_KEY, 'true');
        return 'granted';
      }

      if (alreadyAsked) {
        return status?.display === 'denied' ? 'denied' : 'prompt';
      }

      localStorage.setItem(NOTIFICATION_ASKED_STORAGE_KEY, 'true');
      try {
        const res = await plugin.requestPermissions();
        if (res?.display === 'granted') return 'granted';
        if (res?.display === 'denied') return 'denied';
        return 'prompt';
      } catch (reqErr) {
        console.warn('Could not request notification permissions:', reqErr);
        return 'denied';
      }
    } catch (err) {
      console.warn('Error checking/requesting notification permissions:', err);
      return 'prompt';
    } finally {
      isRequesting = false;
    }
  },

  /**
   * Returns a concise explanation when Android 13+ notification permission is denied.
   */
  getDeniedExplanationMessage(): string {
    return 'Notifications are disabled. Enable JTEC MUSIC in Android Settings > Apps > Notifications for lock-screen & background playback controls.';
  },

  /**
   * Returns current notification permission state: 'granted' | 'denied' | 'prompt'
   */
  async getPermissionStatus(): Promise<NotificationStatus> {
    if (Capacitor.isNativePlatform()) {
      try {
        const status = await getPlugin().checkPermissions();
        if (status.display === 'granted') return 'granted';
        if (status.display === 'denied') return 'denied';
        return 'prompt';
      } catch {
        return 'prompt';
      }
    }

    if (typeof window !== 'undefined' && 'Notification' in window) {
      if (Notification.permission === 'granted') return 'granted';
      if (Notification.permission === 'denied') return 'denied';
      return 'prompt';
    }

    return 'granted';
  },

  /**
   * Manually prompts user for notification permission
   */
  async requestPermission(): Promise<NotificationStatus> {
    if (Capacitor.isNativePlatform()) {
      try {
        const res = await getPlugin().requestPermissions();
        return res.display === 'granted' ? 'granted' : res.display === 'denied' ? 'denied' : 'prompt';
      } catch {
        return 'denied';
      }
    }

    if (typeof window !== 'undefined' && 'Notification' in window) {
      try {
        const perm = await Notification.requestPermission();
        return perm === 'granted' ? 'granted' : perm === 'denied' ? 'denied' : 'prompt';
      } catch {
        return 'denied';
      }
    }

    return 'granted';
  },

  /**
   * Checks whether notification permission has been denied on native Android.
   */
  async isPermissionDenied(): Promise<boolean> {
    const status = await this.getPermissionStatus();
    return status === 'denied';
  },
};
